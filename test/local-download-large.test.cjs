const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');
const {unzipSync}=require('fflate');
function load(file,globals={}) {
 const exports={};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
 {exports,require,Blob,Uint8Array,ArrayBuffer,crypto:require('node:crypto').webcrypto,Date,...globals});
 return exports;
}
const {restoreFlacMd5}=load('lib/flac-md5.ts');
function header(){
 const h=new Uint8Array(42);
 h.set([102,76,97,67,0,0,0,34]);
 h.set([10,11,12,13,14,15,16,17],18);
 h.fill(9,26);
 return h;
}
test('metadata-only MD5 restore preserves every other byte',async()=>{
 const source=header();
 const bytes=new Uint8Array(4096);bytes.set(source);bytes.fill(0,26,42);bytes.fill(71,42);
 const fixed=new Uint8Array(await (await restoreFlacMd5(new Blob([bytes]),source.buffer)).arrayBuffer());
 assert.deepEqual(fixed.slice(26,42),source.slice(26,42));
 assert.deepEqual(fixed.slice(42),bytes.slice(42));
 assert.deepEqual(fixed.slice(0,26),bytes.slice(0,26));
});
test('unknown hash, incompatible audio and non-FLAC reject fast path',async()=>{
 const src=header(); const target=header();target[18]++;
 assert.equal(await restoreFlacMd5(new Blob([target]),src.buffer),null);
 src.fill(0,26);
 assert.equal(await restoreFlacMd5(new Blob([header()]),src.buffer),null);
 assert.equal(await restoreFlacMd5(new Blob(['not flac']),header().buffer),null);
});
test('ZIP fallback yields readable archive including empty files',async()=>{
 const api=load('lib/local-zip.ts',{navigator:{storage:{getDirectory:async()=>{throw Error('Unavailable')}}}});
 const out=await api.createLocalZipOutput();
 const payload=new Uint8Array(12*1024*1024+17);payload.fill(123);
 await api.addFileToZip(out,'large.flac',new Blob([payload]));
 await api.addFileToZip(out,'empty.txt',new Blob([]));
 const entries=unzipSync(new Uint8Array(await (await out.finalize()).arrayBuffer()));
 assert.deepEqual(entries['large.flac'],payload);
 assert.equal(entries['empty.txt'].length,0);
});
test('disk ZIP applies backpressure and keeps writes bounded',async()=>{
 let pending=0,maxPending=0,maxBytes=0;const chunks=[];
 const writable={write:async b=>{pending++;maxPending=Math.max(maxPending,pending);maxBytes=Math.max(maxBytes,b.byteLength);await new Promise(r=>setTimeout(r,1));chunks.push(new Uint8Array(b));pending--;},close:async()=>{},abort:async()=>{}};
 const root={async *values(){},getFileHandle:async()=>({createWritable:async()=>writable,getFile:async()=>new Blob(chunks)}),removeEntry:async()=>{}};
 const api=load('lib/local-zip.ts',{navigator:{storage:{getDirectory:async()=>root}}});
 const out=await api.createLocalZipOutput();
 const payload=new Uint8Array(12*1024*1024+17);payload.fill(47);
 await api.addFileToZip(out,'large.flac',new Blob([payload]));
 assert.deepEqual(unzipSync(new Uint8Array(await (await out.finalize()).arrayBuffer()))['large.flac'],payload);
 assert.equal(maxPending,1);assert.ok(maxBytes<=4*1024*1024);
});
test('disk full rejects instead of producing a successful ZIP',async()=>{
 const root={async *values(){},getFileHandle:async()=>({createWritable:async()=>({write:async()=>{throw Error('QuotaExceededError')},abort:async()=>{}})}),removeEntry:async()=>{}};
 const api=load('lib/local-zip.ts',{navigator:{storage:{getDirectory:async()=>root}}});
 const out=await api.createLocalZipOutput();
 await assert.rejects(api.addFileToZip(out,'track',new Blob(['abc'])),/QuotaExceeded/);
 await out.cleanup();
});
test('restored hash passes native FLAC integrity verification after remux',async()=>{
 const {execFileSync}=require('node:child_process');const os=require('node:os');const path=require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'arcod-md5-'));
 try {
  const input=path.join(dir,'in.flac'),output=path.join(dir,'out.flac'),fixed=path.join(dir,'fixed.flac');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=997:sample_rate=192000:duration=1','-ac','2','-sample_fmt','s32','-c:a','flac',input]);
  execFileSync('ffmpeg',['-v','error','-i',input,'-c:a','copy','-metadata','title=Remux test',output]);
  const src=fs.readFileSync(input);const result=await restoreFlacMd5(new Blob([fs.readFileSync(output)]),src.buffer.slice(src.byteOffset,src.byteOffset+src.byteLength));
  assert.ok(result);
  fs.writeFileSync(fixed,Buffer.from(await result.arrayBuffer()));
  execFileSync('flac',['--test','--silent',fixed]);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('MD5 worker errors and empty completion reject instead of hanging',async()=>{
 const source=fs.readFileSync('lib/ffmpeg-functions.tsx','utf8');
 const snippet=source.slice(source.indexOf('let md5EncoderResourceLimited'),source.indexOf('export function isSharedArrayBufferAvailable'));
 for(const message of [{reply:'err',values:['invalid audio frame']},{reply:'done',values:{}}]){
  let terminated=false;
  class Worker {
   postMessage(_data,transfer){assert.equal(transfer.length,1);queueMicrotask(()=>this.onmessage({data:message}));}
   terminate(){terminated=true;}
  }
  const exports={};
  vm.runInNewContext(ts.transpileModule(snippet,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,Blob,ArrayBuffer,Uint8Array,Worker,setTimeout,clearTimeout,restoreFlacMd5});
  await assert.rejects(exports.fixMD5Hash(new Uint8Array([...header().slice(0,26), ...new Uint8Array(16)])),/MD5/);
  assert.ok(terminated);
 }
});
