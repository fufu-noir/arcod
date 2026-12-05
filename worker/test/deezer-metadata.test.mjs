import assert from 'node:assert/strict'
import test from 'node:test'
import relay, { buildDeezerTarget } from '../src/deezer-metadata.mjs'

const secret = 'test-only-artist-metadata-secret-32-characters'
const request = (path, options = {}) => new Request(`https://relay.example${path}`, {
  ...options, headers: { Authorization: `Bearer ${secret}`, Cookie: 'private-cookie', ...options.headers },
})

test('artist relay restricts targets, methods, and parameters', async () => {
  for (const path of ['/fetch?url=https://localhost', '/artist/1', '/artist/1/related?url=x',
    '/search/artist?q=x&callback=alert', '/search/artist?q=x&q=y', '/search/artist?q=x&limit=99',
    '/search/artist', '/artist/../user/me', '//attacker.test/search/artist?q=x']) {
    assert.equal(buildDeezerTarget(new URL(`https://relay.example${path}`)), null, path)
  }
  const target = buildDeezerTarget(new URL('https://relay.example/search/artist?q=Astrid%20S&limit=12'))
  assert.equal(target.origin, 'https://api.deezer.com')
  assert.equal(target.searchParams.get('q'), 'Astrid S')
  assert.equal(buildDeezerTarget(new URL('https://arcod.xyz/_internal/deezer/search/artist?q=Astrid%20S&limit=12')).href, target.href)
  assert.equal((await relay.fetch(request('/search/artist?q=x', { method: 'POST' }), { DEEZER_RELAY_SECRET: secret })).status, 405)
  assert.equal((await relay.fetch(request('/search/artist?q=x'), {})).status, 401)
  assert.equal((await relay.fetch(request('/search/artist?q=x', { headers: { Authorization: 'Bearer wrong' } }), { DEEZER_RELAY_SECRET: secret })).status, 401)
})

test('Deezer-only relay caches successful metadata; never forwards credentials or follows redirects', async () => {
  const realFetch = globalThis.fetch
  const realCaches = globalThis.caches
  const stored = new Map()
  const pending = []
  const ctx = { waitUntil: promise => pending.push(promise) }
  const env = { DEEZER_RELAY_SECRET: secret }
  let calls = 0
  let result = () => Response.json({ data: [{ id: 7841120, name: 'Astrid S', picture_xl: 'https://cdn-images.dzcdn.net/images/artist/fixture/1000.jpg' }] })
  globalThis.caches = { default: {
    match: async key => stored.get(key.url)?.clone(),
    put: async (key, value) => stored.set(key.url, value),
  } }
  globalThis.fetch = async (target, options) => {
    calls++
    assert.equal(new URL(target).hostname, 'api.deezer.com')
    assert.equal(options.redirect, 'manual')
    assert.ok(options.signal)
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    assert.equal(new Headers(options.headers).has('Cookie'), false)
    return result()
  }
  try {
    const res = await relay.fetch(request('/search/artist?q=Astrid%20S'), env, ctx)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-artist-source'), 'deezer')
    assert.equal((await res.json()).data[0].name, 'Astrid S')
    await Promise.all(pending)
    assert.equal((await relay.fetch(request('/search/artist?q=Astrid%20S'), env, ctx)).status, 200)
    assert.equal(calls, 1)
    assert.equal((await relay.fetch(request('/search/artist?q=Astrid%20S', { headers: { Authorization: '' } }), env, ctx)).status, 401)

    for (const fixture of [
      () => new Response('Denied', { status: 403 }),
      () => new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/' } }),
      () => Response.json({ error: { code: 4, message: 'Quota' } }),
      () => new Response('<html>Unavailable</html>'),
      () => new Response('x'.repeat(256 * 1024 + 1)),
    ]) {
      stored.clear()
      result = fixture
      const response = await relay.fetch(request('/search/artist?q=x'), env, ctx)
      assert.ok(response.status >= 500)
      assert.equal((await response.json()).code, 'DEEZER_UNAVAILABLE')
      assert.equal(stored.size, 0, 'failures must never poison the image cache')
    }
    assert.equal(calls, 6, 'one request to Deezer per cache miss, no alternate provider')
  } finally {
    globalThis.fetch = realFetch
    globalThis.caches = realCaches
  }
})
