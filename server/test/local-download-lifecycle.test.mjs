import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, beforeEach, mock, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// This suite never builds into dist or opens the application database.
const server = fileURLToPath(new URL('..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-local-lifecycle-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.SUPABASE_URL = 'https://auth.arcod.test';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.CLOUD_DOWNLOADS_DISABLED = 'true';
fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
fs.symlinkSync(path.join(server, 'node_modules'), path.join(temp, 'node_modules'), 'dir');
execFileSync(process.execPath, [path.join(server, 'node_modules/typescript/bin/tsc'),
    '-p', path.join(server, 'tsconfig.json'), '--outDir', path.join(temp, 'dist'),
    '--declaration', 'false', '--declarationMap', 'false', '--sourceMap', 'false'], { stdio: 'inherit' });

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = await exportJWK(publicKey);
Object.assign(jwk, { alg: 'RS256', kid: 'local-test', use: 'sig' });
const unexpectedRequests = [];
function denyNetwork(input) {
    unexpectedRequests.push(String(input));
    throw new Error('Unexpected network request in offline local lifecycle tests');
}
mock.method(http, 'request', denyNetwork);
mock.method(https, 'request', denyNetwork);
mock.method(globalThis, 'fetch', async (input) => {
    if (String(input) === `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (String(input) === `${process.env.SUPABASE_URL}/auth/v1/user`) return Response.json({ id: 'unverified', email: 'unverified@example.test' });
    return denyNetwork(input);
});
const load = (file) => import(pathToFileURL(path.join(temp, 'dist', file)).href);
const [{ default: Fastify }, { downloadRoutes }, dbModule, { config }] = await Promise.all([
    import('fastify'), load('routes/downloads.js'), load('db/client.js'), load('config.js'),
]);
const db = dbModule.default;
const app = Fastify();
const workerHooks = [];
app.addHook('onResponse', async (req) => { if (req.createdDownloadId) workerHooks.push(req.createdDownloadId); });
await app.register(downloadRoutes);
await app.ready();
async function auth(uid, verified = true) {
    const token = await new SignJWT({ email: `${uid}@example.test`, email_verified: verified })
        .setProtectedHeader({ alg: 'RS256', kid: 'local-test' }).setSubject(uid)
        .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`).setAudience('authenticated')
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    return { authorization: `Bearer ${token}` };
}
let headers;
const metadata = { albumId: 'test-album', trackId: '123456', albumTitle: 'Test album', artistName: 'Test artist', tracksCount: 1, format: 'FLAC', quality: 27 };
const start = (attemptId = randomUUID(), extra = {}) => ({ ...metadata, action: 'start', attemptId, sequence: 0, ...extra });
const event = (attemptId, action, sequence, extra = {}) => ({ action, attemptId, sequence, ...extra });
const post = (payload, override = headers) => app.inject({ method: 'POST', url: '/v2/downloads/local', headers: override, payload });
const rows = () => db.prepare('SELECT * FROM downloads ORDER BY id').all();
const row = (id) => db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
const success = (id, status, progress, sequence) => ({ success: true, id, status, progress, sequence, hasFile: false });

beforeEach(async () => {
    db.exec('DELETE FROM downloads; DELETE FROM blocked_users; DELETE FROM user_rate_limits;');
    headers = await auth(randomUUID());
    workerHooks.length = 0;
});
after(async () => {
    await app.close();
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
    mock.restoreAll();
    assert.deepEqual(unexpectedRequests, [], 'no catalog, R2, scheduler, or external network calls');
});

test('start tracks an active local attempt even while cloud creation is disabled', async () => {
    const request = start();
    const response = await post(request);
    assert.equal(response.statusCode, 201);
    assert.deepEqual(response.json(), success(request.attemptId, 'processing', 0, 0));
    const job = row(request.attemptId);
    assert.equal(job.source, 'qobuz-local');
    assert.equal(job.localSequence, 0);
    for (const field of ['fileName', 'fileSize', 'downloadUrl', 'downloadAccessToken', 'claimedBy', 'claimedAt']) assert.equal(job[field], null, field);
    assert.deepEqual(workerHooks, []);
    const cloud = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload: metadata });
    assert.equal(cloud.json().code, 'CLOUD_DOWNLOADS_DISABLED');
    assert.equal(rows().length, 1);
});

test('progress is monotonic, only complete reaches 100, and completion adds no second row', async () => {
    const request = start(randomUUID(), { sequence: 4 });
    await post(request);
    assert.deepEqual((await post(event(request.attemptId, 'progress', 5, { progress: 76.8 }))).json(), success(request.attemptId, 'downloading', 76, 5));
    assert.equal((await post(event(request.attemptId, 'progress', 6, { progress: 12 }))).json().progress, 76);
    assert.equal((await post(event(request.attemptId, 'progress', 7, { progress: 100 }))).json().progress, 99);
    const done = event(request.attemptId, 'complete', 8, { fileName: 'Track.flac', fileSize: 1024 });
    assert.deepEqual((await post(done)).json(), success(request.attemptId, 'completed', 100, 8));
    const before = rows();
    assert.deepEqual((await post(done)).json(), success(request.attemptId, 'completed', 100, 8));
    assert.deepEqual(rows(), before);
    assert.equal(before.length, 1);
    assert.equal(before[0].fileName, 'Track.flac');
    assert.equal(before[0].fileSize, 1024);
    assert.equal(before[0].downloadUrl, null);
    const library = await app.inject({ method: 'GET', url: '/v2/downloads', headers });
    assert.equal(library.json().downloads[0].hasFile, false);
    const url = await app.inject({ method: 'POST', url: `/v2/downloads/${request.attemptId}/url`, headers });
    assert.equal(url.statusCode, 410);
    assert.deepEqual(workerHooks, []);
});

test('stale sequence and duplicate start leave both state and heartbeat timestamp untouched', async () => {
    const request = start();
    await post(request);
    await post(event(request.attemptId, 'progress', 2, { progress: 45 }));
    db.prepare('UPDATE downloads SET updatedAt = ? WHERE id = ?').run('2025-01-01T00:00:00.000Z', request.attemptId);
    const before = rows();
    const n = changes();
    for (const payload of [request, event(request.attemptId, 'heartbeat', 2), event(request.attemptId, 'complete', 1, { fileName: 'Late.flac', fileSize: 4 })]) {
        assert.deepEqual((await post(payload)).json(), success(request.attemptId, 'downloading', 45, 2));
    }
    assert.deepEqual(rows(), before);
    assert.equal(changes(), n);
    const heartbeat = await post(event(request.attemptId, 'heartbeat', 3));
    assert.deepEqual(heartbeat.json(), success(request.attemptId, 'downloading', 45, 3));
    assert.notEqual(row(request.attemptId).updatedAt, before[0].updatedAt);
});

test('concurrent duplicate start is atomic and does not repeat admission', async () => {
    const request = start();
    const uid = JSON.parse(Buffer.from(headers.authorization.split('.')[1], 'base64url')).sub;
    db.prepare('INSERT INTO user_rate_limits (identifier, maxPerWindow) VALUES (?, 1)').run(`${uid}@example.test`);
    const results = await Promise.all(Array.from({ length: 8 }, () => post(request)));
    assert.equal(results.filter(r => r.statusCode === 201).length, 1);
    assert.equal(results.filter(r => r.statusCode === 200).length, 7);
    for (const result of results) assert.deepEqual(result.json(), success(request.attemptId, 'processing', 0, 0));
    assert.equal(rows().length, 1);
    assert.equal((await post(start())).statusCode, 429);
    assert.equal((await post(event(request.attemptId, 'heartbeat', 1))).statusCode, 200);
    assert.equal((await post(event(request.attemptId, 'complete', 2, { fileName: 'Track.flac', fileSize: 1 }))).statusCode, 200);
});

test('existing automatic admission limits apply to new starts, not retransmissions or updates', async () => {
    const request = start();
    await post(request);
    const previous = config.authUserHourlyLimit;
    config.authUserHourlyLimit = 1;
    try {
        assert.equal((await post(start())).statusCode, 429);
        assert.equal((await post(request)).statusCode, 200);
        assert.equal((await post(event(request.attemptId, 'cancel', 1))).statusCode, 200);
    } finally { config.authUserHourlyLimit = previous; }
});

test('UUID reuse refuses different metadata, owner, cloud rows, and legacy rows without mutation', async () => {
    const request = start();
    await post(request);
    const other = await auth('other');
    const before = rows();
    const n = changes();
    assert.equal((await post({ ...request, albumTitle: 'Different' })).statusCode, 409);
    assert.equal((await post(request, other)).statusCode, 403);
    assert.equal((await post(event(request.attemptId, 'heartbeat', 1), other)).statusCode, 403);
    assert.deepEqual(rows(), before);
    assert.equal(changes(), n);
    for (const [source, sequence] of [['qobuz', 0], ['qobuz-local', null]]) {
        db.prepare('UPDATE downloads SET source = ?, localSequence = ? WHERE id = ?').run(source, sequence, request.attemptId);
        const state = rows();
        assert.equal((await post(request)).statusCode, 409);
        assert.equal((await post(event(request.attemptId, 'progress', 2, { progress: 50 }))).statusCode, 409);
        assert.deepEqual(rows(), state);
    }
});

test('unknown and deleted attempts cannot be upserted by lifecycle updates', async () => {
    const request = start();
    for (const action of ['heartbeat', 'progress', 'complete', 'fail', 'cancel']) {
        const extra = action === 'progress' ? { progress: 5 } : action === 'complete' ? { fileName: 'Track.flac', fileSize: 1 } : {};
        assert.equal((await post(event(request.attemptId, action, 1, extra))).statusCode, 404);
    }
    assert.equal(rows().length, 0);
    await post(request);
    db.prepare('DELETE FROM downloads WHERE id = ?').run(request.attemptId);
    assert.equal((await post(event(request.attemptId, 'heartbeat', 2))).statusCode, 404);
    assert.equal(rows().length, 0);
});

test('fail, cancel, completion and administrator cancellation are terminal and scrubbed', async () => {
    for (const action of ['fail', 'cancel', 'complete', 'admin']) {
        const request = start();
        await post(request);
        if (action === 'admin') dbModule.updateDownload(request.attemptId, { status: 'cancelled', description: 'Cancelled by admin' });
        else await post(event(request.attemptId, action, 1, action === 'complete' ? { fileName: 'Track.flac', fileSize: 1 } : {}));
        const before = row(request.attemptId);
        assert.equal(before.status, action === 'fail' ? 'failed' : action === 'complete' ? 'completed' : 'cancelled');
        if (action === 'fail') {
            assert.equal(before.error, 'LOCAL_DOWNLOAD_FAILED');
            assert.equal(before.description, 'Local download failed');
        }
        for (const payload of [request, event(request.attemptId, 'progress', 9, { progress: 90 }), event(request.attemptId, 'heartbeat', 10), event(request.attemptId, 'complete', 11, { fileName: 'Late.flac', fileSize: 2 })]) {
            assert.equal((await post(payload)).statusCode, 200);
            assert.deepEqual(row(request.attemptId), before);
        }
    }
});

test('authentication, signature, verified email and blocking apply to starts and events', async () => {
    const request = start();
    await post(request);
    const unverified = await auth('unverified', false);
    const unsigned = { authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJhIn0.' };
    for (const payload of [start(), event(request.attemptId, 'heartbeat', 1)]) {
        for (const [authHeaders, code] of [[{}, 401], [unsigned, 401], [unverified, 403]]) assert.equal((await post(payload, authHeaders)).statusCode, code);
    }
    const uid = JSON.parse(Buffer.from(headers.authorization.split('.')[1], 'base64url')).sub;
    dbModule.blockUser(`${uid}@example.test`, 'Test block');
    const before = rows();
    assert.equal((await post(start())).json().code, 'USER_BLOCKED');
    assert.equal((await post(event(request.attemptId, 'heartbeat', 1))).json().code, 'USER_BLOCKED');
    assert.deepEqual(rows(), before);
});

test('strict fields and bounded metadata reject client-controlled server state without changes', async () => {
    const request = start();
    await post(request);
    const before = rows();
    const n = changes();
    for (const field of ['userId', 'userEmail', 'ip', 'status', 'source', 'claimedBy', 'claimedAt', 'downloadUrl', 'downloadAccessToken', 'localSequence', 'createdAt', 'updatedAt', 'error', 'description']) {
        assert.equal((await post(start(randomUUID(), { [field]: 'https://audio.test/secret?token=private' }))).statusCode, 400, field);
        assert.equal((await post(event(request.attemptId, 'heartbeat', 1, { [field]: 'secret' }))).statusCode, 400, field);
    }
    for (const extra of [{ attemptId: 'not-uuid' }, { sequence: -1 }, { sequence: 0.1 }, { sequence: '1' }, { sequence: Number.MAX_SAFE_INTEGER + 1 }, { action: null }, { action: 'retry' }, { albumId: '' }, { albumId: 'x'.repeat(121) }, { trackId: 'not-track' }, { albumTitle: 'x'.repeat(301) }, { tracksCount: 0 }, { tracksCount: 1.5 }, { tracksCount: 10001 }, { format: 'EXE' }, { quality: 999 }, { bitrate: 999 }, { country: 'France' }, { embedLyrics: 'true' }, { coverUrl: 'javascript:alert(1)' }, { coverUrl: 'https://audio.test/file?token=private' }]) {
        assert.equal((await post(start(randomUUID(), extra))).statusCode, 400, JSON.stringify(extra));
    }
    for (const payload of [event(request.attemptId, 'progress', 1, { progress: -1 }), event(request.attemptId, 'progress', 1, { progress: '50' }), event(request.attemptId, 'complete', 1, { fileName: '../unsafe', fileSize: 1 }), event(request.attemptId, 'complete', 1, { fileName: 'ok.flac', fileSize: 20 * 1024 ** 3 + 1 }), event(request.attemptId, 'fail', 1, { errorCode: 'https://audio.test/?token=private' })]) assert.equal((await post(payload)).statusCode, 400);
    assert.deepEqual(rows(), before);
    assert.equal(changes(), n);
});

test('event frequency limits are separate from admission and do not refresh denied heartbeats', async () => {
    const request = start();
    await post(request);
    for (let sequence = 1; sequence <= 60; sequence++) assert.equal((await post(event(request.attemptId, 'heartbeat', sequence))).statusCode, 200);
    const before = rows();
    const response = await post(event(request.attemptId, 'heartbeat', 61));
    assert.equal(response.statusCode, 429);
    assert.equal(response.json().code, 'LOCAL_EVENT_RATE_LIMITED');
    assert.ok(Number(response.headers['retry-after']) > 0);
    assert.deepEqual(rows(), before);
    assert.equal((await post(start())).statusCode, 201);
});

test('start preserves sidecar lyrics, numeric release dates and ordinary cover queries', async () => {
    const request = start(randomUUID(), { lyricsMode: 'sidecar', releaseDate: 1726272000, coverUrl: 'https://static.qobuz.com/images/cover.jpg?width=600&format=webp' });
    const response = await post(request);
    assert.equal(response.statusCode, 201);
    assert.equal(row(request.attemptId).lyricsMode, 'sidecar');
    assert.equal(row(request.attemptId).releaseDate, '1726272000');
    assert.equal(row(request.attemptId).coverUrl, request.coverUrl);
    assert.equal((await post(request)).statusCode, 200);
});

test('legacy actionless completion is unchanged and cannot be lifecycle-mutated', async () => {
    const response = await post({ ...metadata, fileName: 'Legacy.flac', fileSize: 123 });
    assert.equal(response.statusCode, 201);
    const id = response.json().id;
    assert.deepEqual(response.json(), { success: true, id, hasFile: false });
    assert.equal(row(id).status, 'completed');
    assert.equal(row(id).progress, 100);
    assert.equal(row(id).localSequence, null);
    const before = rows();
    assert.equal((await post(event(id, 'heartbeat', 1))).statusCode, 409);
    assert.deepEqual(rows(), before);
    assert.deepEqual(workerHooks, []);
});

test('cancel endpoint enforces ownership, supports guest token, and is idempotent', async () => {
    const request = start();
    await post(request);
    const cancel = override => app.inject({ method: 'POST', url: `/v2/downloads/${request.attemptId}/cancel`, headers: override });
    assert.equal((await cancel(await auth(randomUUID()))).statusCode, 403);
    assert.equal(row(request.attemptId).status, 'processing');
    assert.equal((await cancel(headers)).statusCode, 200);
    assert.equal((await cancel(headers)).statusCode, 200);
    assert.equal(row(request.attemptId).status, 'cancelled');
    db.prepare('UPDATE downloads SET status = ?, userId = ?, downloadAccessToken = ? WHERE id = ?').run('processing', 'guest_test', 'guest-secret', request.attemptId);
    assert.equal((await cancel({})).statusCode, 403);
    assert.equal((await cancel({ 'x-download-token': 'wrong' })).statusCode, 403);
    assert.equal((await cancel({ 'x-download-token': 'guest-secret' })).statusCode, 200);
    assert.equal(row(request.attemptId).status, 'cancelled');
});
