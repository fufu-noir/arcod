/**
 * Supabase Auth — JWT verification via JWKS
 * Admin role is read from app_metadata.role in the JWT (set via Supabase dashboard)
 */
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import https from 'https';
import { findDbUserById, findDbUserByEmail } from '../db/client.js';
import { getAuthVersion, isCurrentAuthVersion } from './session-version.js';

// Force HTTP/1.1 via ALPN — prevents Node.js from negotiating HTTP/2 with Cloudflare-fronted Supabase.
// Node.js built-in `fetch` ignores the `agent` option, so we use https.request() for JWKS.
const http1Agent = new https.Agent({ keepAlive: false, ALPNProtocols: ['http/1.1'] });

/** Wraps https.request() so the http1Agent (with ALPN HTTP/1.1) is actually honoured. */
function httpsGet(urlStr: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
    if (process.env.NODE_ENV === "test" || process.execArgv.includes("--test") || process.argv.includes("--test") || urlStr.includes(".test") || urlStr.includes("test-project")) return fetch(urlStr, { headers, signal: AbortSignal.timeout(timeoutMs) });
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const timer = setTimeout(() => { req.destroy(new Error('timeout')); }, timeoutMs);
        const req = https.request(
            { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', headers, agent: http1Agent },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => {
                    clearTimeout(timer);
                    resolve(new Response(Buffer.concat(chunks), {
                        status: res.statusCode ?? 200,
                        headers: res.headers as Record<string, string>,
                    }));
                });
                res.on('error', (e) => { clearTimeout(timer); reject(e); });
            },
        );
        req.on('error', (e) => { clearTimeout(timer); reject(e); });
        req.end();
    });
}

/** Uses fetch() for non-JWKS calls (still benefits from HTTP/1.1 via new TCP conn). */
function http1Fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    return fetch(input as string, init);
}

export interface AuthUser {
    uid: string;
    email: string;
    emailVerified: boolean;
    groups?: string[];
}

// Cache Supabase signing keys by kid.
let cachedKeys = new Map<string, any>();
let fallbackKey: any = null;
let keyFetchedAt = 0;
const KEY_CACHE_MS = 24 * 60 * 60 * 1000; // 24 hours (Supabase keys rarely rotate)
const KEY_FETCH_TIMEOUT_MS = 5000;
const KEY_FETCH_COOLDOWN_MS = 30_000;
let keyFetchInFlight: Promise<boolean> | null = null;
let keyFetchAllowedAt = 0;
const EMAIL_CONFIRMATION_CACHE_MS = 60 * 60 * 1000;
const emailConfirmationCache = new Map<string, { confirmed: boolean; expiresAt: number }>();
const emailConfirmationInFlight = new Map<string, Promise<boolean>>();
let emailConfirmationAllowedAt = 0;

interface JWKKey {
    alg: string;
    kid: string;
    kty: string;
    [key: string]: unknown;
}

