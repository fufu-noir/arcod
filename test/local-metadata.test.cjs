// Exercise the real argument builder against native FFmpeg with synthetic audio.
// Browser WASM performance is not measured by this test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const exportsObject = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../lib/ffmpeg-functions.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
}).outputText, {
    exports: exportsObject, TextEncoder, Uint8Array, ArrayBuffer,
    require(name) {
        if (name === './qobuz-dl') return { getAlbum: t => t.album, formatTitle: t => t.title, formatArtists: () => 'Test artist' };
        if (name === './local-cover') return { fetchLocalCover: async () => false, opusCoverComment: () => 'cover' };
        if (name === './flac-md5') return { restoreFlacMd5: async () => null };
        if (name === 'axios' || name === './utils') return {};
        throw new Error(`Unexpected dependency: ${name}`);
    }
});
for (const [codec, extension, encoder] of [['FLAC','flac','flac'], ['MP3','mp3','libmp3lame'], ['AAC','m4a','aac'], ['ALAC','m4a','alac'], ['OPUS','opus','libopus']]) {
    for (const withCover of [false, true]) test(`${codec}: tags${withCover ? ' and cover' : ''}, single metadata mux, tags and cleanup`, async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-metadata-'));
        const run = args => execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-y', ...args], {cwd:dir});
        try {
            run(['-f','lavfi','-i','sine=frequency=440:duration=0.2','-c:a',encoder,`source.${extension}`]);
            run(['-f','lavfi','-i','color=blue:size=32x32','-frames:v','1','cover.jpg']);
            const bytes = fs.readFileSync(path.join(dir, `source.${extension}`));
            let calls = 0;
            const engine = {
                FS: async (action, name, data) => {
                    const file = path.join(dir, name);
                    if (action === 'writeFile') return fs.writeFileSync(file, data);
                    if (action === 'readFile') return new Uint8Array(fs.readFileSync(file));
                    if (action === 'unlink') return fs.unlinkSync(file);
                },
                run: async (...args) => { calls++; run(args.filter(Boolean)); }
            };
            // Non-FLAC/MP3 inputs exercise conversion as well as the final mux.
            const input = ['FLAC','MP3'].includes(codec) ? bytes : (() => {
                run(['-f','lavfi','-i','sine=frequency=440:duration=0.2','-c:a','flac','source.flac']);
                return fs.readFileSync(path.join(dir,'source.flac'));
            })();
            const output = await exportsObject.applyMetadata(input, {
                title:'Test title', performer:{name:'Test artist'}, track_number:1,
                album:{ title:'Test album', artist:{name:'Test artist'}, artists:[{name:'Test artist'}] }
            }, engine, {outputCodec:codec, outputQuality:codec === 'MP3' ? '5' : '27', bitrate:codec === 'MP3' ? 320 : undefined, applyMetadata:true},
            undefined, withCover ? fs.readFileSync(path.join(dir,'cover.jpg')) : false, undefined, 'Test lyrics', {totalTracks:2,totalDiscs:1});
            assert.equal(calls, ['FLAC','MP3'].includes(codec) ? 1 : 2);
            fs.writeFileSync(path.join(dir,`result.${extension}`),output);
            const probe = JSON.parse(execFileSync('ffprobe',['-v','error','-show_format','-show_streams','-of','json',`result.${extension}`],{cwd:dir,encoding:'utf8'}));
            const tags = Object.assign({}, probe.format.tags, ...probe.streams.map(s=>s.tags));
            const normalized = Object.fromEntries(Object.entries(tags).map(([k,v])=>[k.toLowerCase(),v]));
            assert.equal(normalized.title,'Test title');
            assert.equal(normalized.lyrics,'Test lyrics');
            assert.equal(probe.streams.some(s=>s.disposition?.attached_pic === 1), withCover && codec !== 'OPUS');
            if (['FLAC','MP3'].includes(codec)) {
                const hash = file => run(['-i',file,'-map','0:a','-c:a','copy','-f','hash','-']).toString();
                assert.equal(hash(`result.${extension}`),hash(`source.${extension}`));
            }
            for (const name of [`input.${extension}`, 'metadata.txt', 'albumArt.jpg', `output.${extension}`]) assert.equal(fs.existsSync(path.join(dir,name)), false);
        } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    });
}
