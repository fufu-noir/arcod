import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-cloud-disabled-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tempDir, 'arcod.db');
process.env.SUPABASE_URL = 'https://auth.arcod.test';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.STREAM_SECRET = 'stream-test-secret-that-is-long-enough-for-aes';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.R2_PUBLIC_URL = 'https://dl.arcod.test';
process.env.CLOUD_DOWNLOADS_DISABLED = 'true';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const publicJwk = await exportJWK(publicKey);
Object.assign(publicJwk, { alg: 'RS256', kid: 'cloud-disabled-test', use: 'sig' });

const unexpectedRequests = [];
function denyNetwork(input) {
    unexpectedRequests.push(String(input));
    throw new Error('Unexpected network request in offline download tests');
}
mock.method(http, 'request', denyNetwork);
mock.method(https, 'request', denyNetwork);
mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    if (url === `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return Response.json({ keys: [publicJwk] });
    }
    if (url === `${process.env.SUPABASE_URL}/auth/v1/user`) {
        return Response.json({
            id: 'unverified-user',
            email: 'unverified@example.test',
            email_confirmed_at: null,
            confirmed_at: null,
        });
    }
    return denyNetwork(input);
});

const [{ default: Fastify }, { downloadRoutes }, dbModule] = await Promise.all([
    import('fastify'),
    import('../dist/routes/downloads.js'),
    import('../dist/db/client.js'),
]);
const db = dbModule.default;
const app = Fastify();
const createdDownloadIds = [];
app.addHook('onResponse', async (request) => {
    if (request.createdDownloadId) createdDownloadIds.push(request.createdDownloadId);
});
await app.register(downloadRoutes);
await app.ready();

async function makeToken(uid = 'verified-user', verified = true) {
    return new SignJWT({
        email: verified ? 'verified@example.test' : 'unverified@example.test',
        email_verified: verified,
    })
        .setProtectedHeader({ alg: 'RS256', kid: 'cloud-disabled-test' })
        .setSubject(uid)
        .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
}

const token = await makeToken();
const headers = { authorization: `Bearer ${token}` };
const payload = {
    albumId: 'test-album',
    trackId: '123456', // Avoid catalog lookups when exercising enabled cloud downloads.
    albumTitle: 'Test album',
    artistName: 'Test artist',
    format: 'FLAC',
    quality: 27,
};
const disabledBody = {
    code: 'CLOUD_DOWNLOADS_DISABLED',
    error: 'Cloud downloads are temporarily unavailable. Downloads are being prepared locally on your device. Please refresh the page.',
};
const rows = () => db.prepare('SELECT * FROM downloads ORDER BY id').all();
const totalChanges = () => db.prepare('SELECT total_changes() AS count').get().count;

function seedJob(status) {
    db.prepare(`
        INSERT INTO downloads
            (id, userId, userEmail, status, albumId, trackId, albumTitle, artistName,
             format, quality, source, downloadAccessToken)
        VALUES ('existing-job', 'verified-user', 'verified@example.test', ?,
                'test-album', '123456', 'Test album', 'Test artist', 'FLAC', 27, 'qobuz', NULL)
    `).run(status);
}

beforeEach(() => {
    process.env.CLOUD_DOWNLOADS_DISABLED = 'true';
    db.exec('DELETE FROM downloads; DELETE FROM blocked_users;');
    createdDownloadIds.length = 0;
});

after(async () => {
    await app.close();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    mock.restoreAll();
    assert.deepEqual(unexpectedRequests, [], 'tests must not attempt external requests');
});

test('disabled cloud creation returns 503 without inserting jobs or request side effects', async () => {
    const changesBefore = totalChanges();
    const response = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), disabledBody);
    assert.deepEqual(rows(), []);
    assert.equal(totalChanges(), changesBefore);
    assert.deepEqual(createdDownloadIds, []);
});

test('disabled cloud creation preserves authentication and rejects unsigned tokens', async () => {
    const unsignedToken = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${token.split('.')[1]}.`;
    for (const authorization of ['', `Bearer ${unsignedToken}`]) {
        const response = await app.inject({
            method: 'POST', url: '/v2/downloads', headers: { authorization }, payload,
        });
        assert.equal(response.statusCode, 401);
        assert.equal(response.json().code, 'AUTH_REQUIRED');
    }
    assert.deepEqual(rows(), []);
});

