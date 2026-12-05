import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function compile(path) {
    return ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
}
const trackerModule = { exports: {} };
vm.runInNewContext(compile('../lib/local-download-tracker.ts'), {
    exports: trackerModule.exports, module: trackerModule, fetch, crypto, AbortController, setTimeout, clearTimeout,
});
const { createLocalDownloadTracker } = trackerModule.exports;
const ATTEMPT = '10000000-0000-4000-8000-000000000001';
const metadata = { albumId: 'album1', albumTitle: 'Album', artistName: 'Artist', artistId: '123', tracksCount: 1, quality: 27, format: 'FLAC' };
const tick = async () => { for (let i = 0; i < 35; i++) await Promise.resolve(); };

function clock() {
    let time = 0, next = 0;
    const timers = new Map();
    return {
        now: () => time,
        setTimeout: (fn, delay) => { const id = ++next; timers.set(id, { at: time + delay, fn }); return id; },
        clearTimeout: id => timers.delete(id),
        async advance(ms) {
            const end = time + ms;
            await tick();
            while (true) {
                const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                time = due[1].at;
                timers.delete(due[0]);
                due[1].fn();
                await tick();
            }
            time = end;
            await tick();
        },
        get size() { return timers.size; },
    };
}
function response(body, { status = 200, state } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return { success: true, id: body.attemptId, status: state || ({ complete: 'completed', fail: 'failed', cancel: 'cancelled' }[body.action] || 'processing'), progress: body.progress || 0, sequence: body.sequence, hasFile: false };
        },
    };
}
function harness(handler) {
    const time = clock();
    const calls = [];
    let active = 0, maxActive = 0;
    const tracker = createLocalDownloadTracker({
        metadata: { ...metadata, source: 'qobuz-local', downloadBooklet: false, fileName: 'ignored.flac', secret: 'never-send' },
        attemptId: ATTEMPT,
        getToken: async () => 'auth-token',
        ...time,
        transport: async (url, init) => {
            const body = JSON.parse(init.body);
            calls.push({ url, init, body });
            maxActive = Math.max(maxActive, ++active);
            try { return handler ? await handler(body, init, calls.length) : response(body); }
            finally { active--; }
        },
    });
    return { tracker, time, calls, get maxActive() { return maxActive; } };
}

test('an admission 429 stops processing instead of failing open', async () => {
    const { tracker, time, calls } = harness(body => ({
        ok: false, status: 429, async json() { return { code: 'USER_RATE_LIMITED' }; },
    }));
    await assert.rejects(tracker.start(), { name: 'AbortError' });
    assert.equal(tracker.signal.aborted, true);
    assert.equal(calls.length, 1);
    tracker.dispose();
    assert.equal(time.size, 0);
});

test('constructing an attempt is inert; start is idempotent and metadata is whitelisted', async () => {
    const { tracker, time, calls } = harness();
    await time.advance(60000);
    assert.equal(calls.length, 0);
    assert.equal(time.size, 0);
    await tracker.start();
    await tracker.start();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v2/downloads/local');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer auth-token');
    assert.deepEqual(calls[0].body, { ...metadata, action: 'start', attemptId: ATTEMPT, sequence: 0 });
    tracker.dispose();
    assert.equal(time.size, 0);
});

test('progress is coalesced at 3 seconds, monotonic and capped at 99; heartbeat runs at 30 seconds', async () => {
    const { tracker, time, calls } = harness();
    await tracker.start();
    tracker.progress(8); tracker.progress(30); tracker.progress(18);
    await time.advance(2999);
    assert.equal(calls.length, 1);
    await time.advance(1);
    assert.equal(calls.at(-1).body.progress, 30);
    tracker.progress(101); tracker.progress(NaN); tracker.progress(1);
    await time.advance(3000);
    assert.equal(calls.at(-1).body.progress, 99);
    await time.advance(24000);
    assert.deepEqual(calls.map(x => x.body.action), ['start', 'progress', 'progress', 'heartbeat']);
    assert.deepEqual(calls.map(x => x.body.sequence), [0, 1, 2, 3]);
    tracker.dispose();
    assert.equal(time.size, 0);
});

