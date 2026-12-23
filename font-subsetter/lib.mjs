const url=new URL('lib.wasm',import.meta.url);
const workerName='font-subsetter';
if(globalThis.WorkerGlobalScope&&globalThis instanceof WorkerGlobalScope&&globalThis.name===workerName){
  let wasm;
  let lastError;
  const decoder=new TextDecoder();
  const read=(ptr,len)=>new Uint8Array(wasm.memory.buffer,ptr,len);
  const print=(ptr,len)=>decoder.decode(read(ptr,len));
  const write=bytes=>{
    const len=bytes.length;
    const ptr=wasm.alloc(len);
    read(ptr,len).set(bytes);
    return [ptr,len];
  };
  const result=resultPtr=>{
    const [success,ptr,len]=new Uint32Array(wasm.memory.buffer,resultPtr,3);
    const bytes=read(ptr,len).slice();
    wasm.dealloc(ptr,len);
    if(!success) throw new Error(decoder.decode(bytes));
    return bytes;
  };
  const text=it=>new TextEncoder().encode(it);
  const functions={
    init:async module=>{
      const instance=await WebAssembly.instantiate(module,{
        js:{eprintln:(ptr,len)=>console.error(lastError=print(ptr,len))}
      });
      wasm=instance.exports;
      wasm.init();
    },
    open:input=>{
      const info=result(wasm.open_font(...write(input)));
      return {info,sfnt:result(wasm.font_data())};
    },
    names:(start,end)=>result(wasm.names(start,end)),
    glyphs:options=>result(wasm.font_glyphs(...write(text(options)))),
    subset:options=>result(wasm.subset_font_file(...write(text(options))))
  };
  onmessage=async({data:{id,name,args}})=>{
    try{
      const value=await functions[name](...args);
      const buffers=[value,value?.info,value?.sfnt].filter(it=>it instanceof Uint8Array).map(it=>it.buffer);
      postMessage({id,value},buffers);
    }catch(e){
      // the instance can't be used anymore after a panic
      const fatal=e instanceof WebAssembly.RuntimeError;
      postMessage({id,error:fatal&&lastError||e.message,fatal});
    }
  };
}

let compiled;
/** Starts downloading and compiling the module. */
const preload=()=>compiled??=WebAssembly.compileStreaming(fetch(url)).catch(e=>{
  compiled=null;
  throw e;
});

/** Worker that has a font loaded. */
class FontWorker{
  #id=0;
  #calls=new Map();
  #worker;
  #ready;
  #input;
  #opened;
  constructor(input){
    this.#input=input;
  }
  terminate(reason){
    this.#worker?.terminate();
    this.#worker=this.#ready=null;
    const calls=[...this.#calls.values()];
    this.#calls.clear();
    calls.forEach(({reject})=>reject(reason??new DOMException('The font was closed','AbortError')));
  }
  #post(name,...args){
    return new Promise((resolve,reject)=>{
      const id=++this.#id;
      this.#calls.set(id,{resolve,reject});
      this.#worker.postMessage({id,name,args});
    });
  }
  /** The worker is started again if it had to be terminated. */
  open(){
    return this.#ready??=(async()=>{
      const worker=this.#worker=new Worker(import.meta.url,{type:'module',credentials:'omit',name:workerName});
      worker.onerror=e=>this.terminate(new Error(e.message||'Could not start the worker'));
      worker.onmessage=({data:{id,value,error,fatal}})=>{
        const call=this.#calls.get(id);
        this.#calls.delete(id);
        if(error===undefined) call?.resolve(value);
        else call?.reject(new Error(error));
        if(fatal) this.terminate(new Error(error));
      };
      const module=await preload();
      if(this.#worker!==worker) throw new DOMException('The font was closed','AbortError');
      await this.#post('init',module);
      const opened=await this.#post('open',this.#input);
      this.#input=opened.sfnt;
      return opened;
    })();
  }
  /**
   * @param {?AbortSignal} signal
   * @param {string} name
   * @param {any[]} args
   */
  async call(signal,name,...args){
    signal?.throwIfAborted();
    // the only way to interrupt a call is to terminate the worker
    const abort=()=>this.terminate(signal.reason);
    signal?.addEventListener('abort',abort);
    try{
      await this.open();
      return await this.#post(name,...args);
    }finally{
      signal?.removeEventListener('abort',abort);
    }
  }
}

const json=bytes=>JSON.parse(new TextDecoder().decode(bytes));
/** Converts numbers (or pairs of numbers) to ranges. */
const ranges=(it,radix)=>{
  const list=[];
  const sorted=[...it].map(it=>typeof it==='number'?[it,it]:it).sort((a,b)=>a[0]-b[0]);
  for(const [start,end] of sorted){
    const last=list.at(-1);
    if(last&&start<=last[1]+1) last[1]=Math.max(last[1],end);
    else list.push([start,end]);
  }
  return list.map(([start,end])=>`${start.toString(radix)}-${end.toString(radix)}`).join(',');
};
const lines=({codepoints=[],glyphs=[],axes={},scales={},features={},hinting=true,license=true,format='woff2',quality=11})=>[
  `unicodes ${ranges(codepoints,16)}`,
  `glyphs ${ranges(glyphs,10)}`,
  ...Object.entries(axes).map(([tag,value])=>`axis ${tag} ${[value].flat().join(':')}`),
  ...Object.entries(scales).map(([tag,value])=>`scale ${tag} ${value.join(':')}`),
  ...Object.entries(features).map(([tag,state])=>`feature ${tag} ${state}`),
  `hinting ${hinting?'on':'off'}`,
  `license ${license?'on':'off'}`,
  `format ${format}`,
  `quality ${quality}`
].join('\n');

