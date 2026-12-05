import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import ts from 'typescript';
const require = createRequire(import.meta.url);
function load(file, stubs = {}) {
    const module = { exports: {} };
    const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    const fallback = key => {
        // home-worker sources import ./network.js; the test only needs transport wiring.
        if (key === './network.js' || key === './network') return { getTunnelAgent: () => undefined, userAgent: () => 'test-agent' };
        return require(key);
    };
    vm.runInNewContext(code, { module, exports: module.exports, require: key => stubs[key] || fallback(key), AbortController, DOMException, setTimeout, clearTimeout, console });
    return module.exports;
}
for (const file of ['../server/src/services/job-cancellation.ts', '../home-worker/src/job-cancellation.ts']) {
    test(`${file}: cancellation kills conversion, aborts transport, and isolates the next job`, async () => {
        const { withJobCancellation, cancelActiveJob, jobSignal, jobAxios } = load(file);
        const server = http.createServer((_req, res) => { res.writeHead(200); res.write('audio'); });
        server.listen(0, '127.0.0.1'); await once(server, 'listening');
        try {
            await withJobCancellation('one', async () => {
                const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: jobSignal(), killSignal: 'SIGKILL' });
                child.on('error', () => {});
                const stopped = new Promise(resolve => child.on('close', (_code, signal) => resolve(signal)));
                const response = await jobAxios.get(`http://127.0.0.1:${server.address().port}`, { responseType: 'stream' });
                const interrupted = new Promise(resolve => response.data.once('error', resolve));
                cancelActiveJob('one');
                assert.equal(jobSignal().aborted, true);
                assert.equal(await stopped, 'SIGKILL');
                assert.equal((await interrupted).code, 'ERR_CANCELED');
                await assert.rejects(jobAxios.get('http://127.0.0.1:1'), { name: 'AbortError' });
            });
            await withJobCancellation('two', async () => {
                cancelActiveJob('one');
                assert.equal(jobSignal().aborted, false);
            });
        } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    });
}
test('cloud polling cancels a pending HTTP request without retrying', async () => {
    let calls = 0;
    const axios = { get: (_url, { signal }) => new Promise((_resolve, reject) => {
        calls++;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) };
    const { waitForDownloadV2, abortableDelay } = load('../lib/download-service-v2.ts', { axios });
    const controller = new AbortController();
    const pending = waitForDownloadV2('one', () => assert.fail('stale progress'), controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(calls, 1);
    await assert.rejects(abortableDelay(10000, controller.signal), { name: 'AbortError' });
});

test('clearing pending jobs does not discard a newly queued job when the current one finishes', async () => {
    let finish;
    const events = [];
    const module = { exports: {} };
    const code = ts.transpileModule(readFileSync(new URL('../lib/status-bar/jobs.tsx', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    let nextId = 0;
    vm.runInNewContext(code, { module, exports: module.exports, require: key => key === 'uuid' ? { v4: () => String(++nextId) } : require(key), window: { dispatchEvent: event => events.push(event.type) }, CustomEvent: class { constructor(type) { this.type = type; } }, DOMException, console });
    const { createJob, clearQueue, isQueueProcessing } = module.exports;
    let state = { queue: [] };
    const setter = update => { state = update(state); };
    const ran = [];
    await createJob(setter, 'current', null, () => new Promise(resolve => { finish = resolve; }));
    await createJob(setter, 'remove', null, async () => ran.push('remove'));
    clearQueue(setter);
    await createJob(setter, 'keep', null, async () => ran.push('keep'));
    finish();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(ran, ['keep']);
    assert.equal(isQueueProcessing(), false);
    assert.deepEqual(events, ['job-completed', 'job-completed']);
});

test('local conversion wait aborts immediately and replaces the stopped FFmpeg instance', async () => {
    const module = { exports: {} };
    let exits = 0, engines = 0;
    const code = ts.transpileModule(readFileSync(new URL('../lib/ffmpeg-functions.tsx', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInNewContext(code, {
        module, exports: module.exports, require: key => key === 'axios' ? {} : {},
        AbortController, DOMException, setTimeout, clearTimeout,
        FFmpegWASM: {
            FFmpeg: class {
                constructor() { this.id = ++engines; this.loaded = true; }
                terminate() { exits++; }
            }
        }
    });
    const { createFFmpeg, stopLocalFFmpeg, loadFFmpeg, waitForLocalWork } = module.exports;
    const first = createFFmpeg();
    const controller = new AbortController();
    const conversion = waitForLocalWork(new Promise(() => {}), controller.signal);
    controller.abort(); stopLocalFFmpeg();
    await assert.rejects(conversion, { name: 'AbortError' });
    assert.equal(exits, 1);
    const next = await loadFFmpeg(first, new AbortController().signal);
    assert.notEqual(next, first);
    assert.equal(engines, 2);
});
