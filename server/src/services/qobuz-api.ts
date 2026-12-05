/**
 * qobuz api client — routes requests through a proxy to avoid ip bans
 */
import axios, { AxiosError } from 'axios';
import * as crypto from 'crypto';
import { config } from '../config.js';
import { tlsFetchJson, isCurlImpersonateAvailable } from './tls-fetch.js';

const QOBUZ_API_BASE = 'https://www.qobuz.com/api.json/0.2';
const LAMBDA_PROXY_URL = process.env.LAMBDA_PROXY_URL || '';
const PROXY_SECRET = process.env.PROXY_SECRET || '';
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 300;
const REQUEST_TIMEOUT = parseInt(process.env.REQUEST_TIMEOUT || '6000');
const STREAM_URL_CACHE_TTL_MS = 45 * 60 * 1000;
const QOBUZ_NEGATIVE_CACHE_TTL_MS = 60 * 60 * 1000;

const proxyClient = axios.create({ timeout: REQUEST_TIMEOUT });

// A Qobuz subscription allows barely any simultaneous streams, so the cap that matters is
// per account, not global: each token may only have this many calls in flight at once.
// Total capacity is therefore this × the number of active tokens — throughput grows by
// adding accounts, never by letting one account run hotter.
const PER_TOKEN_CONCURRENCY = Math.max(1, Number(process.env.QOBUZ_PER_TOKEN_CONCURRENCY || 2));

const tokenInFlight = new Map<string, number>();
// Requests each account has served since startup. In-flight counts alone are almost always
// zero on a quiet site, so sorting by them is a tie every time and the same account would
// take everything; this counter is what actually keeps the pool evenly used.
const tokenServed = new Map<string, number>();
const slotWaitQueue: (() => void)[] = [];

function inFlightFor(token: string): number {
    return tokenInFlight.get(getQobuzTokenHash(token)) || 0;
}

function servedFor(token: string): number {
    return tokenServed.get(getQobuzTokenHash(token)) || 0;
}

/**
 * A token joining the pool starts level with the least-used account rather than at zero,
 * so a freshly added one isn't flooded with every request until it catches up.
 */
function primeNewTokens(tokens: string[]): void {
    const known = tokens.filter(t => tokenServed.has(getQobuzTokenHash(t)));
    const baseline = known.length > 0
        ? Math.min(...known.map(servedFor))
        : 0;
    for (const token of tokens) {
        const hash = getQobuzTokenHash(token);
        if (!tokenServed.has(hash)) tokenServed.set(hash, baseline);
    }
}

function tryTakeSlot(token: string): boolean {
    const hash = getQobuzTokenHash(token);
    const current = tokenInFlight.get(hash) || 0;
    if (current >= PER_TOKEN_CONCURRENCY) return false;
    tokenInFlight.set(hash, current + 1);
    tokenServed.set(hash, (tokenServed.get(hash) || 0) + 1);
    return true;
}

function releaseSlot(token: string): void {
    const hash = getQobuzTokenHash(token);
    const current = tokenInFlight.get(hash) || 0;
    if (current <= 1) tokenInFlight.delete(hash);
    else tokenInFlight.set(hash, current - 1);
    // Wake one waiter; it re-picks a token, so a freed slot on any account unblocks work.
    const next = slotWaitQueue.shift();
    if (next) next();
}

/** Stable identity for a caller, used to keep them on one Qobuz account. */
function affinityKeyFor(ctx?: QobuzRequestContext): string | null {
    return ctx?.userId || ctx?.userEmail || ctx?.ip || null;
}

function hash32(value: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
        h ^= value.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    // FNV-1a leaves its high bits weakly mixed, and rendezvous hashing compares exactly
    // those — without this avalanche the split across a small pool ran 2:1, which would
    // burn the overloaded account first. Measured spread with it: within 8%.
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b);
    h ^= h >>> 16;
    return h >>> 0;
}

/**
 * Rendezvous hashing rather than `hash % length`: when an account dies, only the callers
 * pinned to *it* move, instead of the whole user base reshuffling across every account.
 */
function pickPinnedToken(key: string, candidates: string[]): string {
    let best = candidates[0];
    let bestScore = -1;
    for (const token of candidates) {
        const score = hash32(`${key}|${getQobuzTokenHash(token)}`);
        if (score > bestScore) {
            bestScore = score;
            best = token;
        }
    }
    return best;
}

/**
 * Pick an active token that still has a free slot and reserve it.
 * Waits when every account is already at its cap rather than overloading one.
 *
 * Callers are pinned to one account. Spreading a single visitor's requests across every
 * account is what let Qobuz group them: it saw several "subscribers" in different countries
 * open the same album within milliseconds, all day, and revoked the whole set at once —
 * every ban in five weeks of telemetry killed the entire pool, never one account alone.
 */
async function acquireTokenSlot(excludeTokens?: Set<string>, affinity?: string | null): Promise<string> {
    for (;;) {
        const candidates = getRotationTokens(excludeTokens);
        if (candidates.length === 0) {
            throw new Error('No healthy Qobuz tokens available — add or reset tokens in admin panel');
        }
        primeNewTokens(candidates);

        // Honour the pin whenever that account has room. Under normal load it almost always
        // does, so interleaving becomes the rare exception instead of the rule; falling back
        // when it's saturated keeps latency bounded, which matters more than a perfect pin.
        if (affinity) {
            const pinned = pickPinnedToken(affinity, candidates);
            if (tryTakeSlot(pinned)) {
                markQobuzTokenUsed(pinned);
                return pinned;
            }
        }

        // Least busy first so nobody gets overloaded, then least used overall so the
        // totals stay close together instead of one account carrying the whole site.
        const sorted = [...candidates].sort((a, b) => {
            const byLoad = inFlightFor(a) - inFlightFor(b);
            if (byLoad !== 0) return byLoad;
            return servedFor(a) - servedFor(b);
        });
        for (const token of sorted) {
            if (tryTakeSlot(token)) {
                markQobuzTokenUsed(token);
                return token;
            }
        }
        await new Promise<void>(resolve => slotWaitQueue.push(resolve));
    }
}