test('disabled cloud creation still rejects an unverified user with 403', async () => {
    const unverifiedToken = await makeToken('unverified-user', false);
    const response = await app.inject({
        method: 'POST', url: '/v2/downloads',
        headers: { authorization: `Bearer ${unverifiedToken}` }, payload,
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'EMAIL_NOT_VERIFIED');
    assert.deepEqual(rows(), []);
});

test('disabled cloud creation still rejects a blocked user with 403', async () => {
    dbModule.blockUser('verified@example.test', 'Test block');
    const response = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'USER_BLOCKED');
    assert.deepEqual(rows(), []);
});

test('only the exact runtime value true disables cloud creation', async () => {
    for (const [index, value] of [undefined, 'false', 'TRUE'].entries()) {
        if (value === undefined) delete process.env.CLOUD_DOWNLOADS_DISABLED;
        else process.env.CLOUD_DOWNLOADS_DISABLED = value;
        const response = await app.inject({
            method: 'POST', url: '/v2/downloads', headers,
            payload: { ...payload, albumId: `enabled-album-${index}` },
        });
        assert.equal(response.statusCode, 201);
        assert.equal(response.json().status, 'pending');
    }
    assert.equal(rows().length, 3);
    assert.equal(createdDownloadIds.length, 3);

    process.env.CLOUD_DOWNLOADS_DISABLED = 'true';
    const response = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload });
    assert.equal(response.statusCode, 503);
    assert.equal(rows().length, 3);
});

test('disabled cloud creation does not recycle failed jobs', async () => {
    seedJob('failed');
    const before = rows();
    const changesBefore = totalChanges();
    const response = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), disabledBody);
    assert.deepEqual(rows(), before);
    assert.equal(totalChanges(), changesBefore);
    assert.deepEqual(createdDownloadIds, []);
});

test('disabled cloud creation leaves existing jobs readable and unchanged', async () => {
    seedJob('pending');
    const before = rows();
    const changesBefore = totalChanges();
    const creation = await app.inject({ method: 'POST', url: '/v2/downloads', headers, payload });
    assert.equal(creation.statusCode, 503);
    const status = await app.inject({ method: 'GET', url: '/v2/downloads/existing-job', headers });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().status, 'pending');
    assert.deepEqual(rows(), before);
    assert.equal(totalChanges(), changesBefore);
});

test('disabled cloud creation still allows completed local metadata and library reads', async () => {
    const response = await app.inject({
        method: 'POST', url: '/v2/downloads/local', headers,
        payload: { ...payload, fileName: 'Test track.flac', fileSize: 1024 },
    });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().hasFile, false);
    const [job] = rows();
    assert.equal(job.source, 'qobuz-local');
    assert.equal(job.status, 'completed');
    assert.equal(job.downloadUrl, null);
    assert.equal(job.fileName, 'Test track.flac');
    assert.deepEqual(createdDownloadIds, []);

    const library = await app.inject({ method: 'GET', url: '/v2/downloads', headers });
    assert.equal(library.statusCode, 200);
    assert.equal(library.json().downloads[0].id, response.json().id);
});

test('account-owned download URLs reject absent, null and malformed guest tokens', async () => {
    seedJob('completed');
    for (const accessToken of [undefined, null, '', false, 0, [], {}, 'wrong-token']) {
        const response = await app.inject({ method: 'POST', url: '/v2/downloads/existing-job/url', payload: { accessToken } });
        assert.equal(response.statusCode, 403);
    }
    const other = await makeToken('another-user');
    const wrongOwner = await app.inject({ method: 'POST', url: '/v2/downloads/existing-job/url', headers: { authorization: `Bearer ${other}` }, payload: { accessToken: null } });
    assert.equal(wrongOwner.statusCode, 403);
    const owner = await app.inject({ method: 'POST', url: '/v2/downloads/existing-job/url', headers, payload: {} });
    assert.equal(owner.statusCode, 410); // Correct owner passes access checks; fixture has no file.
    assert.deepEqual(unexpectedRequests, []);
});
