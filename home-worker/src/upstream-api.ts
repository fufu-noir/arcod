import axios, { AxiosError } from 'axios';
import * as crypto from 'crypto';
import { config } from './config.js';
import { fetchCredentials } from './api-client.js';

let dynamicAppId: string = config.upstream.appId;
let dynamicAppSecret: string = config.upstream.secret;

export function getAppId(): string { return dynamicAppId; }
export function getAppSecret(): string { return dynamicAppSecret; }

export async function refreshCredentials(): Promise<void> {
    const creds = await fetchCredentials();
    if (creds) {
        if (creds.appId !== dynamicAppId || creds.appSecret !== dynamicAppSecret) {
            console.log('[svc] Credentials updated');
        }
        dynamicAppId = creds.appId;
        dynamicAppSecret = creds.appSecret;
    }
}

export function startCredentialSync(): void {
    refreshCredentials();
    setInterval(refreshCredentials, 2 * 60 * 60 * 1000);
}

const UPSTREAM_API_BASE = process.env.UPSTREAM_API_BASE || 'https://www.qobuz.com/api.json/0.2';
const LAMBDA_PROXY_URL = process.env.LAMBDA_PROXY_URL || '';
const PROXY_SECRET = process.env.PROXY_SECRET || '';
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 300;
const REQUEST_TIMEOUT = 30_000;

const apiClient = axios.create({ timeout: REQUEST_TIMEOUT });

const MAX_CONCURRENT = 8;
const MIN_REQUEST_INTERVAL_MS = 100;
let activeRequests = 0;
const waitQueue: (() => void)[] = [];
let nextRequestAt = 0;
let requestPace = Promise.resolve();

async function acquireSlot(): Promise<void> {
    if (activeRequests < MAX_CONCURRENT) { activeRequests++; return; }
    await new Promise<void>(resolve => waitQueue.push(resolve));
    activeRequests++;
}
function releaseSlot(): void {
    activeRequests--;
    const next = waitQueue.shift();
    if (next) next();
}

async function waitForRequestPace(): Promise<void> {
    const previous = requestPace;
    let release: () => void = () => {};
    requestPace = new Promise<void>(resolve => { release = resolve; });
    await previous;

    const delay = Math.max(0, nextRequestAt - Date.now());
    if (delay > 0) await sleep(delay);
    nextRequestAt = Date.now() + MIN_REQUEST_INTERVAL_MS;
    release();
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

function proxyConfigurationError(message: string): Error {
    const error = new Error(message);
    (error as any).isPermanent = true;
    return error;
}

async function upstreamGet(path: string, params: Record<string, any>, headers: Record<string, string>): Promise<any> {
    // Lambda proxy path
    if (LAMBDA_PROXY_URL && /^[a-f0-9]{64}$/i.test(PROXY_SECRET)) {
        await acquireSlot();
        try {
            await waitForRequestPace();
            const sensitiveHeaders: Record<string, string> = {
                _ts: String(Math.floor(Date.now() / 1000)),
            };
            const cleanParams = { ...params };

            if (headers['X-User-Auth-Token']) {
                sensitiveHeaders['X-User-Auth-Token'] = headers['X-User-Auth-Token'];
                if (headers['X-Egress-Id']) sensitiveHeaders['egress_id'] = headers['X-Egress-Id'];
            }
            if (headers['X-App-Country']) sensitiveHeaders['X-App-Country'] = headers['X-App-Country'];
            if (cleanParams.app_id) { sensitiveHeaders['app_id'] = String(cleanParams.app_id); delete cleanParams.app_id; }

            const outHeaders: Record<string, string> = {
                'X-Encrypted-Auth': encryptPayload(sensitiveHeaders),
            };

            const response = await apiClient.get(LAMBDA_PROXY_URL, {
                params: { path, ...cleanParams },
                headers: outHeaders,
                timeout: REQUEST_TIMEOUT,
            });
            return response.data;
        } finally {
            releaseSlot();
        }
    }

    // Direct Qobuz API fallback (no Lambda proxy)
    await acquireSlot();
    try {
        await waitForRequestPace();
        const url = `${UPSTREAM_API_BASE}/${path}`;
        const outHeaders: Record<string, string> = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'application/json',
        };
        if (headers['X-User-Auth-Token']) outHeaders['X-User-Auth-Token'] = headers['X-User-Auth-Token'];
        if (headers['X-App-Country']) outHeaders['X-App-Country'] = headers['X-App-Country'];

        const response = await apiClient.get(url, {
            params,
            headers: outHeaders,
            timeout: REQUEST_TIMEOUT,
        });
        return response.data;
    } finally {
        releaseSlot();
    }
}

