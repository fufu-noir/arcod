/**
 * anti-bot & rate limiting
 */
import { config } from '../config.js';
import {
    isIPBlocked as dbIsIPBlocked,
    blockIP,
    countUserDownloadsSince,
    countUserTracksSince,
    getGuestCount,
    incrementGuestCount,
    countQobuzSearchEventsSince,
    recordQobuzRequestEvent,
    getRateLimitedIP,
    countDownloadsFromIPSince,
} from '../db/client.js';
import type { FastifyRequest } from 'fastify';
import { hasValidProxySignature } from '../lib/api-proxy-signature.js';

const CLOUDFLARE_CIDRS = [
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
];

// ======================== Bot Detection ========================

const BLOCKED_USER_AGENTS = [
    'java', 'python', 'curl', 'wget', 'httpie', 'postman',
    'scrapy', 'httpclient', 'go-http', 'node-fetch', 'axios',
    'bot', 'spider', 'crawl', 'scraper', 'phantomjs', 'headless',
    'selenium', 'puppeteer', 'playwright', 'mechanize', 'libwww',
    'apache-httpclient', 'okhttp', 'request/', 'http_request',
    'python-requests', 'python-urllib', 'aiohttp', 'grequests',
    'fuzz', 'nikto', 'sqlmap', 'nmap', 'masscan', 'dirbuster',
    'gobuster', 'wfuzz', 'burp', 'zap', 'nuclei'
];

const SUSPICIOUS_PATTERNS = [/^$/, /^\s+$/, /^Mozilla\/[45]\.0\s*$/];

export function isBotUserAgent(userAgent: string): { isBot: boolean; reason: string } {
    if (!userAgent || userAgent.trim() === '') return { isBot: true, reason: 'Empty user-agent' };
    const ua = userAgent.toLowerCase();

    for (const blocked of BLOCKED_USER_AGENTS) {
        if (ua.includes(blocked)) return { isBot: true, reason: `Blocked keyword: ${blocked}` };
    }
    for (const pattern of SUSPICIOUS_PATTERNS) {
        if (pattern.test(userAgent)) return { isBot: true, reason: 'Suspicious pattern' };
    }

    const hasBrowserIdent = ua.includes('chrome') || ua.includes('firefox') ||
        ua.includes('safari') || ua.includes('edge') || ua.includes('opera') || ua.includes('mobile');
    if (!hasBrowserIdent && ua.includes('mozilla')) {
        return { isBot: true, reason: 'Mozilla without browser ident' };
    }

    return { isBot: false, reason: '' };
}

// ======================== IP Extraction ========================

function normalizeIpToken(value?: string | null): string | null {
    if (!value) return null;
    const trimmed = value.trim().replace(/^"|"$/g, '');
    if (!trimmed) return null;
    if (trimmed.includes(':') && !trimmed.startsWith('[') && trimmed.split(':').length === 2) {
        const maybeIpv4 = trimmed.split(':')[0];
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(maybeIpv4)) return maybeIpv4;
    }
    const bracketMatch = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/);
    if (bracketMatch) return bracketMatch[1];
    return trimmed;
}

function ipv4ToBigInt(ip: string): bigint | null {
    const parts = ip.split('.').map(part => Number(part));
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    return parts.reduce((acc, part) => (acc << 8n) + BigInt(part), 0n);
}

function ipv6ToBigInt(ip: string): bigint | null {
    const value = ip.split('%')[0].toLowerCase();
    const [leftRaw, rightRaw = ''] = value.split('::');
    if (value.split('::').length > 2) return null;
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (!value.includes('::') && missing !== 0)) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;
    let result = 0n;
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        result = (result << 16n) + BigInt(parseInt(group, 16));
    }
    return result;
}

function ipToBigInt(ip: string): { value: bigint; bits: 32 | 128; version: 4 | 6 } | null {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
        const value = ipv4ToBigInt(ip);
        return value == null ? null : { value, bits: 32, version: 4 };
    }
    if (ip.includes(':')) {
        const value = ipv6ToBigInt(ip);
        return value == null ? null : { value, bits: 128, version: 6 };
    }
    return null;
}

