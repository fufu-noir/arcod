const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');
const {execFileSync}=require('node:child_process');
const os=require('node:os');
const path=require('node:path');
function load(file,overrides={}) {
 const exports={};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
 {exports,require,Blob,Uint8Array,ArrayBuffer,DataView,TextEncoder,URL,btoa,AbortController,setTimeout,clearTimeout,...overrides});
 return exports;
}
const cover=load('lib/local-cover.ts');
test('cover candidates retain advertised sizes and tolerate invalid or missing images',()=>{
 assert.deepEqual(Array.from(cover.coverCandidates({album:{image:{large:'https://static.qobuz.com/images/a_600.jpg',small:'https://static.qobuz.com/images/a_300.jpg'}}})),['https://static.qobuz.com/images/a_org.jpg','https://static.qobuz.com/images/a_600.jpg','https://static.qobuz.com/images/a_300.jpg']);
 assert.equal(cover.coverCandidates({image:{large:'https://',small:'javascript:alert(1)'}}).length,0);
 assert.equal(cover.coverCandidates({}).length,0);
});
test('failed original cover falls back and converts advertised image to JPEG',async()=>{
 const calls=[];
 const api=load('lib/local-cover.ts',{
  fetch:async url=>{calls.push(url);return {ok:!url.includes('_org'),arrayBuffer:async()=>new ArrayBuffer(2)};},
  Image:class {naturalWidth=600;naturalHeight=600;set src(value){if(value)queueMicrotask(()=>this.onload());}},
  document:{createElement:()=>({getContext:()=>({fillRect(){},drawImage(){}}),toBlob:cb=>cb(new Blob(['jpeg']))})}
 });
 assert.equal(Buffer.from(await api.fetchLocalCover({image:{large:'https://static.qobuz.com/a_600.jpg'}},1200,.8)).toString(),'jpeg');
 assert.equal(calls.length,2);
});
test('cancellation is propagated even when album has no image',async()=>{
 const controller=new AbortController();controller.abort(new Error('Cancelled'));
 await assert.rejects(cover.fetchLocalCover({},1200,.8,controller.signal),/Cancelled/);
});
const metadata=load('lib/ffmpeg-functions.tsx',{require:name=>{
 if(name==='./local-cover')return cover;
 if(name==='./flac-md5')return {};
 if(name==='./qobuz-dl')return {getAlbum:t=>t.album,formatArtists:t=>t.performer.name,formatTitle:t=>t.title};
 return require(name);
}});
for(const codec of ['ALAC','AAC','FLAC','MP3','OPUS']) test(`${codec} embeds a readable front cover through actual local metadata function`,async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'arcod-cover-'));
 const run=args=>execFileSync('ffmpeg',['-v','error','-y',...args.filter(Boolean)],{cwd:dir});
 try {
  run(['-f','lavfi','-i','sine=duration=0.2','-c:a','flac','source.flac']);
  run(['-f','lavfi','-i','color=c=red:s=32x32','-frames:v','1','cover.jpg']);
  const jpeg=fs.readFileSync(path.join(dir,'cover.jpg'));
  const engine={FS:async(action,file,data)=>{const p=path.join(dir,file);if(action==='writeFile')fs.writeFileSync(p,data);if(action==='readFile')return fs.readFileSync(p);if(action==='unlink')fs.unlinkSync(p);},run:async(...args)=>run(args)};
  const result=await metadata.applyMetadata(fs.readFileSync(path.join(dir,'source.flac')),{title:'Cover test',performer:{name:'Artist'},album:{title:'Album',artist:{name:'Artist'}}},engine,{outputQuality:'27',outputCodec:codec,applyMetadata:true,bitrate:128},undefined,jpeg.buffer.slice(jpeg.byteOffset,jpeg.byteOffset+jpeg.byteLength));
  const out=path.join(dir,`final.${metadata.codecMap[codec].extension}`);fs.writeFileSync(out,result);
  const {parseFile}=await import('music-metadata');const tags=await parseFile(out);
  assert.equal(tags.common.picture?.length,1);
  assert.equal(tags.common.picture[0].format,'image/jpeg');
  assert.deepEqual(Buffer.from(tags.common.picture[0].data),jpeg);
  if(!['ALAC','AAC'].includes(codec)) assert.equal(tags.common.picture[0].type,'Cover (front)');
  assert.equal(tags.common.album,'Album');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
