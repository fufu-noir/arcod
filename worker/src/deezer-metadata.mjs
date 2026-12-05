// Private, read-only artist metadata relay. No audio, arbitrary targets, or Qobuz fallback.
const MAX_BODY_BYTES = 256 * 1024

function json(body, status = 200, headers = {}) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  })
}

async function authorized(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return false
  const supplied = request.headers.get('Authorization') || ''
  const encoder = new TextEncoder()
  const [a, b] = await Promise.all([supplied, `Bearer ${secret}`].map(value =>
    crypto.subtle.digest('SHA-256', encoder.encode(value))))
  const left = new Uint8Array(a)
  const right = new Uint8Array(b)
  let mismatch = 0
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i]
  return mismatch === 0
}

export function buildDeezerTarget(incoming) {
  incoming = new URL(incoming)
  if (incoming.pathname.startsWith('/_internal/deezer/')) {
    incoming.pathname = incoming.pathname.slice('/_internal/deezer'.length)
  }
  const search = incoming.pathname === '/search/artist'
  if (!search && !/^\/artist\/[1-9]\d{0,18}\/related$/.test(incoming.pathname)) return null
  const allowed = search ? ['q', 'limit'] : ['limit']
  if ([...incoming.searchParams.keys()].some(key => !allowed.includes(key))) return null
  if (allowed.some(key => incoming.searchParams.getAll(key).length > 1)) return null
  const limit = incoming.searchParams.get('limit') || (search ? '12' : '10')
  if (!/^\d{1,2}$/.test(limit) || Number(limit) < 1 || Number(limit) > 25) return null
  const target = new URL(incoming.pathname, 'https://api.deezer.com')
  if (search) {
    const name = (incoming.searchParams.get('q') || '').trim().normalize('NFC')
    if (!name || name.length > 200) return null
    target.searchParams.set('q', name)
  }
  target.searchParams.set('limit', String(Number(limit)))
  return target
}

async function readMetadata(response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Empty response')
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) throw new Error('Metadata too large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return JSON.parse(new TextDecoder().decode(bytes))
}

export default {
  async fetch(request, env, ctx) {
    if (!await authorized(request, env.DEEZER_RELAY_SECRET)) {
      return json({ error: 'Unauthorized' }, 401)
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' })
    const target = buildDeezerTarget(new URL(request.url))
    if (!target) return json({ error: 'Invalid artist metadata request' }, 400)

    // Cache only public Deezer data, after authentication, never caller headers.
    const cacheUrl = new URL('/_internal/deezer' + target.pathname + target.search, new URL(request.url).origin)
    const cacheKey = new Request(cacheUrl)
    const cached = await caches.default.match(cacheKey)
    if (cached) return cached
    try {
      const upstream = await fetch(target, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: { Accept: 'application/json', 'User-Agent': 'ARCOD artist metadata (+https://player.arcod.xyz)' },
      })
      if (!upstream.ok) {
        await upstream.body?.cancel()
        return json({ error: 'Deezer metadata unavailable', code: 'DEEZER_UNAVAILABLE' }, 503)
      }
      const metadata = await readMetadata(upstream)
      if (metadata?.error || !Array.isArray(metadata?.data)) {
        return json({ error: 'Invalid Deezer metadata response', code: 'DEEZER_UNAVAILABLE' }, 502)
      }
      const response = json(metadata, 200, {
        'Cache-Control': `public, max-age=${metadata.data.length ? 21600 : 300}`,
        'X-Artist-Source': 'deezer',
      })
      ctx.waitUntil(caches.default.put(cacheKey, response.clone()))
      return response
    } catch {
      return json({ error: 'Deezer metadata unavailable', code: 'DEEZER_UNAVAILABLE' }, 502)
    }
  },
}
