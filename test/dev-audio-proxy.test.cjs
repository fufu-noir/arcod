const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, env, fetch) {
    const exports = {};
    vm.runInNewContext(ts.transpileModule(readFileSync(file,'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText, {
        exports, process:{env}, fetch, URL, URLSearchParams, Headers, Response,
        require: () => ({buildBackendHeaders: () => ({})}),
    });
    return exports.GET;
}
const env = {NODE_ENV:'development',INTERNAL_API_URL:'https://backend.example'};
test('development URL is same-origin; production URL is unchanged', async () => {
    for (const mode of ['development','production']) {
        const handler = load('app/api/player/stream/[trackId]/route.ts', {...env,NODE_ENV:mode}, async () => Response.json({url:'https://api.example/v2/stream/play?t=signed-ticket'}));
        const result = await handler(new Request('http://localhost:3001/api/player/stream/123'), {params:Promise.resolve({trackId:'123'})});
        assert.equal((await result.json()).url,mode==='development'?'/api/player/audio?t=signed-ticket':'https://api.example/v2/stream/play?t=signed-ticket');
    }
});
test('audio streams bytes and Range headers, retains backend ticket rejection', async () => {
    for (const status of [206,401]) {
        let options;
        const handler = load('app/api/player/audio/route.ts',env, async (url,opts) => {
            assert.equal(url.origin,'https://backend.example');
            assert.equal(url.pathname,'/v2/stream/play');
            assert.equal(url.searchParams.get('t'),'signed-ticket');
            options=opts;
            return new Response(new Uint8Array([1,2,3]),{status,headers:{'Content-Range':'bytes 0-2/9','Content-Length':'3'}});
        });
        const request = new Request('http://localhost:3001/api/player/audio?t=signed-ticket',{headers:{Range:'bytes=0-2'}});
        const result = await handler(request);
        assert.equal(options.headers.get('range'),'bytes=0-2');
        assert.equal(options.signal,request.signal);
        assert.equal(options.redirect,'error');
        assert.equal(result.status,status);
        assert.equal(result.headers.get('content-range'),'bytes 0-2/9');
        assert.deepEqual([...new Uint8Array(await result.arrayBuffer())],[1,2,3]);
    }
});
test('production and missing tickets never access upstream', async () => {
    for (const [mode,query,status] of [['production','?t=x',404],['development','',400]]) {
        const handler = load('app/api/player/audio/route.ts',{...env,NODE_ENV:mode},()=>{throw Error('Unexpected upstream');});
        assert.equal((await handler(new Request(`http://localhost/api/player/audio${query}`))).status,status);
    }
});
