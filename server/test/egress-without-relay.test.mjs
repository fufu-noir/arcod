import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import axios, { AxiosError } from 'axios';
import http from 'node:http';
import https from 'node:https';

// No relay configured at all: the VPS must still reach Qobuz on the 'local' route.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-egress-local-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(temp, 'test.db');
delete process.env.LAMBDA_PROXY_URL;
delete process.env.PROXY_SECRET;
process.env.TOKEN_ENCRYPTION_KEY = '34'.repeat(32);
process.env.QOBUZ_APP_ID = 'test-app';
process.env.QOBUZ_SECRET = 'test-secret';
process.env.CURL_IMPERSONATE_BIN = '/nonexistent/curl-impersonate';
delete process.env.LOCAL_EGRESS_TOKEN_IDS;
mock.method(http, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(https, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });

let calls = [];
const originalAdapter = axios.defaults.adapter;
axios.defaults.adapter = async config => {
    calls.push({ url: String(config.url) });
    const data = { id: 1, credential: { description: 'Studio', parameters: { lossless_streaming: true } } };
    const response = { config, status: 200, statusText: '200', headers: {}, data };
    if (response.status >= 400) throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, {}, response);
    return response;
};

const dbModule = await import('../dist/db/client.js');
const db = dbModule.default;
const api = await import('../dist/services/qobuz-api.js');
const TOKEN = 'egress-local-token-123456789';

beforeEach(() => { calls = []; });
after(() => { axios.defaults.adapter = originalAdapter; mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('only the local route is offered when no relay is configured', () => {
    assert.deepEqual(api.availableEgressRoutes(), ['local']);
});

test('the local route reaches Qobuz directly without any relay configuration', async () => {
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'local'), { verdict: 'valid' });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^https:\/\/www\.qobuz\.com\/api\.json\/0\.2\/user\/get/);
});

test('the relay route fails without a network call when no relay is configured', async () => {
    assert.deepEqual(await api.verifyQobuzTokenForPool(TOKEN, 'relay'), { verdict: 'unreachable' });
    assert.equal(calls.length, 0);
});

test('new tokens default to the local route', () => {
    const { id } = dbModule.addQobuzToken(TOKEN, 'admin');
    assert.equal(dbModule.getQobuzTokenEgressRoute(id), 'local');
    dbModule.removeQobuzToken(id);
});

test('a token removed and added again follows its new row, not the old cached id', () => {
    const first = dbModule.addQobuzToken(TOKEN, 'admin');
    assert.equal(dbModule.getQobuzTokenEgressId(TOKEN), first.id);
    dbModule.removeQobuzToken(first.id);
    const second = dbModule.addQobuzToken(TOKEN, 'admin', 'relay');
    assert.notEqual(second.id, first.id);
    assert.equal(dbModule.getQobuzTokenEgressId(TOKEN), second.id);
    assert.equal(dbModule.getQobuzTokenEgressRoute(dbModule.getQobuzTokenEgressId(TOKEN)), 'relay');
});
