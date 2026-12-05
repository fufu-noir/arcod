import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-cloud-policy-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tempDir, 'arcod.db');
process.env.SUPABASE_URL = 'https://auth.arcod.test';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.STREAM_SECRET = 'stream-test-secret-that-is-long-enough-for-aes';
process.env.API_PROXY_SECRET = 'proxy-test-secret';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const publicJwk = await exportJWK(publicKey);
Object.assign(publicJwk, { alg: 'RS256', kid: 'admin-cache-test', use: 'sig' });

globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    return new Response('{}', { status: 404 });
};

const [{ default: Fastify }, { jobRoutes }, dbModule] = await Promise.all([
    import('fastify'),
    import('../dist/routes/admin.js'),
    import('../dist/db/client.js'),
]);
const db = dbModule.default;

async function makeToken(role) {
    return new SignJWT({
        email: `${role}@example.test`,
        email_verified: true,
        app_metadata: { role },
    })
        .setProtectedHeader({ alg: 'RS256', kid: 'admin-cache-test' })
        .setSubject(`${role}-user-id`)
        .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
}


test('local policy requires admin, persists, and blocks new Cloud jobs', async () => {
    const app = Fastify();
    await app.register(jobRoutes);
    const { downloadRoutes } = await import('../dist/routes/downloads.js');
    await app.register(downloadRoutes);
    const admin = { authorization: 'Bearer ' + await makeToken('admin') };
    const user = { authorization: 'Bearer ' + await makeToken('user') };
    const endpoint = '/admin/local-mode-policy';
    const save = (payload, headers = admin) => app.inject({ method: 'POST', url: endpoint, headers, payload });
    assert.equal((await save({ enabled: true, message: 'Local only' }, {})).statusCode, 401);
    assert.equal((await save({ enabled: true, message: 'Local only' }, user)).statusCode, 401);
    assert.equal((await save({ enabled: 'true', message: 'bad' })).statusCode, 400);
    assert.equal((await save({ enabled: true, message: 'x'.repeat(301) })).statusCode, 400);
    const id = 'c85dc8d3-6973-4b3c-9f42-c0eb1f2d1f17';
    const start = { action: 'start', attemptId: id, sequence: 0, albumId: 'test', trackId: '123456', tracksCount: 1, quality: 27, format: 'FLAC' };
    const local = payload => app.inject({ method: 'POST', url: '/v2/downloads/local', headers: user, payload });
    assert.ok([200, 201].includes((await local(start)).statusCode));
    assert.equal((await save({ enabled: true, message: 'Local only for now' })).statusCode, 200);
    assert.equal(JSON.parse(db.prepare("SELECT value FROM routing_config WHERE key='localPolicy'").get().value).enabled, true);
    const status = (await app.inject('/admin/maintenance')).json();
    assert.deepEqual(status.localPolicy, { enabled: true, message: 'Local only for now' });
    assert.equal((await local({ ...start, attemptId: '26d3dc37-b78f-43b4-927c-69f588059552' })).statusCode, 201);
    const cloud = () => app.inject({ method: 'POST', url: '/v2/downloads', headers: user, payload: {} });
    const denied = await cloud();
    assert.equal(denied.statusCode, 503);
    assert.equal(denied.json().code, 'LOCAL_MODE_REQUIRED');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE source != 'qobuz-local'").get().n, 0);
    assert.ok([200, 201].includes((await local(start)).statusCode));
    assert.equal((await local({ action: 'complete', attemptId: id, sequence: 1, fileName: 'track.flac', fileSize: 1234 })).statusCode, 200);
    assert.equal((await save({ enabled: false, message: 'Local only for now' })).statusCode, 200);
    assert.notEqual((await cloud()).json().code, 'LOCAL_MODE_REQUIRED');
    process.env.CLOUD_DOWNLOADS_DISABLED = 'true';
    assert.equal((await save({ enabled: true, message: 'Local only' })).statusCode, 200);
    delete process.env.CLOUD_DOWNLOADS_DISABLED;
    await app.close();
});
