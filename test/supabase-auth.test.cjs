const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const ts = require('typescript');
const { setImmediate: turn } = require('node:timers/promises');

const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../shared/supabase-auth.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const context = { exports: {}, URL, Request, Response, AbortController, Date, Math, setTimeout, clearTimeout, globalThis };
vm.runInNewContext(compiled, context);
const { createAuthFetch, createSessionTokenGetter } = context.exports;
const base = 'https://auth.example.test';
const refresh = `${base}/auth/v1/token?grant_type=refresh_token`;
const request = { method: 'POST', body: JSON.stringify({ refresh_token: 'fixture' }) };
function storage() {
  const data = new Map();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
}

for (const status of [429, 500, 502, 503, 504, 520, 521, 524]) {
  test(`refresh ${status}: one network request, retryable response, shared cooldown across reloads`, async () => {
    let now = 1_000_000, calls = 0;
    const persisted = storage();
    const options = { storage: persisted, now: () => now, random: () => 0,
      fetch: async () => { calls++; return Response.json({ message: 'Temporary outage' }, { status }); } };
    const fetcher = createAuthFetch(base, options);
    assert.equal((await fetcher(refresh, request)).status, 503);
    const attempts = await Promise.all(Array.from({ length: 30 }, () => fetcher(refresh, request)));
    assert.ok(attempts.every(r => r.status === 503));
    assert.equal(calls, 1);
    const reloaded = createAuthFetch(base, options);
    assert.equal((await reloaded(refresh, request)).headers.get('retry-after'), '30');
    assert.equal(calls, 1);
    now += 30_001;
    assert.equal((await reloaded(refresh, request)).headers.get('retry-after'), '60');
    assert.equal(calls, 2);
    now += 60_001;
    assert.equal((await reloaded(refresh, request)).headers.get('retry-after'), '120');
    assert.equal(calls, 3);
  });
}

test('Retry-After is respected; interactive login is usable during cooldown and clears it on success', async () => {
  let now = 1_000_000, calls = 0;
  const fetcher = createAuthFetch(base, { now: () => now, random: () => 0, storage: storage(), fetch: async () => {
    calls++;
    return calls === 1 ? Response.json({}, { status: 429, headers: { 'Retry-After': '180' } }) : Response.json({ ok: true });
  } });
  assert.equal((await fetcher(refresh, request)).headers.get('retry-after'), '180');
  now += 60_000;
  assert.equal((await fetcher(refresh, request)).status, 503);
  assert.equal(calls, 1);
  assert.equal((await fetcher(`${base}/auth/v1/token?grant_type=password`, request)).status, 200);
  assert.equal((await fetcher(refresh, request)).status, 200);
  assert.equal(calls, 3);
});

test('rejected credentials and interactive rate limits retain their original status and body', async () => {
  for (const status of [400, 401, 403, 429]) {
    const fetcher = createAuthFetch(base, { fetch: async () => Response.json({ code: 'fixture' }, { status }) });
    const url = status === 429 ? `${base}/auth/v1/otp` : refresh;
    const res = await fetcher(url, request);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { code: 'fixture' });
  }
});

test('non-Auth requests bypass the wrapper unchanged', async () => {
  const response = new Response('audio');
  const options = { signal: new AbortController().signal };
  const fetcher = createAuthFetch(base, { fetch: async (url, init) => { assert.equal(init, options); return response; } });
  assert.equal(await fetcher(`${base}/storage/v1/object/test`, options), response);
  assert.equal(await fetcher('https://another.example.test/auth/v1/token', options), response);
});