function getRotationTokens(excludeTokens?: Set<string>): string[] {
    const rotation = getRotationQobuzTokens();
    const pool = rotation.length > 0 ? rotation : getActiveQobuzTokens();
    const usable = excludeTokens ? pool.filter(t => !excludeTokens.has(t)) : pool;
    return usable.length > 0 ? usable : pool;
}

function encryptPayload(data: Record<string, string>): string {
    const key = Buffer.from(PROXY_SECRET, 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = JSON.stringify(data);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function resolveAppCredentials(token: string): { appId: string; appSecret: string } {
    const perToken = getAppCredentialForToken(token);
    if (perToken) return perToken;
    const latest = getLatestAutoCredential();
    if (latest) return latest;
    return { appId: config.qobuz.appId, appSecret: config.qobuz.secret };
}

/**
 * Build the relay call that fetches CDN audio from the account's own public IP.
 * Without this the bytes would come from the VPS address for every account, which is
 * exactly the shared fingerprint that lets Qobuz group and revoke the whole pool.
 * Returns null when no relay is configured, so callers fall back to a direct fetch.
 */
export function getRelayFetchTarget(fileUrl: string, egressId?: number | null): { url: string; headers: Record<string, string> } | null {
    const relayUrl = process.env.RELAY_FETCH_URL || '';
    if (!relayUrl || !/^[a-f0-9]{64}$/i.test(PROXY_SECRET)) return null;
    const payload: Record<string, string> = {
        _ts: String(Math.floor(Date.now() / 1000)),
        url: fileUrl,
    };
    if (egressId !== null && egressId !== undefined) payload.egress_id = String(egressId);
    return { url: relayUrl, headers: { 'X-Encrypted-Auth': encryptPayload(payload) } };
}

/**
 * Public URL that lets the browser pull audio straight from the relay.
 * The bytes then travel Qobuz → relay → user at the relay's line speed, instead of being
 * squeezed through the VPS, while Qobuz still only sees this account's dedicated IP.
 * Returns null when no public relay is configured, so callers keep the VPS byte proxy.
 */
export function buildRelayStreamUrl(fileUrl: string, egressId?: number | null, ttlSeconds = 3600): string | null {
    const base = process.env.PUBLIC_RELAY_URL || '';
    if (!base || !/^[a-f0-9]{64}$/i.test(PROXY_SECRET)) return null;
    const payload: Record<string, string> = {
        _ts: String(Math.floor(Date.now() / 1000)),
        exp: String(Math.floor(Date.now() / 1000) + ttlSeconds),
        url: fileUrl,
    };
    if (egressId !== null && egressId !== undefined) payload.egress_id = String(egressId);
    return `${base.replace(/\/+$/, '')}/stream?t=${encodeURIComponent(encryptPayload(payload))}`;
}

function proxyConfigurationError(message: string): Error {
    const error = new Error(message);
    (error as any).isPermanent = true;
    return error;
}

// Each token leaves through one of two exit points:
//   - 'local' = direct from the VPS (the default)
//   - 'relay' = the egress relay at LAMBDA_PROXY_URL, only when one is configured
import { getQobuzTokenEgressRoute } from '../db/client.js';
import { fingerprintForToken, fingerprintHeaders } from './qobuz-fingerprint.js';

const LOCAL_EGRESS_ENV = new Set(
    (process.env.LOCAL_EGRESS_TOKEN_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
);

/** Routes a token can be assigned to with the current configuration. */
export function availableEgressRoutes(): string[] {
    return LAMBDA_PROXY_URL ? ['local', 'relay'] : ['local'];
}

async function qobuzGet(path: string, params: Record<string, any>, headers: Record<string, string>, forceRoute?: string): Promise<any> {
    const token = headers['X-User-Auth-Token'] || '';
    const egressId = token ? getQobuzTokenEgressId(token) : null;

    // Determine which egress route this token uses. A token that is not in the pool yet has
    // no row, so callers vetting a new token pass the route explicitly.
    const route = forceRoute ?? (egressId !== null
        ? (LOCAL_EGRESS_ENV.has(String(egressId)) ? 'local' : getQobuzTokenEgressRoute(egressId))
        : 'local');
    // One fixed identity per account, applied identically on every egress path.
    const fingerprint = fingerprintForToken(token ? getQobuzTokenHash(token) : null, route);

    // Direct path: call Qobuz from the VPS itself, no relay. Different ASN, different IP.
    if (route === 'local') {
        const qobuzHeaders: Record<string, string> = fingerprintHeaders(fingerprint);
        if (token) qobuzHeaders['X-User-Auth-Token'] = token;
        if (headers['X-App-Country']) qobuzHeaders['X-App-Country'] = headers['X-App-Country'];
        if (params.app_id) qobuzHeaders['X-App-Id'] = String(params.app_id);
        const { app_id, ...queryParams } = params;
        const qs = new URLSearchParams(queryParams as Record<string, string>).toString();
        const fullUrl = `${QOBUZ_API_BASE}/${path.replace(/^\//, '')}${qs ? '?' + qs : ''}`;

        if (await isCurlImpersonateAvailable()) {
            const { status, data } = await tlsFetchJson(fullUrl, { headers: qobuzHeaders, timeout: Math.ceil(REQUEST_TIMEOUT / 1000) });
            if (status >= 400) {
                const err: any = new Error(data?.message || `HTTP ${status}`);
                err.response = { status, data };
                err.isAxiosError = true;
                throw err;
            }
            return data;
        }
        const response = await proxyClient.get(fullUrl, { headers: qobuzHeaders, timeout: REQUEST_TIMEOUT });
        return response.data;
    }

    // Relay path: encrypted, dedicated IP per account via the egress relay.
    {
        if (!LAMBDA_PROXY_URL) {
            throw proxyConfigurationError(`Qobuz egress route "${route}" needs LAMBDA_PROXY_URL, which is not configured`);
        }
        if (!/^[a-f0-9]{64}$/i.test(PROXY_SECRET)) {
            throw proxyConfigurationError('Qobuz proxy encryption key is not configured');
        }
        const sensitiveHeaders: Record<string, string> = {
            _ts: String(Math.floor(Date.now() / 1000)),
        };
        const cleanParams = { ...params };

        if (token) {
            sensitiveHeaders['X-User-Auth-Token'] = token;
            if (egressId !== null) sensitiveHeaders['egress_id'] = String(egressId);
        }
        if (headers['X-App-Country']) sensitiveHeaders['X-App-Country'] = headers['X-App-Country'];
        if (cleanParams.app_id) { sensitiveHeaders['app_id'] = String(cleanParams.app_id); delete cleanParams.app_id; }
        sensitiveHeaders['ua'] = fingerprint.ua;
        sensitiveHeaders['platform'] = fingerprint.platform;
        sensitiveHeaders['lang'] = fingerprint.lang;
        if (fingerprint.brands) sensitiveHeaders['brands'] = fingerprint.brands;

        const outHeaders: Record<string, string> = {
            'X-Encrypted-Auth': encryptPayload(sensitiveHeaders),
        };

        const response = await proxyClient.get(LAMBDA_PROXY_URL, {
            params: { path, ...cleanParams },
            headers: outHeaders,
            timeout: REQUEST_TIMEOUT,
        });
        return response.data;
    }
}

import {
    getActiveQobuzTokens,
    getCurrentQobuzToken,
    getNextQobuzToken,
    getRotationQobuzTokens,
    getQobuzTokenEgressId,
    markQobuzTokenUsed,
    incrementTokenStat,
    recordQobuzRequestEvent,
    getQobuzTokenHash,
    updateQobuzTokenCheck,
    getQobuzCachedResponse,
    setQobuzCachedResponse,
    getQobuzCachedStreamUrl,
    setQobuzCachedStreamUrl,
    deleteQobuzCachedStreamUrl,
    clearQobuzStreamUrlCache,
    getAppCredentialForToken,
    getLatestAutoCredential,
} from '../db/client.js';

/*
 * Cache lifetimes, by how volatile the data actually is.
 *
 * A single 24h TTL treated a published album — whose tracks, durations and artwork are
 * fixed forever — exactly like a search, which has to surface new releases the day they
 * appear. Re-fetching immutable records daily was spending token budget for nothing.
 *
 * Searches keep the short TTL on purpose: they are the one place a brand-new track has to
 * show up quickly.
 */
const QOBUZ_METADATA_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Published albums and tracks never change. Kept a month; a redeploy clears them anyway. */
const QOBUZ_IMMUTABLE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Artist pages and discographies change only when something new is released. */
const QOBUZ_ARTIST_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/** How long a cached response stays valid, from the key it was stored under. */
function cacheTtlFor(cacheKey: string): number {
    if (cacheKey.startsWith('album:') || cacheKey.startsWith('track:')) return QOBUZ_IMMUTABLE_CACHE_TTL_MS;
    if (cacheKey.startsWith('artist:') || cacheKey.startsWith('artist-releases:')) return QOBUZ_ARTIST_CACHE_TTL_MS;
    return QOBUZ_METADATA_CACHE_TTL_MS;
}
const qobuzCacheInFlight = new Map<string, Promise<any>>();
const streamUrlCache = new Map<string, { value: { url: string; mimeType: string; restrictions?: string[] }; expiresAt: number }>();
const streamUrlCacheInFlight = new Map<string, Promise<{ url: string; mimeType: string; restrictions?: string[] }>>();
const tokenAuthFailures = new Map<string, number[]>();
let qobuzCacheGeneration = 0;

export function clearQobuzMemoryCaches(): { streamUrls: number } {
    qobuzCacheGeneration++;
    const streamUrls = Math.max(streamUrlCache.size, clearQobuzStreamUrlCache());
    streamUrlCache.clear();
    return { streamUrls };
}

function normalizeCachePart(value: unknown): string {
    return String(value ?? '')
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ')
        .toLocaleLowerCase('en-US');
}

function cachedNotFoundError(message: string): Error {
    const error = new Error(message);
    (error as any).isPermanent = true;
    (error as any).httpStatus = 404;
    return error;
}

function makeQobuzCacheKey(namespace: string, parts: Record<string, unknown>): string {
    const normalized = Object.entries(parts)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => `${key}=${normalizeCachePart(value)}`)
        .join('&');
    return `${namespace}:${normalized}`;
}

async function withQobuzMetadataCache<T>(
    cacheKey: string,
    loader: () => Promise<T>,
    telemetry?: { requestType: string; requestContext?: QobuzRequestContext },
): Promise<T> {
    const cached = getQobuzCachedResponse(cacheKey);
    if (cached && typeof cached === 'object' && (cached as any).__arcodNotFound === true) {
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        throw cachedNotFoundError(String((cached as any).message || 'Content not found on Qobuz.'));
    }
    if (cached !== null) {
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        return cached as T;
    }

    const pending = qobuzCacheInFlight.get(cacheKey);
    if (pending) {
        // Deduplicated against a call already in flight — also free of any Qobuz traffic.
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        return pending as Promise<T>;
    }

    const generation = qobuzCacheGeneration;
    const request = loader()
        .then(result => {
            if (generation === qobuzCacheGeneration) {
                setQobuzCachedResponse(cacheKey, result, cacheTtlFor(cacheKey));
            }
            return result;
        })
        .catch(error => {
            if (generation === qobuzCacheGeneration && (error as any)?.httpStatus === 404) {
                setQobuzCachedResponse(cacheKey, {
                    __arcodNotFound: true,
                    message: error instanceof Error ? error.message : 'Content not found on Qobuz.',
                }, QOBUZ_NEGATIVE_CACHE_TTL_MS);
            }
            throw error;
        })
        .finally(() => qobuzCacheInFlight.delete(cacheKey));
    qobuzCacheInFlight.set(cacheKey, request);
    return request;
}

async function withStreamUrlCache(
    cacheKey: string,
    loader: () => Promise<{ url: string; mimeType: string; restrictions?: string[] }>,
    telemetry?: { requestType: string; requestContext?: QobuzRequestContext },
): Promise<{ url: string; mimeType: string; restrictions?: string[] }> {
    const now = Date.now();
    const cached = streamUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        return cached.value;
    }
    if (cached) streamUrlCache.delete(cacheKey);

    const pending = streamUrlCacheInFlight.get(cacheKey);
    if (pending) {
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        return pending;
    }

    // Second level: the entry survived a restart. Warm the in-memory map back up so the
    // next hit on this track doesn't touch sqlite again.
    const persisted = getQobuzCachedStreamUrl(cacheKey);
    if (persisted) {
        streamUrlCache.set(cacheKey, { value: persisted.value, expiresAt: persisted.expiresAt });
        if (telemetry) recordQobuzCacheHit(telemetry.requestType, telemetry.requestContext);
        return persisted.value;
    }

    const generation = qobuzCacheGeneration;
    const request = loader()
        .then(value => {
            if (generation === qobuzCacheGeneration) {
                const expiresAt = Date.now() + STREAM_URL_CACHE_TTL_MS;
                streamUrlCache.set(cacheKey, { value, expiresAt });
                setQobuzCachedStreamUrl(cacheKey, value, expiresAt);
            }
            return value;
        })
        .finally(() => streamUrlCacheInFlight.delete(cacheKey));
    streamUrlCacheInFlight.set(cacheKey, request);
    return request;
}

function sliceSearchResponse(data: any, limit: number): any {
    if (!data || typeof data !== 'object') return data;
    const result = { ...data };
    for (const key of ['albums', 'tracks', 'artists', 'playlists', 'stories']) {
        const section = data[key];
        if (!section || !Array.isArray(section.items)) continue;
        result[key] = { ...section, limit, items: section.items.slice(0, limit) };
    }
    return result;
}

export interface QobuzRequestContext {
    appRoute?: string;
    userId?: string;
    userEmail?: string;
    ip?: string;
    country?: string;
    query?: string;
    clientApp?: 'web' | 'player' | 'stash' | 'desktop';
}

function getHttpStatus(error: unknown): number | undefined {
    const status = (error as AxiosError)?.response?.status;
    return typeof status === 'number' ? status : undefined;
}

function recordQobuzTelemetry(args: {
    context: string;
    token: string;
    status: 'success' | 'error';
    startedAt: number;
    requestContext?: QobuzRequestContext;
    error?: unknown;
}): void {
    const requestType = args.context.replace(/\(.*/, '');
    recordQobuzRequestEvent({
        requestType,
        qobuzPath: requestType,
        appRoute: args.requestContext?.appRoute,
        userId: args.requestContext?.userId,
        userEmail: args.requestContext?.userEmail,
        ip: args.requestContext?.ip,
        country: args.requestContext?.country,
        query: args.requestContext?.query,
        tokenHash: getQobuzTokenHash(args.token),
        status: args.status,
        httpStatus: args.status === 'error' ? getHttpStatus(args.error) : undefined,
        durationMs: Date.now() - args.startedAt,
    });
}

/**
 * Log a request answered from our own cache. No token is involved and Qobuz never sees
 * it, so it carries no tokenHash and stays out of the per-token counters — it exists so
 * the admin history can show the request was served without spending an account.
 */
function recordQobuzCacheHit(requestType: string, requestContext?: QobuzRequestContext): void {
    recordQobuzRequestEvent({
        requestType,
        qobuzPath: requestType,
        appRoute: requestContext?.appRoute,
        userId: requestContext?.userId,
        userEmail: requestContext?.userEmail,
        ip: requestContext?.ip,
        country: requestContext?.country,
        query: requestContext?.query,
        status: 'cached',
        durationMs: 0,
    });
}

async function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryableError(error: AxiosError): boolean {
    if ((error as any).isPermanent) return false;
    if (!(error as any).isAxiosError) return false;
    if (!error.response) return true;
    const s = error.response.status;
    return s === 403 || s === 429 || s >= 500;
}

function shouldRotateToken(error: AxiosError): boolean {
    if (!(error as any).isAxiosError) return false;
    const s = error.response?.status;
    return (
        s === 401 ||
        s === 403
    );
}

function isExplicitAccountBlock(error: AxiosError): boolean {
    const data = error.response?.data as { message?: unknown } | undefined;
    return error.response?.status === 403
        && typeof data?.message === 'string'
        && data.message.trim().toLowerCase() === 'account is blocked';
}

function markTokenAsFailedIfUnhealthy(token: string, context: string, error: AxiosError): boolean {
    const status = error.response?.status;
    if (isExplicitAccountBlock(error)) {
        tokenAuthFailures.delete(getQobuzTokenHash(token));
        // Several in-flight calls can report the same block; persist its failure only once.
        if (getActiveQobuzTokens().includes(token)) {
            updateQobuzTokenCheck(token, 'failed', 'Qobuz HTTP 403: Account is blocked');
        }
        // Waiters must re-check eligibility even when no healthy account remains.
        for (const resume of slotWaitQueue.splice(0)) resume();
        return true;
    }
    if (status !== 401) return false;

    const tokenHash = getQobuzTokenHash(token);
    const now = Date.now();
    const recent = (tokenAuthFailures.get(tokenHash) || []).filter(timestamp => now - timestamp < 60_000);
    recent.push(now);
    tokenAuthFailures.set(tokenHash, recent);

    if (recent.length < 3) {
        updateQobuzTokenCheck(token, 'warning', `Qobuz HTTP 401 in ${context} (${recent.length}/3 within 60s)`);
        return false;
    }

    tokenAuthFailures.delete(tokenHash);
    updateQobuzTokenCheck(token, 'failed', `Three Qobuz HTTP 401 responses within 60s; last seen in ${context}`);
    return true;
}

/**
 * Convert a raw HTTP/technical error into a user-friendly message.
 */
function humanizeError(context: string, error: AxiosError): string {
    const status = error.response?.status;
    const responseData = error.response?.data as any;
    const qobuzMessage = responseData?.message || '';

    if (status === 404) {
        if (context.startsWith('getAlbumInfo')) {
            return 'This album is not available on Qobuz. It may have been removed or is restricted in your region.';
        }
        if (context.startsWith('getTrackInfo')) {
            return 'This track is not available on Qobuz. It may have been removed or is restricted in your region.';
        }
        if (context.startsWith('getTrackFileUrl')) {
            return 'This track cannot be streamed. It may be unavailable in the current region or require a different subscription tier.';
        }
        return `Content not found on Qobuz (${context.replace(/\(.*/, '')}). It may have been removed or is region-restricted.`;
    }
    if (status === 401) {
        return 'Authentication failed — all Qobuz tokens have expired. Please contact the administrator.';
    }
    if (status === 403) {
        return 'Access denied by Qobuz. The content may be restricted or the account lacks permissions.';
    }
    if (status === 429) {
        return 'Qobuz rate limit reached. Too many requests — please wait a moment and try again.';
    }
    if (status && status >= 500) {
        return 'Qobuz servers are temporarily unavailable. Please try again later.';
    }
    if (!error.response) {
        return 'Network error — could not reach Qobuz. Please try again later.';
    }
    return qobuzMessage || error.message || 'An unexpected error occurred.';
}

async function retryableRequest<T>(requestFn: (token: string) => Promise<T>, context: string, requestContext?: QobuzRequestContext): Promise<T> {
    let lastError: Error | null = null;
    const requestType = context.replace(/\(.*/, '');
    const requestFailedTokens = new Set<string>();
    const affinity = affinityKeyFor(requestContext);

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const token = await acquireTokenSlot(requestFailedTokens, affinity);
        const startedAt = Date.now();
        try {
            const result = await requestFn(token);
            incrementTokenStat(token, requestType);
            recordQobuzTelemetry({ context, token, status: 'success', startedAt, requestContext });
            return result;
        } catch (error) {
            recordQobuzTelemetry({ context, token, status: 'error', startedAt, requestContext, error });
            lastError = error as Error;

            if ((error as any).isPermanent) throw error;

            // This account can't stream this particular track. Try the others — but never
            // mark the token bad here: the far more common cause is a restricted track, and
            // condemning accounts on that basis empties the pool over one unavailable title.
            if ((error as any).isSample) {
                requestFailedTokens.add(token);
                const remaining = getRotationTokens().filter(t => !requestFailedTokens.has(t));
                if (remaining.length > 0) {
                    attempt--;
                    continue;
                }
                // Every account returned an excerpt, so the track itself is unavailable.
                // Verify the accounts out-of-band: checkQobuzToken calls /user/get, which is
                // the only response that actually states whether a subscription is active.
                for (const failedToken of requestFailedTokens) {
                    checkQobuzToken(failedToken, 'returned a 30s sample').catch(() => {});
                }
                const err: any = new Error('This track is not available for streaming.');
                err.isPermanent = true;
                err.httpStatus = 404;
                throw err;
            }

            const axiosError = error as AxiosError;

            console.error(`[${context}] Attempt ${attempt}/${MAX_RETRIES} failed:`, {
                status: axiosError.response?.status,
                message: axiosError.message,
            });

            if (shouldRotateToken(axiosError)) {
                let tokenFailed = false;
                if (axiosError.response?.status === 401 || isExplicitAccountBlock(axiosError)) {
                    tokenFailed = markTokenAsFailedIfUnhealthy(token, context, axiosError);
                } else if (axiosError.response?.status === 429) {
                    updateQobuzTokenCheck(token, 'warning', `Temporary Qobuz HTTP 429 in ${context}; token kept active`);
                }

                if (tokenFailed) {
                    requestFailedTokens.add(token);
                }

                if (tokenFailed && getActiveQobuzTokens().length > 0) {
                    attempt--;
                    continue;
                }
                if (tokenFailed && isExplicitAccountBlock(axiosError)) {
                    const unavailable = new Error('No healthy Qobuz tokens available — the configured account is blocked');
                    (unavailable as any).isPermanent = true;
                    throw unavailable;
                }
            }

            if (!isRetryableError(axiosError)) {
                const friendly = humanizeError(context, axiosError);
                const err = new Error(friendly);
                (err as any).isPermanent = true;
                (err as any).httpStatus = axiosError.response?.status;
                throw err;
            }
            if (attempt === MAX_RETRIES) {
                throw new Error(humanizeError(context, axiosError));
            }

            const delay = (INITIAL_RETRY_DELAY * Math.pow(2, attempt - 1)) + (Math.random() * 1000);
            await sleep(delay);
        } finally {
            // Always hand the account's slot back, including on the paths that rethrow,
            // otherwise a failing account would stay "busy" forever and shrink the pool.
            releaseSlot(token);
        }
    }

    throw lastError || new Error(`${context} failed after ${MAX_RETRIES} attempts`);
}

export async function getAlbumInfoFromQobuz(albumId: string, country?: string, meta?: { albumTitle?: string; artistName?: string }, requestContext?: QobuzRequestContext): Promise<any> {
    const requestedAlbumId = albumId;
    const cacheKey = makeQobuzCacheKey('album', { albumId: requestedAlbumId, country });
    return withQobuzMetadataCache(cacheKey, async () => {
    const originalId = requestedAlbumId;

    const isUPC = /^\d{10,}$/.test(albumId);
    if (isUPC) {
        console.log(`[Qobuz] Album ID "${albumId}" looks like a UPC/barcode, resolving...`);
        try {
            const resolved = await resolveUPCToAlbumId(albumId, country);
            if (resolved) {
                console.log(`[Qobuz] Resolved UPC ${albumId} → Qobuz ID ${resolved}`);
                albumId = resolved;
            }
        } catch (err: any) {
            console.warn(`[Qobuz] UPC resolution failed for ${albumId}: ${err.message}`);
        }
    }

    try {
        return await retryableRequest(async (token) => {
            const creds = resolveAppCredentials(token);
            const data = await qobuzGet('/album/get',
                { album_id: albumId, app_id: creds.appId },
                { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
            );
            if (!data || !data.id) throw new Error(`Invalid album data for ${albumId}`);
            return data;
        }, `getAlbumInfo(${albumId})`, { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || albumId });
    } catch (err: any) {
        if (err.message?.includes('404') && meta?.albumTitle && meta?.artistName) {
            console.log(`[Qobuz] album/get 404 for ${originalId}, searching by title: "${meta.artistName} - ${meta.albumTitle}"`);
            try {
                const fallbackToken = await acquireTokenSlot(undefined, affinityKeyFor(requestContext));
                let searchData: any;
                try {
                    const fallbackCreds = resolveAppCredentials(fallbackToken);
                    searchData = await qobuzGet('/catalog/search',
                        { query: `${meta.artistName} ${meta.albumTitle}`, type: 'albums', limit: 10, app_id: fallbackCreds.appId },
                        { 'X-User-Auth-Token': fallbackToken, ...(country && { 'X-App-Country': country }) },
                    );
                } finally {
                    releaseSlot(fallbackToken);
                }

                const albums = searchData?.albums?.items;
                if (Array.isArray(albums) && albums.length > 0) {
                    const titleLower = meta.albumTitle.toLowerCase();
                    const artistLower = meta.artistName.toLowerCase();
                    const match = albums.find((a: any) =>
                        a.title?.toLowerCase() === titleLower &&
                        a.artist?.name?.toLowerCase() === artistLower
                    ) || albums[0];

                    const resolvedId = String(match.id);
                    console.log(`[Qobuz] Search fallback resolved "${meta.albumTitle}" → ${resolvedId}`);

                    return await retryableRequest(async (token) => {
                        const creds = resolveAppCredentials(token);
                        const data = await qobuzGet('/album/get',
                            { album_id: resolvedId, app_id: creds.appId },
                            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
                        );
                        if (!data || !data.id) throw new Error(`Invalid album data for ${resolvedId}`);
                        return data;
                    }, `getAlbumInfo(${resolvedId})`);
                }
            } catch (searchErr: any) {
                console.warn(`[Qobuz] Search fallback failed: ${searchErr.message}`);
            }
        }
        throw err;
    }
    }, { requestType: 'getAlbumInfo', requestContext: { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || requestedAlbumId } });
}

export async function checkQobuzToken(token: string, reason?: string): Promise<{ ok: boolean; message: string; fatal: boolean }> {
    try {
        const creds = resolveAppCredentials(token);
        const data = await qobuzGet('/user/get', { app_id: creds.appId }, { 'X-User-Auth-Token': token });
        const ok = !!data && !data.error;
        if (ok) {
            // A valid token on a lapsed account still authenticates fine — it just can't
            // stream, and every getFileUrl comes back as a 30s excerpt. This is the one
            // response that says so outright, so it decides whether the account is usable.
            const streaming = data.credential?.parameters;
            if (!streaming || (!streaming.lossless_streaming && !streaming.lossy_streaming)) {
                const label = data.credential?.description || data.credential?.label || 'no subscription';
                const message = `Account has no streaming subscription (${label}) — Qobuz only returns 30s samples`;
                updateQobuzTokenCheck(token, 'failed', message);
                return { ok: false, message, fatal: true };
            }
            const endsAt = data.subscription?.end_date ? ` until ${data.subscription.end_date}` : '';
            updateQobuzTokenCheck(token, 'ok', reason ? `Subscription active${endsAt} (checked after: ${reason})` : `Subscription active${endsAt}`);
            return { ok: true, message: `Subscription active${endsAt}`, fatal: false };
        }
        const message = 'Qobuz returned an unclear token check response';
        updateQobuzTokenCheck(token, 'warning', reason ? `${message} (${reason})` : message);
        return { ok: false, message, fatal: false };
    } catch (error: any) {
        if (isExplicitAccountBlock(error)) {
            updateQobuzTokenCheck(token, 'failed', 'Qobuz HTTP 403: Account is blocked');
            tokenAuthFailures.delete(getQobuzTokenHash(token));
            for (const resume of slotWaitQueue.splice(0)) resume();
            return { ok: false, message: 'Qobuz HTTP 403: Account is blocked', fatal: true };
        }
        const status = error?.response?.status;
        const message = status ? `Token check returned HTTP ${status}` : (error?.message || 'Token check failed');
        const fatal = status === 401 || status === 403;
        updateQobuzTokenCheck(token, fatal ? 'failed' : 'warning', reason ? `${message} (${reason})` : message);
        return { ok: false, message, fatal };
    }
}

export type TokenVerdict = 'valid' | 'invalid' | 'blocked' | 'no_subscription' | 'unreachable';

/**
 * Vet a token that is not in the pool yet. Read-only: it never writes to the database, so a
 * rejected token leaves no trace. The call leaves through `route`, which should be the route
 * the token will use once pooled, so Qobuz's first contact with the account matches its life
 * in the pool.
 *
 * Accepts only what checkQobuzToken would keep: the token authenticates AND the account can
 * stream. A lapsed account still logs in fine but every track comes back as a 30s sample.
 */
export async function verifyQobuzTokenForPool(token: string, route: string): Promise<{ verdict: TokenVerdict }> {
    try {
        // A token that is not pooled has no per-token app credential. Skipping resolveAppCredentials
        // keeps user-supplied tokens out of its per-token cache, which would otherwise grow with
        // every rejected attempt.
        const creds = getLatestAutoCredential() ?? { appId: config.qobuz.appId, appSecret: config.qobuz.secret };
        const data = await qobuzGet('/user/get', { app_id: creds.appId }, { 'X-User-Auth-Token': token }, route);
        if (!data || data.error) return { verdict: 'unreachable' };
        const streaming = data.credential?.parameters;
        if (!streaming || (!streaming.lossless_streaming && !streaming.lossy_streaming)) {
            return { verdict: 'no_subscription' };
        }
        return { verdict: 'valid' };
    } catch (error: any) {
        if (isExplicitAccountBlock(error)) return { verdict: 'blocked' };
        const status = error?.response?.status;
        if (status === 401 || status === 403) return { verdict: 'invalid' };
        return { verdict: 'unreachable' };
    }
}

export async function checkCurrentQobuzToken(): Promise<{ ok: boolean; message: string; fatal: boolean }> {
    const token = getCurrentQobuzToken();
    if (!token) return { ok: false, message: 'No active token to check', fatal: false };
    return checkQobuzToken(token);
}

async function resolveUPCToAlbumId(upc: string, country?: string): Promise<string | null> {
    const allTokens = getActiveQobuzTokens();
    for (const token of allTokens) {
        try {
            const creds = resolveAppCredentials(token);
            const data = await qobuzGet('/catalog/search',
                { query: upc, type: 'albums', limit: 5, app_id: creds.appId },
                { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
            );

            const albums = data?.albums?.items;
            if (Array.isArray(albums) && albums.length > 0) {
                const exactMatch = albums.find((a: any) => String(a.upc) === upc);
                if (exactMatch) return String(exactMatch.id);
                return String(albums[0].id);
            }
        } catch (err: any) {
            console.warn(`[Qobuz] UPC catalog search failed: ${err.message}`);
        }
    }
    return null;
}

export async function getTrackInfoFromQobuz(trackId: string, country?: string, requestContext?: QobuzRequestContext): Promise<any> {
    const cacheKey = makeQobuzCacheKey('track', { trackId, country });
    const trackContext = { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || trackId };
    return withQobuzMetadataCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        const data = await qobuzGet('/track/get',
            { track_id: trackId, app_id: creds.appId },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );
        if (!data || !data.id) throw new Error(`Invalid track data for ${trackId}`);
        return data;
    }, `getTrackInfo(${trackId})`, trackContext), { requestType: 'getTrackInfo', requestContext: trackContext });
}

/**
 * Forget a cached CDN URL. Qobuz links can die before our own TTL runs out, and now that
 * the cache survives restarts a dead link would otherwise be served for the rest of the
 * window. Callers invoke this when the CDN rejects a URL, then resolve the track again.
 */
export function invalidateTrackFileUrl(trackId: string, quality: number, country?: string): void {
    const cacheKey = makeQobuzCacheKey('stream-url', { trackId, quality, country });
    streamUrlCache.delete(cacheKey);
    deleteQobuzCachedStreamUrl(cacheKey);
}

export async function getTrackFileUrl(trackId: string, quality: number, country?: string, requestContext?: QobuzRequestContext): Promise<{ url: string; mimeType: string; restrictions?: string[]; egressId?: number | null }> {
    const cacheKey = makeQobuzCacheKey('stream-url', { trackId, quality, country });
    const fileUrlContext = { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || trackId };
    return withStreamUrlCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        const timestamp = Math.floor(Date.now() / 1000);
        const requestSig = generateSignature(trackId, quality, timestamp, creds.appSecret);

        const data = await qobuzGet('/track/getFileUrl',
            {
                track_id: trackId,
                format_id: quality,
                intent: 'stream',
                request_ts: timestamp,
                request_sig: requestSig,
                app_id: creds.appId,
            },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );

        if (!data?.url) {
            const err: any = new Error(`No download URL for track ${trackId}`);
            err.isPermanent = true;
            throw err;
        }

        const restrictions: string[] = [];
        if (Array.isArray(data.restrictions)) {
            for (const r of data.restrictions) {
                if (r.code) restrictions.push(r.code);
            }
        }

        // Qobuz answers with a 30s MP3 excerpt instead of the track whenever this account
        // may not stream it. That means the account has no subscription, OR the track alone
        // is restricted (region-locked, purchase-only) — the response looks identical either
        // way, so it must never be read as a verdict on the account: a single restricted
        // track would otherwise knock out every token that tried it in turn.
        // Reject the excerpt so it is neither served nor cached, and let retryableRequest
        // try the other accounts; only /user/get can tell us a subscription is really gone.
        if (isSampleResponse(data, restrictions)) {
            const err: any = new Error(`Qobuz returned a 30s sample for track ${trackId}`);
            err.isSample = true;
            throw err;
        }

        return { url: data.url, mimeType: data.mime_type || 'audio/flac', restrictions, egressId: getQobuzTokenEgressId(token) };
    }, `getTrackFileUrl(${trackId})`, fileUrlContext), { requestType: 'getTrackFileUrl', requestContext: fileUrlContext });
}