test('network retry is bounded and repeats identical payload/sequence; start reconciles the same attempt', async () => {
    let offline = true;
    const { tracker, calls, time } = harness(body => {
        if (offline) throw new Error('offline');
        return response(body);
    });
    await tracker.start();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].body, calls[1].body);
    assert.deepEqual(calls[1].body, calls[2].body);
    assert.equal(tracker.signal.aborted, false);
    offline = false;
    tracker.progress(42);
    await time.advance(3000);
    assert.deepEqual(calls.map(x => x.body.action), ['start', 'start', 'start', 'start', 'progress']);
    assert.deepEqual(calls.map(x => x.body.sequence), [0, 0, 0, 0, 1]);
    await tracker.complete({ fileName: 'saved.flac', fileSize: 1200 });
    tracker.dispose();
    assert.equal(calls.at(-1).body.action, 'complete');
    assert.equal(new Set(calls.map(x => x.body.attemptId)).size, 1);
    assert.equal(time.size, 0);
});

test('updates and terminals serialize behind an in-flight progress request', async () => {
    let release;
    const h = harness(body => body.action === 'progress' ? new Promise(resolve => { release = () => resolve(response(body)); }) : response(body));
    await h.tracker.start();
    h.tracker.progress(30);
    await h.time.advance(3000);
    const completed = h.tracker.complete({ fileName: 'saved.flac', fileSize: 1200 });
    await tick();
    assert.deepEqual(h.calls.map(x => x.body.action), ['start', 'progress']);
    release();
    await completed;
    assert.equal(h.maxActive, 1);
    assert.deepEqual(h.calls.map(x => x.body.action), ['start', 'progress', 'complete']);
    h.tracker.dispose();
    assert.equal(h.time.size, 0);
});

test('three-second request deadline aborts transport with only two retries', async () => {
    const h = harness((body, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
    }));
    const started = h.tracker.start();
    await h.time.advance(9000);
    await started;
    assert.equal(h.calls.length, 3);
    assert.equal(h.maxActive, 1);
    assert.ok(h.calls.every(x => x.init.signal.aborted));
    assert.equal(h.tracker.signal.aborted, false);
    h.tracker.dispose();
    assert.equal(h.time.size, 0);
});

for (const status of [401, 403, 404]) {
    test(`HTTP ${status} stops processing without retry or a completion insert`, async () => {
        const { tracker, calls, time } = harness(body => response(body, { status }));
        await assert.rejects(tracker.start(), /denied|active/);
        assert.equal(tracker.signal.aborted, true);
        assert.throws(() => tracker.throwIfStopped());
        await assert.rejects(tracker.complete({ fileName: 'no.flac' }));
        await tracker.fail();
        assert.equal(calls.length, 1);
        tracker.dispose();
        assert.equal(time.size, 0);
    });
}

for (const state of ['cancelled', 'failed']) {
    test(`server ${state} on heartbeat aborts local processing and clears timers`, async () => {
        const { tracker, calls, time } = harness(body => response(body, body.action === 'heartbeat' ? { state } : {}));
        await tracker.start();
        tracker.progress(10);
        await time.advance(30000);
        assert.equal(tracker.signal.aborted, true);
        assert.throws(() => tracker.throwIfStopped());
        await tracker.cancel();
        await time.advance(60000);
        assert.deepEqual(calls.map(x => x.body.action), ['start', 'progress', 'heartbeat']);
        assert.equal(time.size, 0);
        tracker.dispose();
    });
}

test('cancel aborts immediately, drops queued progress, and sends one terminal action', async () => {
    const { tracker, time, calls } = harness();
    await tracker.start();
    tracker.progress(90);
    const cancelled = tracker.cancel();
    assert.equal(tracker.signal.aborted, true);
    await cancelled;
    await tracker.cancel();
    await tracker.fail();
    await assert.rejects(tracker.complete({ fileName: 'must-not-save.flac' }));
    await time.advance(60000);
    assert.deepEqual(calls.map(x => x.body.action), ['start', 'cancel']);
    tracker.dispose();
    assert.equal(time.size, 0);
});