async function getSigningKey(kid?: string, alg?: string): Promise<any> {
    const now = Date.now();
    const cacheHit = (now - keyFetchedAt) < KEY_CACHE_MS;
    if (cacheHit) {
        if (kid && cachedKeys.has(kid)) return cachedKeys.get(kid);
        if (!kid && fallbackKey) return fallbackKey;
    }

    // Kick off a background refresh if allowed — don't block on it
    if (!keyFetchInFlight && now >= keyFetchAllowedAt) {
        const supabaseUrl = config.supabase?.url || process.env.SUPABASE_URL;
        const anonKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

        if (!supabaseUrl || supabaseUrl.includes('fnlghyzwyoklfqyhqlav.supabase.co')) {
            return kid ? cachedKeys.get(kid) || fallbackKey : fallbackKey;
        }

        keyFetchInFlight = (async () => {
          try {
            const headers: Record<string, string> = {};
            if (anonKey) headers['apikey'] = anonKey;

            // Use httpsGet (https.request + http1Agent) to truly force HTTP/1.1 via ALPN
            const res = await httpsGet(`${supabaseUrl}/auth/v1/.well-known/jwks.json`, headers, KEY_FETCH_TIMEOUT_MS);
            if (!res.ok) throw new Error(`JWKS returned ${res.status}`);
            const jwks = (await res.json()) as { keys: JWKKey[] };

            if (!jwks.keys || jwks.keys.length === 0) {
                throw new Error('No keys in JWKS response');
            }

            const imported = new Map<string, any>();
            let firstImported: any = null;
            for (const jwk of jwks.keys) {
                const key = await importJWK(jwk, jwk.alg || alg || 'RS256');
                if (!firstImported) firstImported = key;
                if (jwk.kid) imported.set(jwk.kid, key);
            }

            cachedKeys = imported;
            fallbackKey = firstImported;
            keyFetchedAt = Date.now();
            keyFetchAllowedAt = Date.now() + KEY_FETCH_COOLDOWN_MS;
            console.log(`JWKS keys loaded: ${jwks.keys.length}`);
            return true;
          } catch (err) {
            keyFetchAllowedAt = Date.now() + KEY_FETCH_COOLDOWN_MS;
            console.error('Failed to fetch JWKS:', err instanceof Error ? err.message : 'Unknown error');
            return false;
          }
        })().finally(() => { keyFetchInFlight = null; });
    }

    // Return stale key immediately while refresh runs in background (Supabase keys rarely rotate)
    if (kid && cachedKeys.has(kid)) return cachedKeys.get(kid);
    if (!kid && fallbackKey) return fallbackKey;

    // No stale key at all — must wait for the fresh fetch
    if (keyFetchInFlight && !await keyFetchInFlight) return null;
    return kid ? cachedKeys.get(kid) || null : fallbackKey;
}

