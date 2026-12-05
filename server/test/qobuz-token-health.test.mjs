import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { after, beforeEach, mock, test } from 'node:test';
import axios, { AxiosError } from 'axios';
import http from 'node:http';
import https from 'node:https';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-token-health-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.LAMBDA_PROXY_URL = 'https://relay.example.test/restcatalog';
process.env.PROXY_SECRET = '12'.repeat(32);
process.env.TOKEN_ENCRYPTION_KEY = '34'.repeat(32);
process.env.QOBUZ_PER_TOKEN_CONCURRENCY = '1';
process.env.QOBUZ_APP_ID = 'test-app';
process.env.QOBUZ_SECRET = 'test-secret';
delete process.env.LOCAL_EGRESS_TOKEN_IDS;
mock.method(http, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(https, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
const realTimeout = globalThis.setTimeout;
mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => realTimeout(fn, delay < 5000 ? 0 : delay, ...args));

let calls = [];
let respond;
const originalAdapter = axios.defaults.adapter;
axios.defaults.adapter = async config => {
    assert.equal(config.url, process.env.LAMBDA_PROXY_URL);
    const packed = Buffer.from(config.headers.get('X-Encrypted-Auth'), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(process.env.PROXY_SECRET, 'hex'), packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    const auth = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
    const token = auth['X-User-Auth-Token'];
    calls.push(token);
    const result = await respond(token, config.params.path);
    const response = { config, status: result.status, statusText: String(result.status), headers: {}, data: result.data };
    if (result.status >= 400) throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, {}, response);
    return response;
};
const dbModule = await import('../dist/db/client.js');
const db = dbModule.default;
const api = await import('../dist/services/qobuz-api.js');
const BLOCKED = 'test-blocked-token-long-enough';
const HEALTHY = 'test-healthy-token-long-enough';
let counter = 900000;
const request = () => api.getTrackInfoFromQobuz(String(counter++));
function insert(token) {
    // These cases exercise the relay path (the adapter decrypts X-Encrypted-Auth), so pin the route.
    const result = dbModule.addQobuzToken(token, '', 'relay');
    db.prepare("UPDATE qobuz_tokens SET status='active',enabled=1,failCount=0 WHERE id=?").run(result.id);
    return result.id;
}
const state = id => db.prepare('SELECT status,failCount,lastCheckStatus,lastCheckMessage FROM qobuz_tokens WHERE id=?').get(id);
beforeEach(() => {
    for (const { id } of db.prepare('SELECT id FROM qobuz_tokens').all()) dbModule.removeQobuzToken(id);
    db.exec('DELETE FROM qobuz_response_cache;');
    calls = [];
    respond = async () => ({ status: 403, data: { status: 'error', code: 403, message: 'Account is blocked' } });
});
after(() => {
    axios.defaults.adapter = originalAdapter;
    mock.restoreAll();
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
});

test('explicit account block persists failure and stops using the only token immediately', async () => {
    const id = insert(BLOCKED);
    await assert.rejects(request(), /No healthy Qobuz tokens available/);
    assert.deepEqual(calls, [BLOCKED]);
    assert.equal(state(id).status, 'failed');
    assert.equal(state(id).failCount, 1);
    assert.equal(state(id).lastCheckStatus, 'failed');
    assert.equal(state(id).lastCheckMessage, 'Qobuz HTTP 403: Account is blocked');
    assert.deepEqual(dbModule.getRotationQobuzTokens(), []);
    assert.deepEqual(dbModule.getActiveQobuzTokens(), []);
    await assert.rejects(request(), /No healthy Qobuz tokens available/);
    assert.equal(calls.length, 1);
});

test('generic, region, malformed and untrusted error messages never mark an account blocked', async () => {
    const id = insert(BLOCKED);
    for (const [label, status, data] of [
        ['generic', 403, { message: 'Forbidden' }],
        ['region', 403, { message: 'Not available in this country' }],
        ['suffix', 403, { message: 'Account is blocked by browser extension' }],
        ['substring', 403, { message: 'Not Account is blocked' }],
        ['HTML', 403, '<html>Account is blocked</html>'],
        ['wrong field', 403, { error: 'Account is blocked' }],
        ['array message', 403, { message: ['Account is blocked'] }],
        ['rate limit', 429, { message: 'Account is blocked' }],
        ['server error', 503, { message: 'Account is blocked' }],
    ]) {
        calls = [];
        respond = async () => ({ status, data });
        await assert.rejects(request());
        assert.equal(state(id).status, 'active', label);
        assert.equal(state(id).failCount, 0, label);
        assert.equal(calls.length, 3, label);
    }
});

test('a block affects only its own account, leaving an already configured healthy token usable', async () => {
    const blockedId = insert(BLOCKED);
    let addedHealthy = false;
    respond = async token => {
        if (token === BLOCKED) {
            if (!addedHealthy) { insert(HEALTHY); addedHealthy = true; }
            return { status: 403, data: { message: 'Account is blocked' } };
        }
        return { status: 200, data: { id: 123, title: 'Test track' } };
    };
    const result = await request();
    assert.equal(result.id, 123);
    assert.deepEqual(calls, [BLOCKED, HEALTHY]);
    assert.equal(state(blockedId).status, 'failed');
    assert.ok(!dbModule.getActiveQobuzTokens().includes(BLOCKED));
});

test('all queued callers settle when the sole token becomes blocked', async () => {
    insert(BLOCKED);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    respond = async () => { await gate; return { status: 403, data: { message: 'Account is blocked' } }; };
    const pending = [request(), request(), request()];
    await new Promise(resolve => realTimeout(resolve, 10));
    release();
    let timer;
    const results = await Promise.race([
        Promise.allSettled(pending),
        new Promise((_, reject) => { timer = realTimeout(() => reject(new Error('Token waiters remained stuck')), 1500); }),
    ]).finally(() => clearTimeout(timer));
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.deepEqual(calls, [BLOCKED]);
});

test('simultaneous callers record a blocked account only once', async () => {
    const id = insert(BLOCKED);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    respond = async () => { await gate; return { status: 403, data: { message: 'Account is blocked' } }; };
    // Direct checks use their existing health-check behavior; normal requests share the slot limiter.
    const pending = [request(), request()];
    await new Promise(resolve => realTimeout(resolve, 10));
    release();
    await Promise.allSettled(pending);
    assert.equal(state(id).failCount, 1);
    assert.equal(state(id).status, 'failed');
});

test('explicit block during the health check records the same precise reason', async () => {
    const id = insert(BLOCKED);
    const result = await api.checkQobuzToken(BLOCKED);
    assert.equal(result.fatal, true);
    assert.equal(result.ok, false);
    assert.equal(result.message, 'Qobuz HTTP 403: Account is blocked');
    assert.equal(state(id).status, 'failed');
});
