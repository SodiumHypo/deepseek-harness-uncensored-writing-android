/** One real module Worker and PDF.js loading task per mounted binary document. */
import { getDocument, PDFWorker } from 'pdfjs-dist'
import { createPdfBinaryDataFactory, workerSource } from './assets.ts'
import type { PdfSession } from './document.ts'
import { PdfWorkerFailure } from './errors.ts'

const WORKER_READY = 'dsh-pdf-worker-ready'

// dshu-android: PDF.js 6 uses ES2025/2026 helpers (Uint8Array toHex/toBase64/fromBase64,
// Promise.try, Math.sumPrecise, RegExp.escape, Response.bytes) missing from Chromium < ~140
// (and Promise.withResolvers/RegExp.escape from earlier versions). The module Worker runs in
// its own realm and does not inherit page-level shims, so prepend no-op-on-modern polyfills.
const WORKER_COMPAT = String.raw`(function(){
if(typeof Promise.withResolvers!=='function'){Promise.withResolvers=function(){var r,j;var p=new Promise(function(a,b){r=a;j=b});return{promise:p,resolve:r,reject:j}};}
if(typeof Promise.try!=='function'){Promise.try=function(fn){var args=[].slice.call(arguments,1);return new Promise(function(resolve){resolve(fn.apply(undefined,args));});};}
if(typeof AbortSignal!=='undefined'&&typeof AbortSignal.any!=='function'){AbortSignal.any=function(signals){var c=new AbortController();for(var i=0;i<signals.length;i++){var s=signals[i];if(s.aborted){c.abort(s.reason);break;}(function(sig){sig.addEventListener('abort',function(){c.abort(sig.reason)},{once:true});})(s);}return c.signal;};}
if(typeof Uint8Array!=='undefined'){
if(typeof Uint8Array.prototype.toHex!=='function'){Uint8Array.prototype.toHex=function(){var s='';for(var i=0;i<this.length;i++){var h=this[i].toString(16);s+=h.length===1?'0'+h:h;}return s;};}
if(typeof Uint8Array.prototype.toBase64!=='function'){Uint8Array.prototype.toBase64=function(){var s='';for(var i=0;i<this.length;i+=0x8000){s+=String.fromCharCode.apply(null,this.subarray(i,i+0x8000));}return btoa(s);};}
if(typeof Uint8Array.fromBase64!=='function'){Uint8Array.fromBase64=function(str){var bin=atob(String(str));var out=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;};}
if(typeof Uint8Array.fromHex!=='function'){Uint8Array.fromHex=function(str){var s=String(str);var out=new Uint8Array(s.length>>1);for(var i=0;i<out.length;i++)out[i]=parseInt(s.substr(i*2,2),16);return out;};}
}
if(typeof Math.sumPrecise!=='function'){Math.sumPrecise=function(values){var sum=0,c=0;var it=values[Symbol.iterator]();for(var step=it.next();!step.done;step=it.next()){var x=step.value;var t=sum+x;if(Math.abs(sum)>=Math.abs(x)){c+=(sum-t)+x;}else{c+=(x-t)+sum;}sum=t;}return sum+c;};}
if(typeof RegExp.escape!=='function'){RegExp.escape=function(str){return String(str).replace(/[.*+?^\x24{}()|[\]\\]/g,function(m){return '\\'+m;});};}
if(typeof Map!=='undefined'&&typeof Map.prototype.getOrInsertComputed!=='function'){Map.prototype.getOrInsert=function(k,v){if(this.has(k))return this.get(k);this.set(k,v);return v;};Map.prototype.getOrInsertComputed=function(k,fn){if(this.has(k))return this.get(k);var v=fn(k);this.set(k,v);return v;};}
if(typeof WeakMap!=='undefined'&&typeof WeakMap.prototype.getOrInsertComputed!=='function'){WeakMap.prototype.getOrInsert=function(k,v){if(this.has(k))return this.get(k);this.set(k,v);return v;};WeakMap.prototype.getOrInsertComputed=function(k,fn){if(this.has(k))return this.get(k);var v=fn(k);this.set(k,v);return v;};}
if(typeof URL!=='undefined'&&typeof URL.parse!=='function'){URL.parse=function(url,base){try{return new URL(url,base);}catch(e){return null;}};}
if(typeof Response!=='undefined'&&typeof Response.prototype.bytes!=='function'){Response.prototype.bytes=function(){return this.arrayBuffer().then(function(b){return new Uint8Array(b);});};}
})();` + '\n'

