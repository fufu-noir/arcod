import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.SUPABASE_ANON_KEY = 'public-test-key';
const { authenticateRequest } = await import('../dist/auth/supabase.js');
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'known-key', alg: 'RS256', use: 'sig' };
async function token(kid = 'known-key') {
  return new SignJWT({ email: 'listener@example.test', email_verified: true, role: 'authenticated' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated')
    .setSubject('test-user')
    .setExpirationTime('1h')
    .sign(privateKey);
}

test('concurrent valid sessions share one JWKS request and preserve JWT verification', async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    calls++;
    assert.ok(options.signal);
    await new Promise(resolve => setTimeout(resolve, 30));
    return Response.json({ keys: [jwk] });
  };
  try {
    const jwt = await token();
    const users = await Promise.all(Array.from({ length: 50 }, () => authenticateRequest(`Bearer ${jwt}`)));
    assert.equal(calls, 1);
    assert.ok(users.every(user => user?.uid === 'test-user' && user.emailVerified));
    assert.equal((await authenticateRequest(`Bearer ${jwt}`))?.uid, 'test-user');
    assert.equal(calls, 1);
    const unknownJwt = await token('unknown-key');
    const unknown = await Promise.all(Array.from({ length: 50 }, () => authenticateRequest(`Bearer ${unknownJwt}`)));
    assert.ok(unknown.every(user => user === null));
    assert.equal(calls, 1);
    assert.equal(await authenticateRequest(`Bearer ${unknownJwt}`), null);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('JWKS outage fails closed within timeout and suppresses repeat fetches', async () => {
  // A fresh module instance starts without cached keys.
  const { authenticateRequest: duringOutage } = await import('../dist/auth/supabase.js?outage-test');
  const originalFetch = globalThis.fetch;
  const keepAlive = setInterval(() => {}, 1000);
  let calls = 0;
  globalThis.fetch = async (_url, { signal }) => {
    calls++;
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  try {
    const jwt = await token();
    const start = Date.now();
    const users = await Promise.all(Array.from({ length: 20 }, () => duringOutage(`Bearer ${jwt}`)));
    assert.ok(users.every(user => user === null));
    assert.equal(calls, 1);
    assert.ok(Date.now() - start < 7000);
    assert.equal(await duringOutage(`Bearer ${jwt}`), null);
    assert.equal(calls, 1);
  } finally { clearInterval(keepAlive); globalThis.fetch = originalFetch; }
});