test('complete and fail are mutually exclusive/idempotent with no legacy completion request', async () => {
    const { tracker, calls, time } = harness();
    await tracker.start();
    await tracker.complete({ fileName: 'saved.flac', fileSize: 1200 });
    await tracker.complete({ fileName: 'saved.flac', fileSize: 1200 });
    await tracker.fail();
    await time.advance(60000);
    assert.deepEqual(calls.map(x => x.body.action), ['start', 'complete']);
    assert.equal(calls.at(-1).body.sequence, 1);
    assert.equal(calls.at(-1).body.fileName, 'saved.flac');
    assert.equal(calls.at(-1).body.fileSize, 1200);
    tracker.dispose();
    assert.equal(time.size, 0);
});

// Execute the source queue callback, not the generic job-completed event (which also
// fires when older download callbacks swallowed errors). No app build or network.
function sourceHarness({ album = false, saveThrows = false, processingThrows = false, cancelOnMetadata = false, adminCancel = false } = {}) {
    const calls = [], events = [], queued = [], legacy = [];
    const time = clock();
    let status = { processing: true, progress: 0 };
    const setStatusBar = update => { status = typeof update === 'function' ? update(status) : update; };
    const settings = {
        outputQuality: '27', outputCodec: 'FLAC', bitrate: 320, applyMetadata: processingThrows || cancelOnMetadata,
        fixMD5: false, embedLyrics: false, attachCover: false, lyricsMode: 'sidecar', trackName: '{name}', zipName: '{album}',
    };
    const albumData = { id: 'album1', title: 'Album', artist: { id: 123, name: 'Artist' }, tracks_count: 1, tracks: { items: [] } };
    const track = { id: 42, title: 'Track', album: albumData, streamable: true, track_number: 1 };
    albumData.tracks.items.push(track);
    const base = { ...metadata, coverUrl: 'https://images.example/cover.jpg?token=do-not-send', releaseDate: 1234 };
    const fakeAxios = {
        async get(url, options) {
            if (url.startsWith('/api/player/stream/')) return { data: { url: 'https://stream.invalid/audio' } };
            options?.onDownloadProgress?.({ loaded: 1200, total: 1200 });
            return { data: new ArrayBuffer(1200) };
        },
    };
    class AxiosError extends Error {}
    class Zip { constructor(callback) { this.callback = callback; } add() {} end() { events.push('zip-end'); this.callback(null, new Uint8Array([1, 2, 3]), true); } }
    class ZipPassThrough { push() {} }
    const stubs = {
        'axios': { default: fakeAxios, AxiosError },
        'file-saver': { default: () => { events.push('save'); if (saveThrows) throw new Error('save refused'); } },
        './discography-filter': {},
        './discography-queue': {},
        './ffmpeg-functions': {
            stopLocalFFmpeg() {},
            waitForLocalWork: work => work,
            codecMap: { FLAC: { extension: 'flac' } }, loadFFmpeg: async () => ({}),
            applyMetadata: async input => {
                if (cancelOnMetadata) status.onCancel();
                if (processingThrows) throw new Error('metadata failed');
                return input;
            },
            fixMD5Hash: async input => input,
        },
        '@/components/artist-dialog': { artistReleaseCategories: [] },
        './local-cover': { fetchLocalCover: async () => false },
        './local-zip': { createLocalZipOutput: async () => ({ zip: null, flush: async () => {}, finalize: async () => new Blob([]), cleanup: async () => {} }), addFileToZip: async () => {} },
        './local-mode-policy': { resolveDownloadMode: async mode => mode },
        './utils': { cleanFileName: x => x, formatBytes: String, formatCustomTitle: () => 'output', resizeImage: async () => null },
        './status-bar/jobs': { downloadJobKey: () => 'test', downloadQueueDetails: () => ({}), createJob: async (_setter, _title, _icon, ready) => { queued.push(ready); } },
        'lucide-react': { Disc3Icon: () => null, DiscAlbumIcon: () => null },
        './qobuz-dl': { formatTitle: x => x.title, getFullAlbumInfo: async () => albumData, getFullResImageUrl: () => '' },
        './lyrics-fetcher': { fetchLyrics: async () => null },
        '@/components/ui/toast': { ToastAction: () => null },
        'fflate': { Zip, ZipPassThrough },
        './download-service-v2': { createLocalLibraryEntry: async body => legacy.push(body), extractTrackInfoForV2: () => ({ ...base, trackId: '42' }), extractAlbumInfoForV2: () => base },
        './auth-token': { getFreshAuthToken: async () => 'token' },
        './error-codes': { errorCode: () => 'safe error' },
        './local-download-tracker': {
            createLocalDownloadTracker: options => createLocalDownloadTracker({
                ...options, ...time,
                transport: async (_url, init) => {
                    const body = JSON.parse(init.body);
                    calls.push(body); events.push(body.action);
                    return response(body, adminCancel ? { state: 'cancelled' } : {});
                },
            }),
        },
    };
    const mod = { exports: {} };
    vm.runInNewContext(compile('../lib/download-job.tsx'), {
        exports: mod.exports, module: mod,
        require: key => stubs[key] || require(key),
        Blob, ArrayBuffer, Uint8Array, AbortController, DOMException, crypto, URL,
        setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
        navigator: { storage: {}, clipboard: { writeText() {} } }, console, process: { env: {} },
    });
    return {
        calls, events, queued, legacy, time,
        enqueue: () => mod.exports.createDownloadJob(album ? albumData : track, setStatusBar, {}, settings, () => {}, albumData),
    };
}

