type Fetcher = typeof fetch;
type CooldownStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface AuthFetchOptions {
  fetch?: Fetcher;
  storage?: CooldownStorage;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;
}

/** Bound Auth requests and slow automatic refresh retries during an outage.
 * The timestamp is shared across tabs/reloads; no credentials are stored here.
 * Interactive login/OTP requests are not blocked by the refresh circuit.
 */
export function createAuthFetch(supabaseUrl: string, options: AuthFetchOptions = {}): Fetcher {
  const authUrl = new URL('/auth/v1/', supabaseUrl);
  const key = `arcod:auth-retry:${authUrl.origin}`;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const upstream = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let until = 0;
  let failures = 0;

  function storage(): CooldownStorage | undefined {
    try { return options.storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined); }
    catch { return undefined; }
  }

  function readCooldown() {
    try {
      const value = JSON.parse(storage()?.getItem(key) || 'null');
      if (value && Number.isFinite(value.until) && value.until > now() && value.until <= now() + 300_000) {
        until = Math.max(until, value.until);
        failures = Math.max(failures, Math.min(3, Number(value.failures) || 0));
      }
    } catch { /* Private browsing or invalid storage must not prevent login. */ }
  }

  function clearCooldown() {
    until = 0;
    failures = 0;
    try { storage()?.removeItem(key); } catch { /* Use the in-memory circuit. */ }
  }

  function fail(retryAfter: string | null = null) {
    failures = Math.min(failures + 1, 3);
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    const serverDelay = Number.isFinite(seconds)
      ? seconds * 1_000
      : retryAfter ? Date.parse(retryAfter) - now() : 0;
    const delay = Math.min(300_000, Math.max(
      30_000 * 2 ** (failures - 1) * (1 + random() * 0.2),
      Number.isFinite(serverDelay) ? serverDelay : 0,
    ));
    until = now() + delay;
    try { storage()?.setItem(key, JSON.stringify({ until, failures })); } catch { /* Memory fallback. */ }
  }

  function unavailable() {
    // Supabase treats 503 as retryable and keeps the stored session. Passing
    // Cloudflare 520/521/524 or a refresh 429 through can instead discard it.
    return new Response(JSON.stringify({ message: 'Sign-in service temporarily unavailable. Please try again shortly.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(Math.max(1, Math.ceil((until - now()) / 1_000))) },
    });
  }

  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== authUrl.origin || !url.pathname.startsWith(authUrl.pathname)) return upstream(input, init);
    const isRefresh = url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token';
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (callerSignal?.aborted) throw callerSignal.reason;
    if (isRefresh) {
      readCooldown();
      if (until > now()) return unavailable();
    }

    const controller = new AbortController();
    const abort = () => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await upstream(input, { ...init, signal: controller.signal });
      if (response.status >= 500 || (isRefresh && response.status === 429)) {
        if (isRefresh) fail(response.headers.get('Retry-After'));
        void response.body?.cancel().catch(() => {});
        return unavailable();
      }
      // Auth JSON bodies also need the deadline: receiving headers alone is not
      // enough if the response stream stalls. Non-Auth streams are untouched.
      const body = await response.arrayBuffer();
      if (response.ok && url.pathname === '/auth/v1/token') clearCooldown();
      return new Response(body.byteLength ? body : null, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      if (isRefresh) fail();
      return unavailable();
    } finally {
      clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', abort);
    }
  };
}

interface Session {
  access_token: string;
  expires_at?: number;
}
interface SessionResult { data: { session: Session | null }; error: unknown }
interface AuthClient {
  auth: {
    getSession(): Promise<SessionResult>;
    refreshSession(): Promise<SessionResult>;
  };
}

/** getSession already refreshes near expiry. Only force a refresh after a 401,
 * coalescing concurrent callers and suppressing repeated refreshes for 30s.
 * Always read the current SDK session so account switches never reuse a token.
 */
export function createSessionTokenGetter(client: AuthClient) {
  let sessionInFlight: Promise<SessionResult> | null = null;
  let refreshInFlight: Promise<string | undefined> | null = null;
  let lastToken: string | undefined;
  let lastTokenCachedUntil = 0;
  let lastError: unknown;
  let refreshAllowedAt = 0;

  return async (forceRefresh = false): Promise<string | undefined> => {
    // Return cached token if valid and requested recently (15s buffer prevents slamming getSession on rapid calls)
    if (!forceRefresh && lastToken && Date.now() < lastTokenCachedUntil) {
      return lastToken;
    }

    if (!sessionInFlight) {
      sessionInFlight = client.auth.getSession().finally(() => { sessionInFlight = null; });
    }
    const { data, error } = await sessionInFlight;
    if (error) throw error;
    const session = data.session;
    if (!session) { lastToken = undefined; lastTokenCachedUntil = 0; lastError = undefined; refreshAllowedAt = 0; return undefined; }
    lastToken = session.access_token;
    lastTokenCachedUntil = Date.now() + 15_000;
    if (!forceRefresh) return session.access_token;
    if (refreshInFlight) return refreshInFlight;
    if (session.access_token === lastToken && Date.now() < refreshAllowedAt) {
      if (lastError) throw lastError;
      return session.access_token;
    }
    lastToken = session.access_token;
    lastError = undefined;
    refreshInFlight = (async () => {
      try {
        const refreshed = await client.auth.refreshSession();
        if (refreshed.error) throw refreshed.error;
        lastToken = refreshed.data.session?.access_token;
        return lastToken;
      } catch (error) {
        lastError = error;
        throw error;
      } finally {
        refreshAllowedAt = Date.now() + 30_000;
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };
}
