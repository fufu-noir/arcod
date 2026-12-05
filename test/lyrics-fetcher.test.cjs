const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(post) {
    const exports = {};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('lib/lyrics-fetcher.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{
        exports,process:{env:{}},console:{log:()=>{}},
        require:name=>name==='axios'?{default:{post,isAxiosError:()=>false}}:name==='./auth-token'?{getFreshAuthToken:async()=>'fixture'}:{},
    });
    return exports.fetchLyrics;
}
const track={title:'Song',performer:{name:'Artist'},album:{title:'Album'},duration:123};
test('simultaneous requests share one fetch; later requests use cached lyrics',async()=>{
    let calls=0,finish;
    const fetchLyrics=load(()=>{calls++;return new Promise(resolve=>{finish=resolve;});});
    const first=fetchLyrics(track),second=fetchLyrics(track);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);
    finish({data:{lyrics:'[00:01] Hello',synced:true}});
    assert.deepEqual(await Promise.all([first,second]),['[00:01] Hello','[00:01] Hello']);
    assert.equal(await fetchLyrics(track),'[00:01] Hello');assert.equal(calls,1);
});
test('temporary errors do not poison the cache or retain pending requests',async()=>{
    let calls=0;
    const fetchLyrics=load(async()=>{if(++calls===1)throw Error('Temporary timeout');return {data:{lyrics:'Recovered'}};});
    assert.equal(await fetchLyrics(track),null);
    assert.equal(await fetchLyrics(track),'Recovered');assert.equal(calls,2);
});