const failedTokens = new Set<string>();
let cachedToken: { token: string; fetchedAt: number } | null = null;
let tokenFetchInFlight: Promise<TokenLease> | null = null;
// A token together with the account it belongs to. They travel as one value so parallel
// downloads can each hold a different account without stepping on each other.
type TokenLease = { token: string; egressId: number | null };

async function fetchTokenFromServer(): Promise<TokenLease> {
    try {
        const res = await axios.get(`${config.server.url}/v2/workers/token`, {
            headers: { Authorization: `Bearer ${config.server.apiKey}` },
            timeout: 5000,
        });
        if (typeof res.data?.token !== 'string' || res.data.token.length < 10) {
            throw new Error('Server returned an invalid token');
        }
        return {
            token: res.data.token,
            egressId: Number.isInteger(res.data?.egressId) ? res.data.egressId : null,
        };
    } catch {
        throw new Error('Failed to fetch token from server');
    }
}

async function reportFailedTokenToServer(token: string): Promise<boolean> {
    try {
        const res = await axios.post(`${config.server.url}/v2/workers/token/failed`, { token }, {
            headers: { Authorization: `Bearer ${config.server.apiKey}` },
            timeout: 5000,
        });
        return res.data?.fatal === true;
    } catch (error: any) {
        console.warn(`[svc] Failed to report token failure: ${error?.message || error}`);
        return false;
    }
}

async function getQueuedToken(): Promise<TokenLease> {
    const lease = await fetchTokenFromServer();
    failedTokens.delete(lease.token);
    return lease;
}

async function markTokenAsFailed(token: string): Promise<boolean> {
    const fatal = await reportFailedTokenToServer(token);
    if (fatal) {
        failedTokens.add(token);
    }
    return fatal;
}
function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function isRetryableError(error: AxiosError): boolean {
    if ((error as any).isPermanent) return false;
    if (!(error as any).isAxiosError) return false;
    if (!error.response) return true;
    const s = error.response.status;
    return s === 401 || s === 403 || s === 429 || s >= 500;
}

function shouldRotateToken(error: AxiosError): boolean {
    if (!(error as any).isAxiosError) return false;
    const s = error.response?.status;
    return s === 401 || s === 403;
}

/**
 * Convert a raw HTTP/technical error into a user-friendly message.
 */
function humanizeError(context: string, error: AxiosError): string {
    const status = error.response?.status;
    const responseData = error.response?.data as any;
    const upstreamMessage = responseData?.message || '';

    if (status === 404) {
        if (context.startsWith('getAlbumInfo')) {
            return 'Content not available. It may have been removed or is region-restricted.';
        }
        if (context.startsWith('getTrackInfo')) {
            return 'Content not available. It may have been removed or is region-restricted.';
        }
        if (context.startsWith('getTrackFileUrl')) {
            return 'Content cannot be streamed. It may be region-restricted.';
        }
        return `Content not found (${context.replace(/\(.*/, '')}). It may have been removed or is region-restricted.`;
    }
    if (status === 401) {
        return 'Authentication failed. Please contact the administrator.';
    }
    if (status === 403) {
        return 'Access denied. The content may be restricted or the account lacks permissions.';
    }
    if (status === 429) {
        return 'Rate limit reached. Too many requests — please wait a moment and try again.';
    }
    if (status && status >= 500) {
        return 'Upstream temporarily unavailable. Please try again later.';
    }
    if (!error.response) {
        return 'Network error — could not reach upstream. Please try again later.';
    }
    return upstreamMessage || error.message || 'An unexpected error occurred.';
}

