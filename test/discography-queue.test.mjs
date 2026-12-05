import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function load(file, stubs = {}, globals = {}) {
    const module = { exports: {} };
    const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    vm.runInNewContext(code, { module, exports: module.exports, require: key => stubs[key] || require(key), AbortController, DOMException, setTimeout, clearTimeout, console, ...globals });
    return module.exports;
}
function queue() {
    let id = 0, state = { openPreference: true, queue: [] };
    const events = [];
    const jobs = load('../lib/status-bar/jobs.tsx', { uuid: { v4: () => String(++id) } }, { window: { dispatchEvent: event => events.push(event.type) }, CustomEvent: class { constructor(type) { this.type = type; } } });
    return { ...jobs, events, get state() { return state; }, set: update => { state = typeof update === 'function' ? update(state) : update; } };
}
function collector(get, jobs) {
    return load('../lib/discography-queue.ts', {
        axios: { get },
        './qobuz-dl': { getCatalogRequestHeaders: async () => ({}), parseArtistAlbumData: item => item },
        './discography-filter': { matchesDiscographyContent: (item, filter) => filter === 'all' || item.parental_warning === (filter === 'explicit') },
        './status-bar/jobs': jobs
    }).prepareDiscography;
}
const artist = { artist: { id: 'artist' } };
test('all categories paginate independently and filter/deduplicate before any enqueue', async () => {
    const jobs = queue(), calls = [], added = [];
    const prepare = collector(async (_url, { params }) => {
        calls.push([params.release_type, params.offset]);
        assert.equal(added.length, 0);
        if (params.release_type === 'album') return { data: { data: params.offset === 0 ? { items: [{ id: 'a', parental_warning: true }, { id: 'b', parental_warning: false }], has_more: true } : { items: [{ id: 'a', parental_warning: true }, { id: 'c', parental_warning: true }], has_more: false } } };
        return { data: { data: { items: [{ id: 'c', parental_warning: true }, { id: params.release_type, parental_warning: true }], has_more: false } } };
    }, jobs);
    assert.equal(await prepare(artist, 'all', 'FR', 'explicit', async album => { added.push(album.id); return true; }), 5);
    assert.deepEqual(added, ['a', 'c', 'epSingle', 'live', 'compilation']);
    assert.deepEqual(calls.slice(0, 3), [['album', 0], ['album', 2], ['epSingle', 0]]);
});
test('a failed or repeating page never queues a partial discography', async () => {
    for (const repeat of [false, true]) {
        const jobs = queue(); let requests = 0;
        const prepare = collector(async () => {
            requests++;
            if (requests > 1 && !repeat) throw new Error('503');
            return { data: { data: { items: [{ id: 'a' }], has_more: true } } };
        }, jobs);
        await assert.rejects(prepare(artist, 'album', undefined, 'all', async () => assert.fail('partial enqueue')));
        assert.equal(requests, 2);
    }
});
test('clearing the queue aborts an in-flight discography preparation', async () => {
    const jobs = queue(); let requested;
    const started = new Promise(resolve => { requested = resolve; });
    const prepare = collector((_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }); requested();
    }), jobs);
    const pending = prepare(artist, 'album', undefined, 'all', async () => assert.fail('late enqueue'));
    await started; jobs.clearQueue(jobs.set);
    await assert.rejects(pending, { name: 'AbortError' });
});
test('queue deduplicates active jobs, removes pending rows, then advances after cancellation', async () => {
    const jobs = queue(), ran = []; let rejectCurrent;
    assert.equal(await jobs.createJob(jobs.set, 'first', null, () => new Promise((_resolve, reject) => { rejectCurrent = reject; }), 'one'), true);
    assert.equal(await jobs.createJob(jobs.set, 'duplicate', null, async () => assert.fail(), 'one'), false);
    await jobs.createJob(jobs.set, 'remove', null, async () => ran.push('remove'), 'two');
    await jobs.createJob(jobs.set, 'keep', null, async () => ran.push('keep'), 'three');
    jobs.state.queue[0].remove();
    rejectCurrent(new DOMException('cancelled', 'AbortError')); await tick();
    assert.deepEqual(ran, ['keep']);
    assert.deepEqual(jobs.events, ['job-cancelled', 'job-completed']);
    assert.equal(jobs.isQueueProcessing(), false);
});

test('cloud releases share the visible queue and report failure/cancellation instead of success', async () => {
    const jobs = queue(), waits = [], cancelled = [], saved = [], ran = [];
    let id = 0;
    const cloud = load('../lib/cloud-download-job.tsx', {
        './status-bar/jobs': jobs,
        './discography-queue': {}, './discography-filter': {}, './qobuz-dl': {},
        'lucide-react': { DiscAlbumIcon: null },
        './auth-token': { getFreshAuthToken: async () => 'token' },
        './error-codes': { errorCode: () => 'test error' },
        './download-service-v2': {
            extractAlbumInfoForV2: album => ({ albumId: album.id, albumTitle: album.title, artistName: 'Artist' }),
            createDownloadV2: async () => ({ id: String(++id) }),
            waitForDownloadV2: (jobId, _progress, signal) => new Promise((resolve, reject) => {
                waits.push({ jobId, resolve, reject });
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
            cancelDownloadV2: async jobId => cancelled.push(jobId),
            downloadFile: url => saved.push(url)
        }
    }, { setTimeout: () => 0 });
    await cloud.createCloudDownloadJobV2({ id: 'a', title: 'First' }, jobs.set, {}, () => {});
    await cloud.createCloudDownloadJobV2({ id: 'b', title: 'Second' }, jobs.set, {}, () => {});
    await jobs.createJob(jobs.set, 'Local', null, async () => ran.push('local'));
    await tick();
    assert.equal(waits.length, 1); assert.equal(jobs.state.queue.length, 2);
    waits[0].reject(new Error('upstream failed')); await tick();
    assert.equal(waits.length, 2); assert.equal(jobs.state.queue.length, 1);
    await jobs.state.onCancel(); await tick();
    assert.deepEqual(cancelled, ['2']);
    assert.deepEqual(saved, []); assert.deepEqual(ran, ['local']);
    assert.deepEqual(jobs.events, ['job-failed', 'job-cancelled', 'job-completed']);
});