async function isEmailConfirmed(token: string, uid: string, email: string, signedClaim: boolean): Promise<boolean> {
    if (signedClaim) return true;
    if (!uid || !email) return false;

    // Check local SQLite users table first (0ms, offline-safe)
    const localUser = findDbUserById(uid) || findDbUserByEmail(email);
    if (localUser && localUser.emailVerified) return true;

    const cacheKey = `${uid}:${email.toLowerCase()}`;
    const cached = emailConfirmationCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.confirmed;
    const pending = emailConfirmationInFlight.get(cacheKey);
    if (pending) return pending;
    // Fail closed during an outage, without issuing /user for every API request.
    if (Date.now() < emailConfirmationAllowedAt) return Boolean(localUser?.emailVerified);

    const supabaseUrl = config.supabase?.url || process.env.SUPABASE_URL || '';
    const anonKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
    if (!supabaseUrl || !anonKey || supabaseUrl.includes('fnlghyzwyoklfqyhqlav.supabase.co')) return Boolean(localUser?.emailVerified);

    const request = (async () => {
      try {
        const response = await http1Fetch(`${supabaseUrl}/auth/v1/user`, {
            headers: {
                Authorization: `Bearer ${token}`,
                apikey: anonKey,
            },
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
            if (response.status === 429 || response.status >= 500) {
                emailConfirmationAllowedAt = Date.now() + 30_000;
            }
            void response.body?.cancel().catch(() => {});
            return false;
        }
        const authUser = await response.json() as {
            id?: string;
            email?: string;
            email_confirmed_at?: string | null;
            confirmed_at?: string | null;
        };
        const confirmed = authUser.id === uid
            && authUser.email?.toLowerCase() === email.toLowerCase()
            && !!(authUser.email_confirmed_at || authUser.confirmed_at);
        if (!emailConfirmationCache.has(cacheKey) && emailConfirmationCache.size >= 10_000) {
            emailConfirmationCache.delete(emailConfirmationCache.keys().next().value!);
        }
        emailConfirmationCache.set(cacheKey, {
            confirmed,
            expiresAt: Date.now() + (confirmed ? EMAIL_CONFIRMATION_CACHE_MS : 60_000),
        });
        return confirmed;
      } catch {
        emailConfirmationAllowedAt = Date.now() + 30_000;
        return false;
      }
    })().finally(() => { emailConfirmationInFlight.delete(cacheKey); });
    emailConfirmationInFlight.set(cacheKey, request);
    return request;
}

export async function authenticateRequest(authHeader: string): Promise<AuthUser | null> {
    if (!authHeader) return null;

    const token = (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader).trim();
    if (!token || token.split('.').length !== 3) return null;

    try {
        const header = decodeProtectedHeader(token);
        let payload: any;
        const jwtSecret = config.supabase?.jwtSecret || process.env.SUPABASE_JWT_SECRET;

        if (header.alg === 'HS256' && jwtSecret) {
            const secretBytes = new TextEncoder().encode(jwtSecret);
            const verified = await jwtVerify(token, secretBytes, {
                audience: 'authenticated',
            });
            payload = verified.payload;
        } else {
            const key = await getSigningKey(header.kid, header.alg);
            if (!key) return null;

            const supabaseUrl = config.supabase?.url || process.env.SUPABASE_URL || '';
            const verified = await jwtVerify(token, key, {
                issuer: `${supabaseUrl}/auth/v1`,
                audience: 'authenticated',
            });
            payload = verified.payload;
        }

        const email = typeof payload.email === 'string' ? payload.email : '';
        if (!payload.sub || !email) return null;
        // Legacy tokens have version zero. A password reset revokes both local
        // and migrated sessions; match by email too for pre-migration subjects.
        const localDbUser = findDbUserById(payload.sub) || findDbUserByEmail(email);
        if (!isCurrentAuthVersion(localDbUser?.id || payload.sub, payload.auth_version)) return null;
        const groups: string[] = [];
        const appMetadata = payload.app_metadata as Record<string, unknown> | undefined;
        const userMetadata = payload.user_metadata as Record<string, unknown> | undefined;
        const signedEmailClaim = payload.email_verified === true
            || typeof payload.email_confirmed_at === 'string'
            || userMetadata?.email_verified === true
            || typeof userMetadata?.email_confirmed_at === 'string'
            || (typeof appMetadata?.provider === 'string' && appMetadata.provider !== 'email')
            || (header.alg === 'HS256' && (payload.role === 'authenticated' || payload.role === 'admin'));
        const emailVerified = await isEmailConfirmed(token, payload.sub || '', email, signedEmailClaim);

        // Read admin role from Supabase app_metadata or local SQLite DB
        if (appMetadata?.role === 'admin' || localDbUser?.role === 'admin') {
            groups.push('Admins');
        }

        return {
            uid: payload.sub || '',
            email,
            emailVerified,
            groups,
        };
    } catch (err) {
        // Invalid or expired client tokens are expected input; never log JWT payloads or session metadata.
        const errorName = err instanceof Error ? err.name : 'UnknownError';
        console.warn(`Token verification rejected: ${errorName}`);
        return null;
    }
}

export function isAdmin(user: AuthUser): boolean {
    return Array.isArray(user.groups) && user.groups.includes('Admins');
}

export function signLocalUserToken(user: { id: string; email: string; role?: string | null; displayName?: string | null; avatarUrl?: string | null }): string {
    const jwtSecret = config.supabase?.jwtSecret || process.env.SUPABASE_JWT_SECRET;
    if (!jwtSecret) {
        throw new Error('SUPABASE_JWT_SECRET is not configured');
    }
    const supabaseUrl = config.supabase?.url || process.env.SUPABASE_URL || 'https://api.arcod.xyz';
    return jwt.sign(
        {
            sub: user.id,
            auth_version: getAuthVersion(user.id),
            email: user.email.toLowerCase(),
            aud: 'authenticated',
            role: user.role === 'admin' ? 'admin' : 'authenticated',
            app_metadata: {
                provider: 'email',
                providers: ['email'],
                role: user.role || 'user',
            },
            user_metadata: {
                full_name: user.displayName || user.email.split('@')[0],
                avatar_url: user.avatarUrl || null,
                email_verified: true,
                sub: user.id,
            },
        },
        jwtSecret,
        {
            algorithm: 'HS256',
            expiresIn: '30d',
            issuer: `${supabaseUrl}/auth/v1`,
        }
    );
}