async function retryableRequest<T>(requestFn: (lease: TokenLease) => Promise<T>, context: string): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const lease = await getQueuedToken();
        const token = lease.token;
        try {
            return await requestFn(lease);
        } catch (error) {
            lastError = error as Error;
            if ((error as any).isPermanent) throw error;
            const axiosError = error as AxiosError;
            console.error(`[${context}] Attempt ${attempt}/${MAX_RETRIES}:`, {
                status: axiosError.response?.status,
                message: axiosError.message,
            });
            if (shouldRotateToken(axiosError)) {
                const rotated = await markTokenAsFailed(token);
                if (rotated && attempt < MAX_RETRIES) {
                    continue;
                }
            }
            if (!isRetryableError(axiosError)) {
                const friendly = humanizeError(context, axiosError);
                const err = new Error(friendly);
                (err as any).isPermanent = true;
                throw err;
            }
            if (attempt === MAX_RETRIES) throw new Error(humanizeError(context, axiosError));
            const delay = INITIAL_RETRY_DELAY * Math.pow(2, attempt - 1) + Math.random() * 1000;
            await sleep(delay);
        }
    }
    throw lastError || new Error(`${context} failed after ${MAX_RETRIES} attempts`);
}

export async function getAlbumInfo(albumId: string, country?: string, meta?: { albumTitle?: string; artistName?: string }): Promise<any> {
    const isUPC = /^\d{10,}$/.test(albumId);
    if (isUPC) {
        try {
            const resolved = await resolveUPCToAlbumId(albumId, country);
            if (resolved) albumId = resolved;
        } catch {}
    }

    try {
        return await retryableRequest(async ({ token, egressId }) => {
            const data = await upstreamGet('/album/get',
                { album_id: albumId, app_id: getAppId() },
                { 'X-User-Auth-Token': token, ...(egressId !== null ? { 'X-Egress-Id': String(egressId) } : {}), ...(country && { 'X-App-Country': country }) },
            );
            if (!data || !data.id) throw new Error(`Invalid album data for ${albumId}`);
            return data;
        }, `getAlbumInfo(${albumId})`);
    } catch (err: any) {
        if (err.message?.includes('404') && meta?.albumTitle && meta?.artistName) {
            const fallback = await getQueuedToken();
            const searchData = await upstreamGet('/catalog/search',
                { query: `${meta.artistName} ${meta.albumTitle}`, type: 'albums', limit: 10, app_id: getAppId() },
                {
                    'X-User-Auth-Token': fallback.token,
                    ...(fallback.egressId !== null ? { 'X-Egress-Id': String(fallback.egressId) } : {}),
                    ...(country && { 'X-App-Country': country }),
                },
            );
            const albums = searchData?.albums?.items;
            if (Array.isArray(albums) && albums.length > 0) {
                const titleLower = meta.albumTitle.toLowerCase();
                const artistLower = meta.artistName.toLowerCase();
                const match = albums.find((a: any) =>
                    a.title?.toLowerCase() === titleLower && a.artist?.name?.toLowerCase() === artistLower
                ) || albums[0];
                return await retryableRequest(async ({ token, egressId }) => {
                    const data = await upstreamGet('/album/get',
                        { album_id: String(match.id), app_id: getAppId() },
                        { 'X-User-Auth-Token': token, ...(egressId !== null ? { 'X-Egress-Id': String(egressId) } : {}), ...(country && { 'X-App-Country': country }) },
                    );
                    if (!data || !data.id) throw new Error(`Invalid album data for ${match.id}`);
                    return data;
                }, `getAlbumInfo(${match.id})`);
            }
        }
        throw err;
    }
}