for (const album of [false, true]) {
    const label = album ? 'album ZIP' : 'track';
    test(`${label} source starts only when dequeued and completes after saveAs, without a legacy insert`, async () => {
        const h = sourceHarness({ album });
        await h.enqueue();
        assert.equal(h.calls.length, 0);
        assert.equal(h.queued.length, 1);
        await h.queued[0]();
        assert.deepEqual(h.calls.map(x => x.action), ['start', 'complete']);
        assert.ok(h.events.indexOf('save') < h.events.indexOf('complete'));
        assert.equal(h.calls[0].lyricsMode, 'sidecar');
        assert.equal(h.calls[0].coverUrl, 'https://images.example/cover.jpg');
        assert.equal(h.calls[0].releaseDate, '1234');
        assert.equal(h.legacy.length, 0);
        await h.time.advance(60000);
        assert.equal(h.time.size, 0);
    });
    test(`${label} save rejection reports fail, never complete`, async () => {
        const h = sourceHarness({ album, saveThrows: true });
        await h.enqueue(); await assert.rejects(h.queued[0]());
        assert.deepEqual(h.calls.map(x => x.action), ['start', 'fail']);
        assert.equal(h.legacy.length, 0);
        assert.equal(h.time.size, 0);
    });
    test(`${label} processing failure reports fail and rejects the queued job`, async () => {
        const h = sourceHarness({ album, processingThrows: true });
        await h.enqueue(); await assert.rejects(h.queued[0]());
        assert.deepEqual(h.calls.map(x => x.action), ['start', 'fail']);
        assert.equal(h.events.includes('save'), false);
        assert.equal(h.time.size, 0);
    });
    test(`${label} cancel during processing prevents finalization/save`, async () => {
        const h = sourceHarness({ album, cancelOnMetadata: true });
        await h.enqueue(); await assert.rejects(h.queued[0]());
        assert.deepEqual(h.calls.map(x => x.action), ['start', 'cancel']);
        assert.equal(h.events.includes('save'), false);
        assert.equal(h.events.includes('zip-end'), false);
        assert.equal(h.time.size, 0);
    });
    test(`${label} admin cancellation prevents audio processing and save`, async () => {
        const h = sourceHarness({ album, adminCancel: true });
        await h.enqueue(); await assert.rejects(h.queued[0]());
        assert.deepEqual(h.calls.map(x => x.action), ['start']);
        assert.equal(h.events.includes('save'), false);
        assert.equal(h.time.size, 0);
    });
}


test('HTTP LAN without randomUUID still generates unique valid attempt IDs', () => {
    const local = { exports: {} };
    vm.runInNewContext(compile('../lib/local-download-tracker.ts'), {
        exports: local.exports, module: local, fetch, AbortController, setTimeout, clearTimeout,
        crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    });
    const ids = new Set(Array.from({ length: 100 }, () => local.exports.createLocalDownloadId()));
    assert.equal(ids.size, 100);
    for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const tracker = local.exports.createLocalDownloadTracker({ metadata, getToken: async () => undefined });
    tracker.dispose();
});