function cidrContains(ip: string, cidr: string): boolean {
    const [rangeIp, prefixRaw] = cidr.split('/');
    const ipParsed = ipToBigInt(ip);
    const rangeParsed = ipToBigInt(rangeIp);
    const prefix = Number(prefixRaw);
    if (!ipParsed || !rangeParsed || ipParsed.version !== rangeParsed.version) return false;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > ipParsed.bits) return false;
    const shift = BigInt(ipParsed.bits - prefix);
    return (ipParsed.value >> shift) === (rangeParsed.value >> shift);
}

function isCloudflareProxy(ip?: string | null): boolean {
    return !!ip && CLOUDFLARE_CIDRS.some(cidr => cidrContains(ip, cidr));
}

function isLocalProxy(ip?: string | null): boolean {
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function getClientIP(req: FastifyRequest): string {
    const peerIp = normalizeIpToken(req.raw?.socket?.remoteAddress || '');
    const trustedLocalProxy = isLocalProxy(peerIp) || hasValidProxySignature(req);
    const realIpHeader = normalizeIpToken(typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'] : null);
    const realIp = trustedLocalProxy ? (realIpHeader || peerIp) : peerIp;
    const cfIp = normalizeIpToken(typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'] : null);
    const trueClientIp = normalizeIpToken(typeof req.headers['true-client-ip'] === 'string' ? req.headers['true-client-ip'] : null);

    if (isCloudflareProxy(realIp)) {
        if (cfIp) return cfIp;
        if (trueClientIp) return trueClientIp;
    }

    if (realIp) return realIp;

    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
        const first = normalizeIpToken(xff.split(',')[0]);
        if (first) return first;
    }

    return req.ip || 'unknown';
}

// ======================== Rate Limit Helpers ========================

function getCurrentHourKey(): string {
    return new Date().toISOString().slice(0, 13);
}

interface RateLimitResult {
    allowed: boolean;
    reason: string;
    hourlyCount: number;
    dailyCount: number;
    hourlyLimit: number;
    dailyLimit: number;
    retryAfterSeconds?: number;
}

export function checkIPRateLimit(clientIp: string): RateLimitResult {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const hourlyCount = countDownloadsFromIPSince(clientIp, oneHourAgo);
    const adminLimit = getRateLimitedIP(clientIp);
    const hourlyLimit = adminLimit?.maxDownloadsPerHour
        ? Math.max(1, Number(adminLimit.maxDownloadsPerHour))
        : config.ipHourlyLimit;

    if (hourlyCount >= hourlyLimit) {
        const minutesUntilReset = Math.max(1, 60 - now.getMinutes());

        return {
            allowed: false,
            reason: adminLimit?.reason || `Too many downloads from your network (${hourlyLimit}/hour). Try again in ${minutesUntilReset} minute(s).`,
            hourlyCount,
            dailyCount: hourlyCount,
            hourlyLimit,
            dailyLimit: 150,
            retryAfterSeconds: minutesUntilReset * 60,
        };
    }

    return { allowed: true, reason: '', hourlyCount, dailyCount: hourlyCount, hourlyLimit, dailyLimit: 150 };
}

export function checkAuthUserRateLimit(userId: string, userEmail: string, clientIp: string): RateLimitResult {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const fiveMinAgo = new Date(now.getTime() - config.rapidWindowMs).toISOString();

    const hourlyCount = countUserDownloadsSince(userId, oneHourAgo);
    const dailyCount = countUserDownloadsSince(userId, oneDayAgo);
    const rapidCount = countUserDownloadsSince(userId, fiveMinAgo);
    const hourlyTracks = countUserTracksSince(userId, oneHourAgo);
    const dailyTracks = countUserTracksSince(userId, oneDayAgo);

    // Rapid fire limit. This intentionally returns 429 without autobanning the IP:
    // shared VPN/NAT networks were causing too many false "Access denied" blocks.
    if (rapidCount >= config.autobanRapidThreshold) {
        return {
            allowed: false,
            reason: 'Too many downloads too quickly. Please wait a few minutes.',
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: 300,
        };
    }

    if (hourlyCount >= config.autobanHourlyThreshold) {
        return {
            allowed: false, reason: `Hourly abuse limit exceeded. Please wait before creating more jobs.`,
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: 3600,
        };
    }

    if (hourlyCount >= config.authUserHourlyLimit) {
        return {
            allowed: false, reason: `Download limit reached (${config.authUserHourlyLimit}/hour).`,
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: (60 - now.getMinutes()) * 60,
        };
    }

    if (hourlyTracks >= config.authUserTracksHourlyLimit) {
        return {
            allowed: false, reason: `Track download limit reached (${config.authUserTracksHourlyLimit}/hour).`,
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: (60 - now.getMinutes()) * 60,
        };
    }

    if (dailyCount >= config.authUserDailyLimit) {
        return {
            allowed: false, reason: `Daily limit reached (${config.authUserDailyLimit}/day).`,
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: 3600,
        };
    }

    if (dailyTracks >= config.authUserTracksDailyLimit) {
        return {
            allowed: false, reason: `Daily track download limit reached (${config.authUserTracksDailyLimit}/day).`,
            hourlyCount, dailyCount,
            hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit,
            retryAfterSeconds: 3600,
        };
    }

    return { allowed: true, reason: '', hourlyCount, dailyCount, hourlyLimit: config.authUserHourlyLimit, dailyLimit: config.authUserDailyLimit };
}

// ======================== Guest Rate Limit ========================

export function getGuestRateLimitStatus(ip: string) {
    const hourKey = getCurrentHourKey();
    const count = getGuestCount(ip, hourKey);
    const remaining = Math.max(0, config.guestHourlyLimit - count);
    const nextHour = new Date();
    nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);

    return {
        ip,
        downloadsThisHour: count,
        limit: config.guestHourlyLimit,
        remaining,
        resetsAt: nextHour.toISOString(),
        isLimited: count >= config.guestHourlyLimit,
    };
}

export function incrementGuest(ip: string): { count: number; isLimited: boolean } {
    const hourKey = getCurrentHourKey();
    const count = incrementGuestCount(ip, hourKey);
    return { count, isLimited: count > config.guestHourlyLimit };
}

// ======================== Full Security Check ========================

export interface SecurityCheckResult {
    allowed: boolean;
    statusCode: number;
    error?: string;
    message?: string;
    retryAfterSeconds?: number;
    rateLimit?: {
        hourlyLimit: number;
        hourlyRemaining: number;
        dailyLimit: number;
        dailyRemaining: number;
    };
}

export function runSecurityChecks(
    req: FastifyRequest,
    userId: string,
    userEmail: string,
    isGuest: boolean
): SecurityCheckResult {
    const clientIp = getClientIP(req);
    const userAgent = req.headers['user-agent'] || '';

    // 1. Check IP block (manual admin bans only)
    const blockStatus = dbIsIPBlocked(clientIp);
    if (blockStatus.blocked) {
        const msg = blockStatus.permanent
            ? 'Your IP has been permanently blocked.'
            : blockStatus.expiresAt
                ? `Too many requests. Blocked until ${new Date(blockStatus.expiresAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}.`
                : 'Access denied.';
        return { allowed: false, statusCode: 403, error: 'Access denied', message: msg };
    }

    // 2. Bot check. Reject, but do not autoban the IP: browser false positives
    // and shared networks should not poison the blocked IP table.
    const botCheck = isBotUserAgent(userAgent);
    if (botCheck.isBot) {
        return { allowed: false, statusCode: 403, error: 'Access denied' };
    }

    // No rate limiting — only the 30 GB library quota per user is enforced (checked elsewhere)
    return { allowed: true, statusCode: 200 };
}

// ======================== Streaming Rate Limit & Concurrency ========================
//
// Streaming is far more frequent than downloads (one album = ~12 stream-starts in a
// few minutes), so it gets its own in-memory bucket, fully separate from the download
// limits above. Counters are ephemeral on purpose — no DB writes on the hot path.

interface StreamUsage {
    hourKey: string;
    hourCount: number;
    dayKey: string;
    dayCount: number;
    recentStarts: number[]; // epoch ms within the rapid window
}

const streamUsage = new Map<string, StreamUsage>();
const activeStreams = new Map<string, number>(); // uid -> current concurrent count

export interface StreamLimitResult {
    allowed: boolean;
    statusCode: number;
    error?: string;
    retryAfterSeconds?: number;
}

export interface GenericRateLimitContext {
    bucket: string;
    userId?: string;
    userEmail?: string;
    ip?: string;
    route?: string;
    userPerMinute?: number;
    userPerHour?: number;
    ipPerMinute?: number;
    ipPerHour?: number;
    autobanIpPerMinute?: number;
}

interface GenericAttempt {
    ts: number;
}

const genericRouteAttempts = new Map<string, GenericAttempt[]>();

function genericKey(bucket: string, kind: 'user' | 'ip', value?: string): string | null {
    const normalized = value?.trim().toLowerCase();
    return normalized ? `${bucket}:${kind}:${normalized}` : null;
}

function rememberGenericAttempt(key: string | null, now: number): GenericAttempt[] {
    if (!key) return [];
    const hourAgo = now - 60 * 60_000;
    const attempts = (genericRouteAttempts.get(key) || []).filter(attempt => attempt.ts >= hourAgo);
    attempts.push({ ts: now });
    genericRouteAttempts.set(key, attempts);
    return attempts;
}

function genericCountSince(attempts: GenericAttempt[], since: number): number {
    return attempts.filter(attempt => attempt.ts >= since).length;
}

const blockedSearchLogSample = new Map<string, number>();

function isRealAuthenticatedUserId(userId?: string, userEmail?: string): string | undefined {
    if (userEmail && userEmail.trim()) return userEmail.trim();
    if (userId && userId.trim() && !userId.trim().startsWith('anon-player-')) return userId.trim();
    return undefined;
}

export function checkGenericRouteRateLimit(context: GenericRateLimitContext): StreamLimitResult {
    const now = Date.now();
    const minuteStart = now - 60_000;
    const hourStart = now - 60 * 60_000;
    const realUser = isRealAuthenticatedUserId(context.userId, context.userEmail);
    const userKey = genericKey(context.bucket, 'user', realUser);
    const hasAuthenticatedUser = !!userKey;
    const ipKey = genericKey(context.bucket, 'ip', context.ip);
    const userAttempts = rememberGenericAttempt(userKey, now);
    const ipAttempts = hasAuthenticatedUser ? [] : rememberGenericAttempt(ipKey, now);

    const userMinute = genericCountSince(userAttempts, minuteStart);
    const userHour = genericCountSince(userAttempts, hourStart);
    const ipMinute = genericCountSince(ipAttempts, minuteStart);
    const ipHour = genericCountSince(ipAttempts, hourStart);

    const userPerMinute = context.userPerMinute ?? config.catalogLimits.defaultUserPerMinute;
    const userPerHour = context.userPerHour ?? config.catalogLimits.defaultUserPerHour;
    const ipPerMinute = context.ipPerMinute ?? config.catalogLimits.defaultIpPerMinute;
    const ipPerHour = context.ipPerHour ?? config.catalogLimits.defaultIpPerHour;
    let retryAfterSeconds = 60;
    let error = '';

    if (!hasAuthenticatedUser && context.autobanIpPerMinute && ipMinute >= context.autobanIpPerMinute && context.ip && context.ip !== '127.0.0.1' && context.ip !== 'unknown') {
        try {
            blockIP(context.ip, `Automated flood on ${context.bucket} (${ipMinute}/min)`, {
                durationMs: 60 * 60 * 1000,
                blockedBy: 'antibot-system',
            });
        } catch {}
    }

    if (userMinute >= userPerMinute) {
        error = `Too many ${context.bucket} requests (${userPerMinute}/min).`;
    } else if (!hasAuthenticatedUser && ipMinute >= ipPerMinute) {
        error = `Too many ${context.bucket} requests from this network (${ipPerMinute}/min).`;
    } else if (userHour >= userPerHour) {
        error = `Hourly ${context.bucket} limit reached (${userPerHour}/hour).`;
        retryAfterSeconds = Math.max(60, (60 - new Date().getMinutes()) * 60);
    } else if (!hasAuthenticatedUser && ipHour >= ipPerHour) {
        error = `Hourly ${context.bucket} network limit reached (${ipPerHour}/hour).`;
        retryAfterSeconds = Math.max(60, (60 - new Date().getMinutes()) * 60);
    }

    if (!error) return { allowed: true, statusCode: 200 };

    return {
        allowed: false,
        statusCode: 429,
        error,
        retryAfterSeconds,
    };
}

export function checkStreamRateLimit(uid: string, clientIp: string): StreamLimitResult {
    const now = Date.now();
    const hourKey = getCurrentHourKey();
    const dayKey = new Date().toISOString().slice(0, 10);

    let u = streamUsage.get(uid);
    if (!u || u.hourKey !== hourKey) {
        u = u && u.dayKey === dayKey
            ? { hourKey, hourCount: 0, dayKey, dayCount: u.dayCount, recentStarts: u.recentStarts || [] }
            : { hourKey, hourCount: 0, dayKey, dayCount: 0, recentStarts: [] };
    }
    if (u.dayKey !== dayKey) { u.dayKey = dayKey; u.dayCount = 0; }

    // Prune rapid window (last 60s)
    u.recentStarts = u.recentStarts.filter(ts => now - ts < 60_000);

    // Rapid-fire abuse guard. No IP autoban here: the caller gets 429 only.
    if (u.recentStarts.length >= config.stream.rapidPerMin) {
        streamUsage.set(uid, u);
        return { allowed: false, statusCode: 429, error: 'Too many streams too quickly. Please wait a moment.', retryAfterSeconds: 60 };
    }

    if (u.hourCount >= config.stream.hourlyLimit) {
        streamUsage.set(uid, u);
        return { allowed: false, statusCode: 429, error: `Hourly stream limit reached (${config.stream.hourlyLimit}/hour).`, retryAfterSeconds: (60 - new Date().getMinutes()) * 60 };
    }

    if (u.dayCount >= config.stream.dailyLimit) {
        streamUsage.set(uid, u);
        return { allowed: false, statusCode: 429, error: `Daily stream limit reached (${config.stream.dailyLimit}/day).`, retryAfterSeconds: 3600 };
    }

    u.hourCount++;
    u.dayCount++;
    u.recentStarts.push(now);
    streamUsage.set(uid, u);
    return { allowed: true, statusCode: 200 };
}

/** Try to reserve a concurrent-stream slot. Returns false if the user is at the cap. */
export function acquireStreamSlot(uid: string): boolean {
    const current = activeStreams.get(uid) || 0;
    if (current >= config.stream.maxConcurrentPerUser) return false;
    activeStreams.set(uid, current + 1);
    return true;
}

export function releaseStreamSlot(uid: string): void {
    const current = activeStreams.get(uid) || 0;
    if (current <= 1) activeStreams.delete(uid);
    else activeStreams.set(uid, current - 1);
}

// ======================== Catalog Search Rate Limit ========================

export interface SearchLimitContext {
    userId?: string;
    userEmail?: string;
    ip?: string;
    query?: string;
    country?: string;
    clientApp?: 'web' | 'player' | 'stash' | 'desktop';
}

interface SearchAttempt {
    ts: number;
    query: string;
}

const catalogSearchAttempts = new Map<string, SearchAttempt[]>();

function searchKey(prefix: 'user' | 'ip', value?: string): string | null {
    const normalized = value?.trim().toLowerCase();
    return normalized ? `${prefix}:${normalized}` : null;
}

function normalizeSearchQuery(query?: string): string {
    return (query || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function rememberSearchAttempt(key: string | null, now: number, query: string): SearchAttempt[] {
    if (!key) return [];
    const oneHourAgo = now - 60 * 60_000;
    const attempts = (catalogSearchAttempts.get(key) || []).filter(attempt => attempt.ts >= oneHourAgo);
    const lastAttempt = attempts[attempts.length - 1];
    // UI retries and double submits of the exact same search are one user action.
    if (!lastAttempt || lastAttempt.query !== query || now - lastAttempt.ts >= 10_000) {
        attempts.push({ ts: now, query });
    }
    catalogSearchAttempts.set(key, attempts);
    return attempts;
}

function countAttemptsSince(attempts: SearchAttempt[], since: number): number {
    return attempts.filter(attempt => attempt.ts >= since).length;
}

function hasPrefixSearchPattern(attempts: SearchAttempt[], now: number): boolean {
    const windowStart = now - config.search.prefixWindowMs;
    const recentQueries = [...new Set(attempts
        .filter(attempt => attempt.ts >= windowStart)
        .map(attempt => attempt.query)
        .filter(query => query.length >= 2))]
        .sort((a, b) => a.length - b.length);

    if (recentQueries.length < config.search.prefixDistinctLimit) return false;

    for (const candidate of recentQueries) {
        const prefixHits = recentQueries.filter(query => query !== candidate && query.startsWith(candidate));
        if (prefixHits.length + 1 >= config.search.prefixDistinctLimit) return true;
    }

    return false;
}

function isDisposableSearchEmail(email?: string): boolean {
    const domain = email?.split('@')[1]?.trim().toLowerCase();
    return !!domain && config.search.disposableDomains.includes(domain);
}

export function checkCatalogSearchRateLimit(context: SearchLimitContext): StreamLimitResult {
    const now = Date.now();
    const minuteStartMs = now - 60_000;
    const hourStartMs = now - 60 * 60_000;
    const query = normalizeSearchQuery(context.query);
    const realUser = isRealAuthenticatedUserId(context.userId, context.userEmail);
    const userKey = searchKey('user', realUser);
    const hasAuthenticatedUser = !!userKey;
    const ipKey = searchKey('ip', context.ip);
    const userAttempts = rememberSearchAttempt(userKey, now, query);
    const ipAttempts = hasAuthenticatedUser ? [] : rememberSearchAttempt(ipKey, now, query);
    const disposable = isDisposableSearchEmail(context.userEmail);
    const limits = context.clientApp === 'stash'
        ? {
            perUserPerMinute: config.stashLimits.searchUserPerMinute,
            perUserPerHour: config.stashLimits.searchUserPerHour,
            perIpPerMinute: config.stashLimits.searchIpPerMinute,
            perIpPerHour: config.stashLimits.searchIpPerHour,
        }
        : {
            perUserPerMinute: config.search.perUserPerMinute,
            perUserPerHour: config.search.perUserPerHour,
            perIpPerMinute: config.search.perIpPerMinute,
            perIpPerHour: config.search.perIpPerHour,
        };
    const effectiveIpPerMinute = hasAuthenticatedUser
        ? Math.max(limits.perIpPerMinute, limits.perUserPerMinute * 25)
        : limits.perIpPerMinute;
    const effectiveIpPerHour = hasAuthenticatedUser
        ? Math.max(limits.perIpPerHour, limits.perUserPerHour * 25)
        : limits.perIpPerHour;
    const minuteCounts = {
        user: countAttemptsSince(userAttempts, minuteStartMs),
        ip: hasAuthenticatedUser ? 0 : countAttemptsSince(ipAttempts, minuteStartMs),
    };
    const hourCounts = {
        user: countAttemptsSince(userAttempts, hourStartMs),
        ip: hasAuthenticatedUser ? 0 : countAttemptsSince(ipAttempts, hourStartMs),
    };

    if (!hasAuthenticatedUser && minuteCounts.ip >= Math.max(config.search.autobanPerMinute * 2, 60) && context.ip && context.ip !== '127.0.0.1' && context.ip !== 'unknown') {
        try {
            blockIP(context.ip, `Automated search flood (${minuteCounts.ip}/min)`, {
                durationMs: 60 * 60 * 1000,
                blockedBy: 'antibot-system',
            });
        } catch {}
    }

    let retryAfterSeconds = 60;

    let error = '';
    if (hasPrefixSearchPattern(userAttempts, now) || (!hasAuthenticatedUser && hasPrefixSearchPattern(ipAttempts, now))) {
        error = 'Too many incremental searches. Press Enter once with the full search text.';
    } else if (disposable && minuteCounts.user >= config.search.disposablePerMinute) {
        error = `Search rate limit reached (${config.search.disposablePerMinute}/min). Please wait a moment.`;
    } else if (disposable && hourCounts.user >= config.search.disposablePerHour) {
        error = `Hourly search limit reached (${config.search.disposablePerHour}/hour). Please wait before searching again.`;
        retryAfterSeconds = Math.max(60, (60 - new Date().getMinutes()) * 60);
    } else if (hasAuthenticatedUser && minuteCounts.user >= limits.perUserPerMinute) {
        error = `Search rate limit reached (${limits.perUserPerMinute}/min). Please wait a moment.`;
    } else if (hasAuthenticatedUser && hourCounts.user >= limits.perUserPerHour) {
        error = `Hourly search limit reached (${limits.perUserPerHour}/hour). Please wait before searching again.`;
        retryAfterSeconds = Math.max(60, (60 - new Date().getMinutes()) * 60);
    } else if (!hasAuthenticatedUser && minuteCounts.ip >= effectiveIpPerMinute) {
        error = `Too many searches from this network (${effectiveIpPerMinute}/min). Please wait a moment.`;
    } else if (!hasAuthenticatedUser && hourCounts.ip >= effectiveIpPerHour) {
        error = `Hourly search limit reached for this network (${effectiveIpPerHour}/hour).`;
        retryAfterSeconds = Math.max(60, (60 - new Date().getMinutes()) * 60);
    }

    if (!error) return { allowed: true, statusCode: 200 };

    // Sample blocked search events to at most 1 row per minute per caller so a search DDoS
    // cannot flood SQLite with millions of blocked rows.
    const sampleKey = userKey || ipKey || 'unknown';
    const lastLoggedAt = blockedSearchLogSample.get(sampleKey) || 0;
    if (now - lastLoggedAt >= 60_000) {
        if (blockedSearchLogSample.size >= 10_000) blockedSearchLogSample.clear();
        blockedSearchLogSample.set(sampleKey, now);
        recordQobuzRequestEvent({
            requestType: 'searchQobuz',
            qobuzPath: 'searchQobuz',
            appRoute: context.clientApp === 'stash' ? '/v2/stash/search' : context.clientApp === 'desktop' ? '/v2/desktop/search' : '/v2/search',
            userId: context.userId,
            userEmail: context.userEmail,
            ip: context.ip,
            country: context.country,
            query: context.query,
            status: 'blocked',
            httpStatus: 429,
            durationMs: 0,
        });
    }

    return {
        allowed: false,
        statusCode: 429,
        error,
        retryAfterSeconds,
    };
}

export function cleanupAntibotMemory(now = Date.now()): number {
    let removed = 0;
    const hourAgo = now - 60 * 60_000;

    for (const [key, attempts] of genericRouteAttempts) {
        const recent = attempts.filter(attempt => attempt.ts >= hourAgo);
        if (recent.length === 0) {
            genericRouteAttempts.delete(key);
            removed++;
        } else if (recent.length !== attempts.length) {
            genericRouteAttempts.set(key, recent);
        }
    }

    for (const [key, attempts] of catalogSearchAttempts) {
        const recent = attempts.filter(attempt => attempt.ts >= hourAgo);
        if (recent.length === 0) {
            catalogSearchAttempts.delete(key);
            removed++;
        } else if (recent.length !== attempts.length) {
            catalogSearchAttempts.set(key, recent);
        }
    }

    const today = new Date(now).toISOString().slice(0, 10);
    for (const [uid, usage] of streamUsage) {
        if (usage.dayKey !== today && usage.recentStarts.every(timestamp => timestamp < hourAgo)) {
            streamUsage.delete(uid);
            removed++;
        }
    }

    return removed;
}
