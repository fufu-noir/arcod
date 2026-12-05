const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const {unzipSync,strFromU8} = require('fflate');
function setup(tracks, lyrics) {
    const saves=[];
    let active=0,maxActive=0;
    const exports={};
    const dependencies={
        'file-saver':{default:(blob,name)=>saves.push({blob,name})},
        fflate:require('fflate'),
        './lyrics-fetcher':{fetchLyrics: async track=>{
            active++;maxActive=Math.max(maxActive,active);
            await new Promise(resolve=>setTimeout(resolve,1));
            active--;return lyrics[track.id] ?? null;
        }},
        './utils':{cleanFileName:name=>name.replace(/[\\/:]/g,'_')},
        './qobuz-dl':{formatTitle:item=>item.title,getFullAlbumInfo:async()=>({tracks:{items:tracks}})}
    };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('lib/lyrics-download.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{
        exports,Blob,require:name=>{if (!(name in dependencies)) throw Error(`Unexpected dependency ${name}`); return dependencies[name];}
    });
    return {download:exports.downloadLyricsOnly,saves,maxActive:()=>maxActive};
}
test('single track exports original synced LRC or plain text',async()=>{
    for (const [text,extension] of [['[00:01.00] Hello','lrc'],['Hello','txt']]) {
        const h=setup([],{1:text});
        await h.download({id:1,title:'Song',album:{}},null);
        assert.equal(h.saves[0].name,`Song.${extension}`);
        assert.equal(await h.saves[0].blob.text(),text);
    }
});
test('album exports only available lyrics with unique filenames and at most four requests',async()=>{
    const h=setup([1,2,3,4].map(id=>({id,title:'Same title'})),{1:'[00:01.00] One',2:'Two',4:'Four'});
    const result=await h.download({title:'Album'},null);
    assert.equal(result.saved,3);assert.equal(result.missing,1);
    assert.equal(h.maxActive(),4);
    assert.equal(h.saves[0].name,'Album - Lyrics.zip');
    const files=unzipSync(new Uint8Array(await h.saves[0].blob.arrayBuffer()));
    assert.deepEqual(Object.keys(files),['01 - Same title.lrc','02 - Same title.txt','04 - Same title.txt']);
    assert.equal(strFromU8(files['02 - Same title.txt']),'Two');
});
test('missing lyrics never saves an empty file or archive',async()=>{
    const h=setup([{id:1,title:'Instrumental'}],{});
    const result=await h.download({title:'Album'},null);
    assert.equal(result.saved,0);assert.equal(h.saves.length,0);
});
