import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import Database from 'better-sqlite3';
import cron from 'node-cron';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-local-isolation-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tempDir, 'arcod.db');
process.env.PROCESSING_DIR = path.join(tempDir, 'processing');
process.env.SUPABASE_URL = 'https://auth.arcod.test';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.STREAM_SECRET = 'stream-test-secret-that-is-long-enough-for-aes';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.R2_PUBLIC_URL = 'https://dl.arcod.test';
process.env.WORKER_API_KEY = 'isolation-test-worker-key';
process.env.WORKER_ALLOWED_IPS = '127.0.0.1';
process.env.CLOUD_DOWNLOADS_DISABLED = 'true';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const publicJwk = await exportJWK(publicKey);
Object.assign(publicJwk, { alg: 'RS256', kid: 'local-isolation-test', use: 'sig' });
const unexpectedRequests = [];
function denyNetwork(input) {
    unexpectedRequests.push(String(input));
    throw new Error('Unexpected network request in offline isolation tests');
}
mock.method(http, 'request', denyNetwork);
mock.method(https, 'request', denyNetwork);
mock.method(globalThis, 'fetch', async input => {
    if (String(input) === `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return Response.json({ keys: [publicJwk] });
    }
    return denyNetwork(input);
});

// Capture callbacks without starting real timers. The actual scheduler
// callbacks and SQLite helpers are exercised below, not mocked implementations.
const scheduled = new Map();
mock.method(cron, 'schedule', (expression, callback) => {
    const callbacks = scheduled.get(expression) || [];
    callbacks.push(callback);
    scheduled.set(expression, callbacks);
    return { stop() {} };
});
const intervals = [];
mock.method(globalThis, 'setInterval', (callback, milliseconds) => {
    intervals.push({ callback, milliseconds });
    return { unref() {} };
});

const [{ default: Fastify }, dbModule, { workerRoutes }, { jobRoutes }, scheduler] = await Promise.all([
    import('fastify'),
    import('../dist/db/client.js'),
    import('../dist/routes/workers.js'),
    import('../dist/routes/admin.js'),
    import('../dist/services/scheduler.js'),
]);
const db = dbModule.default;
const app = Fastify();
await app.register(workerRoutes);
await app.register(jobRoutes);
await app.ready();
const workerHeaders = { authorization: `Bearer ${process.env.WORKER_API_KEY}` };
const adminToken = await new SignJWT({
    email: 'admin@example.test', email_verified: true, app_metadata: { role: 'admin' },
})
    .setProtectedHeader({ alg: 'RS256', kid: 'local-isolation-test' })
    .setSubject('admin-user')
    .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
const adminHeaders = { authorization: `Bearer ${adminToken}` };

const minutesAgo = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const sqliteDate = iso => iso.replace('T', ' ').replace(/\.\d{3}Z$/, '');
const raw = id => db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
const locals = () => db.prepare("SELECT * FROM downloads WHERE source = 'qobuz-local' ORDER BY id").all();
const ids = jobs => jobs.map(job => job.id).sort();
function seed(id, overrides = {}) {
    db.prepare(`
        INSERT INTO downloads
            (id, userId, userEmail, albumId, albumTitle, artistName, status, source,
             progress, tracksCount, claimedBy, claimedAt, createdAt, updatedAt)
        VALUES (@id, @userId, 'owner@example.test', @albumId, 'Test album', 'Test artist',
                @status, @source, 25, @tracksCount, @claimedBy, @claimedAt, @createdAt, @updatedAt)
    `).run({
        id, userId: 'owner-user', albumId: 'test-album', status: 'processing',
        source: 'qobuz-local', tracksCount: 1, claimedBy: null, claimedAt: null,
        createdAt: minutesAgo(5), updatedAt: minutesAgo(1), ...overrides,
    });
}

beforeEach(() => {
    db.exec('DELETE FROM downloads; DELETE FROM routing_config;');
    scheduled.clear();
    intervals.length = 0;
});

after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    mock.restoreAll();
    assert.deepEqual(unexpectedRequests, [], 'tests must not attempt external requests');
});

test('localSequence is nullable INTEGER on fresh databases', () => {
    const column = db.pragma('table_info(downloads)').find(column => column.name === 'localSequence');
    assert.ok(column, 'fresh schema must include localSequence');
    assert.equal(column.type, 'INTEGER');
    assert.equal(column.notnull, 0);
    seed('legacy-completed', { status: 'completed' });
    assert.equal(raw('legacy-completed').localSequence, null);
});

test('localSequence migration preserves old rows and is idempotent', async () => {
    if (db.pragma('table_info(downloads)').some(column => column.name === 'localSequence')) {
        db.exec('ALTER TABLE downloads DROP COLUMN localSequence');
    }
    seed('legacy-completed', { status: 'completed' });
    const before = raw('legacy-completed');
    const migrated = await import('../dist/db/client.js?local-migration-first');
    try {
        assert.equal(raw('legacy-completed').localSequence, null);
        const { localSequence, ...rest } = raw('legacy-completed');
        assert.deepEqual(rest, before);
        db.prepare('UPDATE downloads SET localSequence = 7 WHERE id = ?').run('legacy-completed');
    } finally {
        migrated.default.close();
    }
    const repeated = await import('../dist/db/client.js?local-migration-repeat');
    try {
        assert.equal(raw('legacy-completed').localSequence, 7);
        assert.equal(db.pragma('table_info(downloads)').filter(column => column.name === 'localSequence').length, 1);
    } finally {
        repeated.default.close();
    }
});

test('pending local rows never enter VPS pending selection or worker claims', () => {
    seed('local-malformed-pending', { status: 'pending' });
    seed('cloud', { source: 'qobuz', status: 'pending' });
    seed('legacy-cloud', { source: null, status: 'pending' });
    const before = locals();
    assert.deepEqual(ids(dbModule.getPendingDownloads()), ['cloud', 'legacy-cloud']);
    assert.deepEqual(ids(dbModule.claimJobsForWorker('test-worker', 10)), ['cloud', 'legacy-cloud']);
    assert.deepEqual(locals(), before);
    assert.equal(raw('cloud').status, 'processing');
});

test('worker track-filtered claims exclude local jobs without changing cloud routing', () => {
    seed('local-small', { status: 'pending', tracksCount: 1 });
    seed('local-large', { status: 'pending', tracksCount: 20 });
    seed('cloud-small', { source: 'qobuz', status: 'pending', tracksCount: 1 });
    seed('cloud-large', { source: 'qobuz', status: 'pending', tracksCount: 20 });
    const before = locals();
    assert.deepEqual(ids(dbModule.claimJobsForWorker('small-worker', 10, 5)), ['cloud-small']);
    assert.deepEqual(ids(dbModule.claimJobsForWorker('large-worker', 10, undefined, 10)), ['cloud-large']);
    assert.deepEqual(locals(), before);
});

for (const explicitIds of [true, false]) {
    test(`worker release ${explicitIds ? 'with IDs' : 'without IDs'} cannot requeue local active or terminal rows`, () => {
        for (const status of ['pending', 'processing', 'downloading', 'completed', 'failed', 'cancelled']) {
            seed(`local-${status}`, { status, claimedBy: 'test-worker', claimedAt: minutesAgo(2) });
        }
        seed('cloud', { source: 'qobuz', claimedBy: 'test-worker' });
        const before = locals();
        const jobIds = explicitIds ? [...ids(before), 'cloud'] : undefined;
        assert.equal(dbModule.releaseWorkerJobs('test-worker', jobIds), 1);
        assert.deepEqual(locals(), before);
        assert.equal(raw('cloud').status, 'pending');
        assert.equal(raw('cloud').claimedBy, null);
    });
}

test('worker heartbeats cannot refresh local timestamps even with a matching worker claim', () => {
    for (const status of ['processing', 'downloading', 'completed', 'failed', 'cancelled']) {
        seed(`local-${status}`, { status, claimedBy: 'test-worker', claimedAt: minutesAgo(20), updatedAt: minutesAgo(20) });
    }
    seed('cloud', { source: null, claimedBy: 'test-worker', updatedAt: minutesAgo(20) });
    const before = locals();
    assert.equal(dbModule.refreshWorkerLease('test-worker', [...ids(before), 'cloud']), 1);
    assert.deepEqual(locals(), before);
    const refreshed = db.prepare("SELECT julianday(updatedAt) > julianday('now', '-1 minute') AS fresh FROM downloads WHERE id = 'cloud'").get();
    assert.equal(refreshed.fresh, 1);
});

for (const [name, sweep] of [
    ['worker lease expiry', () => dbModule.releaseExpiredWorkerJobs(5 * 60_000)],
    ['cloud stale sweeper', () => dbModule.failStaleActiveJobs(30 * 60_000)],
]) {
    test(`${name} ignores local rows and preserves cloud handling`, () => {
        seed('local-old', { updatedAt: minutesAgo(40), claimedBy: 'test-worker' });
        seed('cloud-old', { source: 'qobuz', updatedAt: minutesAgo(40), claimedBy: 'test-worker' });
        const before = locals();
        assert.equal(sweep(), 1);
        assert.deepEqual(locals(), before);
        assert.equal(raw('cloud-old').status, name === 'worker lease expiry' ? 'pending' : 'failed');
    });
}

test('cloud admission does not count or implicitly fail local jobs', () => {
    seed('local-recent');
    seed('local-stale', { createdAt: minutesAgo(45), updatedAt: minutesAgo(40) });
    seed('local-pending', { status: 'pending' });
    seed('cloud-active', { source: null });
    seed('cloud-pending', { source: 'qobuz', status: 'pending' });
    seed('cloud-stale', { source: 'qobuz', createdAt: minutesAgo(45), updatedAt: minutesAgo(40) });
    const before = locals();
    assert.equal(dbModule.countActiveJobsForUser('owner-user'), 2);
    assert.deepEqual(locals(), before);
    assert.equal(raw('cloud-stale').status, 'failed');
});

test('orphan recovery never fails, unclaims, or resets local rows', () => {
    seed('local-recent');
    seed('local-old', { createdAt: minutesAgo(180) });
    seed('local-pending', { status: 'pending', claimedBy: 'test-worker' });
    seed('cloud-recent', { source: 'qobuz', claimedBy: 'test-worker' });
    seed('cloud-old', { source: null, createdAt: minutesAgo(180) });
    const before = locals();
    assert.equal(dbModule.resetOrphanedActiveJobs(), 1);
    assert.deepEqual(locals(), before);
    assert.equal(raw('cloud-recent').status, 'pending');
    assert.equal(raw('cloud-recent').claimedBy, null);
    assert.equal(raw('cloud-old').status, 'failed');
});

test('15-minute local expiry uses SQLite time for ISO and SQLite timestamps and never requeues', () => {
    assert.equal(typeof dbModule.failStaleLocalDownloads, 'function');
    seed('local-old-iso', { updatedAt: minutesAgo(16) });
    seed('local-old-sqlite', { status: 'downloading', updatedAt: sqliteDate(minutesAgo(16)) });
    seed('local-pending-stale', { status: 'pending', updatedAt: minutesAgo(16) });
    seed('local-recent-iso', { updatedAt: minutesAgo(14) });
    seed('local-recent-sqlite', { updatedAt: sqliteDate(minutesAgo(14)) });
    seed('cloud-old', { source: 'qobuz', updatedAt: minutesAgo(16) });
    for (const status of ['completed', 'failed', 'cancelled']) seed(`local-${status}`, { status, updatedAt: minutesAgo(60) });
    const unchangedIds = ['local-recent-iso', 'local-recent-sqlite', 'cloud-old', 'local-completed', 'local-failed', 'local-cancelled'];
    const unchanged = unchangedIds.map(raw);
    const clock = mock.method(Date, 'now', () => 0);
    try {
        assert.equal(dbModule.failStaleLocalDownloads(), 3);
    } finally {
        clock.mock.restore();
    }
    assert.deepEqual(unchangedIds.map(raw), unchanged);
    for (const id of ['local-old-iso', 'local-old-sqlite', 'local-pending-stale']) {
        assert.equal(raw(id).status, 'failed');
        assert.equal(raw(id).description, 'Local download interrupted');
        assert.equal(raw(id).downloadUrl, null);
    }
    const expired = ['local-old-iso', 'local-old-sqlite', 'local-pending-stale'].map(raw);
    assert.equal(dbModule.failStaleLocalDownloads(), 0);
    dbModule.resetOrphanedActiveJobs();
    dbModule.releaseExpiredWorkerJobs(0);
    assert.deepEqual(expired.map(row => raw(row.id)), expired);
    assert.ok(dbModule.getPendingDownloads().every(row => row.source !== 'qobuz-local'));
});

test('scheduler startup retains live locals and its two-minute sweep expires only abandoned locals', () => {
    seed('local-live', { createdAt: minutesAgo(180), updatedAt: minutesAgo(1) });
    seed('local-abandoned', { updatedAt: minutesAgo(16) });
    seed('cloud-active', { source: 'qobuz' });
    const liveBefore = raw('local-live');
    scheduler.startScheduledTasks();
    assert.deepEqual(raw('local-live'), liveBefore);
    assert.equal(raw('cloud-active').status, 'pending');
    const sweeps = scheduled.get('*/2 * * * *');
    assert.ok(sweeps?.length);
    for (const sweep of sweeps) sweep();
    assert.deepEqual(raw('local-live'), liveBefore);
    assert.equal(raw('local-abandoned').status, 'failed');
    assert.equal(raw('local-abandoned').description, 'Local download interrupted');
});

test('hourly cloud timeout cannot fail local rows', () => {
    scheduler.startScheduledTasks();
    seed('local-old', { updatedAt: minutesAgo(120) });
    seed('cloud-old', { source: 'qobuz', updatedAt: minutesAgo(120) });
    const before = locals();
    for (const sweep of scheduled.get('0 * * * *')) sweep();
    assert.deepEqual(locals(), before);
    assert.equal(raw('cloud-old').status, 'failed');
});

test('worker update rejects every local status even if claimedBy matches', async () => {
    for (const [index, status] of ['pending', 'processing', 'downloading', 'completed', 'failed', 'cancelled'].entries()) {
        const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
        seed(id, { status, claimedBy: 'test-worker' });
        const before = raw(id);
        const response = await app.inject({
            method: 'POST', url: '/v2/workers/update', headers: workerHeaders,
            payload: { downloadId: id, workerId: 'test-worker', updates: { status: 'downloading', progress: 80 } },
        });
        assert.equal(response.statusCode, 403);
        assert.deepEqual(raw(id), before);
    }
    const cloudId = '00000000-0000-4000-8000-000000000010';
    seed(cloudId, { source: 'qobuz', claimedBy: 'test-worker' });
    const response = await app.inject({
        method: 'POST', url: '/v2/workers/update', headers: workerHeaders,
        payload: { downloadId: cloudId, workerId: 'test-worker', updates: { status: 'downloading', progress: 80 } },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(raw(cloudId).progress, 80);
});

test('admin job listing keeps all active rows plus only the 200 newest recent terminal rows, without duplicates', async () => {
    const activeIds = [];
    for (let index = 0; index < 240; index++) {
        const id = `active-${index}`;
        activeIds.push(id);
        seed(id, { status: ['pending', 'processing', 'downloading'][index % 3], createdAt: minutesAgo(48 * 60), source: index % 2 ? 'qobuz' : 'qobuz-local' });
    }
    seed('active-recent', { createdAt: minutesAgo(1) });
    activeIds.push('active-recent');
    for (let index = 0; index < 220; index++) {
        seed(`terminal-${index}`, {
            status: ['completed', 'failed', 'cancelled'][index % 3],
            createdAt: index % 2 ? minutesAgo(index + 2) : sqliteDate(minutesAgo(index + 2)),
        });
    }
    seed('terminal-too-old', { status: 'completed', createdAt: minutesAgo(48 * 60) });
    const expected = [...activeIds, ...Array.from({ length: 200 }, (_, i) => `terminal-${i}`)].sort();
    const jobs = dbModule.getAllDownloadsForAdmin();
    assert.deepEqual(ids(jobs), expected);
    assert.equal(new Set(ids(jobs)).size, jobs.length);
    for (const url of ['/jobs', '/admin/dashboard']) {
        const response = await app.inject({ method: 'GET', url, headers: adminHeaders });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(ids(response.json().jobs), expected);
        assert.equal(response.json().jobs.find(job => job.id === 'active-recent').source, 'qobuz-local');
        assert.equal(response.json().jobs.find(job => job.id === 'active-1').source, 'qobuz');
    }
});

test('cloud retry lookup helpers do not return local attempts', () => {
    const params = { userId: 'owner-user', albumId: 'test-album', format: 'FLAC', quality: 27, source: 'qobuz' };
    seed('local-active');
    seed('local-failed', { status: 'failed' });
    seed('local-completed', { status: 'completed' });
    assert.equal(dbModule.findActiveDownloadForUser(params), null);
    assert.equal(dbModule.findPreviousDownloadForUser(params), null);
    assert.equal(dbModule.findReusableCompletedDownloadForUser(params), null);
    seed('cloud-failed', { status: 'failed', source: null });
    assert.equal(dbModule.findPreviousDownloadForUser(params).id, 'cloud-failed');
});

test('localSequence migration propagates unexpected ALTER errors instead of treating them as existing columns', async () => {
    if (db.pragma('table_info(downloads)').some(column => column.name === 'localSequence')) {
        db.exec('ALTER TABLE downloads DROP COLUMN localSequence');
    }
    const exec = Database.prototype.exec;
    const injected = new Error('Simulated localSequence migration I/O error');
    const migrationFailure = mock.method(Database.prototype, 'exec', function(sql) {
        if (/ALTER TABLE downloads ADD COLUMN localSequence/i.test(sql)) throw injected;
        return exec.call(this, sql);
    });
    let opened;
    try {
        await assert.rejects(async () => {
            opened = await import('../dist/db/client.js?local-migration-error');
        }, /Simulated localSequence migration I\/O error/);
    } finally {
        migrationFailure.mock.restore();
        opened?.default.close();
    }
});