test('stalled Auth body is aborted by the deadline after headers arrive', async () => {
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = `http://127.0.0.1:${server.address().port}`;
    const fetcher = createAuthFetch(local, { timeoutMs: 100 });
    const start = Date.now();
    assert.equal((await fetcher(`${local}/auth/v1/settings`)).status, 503);
    assert.ok(Date.now() - start < 1500);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('explicit caller cancellation does not open a refresh outage circuit', async () => {
  let calls = 0;
  const fetcher = createAuthFetch(base, { fetch: async () => { calls++; return Response.json({ ok: true }); } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetcher(refresh, { ...request, signal: controller.signal }));
  assert.equal((await fetcher(refresh, request)).status, 200);
  assert.equal(calls, 1);
});

test('token access relies on SDK refresh timing and shares concurrent forced refreshes', async () => {
  let reads = 0, refreshes = 0;
  let session = { access_token: 'first', expires_at: Date.now() / 1000 + 200 };
  const getter = createSessionTokenGetter({ auth: {
    getSession: async () => { reads++; await turn(); return { data: { session }, error: null }; },
    refreshSession: async () => { refreshes++; await turn(); session = { access_token: 'renewed' }; return { data: { session }, error: null }; },
  } });
  assert.ok((await Promise.all(Array.from({ length: 30 }, () => getter()))).every(t => t === 'first'));
  assert.equal(reads, 1); assert.equal(refreshes, 0);
  assert.ok((await Promise.all(Array.from({ length: 30 }, () => getter(true)))).every(t => t === 'renewed'));
  assert.equal(refreshes, 1);
  await getter(true); assert.equal(refreshes, 1);
  session = null;
  assert.equal(await getter(true), undefined); assert.equal(refreshes, 1);
  session = { access_token: 'another-account' };
  await getter(true); assert.equal(refreshes, 2);
});

test('forced refresh failures are shared and do not discard a still-valid SDK session', async () => {
  let calls = 0;
  const failure = new Error('temporarily unavailable');
  const getter = createSessionTokenGetter({ auth: {
    getSession: async () => ({ data: { session: { access_token: 'still-valid' } }, error: null }),
    refreshSession: async () => { calls++; return { data: { session: null }, error: failure }; },
  } });
  await assert.rejects(getter(true), failure);
  await assert.rejects(getter(true), failure);
  assert.equal(calls, 1);
  assert.equal(await getter(), 'still-valid');
});

for (const sdkPath of ['../node_modules/@supabase/supabase-js', '../arcod-player/node_modules/@supabase/supabase-js']) {
  for (const status of [429, 520, 524]) {
    test(`real SDK ${sdkPath}: ${status} preserves session, invalid refresh token removes it`, async () => {
      const { createClient } = require(sdkPath);
      const persisted = storage(), sessionKey = `test-auth-${status}`;
      const clock = Date.now;
      let time = clock(), calls = 0, responseStatus = status;
      Date.now = () => time;
      const user = { id: 'fixture-user', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: new Date().toISOString() };
      persisted.setItem(sessionKey, JSON.stringify({ access_token: 'fixture-token', refresh_token: 'fixture-refresh', expires_at: time / 1000 + 3600, user }));
      let client;
      try {
        const fetcher = createAuthFetch(base, { storage: persisted, random: () => 0, fetch: async () => {
          calls++;
          // Advance beyond the SDK retry window, without a 30s real-time sleep.
          time += 31_000;
          return Response.json({ message: 'fixture failure', code: 'refresh_token_not_found' }, {
            status: responseStatus, headers: { 'x-supabase-api-version': '2024-01-01' },
          });
        } });
        client = createClient(base, 'public-fixture-key', {
          global: { fetch: fetcher }, auth: { storage: persisted, storageKey: sessionKey, autoRefreshToken: false, detectSessionInUrl: false },
        });
        await client.auth.initialize();
        const result = await client.auth.refreshSession();
        assert.equal(result.error.name, 'AuthRetryableFetchError');
        assert.equal(calls, 1);
        assert.ok(persisted.getItem(sessionKey), 'transient outage must not remove the session');
        assert.equal((await client.auth.getSession()).data.session.access_token, 'fixture-token');
        time += 31_000;
        responseStatus = 400;
        const rejected = await client.auth.refreshSession();
        assert.equal(rejected.error.status, 400);
        assert.equal(persisted.getItem(sessionKey), null, 'genuine refresh rejection still signs out');
      } finally {
        await client?.auth.stopAutoRefresh();
        Date.now = clock;
      }
    });
  }
}
