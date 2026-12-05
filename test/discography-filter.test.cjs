const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, imports={}, globals={}) {
    const exports = {};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText, {
        exports, require: name => imports[name] || {}, ...globals,
    });
    return exports;
}
const filter = load('lib/discography-filter.ts');
test('same-title explicit and clean editions use flags, unknown stays in All', () => {
    const releases = [{id:1,title:'Album',parental_warning:true},{id:2,title:'Album',parental_warning:false},{id:3,title:'Album (Explicit)'}];
    for (const [mode,expected] of [['all',[1,2,3]],['explicit',[1]],['clean',[2]]]) {
        assert.deepEqual(releases.filter(r=>filter.matchesDiscographyContent(r,mode)).map(r=>r.id),expected);
    }
});
test('unified dispatcher forwards selection to local and cloud; default remains All', async () => {
    const calls = [];
    // The content filter is the argument just before the optional AbortSignal.
    const unified = load('lib/unified-download-job.tsx', {
        './download-job':{downloadArtistDiscography: (...args)=>calls.push(['local',args.at(-2)])},
        './cloud-download-job':{downloadArtistDiscographyCloud: (...args)=>calls.push(['cloud',args.at(-2)])},
        './local-mode-policy':{resolveDownloadMode: async mode=>mode},
    }, {process:{env:{}}});
    for (const mode of ['local','cloud']) {
        for (const selection of ['explicit','clean',undefined]) {
            await unified.downloadArtistDiscographyUnified({},()=>{},()=>{},'all',()=>{},{},()=>{},null,mode,'US',selection);
        }
    }
    assert.deepEqual(calls,[['local','explicit'],['local','clean'],['local','all'],['cloud','explicit'],['cloud','clean'],['cloud','all']]);
});
test('a Local-only policy sends a Cloud discography request to Local mode', async () => {
    const calls = [];
    const unified = load('lib/unified-download-job.tsx', {
        './download-job':{downloadArtistDiscography: ()=>calls.push('local')},
        './cloud-download-job':{downloadArtistDiscographyCloud: ()=>calls.push('cloud')},
        './local-mode-policy':{resolveDownloadMode: async ()=>'local'},
    }, {process:{env:{}}});
    await unified.downloadArtistDiscographyUnified({},()=>{},()=>{},'all',()=>{},{},()=>{},null,'cloud','US','all');
    assert.deepEqual(calls,['local']);
});