/**
 * Detect the excerpt Qobuz hands back when the account can't stream the full track.
 * Three independent tells, because Qobuz doesn't always set all of them:
 *   - `sample: true` on the payload
 *   - a `range=` bound in the CDN URL (e.g. `range=20-30`)
 *   - `UserUncredentialed`, meaning the subscription is not active
 */
function isSampleResponse(data: any, restrictions: string[]): boolean {
    if (data?.sample === true) return true;
    if (typeof data?.url === 'string' && /[?&]range=\d+-\d+/.test(data.url)) return true;
    return restrictions.includes('UserUncredentialed');
}

function generateSignature(trackId: string, quality: number, timestamp: number, secret: string): string {
    const data = `trackgetFileUrlformat_id${quality}intentstreamtrack_id${trackId}${timestamp}${secret}`;
    return crypto.createHash('md5').update(data).digest('hex');
}

export async function searchQobuz(query: string, limit: number = 12, offset: number = 0, country?: string, requestContext?: QobuzRequestContext): Promise<any> {
    const safeLimit = Math.min(50, Math.max(1, Math.floor(limit || 12)));
    const safeOffset = Math.max(0, Math.floor(offset || 0));
    const cacheKey = makeQobuzCacheKey('search', { query, offset: safeOffset, country });
    const searchContext = { ...requestContext, country: requestContext?.country || country, query };
    const fullResult = await withQobuzMetadataCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        return await qobuzGet('/catalog/search',
            { query: query.trim(), limit: 50, offset: safeOffset, app_id: creds.appId },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );
    }, `searchQobuz(${query})`, searchContext), { requestType: 'searchQobuz', requestContext: searchContext });
    return sliceSearchResponse(fullResult, safeLimit);
}