/**
 * @typedef {[number,number]} Range both ends are included
 */
/**
 * @typedef {Object} Axis
 * @property {string} tag
 * @property {string} name
 * @property {number} min
 * @property {number} max
 * @property {number} default
 * @property {boolean} hidden
 */
/**
 * @typedef {Object} Feature
 * @property {string} tag
 * @property {string} name
 * @property {'required'|'default'|'optional'} kind
 *   - required: applied by the browser when it's needed, "on" is the same as "keep"
 *   - default: applied unless it's turned off
 *   - optional: only applied when it's turned on
 * @property {string[]} samples characters and sequences of characters affected by the feature
 */
/**
 * @typedef {Object} Table unicode block
 * @property {string} name
 * @property {number} start
 * @property {number} end (excluded)
 * @property {number} count number of codepoints supported by the font
 * @property {Range[]} codepoints codepoints supported by the font
 */
/**
 * @typedef {Object} Info
 * @property {string} family_name
 * @property {string} subfamily_name
 * @property {number} size uncompressed size
 * @property {'truetype'|'cff'|'cff2'|'bitmap'} format
 * @property {boolean} hinting
 * @property {boolean} limits whether the axes can be limited
 * @property {Axis[]} axes
 * @property {{name:string,coords:number[]}[]} instances
 * @property {Feature[]} features
 * @property {number} glyph_count
 * @property {Range[]} unencoded glyphs that are not mapped to a codepoint
 * @property {number} codepoint_count
 * @property {Table[]} tables
 */
/**
 * @typedef {Object} SubsetOptions
 * @property {Iterable<number|Range>} codepoints
 * @property {Iterable<number|Range>} [glyphs] additional glyph ids
 * @property {Record<string,number|[number,number]|[number,number,number]>} [axes]
 *   value, [min,max] or [min,default,max]
 * @property {Record<string,[number,number,number]>} [scales]
 *   new [min,default,max] values, the values in between are interpolated
 * @property {Record<string,'keep'|'on'|'off'>} [features] features are kept by default
 * @property {boolean} [hinting]
 * @property {boolean} [license] keep the copyright and the license
 * @property {'woff2'|'ttf'} [format]
 * @property {number} [quality] brotli quality (0-11)
 */
/**
 * @typedef {Object} Subset
 * @property {Uint8Array} font
 * @property {number} size
 * @property {number} sfnt_size uncompressed size
 * @property {number} glyph_count
 * @property {Range[]} glyphs original ids of the glyphs that are retained
 * @property {number} codepoint_count
 * @property {Range[]} codepoints
 * @property {{tag:string,min:number,default:number,max:number}[]} axes
 */
class Font{
  #reader;
  #writer;
  constructor(reader,info,sfnt){
    this.#reader=reader;
    this.#writer=new FontWorker(sfnt);
    /** @type {Info} */
    this.info=info;
    /** @type {Uint8Array} uncompressed font */
    this.sfnt=sfnt;
  }
  /**
   * Names of the characters in a range.
   * @param {number} start
   * @param {number} end (excluded)
   * @return {Promise<Map<number,string>>}
   */
  async names(start,end){
    return new Map(json(await this.#reader.call(null,'names',start,end)).map(({n,name})=>[n,name]));
  }
  /**
   * Names and outlines (svg paths) of the glyphs.
   * @param {Iterable<number|Range>} glyphs
   * @param {Record<string,number>} [axes]
   * @return {Promise<{
   *   units_per_em:number,ascent:number,descent:number,
   *   glyphs:{id:number,name:string,advance:number,path:string}[]
   * }>}
   */
  async glyphs(glyphs,axes){
    return json(await this.#reader.call(null,'glyphs',lines({glyphs,axes})));
  }
  /**
   * @param {SubsetOptions} options
   * @param {?AbortSignal} [signal]
   * @return {Promise<Subset>}
   */
  async subset(options,signal){
    const bytes=await this.#writer.call(signal,'subset',lines(options));
    const length=new DataView(bytes.buffer).getUint32(0,true);
    return {...json(bytes.subarray(4,4+length)),font:bytes.slice(4+length)};
  }
  close(){
    this.#reader.terminate();
    this.#writer.terminate();
  }
}
/**
 * @param {Uint8Array} input ttf, otf, ttc, woff or woff2
 * @param {?AbortSignal} [signal]
 * @return {Promise<Font>}
 */
const open=async(input,signal)=>{
  signal?.throwIfAborted();
  const worker=new FontWorker(input);
  const abort=()=>worker.terminate(signal.reason);
  signal?.addEventListener('abort',abort);
  try{
    const {info,sfnt}=await worker.open();
    return new Font(worker,json(info),sfnt);
  }catch(e){
    worker.terminate(e);
    throw e;
  }finally{
    signal?.removeEventListener('abort',abort);
  }
};
export {open,preload};