/**
 * Open complete PDF bytes with an explicitly owned Worker. Startup failure
 * never falls back to main-thread PDF parsing. Disposal keeps the Worker alive
 * for PDF.js teardown, except after a fatal worker error, then terminates the
 * native Worker and revokes its source URL.
 * @param data - complete PDF bytes retained by the preview; the worker receives a copy.
 * @param signal - document/body lifetime.
 * @param reportFailure - reports a fatal Worker failure, including failures after document loading.
 * @returns the pending document and idempotent asynchronous cleanup.
 */
export function openPdf(data: Uint8Array<ArrayBuffer>, signal: AbortSignal, reportFailure: (error: PdfWorkerFailure) => void): PdfSession {
  const lifetime = new AbortController()
  const stopped = AbortSignal.any([signal, lifetime.signal])
  const failed = Promise.withResolvers<never>()
  const broken = Promise.withResolvers<undefined>()
  let url: string | undefined
  let worker: Worker | undefined
  let bridge: PDFWorker | undefined
  let loading: ReturnType<typeof getDocument> | undefined
  let closing: Promise<void> | undefined
  let removeReady: (() => void) | undefined

  const workerFailed = (event: Event): void => {
    const error = new PdfWorkerFailure(event)
    failed.reject(error)
    broken.resolve(undefined)
    try {
      if (!stopped.aborted) reportFailure(error)
    } catch (failure) {
      console.error('[pdf] failure callback threw', failure)
    } finally {
      void dispose()
    }
  }
  const aborted = (): void => {
    failed.reject(stopped.reason)
    void dispose()
  }
  stopped.addEventListener('abort', aborted, { once: true })

  const dispose = (): Promise<void> => {
    if (closing !== undefined) return closing
    closing = Promise.resolve().then(async () => {
      try {
        if (loading !== undefined) await Promise.race([loading.destroy(), broken.promise])
      } finally {
        removeReady?.()
        stopped.removeEventListener('abort', aborted)
        bridge?.destroy()
        worker?.removeEventListener('error', workerFailed)
        worker?.removeEventListener('messageerror', workerFailed)
        worker?.terminate()
        if (url !== undefined) URL.revokeObjectURL(url)
      }
    }).catch((error: unknown) => { console.error('[pdf] cleanup failed', error) })
    lifetime.abort()
    return closing
  }

  const initialize = async () => {
    stopped.throwIfAborted()
    const BinaryDataFactory = createPdfBinaryDataFactory()
    const bytes = data.slice()
    url = URL.createObjectURL(new Blob([
      WORKER_COMPAT,
      workerSource,
      `\nself.postMessage({type:${JSON.stringify(WORKER_READY)}});\n`,
    ], { type: 'text/javascript' }))
    worker = new Worker(url, { type: 'module', name: 'dsh-pdf' })
    worker.addEventListener('error', workerFailed)
    worker.addEventListener('messageerror', workerFailed)
    const started = Promise.withResolvers<undefined>()
    const ready = (event: MessageEvent<unknown>): void => {
      if (typeof event.data !== 'object' || event.data === null || !('type' in event.data)
        || event.data.type !== WORKER_READY) return
      started.resolve(undefined)
    }
    worker.addEventListener('message', ready)
    const port = worker
    removeReady = () => { port.removeEventListener('message', ready) }
    await Promise.race([started.promise, failed.promise])
    removeReady()
    stopped.throwIfAborted()
    bridge = PDFWorker.create({ port })
    const options = {
      data: bytes,
      worker: bridge,
      BinaryDataFactory,
      cMapPacked: true,
      useWorkerFetch: false,
      enableXfa: false,
      stopAtErrors: true,
      // Compatibility field; PDF.js 6 does not expose or read this option.
      isEvalSupported: false,
    }
    loading = getDocument(options)
    return loading.promise
  }

  const document = Promise.race([initialize(), failed.promise]).catch(async (error: unknown) => {
    await dispose()
    throw error
  })
  return { document, dispose }
}