export async function getArtistFromQobuz(artistId: string, country?: string, requestContext?: QobuzRequestContext): Promise<any> {
    const cacheKey = makeQobuzCacheKey('artist', { artistId, country });
    const artistContext = { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || artistId };
    return withQobuzMetadataCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        return await qobuzGet('/artist/page',
            { artist_id: artistId, sort: 'release_date', app_id: creds.appId },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );
    }, `getArtist(${artistId})`, artistContext), { requestType: 'getArtist', requestContext: artistContext });
}

export async function getArtistReleasesFromQobuz(
    artistId: string, releaseType: string = 'album',
    limit: number = 10, offset: number = 0,
    country?: string,
    requestContext?: QobuzRequestContext
): Promise<any> {
    const safeLimit = Math.min(500, Math.max(1, Math.floor(limit || 10)));
    const safeOffset = Math.max(0, Math.floor(offset || 0));
    const cacheKey = makeQobuzCacheKey('artist-releases', { artistId, releaseType, limit: safeLimit, offset: safeOffset, country });
    const releasesContext = { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || artistId };
    return withQobuzMetadataCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        return await qobuzGet('/artist/getReleasesList',
            { artist_id: artistId, release_type: releaseType, limit: safeLimit, offset: safeOffset, app_id: creds.appId },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );
    }, `getArtistReleases(${artistId})`, releasesContext), { requestType: 'getArtistReleases', requestContext: releasesContext });
}

export async function getPlaylistFromQobuz(playlistId: string, limit: number = 500, offset: number = 0, country?: string, requestContext?: QobuzRequestContext): Promise<any> {
    const safeLimit = Math.min(500, Math.max(1, Math.floor(limit || 500)));
    const safeOffset = Math.max(0, Math.floor(offset || 0));
    const cacheKey = makeQobuzCacheKey('playlist', { playlistId, limit: safeLimit, offset: safeOffset, country });
    const playlistContext = { ...requestContext, country: requestContext?.country || country, query: requestContext?.query || playlistId };
    return withQobuzMetadataCache(cacheKey, () => retryableRequest(async (token) => {
        const creds = resolveAppCredentials(token);
        const data = await qobuzGet('/playlist/get',
            { playlist_id: playlistId, extra: 'tracks,subscribers,focusAll', limit: safeLimit, offset: safeOffset, app_id: creds.appId },
            { 'X-User-Auth-Token': token, ...(country && { 'X-App-Country': country }) },
        );
        if (!data || !data.id) throw new Error(`Invalid playlist data for ${playlistId}`);
        return data;
    }, `getPlaylist(${playlistId})`, playlistContext), { requestType: 'getPlaylist', requestContext: playlistContext });
}
