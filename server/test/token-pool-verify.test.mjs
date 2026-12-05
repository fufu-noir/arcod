import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { after, beforeEach, mock, test } from 'node:test';
import axios, { AxiosError } from 'axios';
import http from 'node:http';
import https from 'node:https';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-token-verify-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.LAMBDA_PROXY_URL = 'https://relay.example.test/restcatalog';
process.env.PROXY_SECRET = '12'.repeat(32);
process.env.TOKEN_ENCRYPTION_KEY = '34'.repeat(32);
process.env.QOBUZ_APP_ID = 'test-app';
process.env.QOBUZ_SECRET = 'test-secret';
process.env.CURL_IMPERSONATE_BIN = '/nonexistent/curl-impersonate';
delete process.env.LOCAL_EGRESS_TOKEN_IDS;
mock.method(http, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(https, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });

let calls = [];
let respond;
const originalAdapter = axios.defaults.adapter;
axios.defaults.adapter = async config => {
    calls.push({ url: String(config.url), headers: config.headers });
    const result = await respond(config);
    const response = { config, status: result.status, statusText: String(result.status), headers: {}, data: result.data };
    if (result.status >= 400) throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, {}, response);
    return response;
};

const dbModule = await import('../dist/db/client.js');
const db = dbModule.default;
const api = await import('../dist/services/qobuz-api.js');
const TOKEN = 'verify-test-token-123456789';
const account = parameters => ({ id: 1, credential: { description: 'Studio', parameters } });
const poolSize = () => db.prepare('SELECT COUNT(*) AS n FROM qobuz_tokens').get().n;

beforeEach(() => {
    db.exec('DELETE FROM qobuz_tokens; DELETE FROM qobuz_response_cache;');
    calls = [];
});
after(() => { axios.defaults.adapter = originalAdapter; mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('a streaming account is valid', async () => {
    respond = async () => ({ status: 200, data: account({ lossless_streaming: true }) });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'valid' });
    respond = async () => ({ status: 200, data: account({ lossy_streaming: true }) });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'valid' });
});

test('the check leaves from the VPS, straight to Qobuz, never through the relay', async () => {
    respond = async () => ({ status: 200, data: account({ lossless_streaming: true }) });
    await api.verifyQobuzTokenForPool(TOKEN, 'local');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^https:\/\/www\.qobuz\.com\/api\.json\/0\.2\/user\/get/);
    assert.ok(!calls[0].url.includes('relay.example.test'));
    assert.equal(calls[0].headers.get('X-User-Auth-Token'), TOKEN);
    assert.equal(calls[0].headers.get('X-Encrypted-Auth'), undefined);
});

test('the same check can still go through the relay when asked', async () => {
    respond = async () => ({ status: 200, data: account({ lossless_streaming: true }) });
    await api.verifyQobuzTokenForPool(TOKEN, 'relay');
    assert.equal(calls[0].url, process.env.LAMBDA_PROXY_URL);
    const packed = Buffer.from(calls[0].headers.get('X-Encrypted-Auth'), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(process.env.PROXY_SECRET, 'hex'), packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
    assert.equal(payload['X-User-Auth-Token'], TOKEN);
    assert.equal(payload.egress_id, undefined, 'a token that is not pooled has no dedicated relay IP');
});

test('lapsed or missing subscription is refused', async () => {
    for (const data of [account({}), account({ lossless_streaming: false, lossy_streaming: false }), { id: 1 }]) {
        respond = async () => ({ status: 200, data });
        assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'no_subscription' });
    }
});

test('401 and 403 mean the token is invalid; only the exact block message means blocked', async () => {
    respond = async () => ({ status: 401, data: { message: 'Invalid or missing user_auth_token' } });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'invalid' });
    respond = async () => ({ status: 403, data: { message: 'Forbidden' } });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'invalid' });
    respond = async () => ({ status: 403, data: { message: 'Account is blocked' } });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'blocked' });
});

test('outages, rate limits and odd bodies are unreachable, never valid', async () => {
    for (const status of [429, 500, 502, 503]) {
        respond = async () => ({ status, data: {} });
        assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'unreachable' }, String(status));
    }
    respond = async () => ({ status: 200, data: { error: 'something' } });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'unreachable' });
    respond = async () => ({ status: 200, data: null });
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'unreachable' });
    respond = async () => { throw new Error('socket hang up'); };
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'unreachable' });
});

test('verification is read-only: no verdict ever writes to the pool', async () => {
    for (const [status, data] of [[200, account({ lossless_streaming: true })], [200, account({})], [401, {}], [403, { message: 'Account is blocked' }], [500, {}]]) {
        respond = async () => ({ status, data });
        await api.verifyQobuzTokenForPool(TOKEN, 'local');
    }
    assert.equal(poolSize(), 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qobuz_token_donations').get().n, 0);
});
