import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.SUPABASE_URL = 'https://fixture.supabase.test';
process.env.SUPABASE_ANON_KEY = 'public-fixture';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'server-fixture';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'fixture' };
let instance = 0;
const loadAuth = async () => (await import(`../dist/auth/supabase.js?load-test=${instance++}`)).authenticateRequest;
const loadStats = async () => (await import(`../dist/auth/supabase-stats.js?load-test=${instance++}`)).getSupabaseUserCount;
async function token(uid = 'user', claims = {}, expires = '1h') {
  return new SignJWT({ email: `${uid}@example.test`, role: 'authenticated', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setSubject(uid).setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated').setExpirationTime(expires).sign(privateKey);
}

test('50 parallel API requests share the email verification lookup and cache it', async () => {
  const authenticate = await loadAuth();
  const original = globalThis.fetch;
  let keys = 0, users = 0;
  globalThis.fetch = async (url, options) => {
    assert.ok(options.signal);
    if (url.endsWith('jwks.json')) { keys++; return Response.json({ keys: [jwk] }); }
    users++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return Response.json({ id: 'user', email: 'user@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' });
  };
  try {
    const jwt = await token();
    const results = await Promise.all(Array.from({ length: 50 }, () => authenticate(`Bearer ${jwt}`)));
    assert.ok(results.every(user => user?.emailVerified));
    assert.equal(keys, 1); assert.equal(users, 1);
    assert.equal((await authenticate(`Bearer ${jwt}`)).emailVerified, true);
    assert.equal(users, 1);
    assert.equal(await authenticate(await token('user', {}, '0s')), null, 'expired JWT stays rejected');
    assert.equal(users, 1);
  } finally { globalThis.fetch = original; }
});

test('email verification outage fails closed, pauses calls, then recovers', async () => {
  const authenticate = await loadAuth();
  const original = globalThis.fetch, originalNow = Date.now;
  let now = Date.now(), calls = 0, unavailable = true;
  Date.now = () => now;
  globalThis.fetch = async url => {
    if (url.endsWith('jwks.json')) return Response.json({ keys: [jwk] });
    calls++;
    if (unavailable) return new Response(null, { status: 503 });
    return Response.json({ id: 'user', email: 'user@example.test', email_confirmed_at: '2026-01-01' });
  };
  try {
    const jwt = await token();
    const results = await Promise.all(Array.from({ length: 50 }, () => authenticate(jwt)));
    assert.ok(results.every(user => user && !user.emailVerified));
    assert.equal(calls, 1);
    assert.equal((await authenticate(await token('another'))).emailVerified, false);
    assert.equal(calls, 1);
    assert.equal((await authenticate(await token('signed', { email_verified: true }))).emailVerified, true);
    assert.equal(calls, 1);
    unavailable = false; now += 30_001;
    assert.equal((await authenticate(jwt)).emailVerified, true);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; Date.now = originalNow; }
});

test('email lookup must match the verified JWT identity', async () => {
  const authenticate = await loadAuth(), original = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith('jwks.json')
    ? Response.json({ keys: [jwk] })
    : Response.json({ id: 'someone-else', email: 'someone-else@example.test', email_confirmed_at: '2026-01-01' });
  try { assert.equal((await authenticate(await token())).emailVerified, false); }
  finally { globalThis.fetch = original; }
});

for (const value of ['0', '42', null]) test(`statistics share concurrent requests and cache count header ${value}`, async () => {
  const count = await loadStats(), original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    assert.ok(options.signal); calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(null, { headers: value === null ? {} : { 'x-total-count': value } });
  };
  try {
    const values = await Promise.all(Array.from({ length: 30 }, count));
    assert.ok(values.every(n => n === Number(value)));
    await count(); assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test('frequent statistics polling only lists users once per hour, then refreshes the total', async () => {
  const count = await loadStats(), original = globalThis.fetch, originalNow = Date.now;
  let now = Date.now(), calls = 0;
  Date.now = () => now;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { headers: { 'x-total-count': String(40 + calls) } });
  };
  try {
    assert.equal(await count(), 41);
    for (let minute = 1; minute < 60; minute++) {
      now += 60_000;
      assert.equal(await count(), 41);
    }
    assert.equal(calls, 1);
    now += 60_000;
    const results = await Promise.all(Array.from({ length: 30 }, count));
    assert.ok(results.every(n => n === 42));
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; Date.now = originalNow; }
});

test('statistics keep last known total and wait fifteen minutes after a failure', async () => {
  const count = await loadStats(), original = globalThis.fetch, originalNow = Date.now;
  let now = Date.now(), calls = 0, healthy = true;
  Date.now = () => now;
  globalThis.fetch = async () => {
    calls++;
    return healthy ? new Response(null, { headers: { 'x-total-count': '42' } }) : new Response(null, { status: 503 });
  };
  try {
    assert.equal(await count(), 42);
    now += 3_600_001; healthy = false;
    assert.equal(await count(), 42); assert.equal(calls, 2);
    for (let i = 0; i < 14; i++) {
      now += 60_000;
      assert.equal(await count(), 42);
    }
    assert.equal(calls, 2);
    now += 60_001; healthy = true;
    assert.equal(await count(), 42); assert.equal(calls, 3);
  } finally { globalThis.fetch = original; Date.now = originalNow; }
});
