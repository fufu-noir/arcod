const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');
function load(worker,extra={}) {
 const source=fs.readFileSync('lib/ffmpeg-functions.tsx','utf8');
 const snippet=source.slice(source.indexOf('let md5EncoderResourceLimited'),source.indexOf('export function isSharedArrayBufferAvailable'));
 const exports={};
 vm.runInNewContext(ts.transpileModule(snippet,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,Blob,ArrayBuffer,Uint8Array,Worker:worker,setTimeout,clearTimeout,restoreFlacMd5:async()=>null,...extra});
 return exports.fixMD5Hash;
}
function flac(){const bytes=new Uint8Array(100);bytes.set([102,76,97,67,0,0,0,34]);bytes.fill(87,42);return bytes;}
test('mobile Invalid array length keeps audio bytes and avoids subsequent failing encoders',async()=>{
 let workers=0,terminated=0,warnings=0;
 class Worker {constructor(){workers++;}postMessage(){queueMicrotask(()=>this.onmessage({data:{reply:'err',values:['RangeError: Invalid array length']}}));}terminate(){terminated++;}}
 const fix=load(Worker);const source=flac();
 for(let i=0;i<2;i++) assert.deepEqual(new Uint8Array(await (await fix(source,undefined,undefined,undefined,()=>warnings++)).arrayBuffer()),source);
 assert.equal(workers,1);assert.equal(terminated,1);assert.equal(warnings,2);
});
test('large low-memory FLAC bypasses allocation before worker creation',async()=>{
 const fix=load(class{constructor(){throw Error('Worker must not start');}},{navigator:{deviceMemory:4}});
 const source=new Blob([flac(),new Uint8Array(65*1024*1024)]);let warning=false;
 assert.equal(await fix(source,undefined,undefined,undefined,()=>warning=true),source);
 assert.ok(warning);
});
test('existing digest does not trigger re-encoding',async()=>{
 const fix=load(class{constructor(){throw Error('Worker must not start');}});const source=flac();source[26]=1;
 assert.deepEqual(new Uint8Array(await (await fix(source)).arrayBuffer()),source);
});
test('user cancellation still rejects, terminates the worker, and shows no warning',async()=>{
 const controller=new AbortController();let terminated=false;
 class Worker{postMessage(){queueMicrotask(()=>controller.abort(new Error('Cancelled')));}terminate(){terminated=true;}}
 await assert.rejects(load(Worker)(flac(),undefined,controller.signal,undefined,()=>{throw Error('No warning expected');}),/Cancelled/);
 assert.ok(terminated);
});
test('invalid FLAC remains an error, never a successful download',async()=>{
 await assert.rejects(load(class{})(new Blob(['invalid'])),/Invalid FLAC/);
});
