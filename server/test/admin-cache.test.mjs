import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-admin-cache-'));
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

function seedCaches() {
    db.prepare(`
        INSERT OR REPLACE INTO qobuz_response_cache
            (cacheKey, responseJson, createdAt, expiresAt, lastHitAt, hitCount)
        VALUES ('search:test', '{}', ?, ?, NULL, 0)
    `).run(Date.now(), Date.now() + 60_000);
    db.prepare(`
        INSERT OR REPLACE INTO artist_images (lookupKey, artistName, imageUrl, cachedAt)
        VALUES ('artist-test', 'Artist Test', 'https://images.example.test/artist.jpg', ?)
    `).run(Date.now());
    db.prepare(`
        INSERT OR REPLACE INTO url_rate_limits (pk, minuteCount, hourCount, dayCount)
        VALUES ('unrelated-limit', 1, 2, 3)
    `).run();
}

test('cache purge endpoint rejects users and only clears derived caches for admins', async () => {
    const app = Fastify();
    await app.register(jobRoutes);
    seedCaches();

    const unauthenticated = await app.inject({ method: 'POST', url: '/admin/cache/purge' });
    assert.equal(unauthenticated.statusCode, 401);

    const userToken = await makeToken('user');
    const forbidden = await app.inject({
        method: 'POST',
        url: '/admin/cache/purge',
        headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM qobuz_response_cache').get().count, 1);

    const adminToken = await makeToken('admin');
    const allowed = await app.inject({
        method: 'POST',
        url: '/admin/cache/purge',
        headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(allowed.statusCode, 200);
    assert.deepEqual(allowed.json().deleted, {
        qobuzResponses: 1,
        artistImages: 1,
        streamUrls: 0,
        lyrics: 0,
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM qobuz_response_cache').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM artist_images').get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM url_rate_limits WHERE pk = 'unrelated-limit'").get().count, 1);

    await app.close();
});