async function resolveUPCToAlbumId(upc: string, country?: string): Promise<string | null> {
    try {
        const data = await retryableRequest(({ token, egressId }) => upstreamGet('/catalog/search',
                { query: upc, type: 'albums', limit: 5, app_id: getAppId() },
                { 'X-User-Auth-Token': token, ...(egressId !== null ? { 'X-Egress-Id': String(egressId) } : {}), ...(country && { 'X-App-Country': country }) },
            ), `resolveUPC(${upc})`);
        const albums = data?.albums?.items;
        if (Array.isArray(albums) && albums.length > 0) {
            const exact = albums.find((a: any) => String(a.upc) === upc);
            return String(exact ? exact.id : albums[0].id);
        }
    } catch (err: any) {
        console.warn(`[upstream] UPC catalog search failed: ${err.message}`);
    }
    return null;
}

export async function getTrackInfo(trackId: string, country?: string): Promise<any> {
    return retryableRequest(async ({ token, egressId }) => {
        const data = await upstreamGet('/track/get',
            { track_id: trackId, app_id: getAppId() },
            { 'X-User-Auth-Token': token, ...(egressId !== null ? { 'X-Egress-Id': String(egressId) } : {}), ...(country && { 'X-App-Country': country }) },
        );
        if (!data || !data.id) throw new Error(`Invalid track data for ${trackId}`);
        return data;
    }, `getTrackInfo(${trackId})`);
}

export async function getTrackFileUrl(trackId: string, quality: number, country?: string): Promise<{ url: string; mimeType: string; egressId: number | null }> {
    return retryableRequest(async ({ token, egressId }) => {
        const timestamp = Math.floor(Date.now() / 1000);
        const sig = generateSignature(trackId, quality, timestamp, getAppSecret());
        const data = await upstreamGet('/track/getFileUrl', {
            track_id: trackId,
            format_id: quality,
            intent: 'stream',
            request_ts: timestamp,
            request_sig: sig,
            app_id: getAppId(),
        }, { 'X-User-Auth-Token': token, ...(egressId !== null ? { 'X-Egress-Id': String(egressId) } : {}), ...(country && { 'X-App-Country': country }) });

        if (!data?.url) {
            const err: any = new Error(`No download URL for track ${trackId}`);
            err.isPermanent = true;
            throw err;
        }
        return { url: data.url, mimeType: data.mime_type || 'audio/flac', egressId };
    }, `getTrackFileUrl(${trackId})`);
}

function generateSignature(trackId: string, quality: number, timestamp: number, secret: string): string {
    const data = `trackgetFileUrlformat_id${quality}intentstreamtrack_id${trackId}${timestamp}${secret}`;
    return crypto.createHash('md5').update(data).digest('hex');
}

export function initSocksAgent(): void {}

// ── Relay-proxied audio fetch ──────────────────────────────────────────────
// When RELAY_FETCH_URL is set, audio bytes are pulled through the egress relay
// instead of directly from the CDN. The EC2 never contacts CDN hosts, and the
// relay uses the same per-account egress IP as the API calls that produced the URL.
const RELAY_FETCH_URL = process.env.RELAY_FETCH_URL || '';

export function buildRelayFetchUrl(cdnUrl: string, egressId?: number | null): string | null {
    if (!RELAY_FETCH_URL || !/^[a-f0-9]{64}$/i.test(PROXY_SECRET)) return null;
    const payload: Record<string, string> = {
        _ts: String(Math.floor(Date.now() / 1000)),
        url: cdnUrl,
    };
    if (egressId !== null && egressId !== undefined) payload.egress_id = String(egressId);
    const base = RELAY_FETCH_URL.replace(/\/+$/, '');
    // The relay authenticates via X-Encrypted-Auth header, not query params.
    // Return the base URL; the caller must set the header.
    return base;
}

export function buildRelayFetchHeaders(cdnUrl: string, egressId?: number | null): Record<string, string> {
    const payload: Record<string, string> = {
        _ts: String(Math.floor(Date.now() / 1000)),
        url: cdnUrl,
    };
    if (egressId !== null && egressId !== undefined) payload.egress_id = String(egressId);
    return { 'X-Encrypted-Auth': encryptPayload(payload) };
}

export function isRelayFetchEnabled(): boolean {
    return !!RELAY_FETCH_URL && /^[a-f0-9]{64}$/i.test(PROXY_SECRET);
}
