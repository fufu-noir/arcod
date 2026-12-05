/**
 * main fastify server
 */
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config } from './config.js';
import { authenticateRequest, isAdmin } from './auth/supabase.js';
import { getSupabaseUserCount } from './auth/supabase-stats.js';
import { downloadRoutes } from './routes/downloads.js';
import { jobRoutes } from './routes/admin.js';
import { albumRoutes } from './routes/albums.js';
import { issueRoutes } from './routes/issues.js';
import { forumRoutes } from './routes/forum.js';
import { tokenPoolRoutes } from './routes/token-pool.js';
import { isUserBlocked, hasQobuzToken, addDonatedQobuzToken, getQobuzPoolStats, DONATED_TOKEN_EGRESS_ROUTE } from './db/client.js';
import { verifyQobuzTokenForPool } from './services/qobuz-api.js';
import { pollRoutes } from './routes/polls.js';
import { lyricsRoutes } from './routes/lyrics.js';
import { authRoutes } from './routes/auth.js';
import { streamRoutes } from './routes/stream.js';
import { catalogRoutes } from './routes/catalog.js';
import { workerRoutes } from './routes/workers.js';
import { artistImageRoutes } from './routes/artist-image.js';
import { sonosRoutes } from './routes/sonos.js';
import { tidalStreamRoutes } from './routes/tidal-stream.js';
import { startScheduledTasks } from './services/scheduler.js';
import { getClientIP, checkGenericRouteRateLimit } from './services/antibot.js';
import { isApiIPAllowlisted, isApiOriginAllowlisted, isIPBlocked, getActiveQobuzTokens } from './db/client.js';
import { initTidalTokens, isTidalEnabled } from './services/tidal-api.js';
import db from './db/client.js';
import { hasValidProxySignature } from './lib/api-proxy-signature.js';
import { checkDesktopGate } from './lib/desktop-policy.js';
import { desktopRoutes } from './routes/desktop.js';
import crypto from 'crypto';
import net from 'net';

// Global daily quota for Stash. Their fleet of clients each stay under the per-IP hourly
// limit, but the sum (measured: 18–30k/day) is what kills Qobuz tokens. This caps the total,
// regardless of how many devices contribute. Resets at midnight UTC.
const STASH_DAILY_QUOTA = parseInt(process.env.STASH_DAILY_QUOTA || '2000');
let stashDailyCount = 0;
let stashDailyResetDay = new Date().getUTCDate();

function checkStashDailyQuota(): boolean {
    const today = new Date().getUTCDate();
    if (today !== stashDailyResetDay) {
        stashDailyCount = 0;
        stashDailyResetDay = today;
    }
    if (stashDailyCount >= STASH_DAILY_QUOTA) return false;
    stashDailyCount++;
    return true;
}

const fastify = Fastify({
    logger: {
        redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', 'err.config.headers.Authorization', 'err.config.headers["X-User-Auth-Token"]'],
        serializers: { req: (req: any) => ({ method: req.method, url: String(req.url || '').split('?')[0], remoteAddress: req.remoteAddress }) },
        level: config.nodeEnv === 'production' ? 'info' : 'debug',
    },
    trustProxy: true, // Behind Nginx
    bodyLimit: 1024 * 1024,
});

function constantTimeEquals(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hasValidStashApiKey(request: any): boolean {
    if (!config.security.stashApiKey) return false;
    const key = request.headers['x-stash-key'];
    return typeof key === 'string' && constantTimeEquals(key, config.security.stashApiKey);
}

function validateProductionSecurityConfig(): void {
    if (config.nodeEnv !== 'production') return;

    const strongSecrets: Array<[string, string]> = [
        ['API_PROXY_SECRET', config.security.proxySecret],
        ['STREAM_SECRET', config.stream.secret],
        ['STASH_API_KEY', config.security.stashApiKey],
        ['WORKER_API_KEY', config.worker.apiKey],
    ];
    for (const [name, value] of strongSecrets) {
        if (value.length < 32) throw new Error(`${name} must be configured with at least 32 characters`);
    }

    for (const name of ['PROXY_SECRET', 'TOKEN_ENCRYPTION_KEY'] as const) {
        if (!/^[a-f0-9]{64}$/i.test(process.env[name] || '')) {
            throw new Error(`${name} must be configured as 64 hexadecimal characters`);
        }
    }

    const secrets = [
        config.security.proxySecret,
        config.stream.secret,
        config.security.stashApiKey,
        config.worker.apiKey,
        process.env.PROXY_SECRET || '',
        process.env.TOKEN_ENCRYPTION_KEY || '',
    ];
    if (new Set(secrets).size !== secrets.length) {
        throw new Error('Production secrets must be unique and must not be reused across services');
    }

    if (!process.env.LAMBDA_PROXY_URL) throw new Error('LAMBDA_PROXY_URL must be configured');
}

async function main() {
    validateProductionSecurityConfig();
    initTidalTokens();
    // ======================== Plugins ========================

    // CORS
    await fastify.register(cors, {
        origin: (origin, cb) => {
            if (!origin) return cb(null, true);
            const normalized = origin.replace(/\/+$/, '').toLowerCase();
            cb(null, config.security.allowedOrigins.includes(normalized) || isApiOriginAllowlisted(normalized));
        },
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
            'Content-Type',
            'Authorization',
            'Token-Country',
            'X-Download-Token',
            'X-Arcod-Client',
            'X-Arcod-Proxy',
            'X-Arcod-Proxy-Timestamp',
            'X-Arcod-Proxy-Signature',
            'X-Stash-Key',
        ],
        credentials: true,
    });

    fastify.addHook('onSend', async (request, reply, payload) => {
        if (request.url !== '/health' && !reply.hasHeader('Cache-Control')) {
            reply.header('Cache-Control', 'private, no-store');
        }
        return payload;
    });



    // ======================== Global IP Block ========================

    fastify.addHook('onRequest', async (request, reply) => {
        if (request.url === '/health') return;

        const clientIp = getClientIP(request);
        const path = request.url.split('?')[0] || '/';
        const isWorkerRoute = path.startsWith('/v2/workers/');
        const hasProxySignature = hasValidProxySignature(request);
        const origin = request.headers.origin as string | undefined;
        const hasAllowlistedIpAccess = isApiIPAllowlisted(clientIp);
        let hasAllowlistedApiAccess = hasAllowlistedIpAccess;
        const isTrustedWorkerIp = isWorkerRoute
            && config.worker.allowedIps.length > 0
            && config.worker.allowedIps.includes(clientIp);

        if (isTrustedWorkerIp) return;

        const blockStatus = isIPBlocked(clientIp);
        if (blockStatus.blocked && !hasAllowlistedApiAccess) {
            return reply.code(403).send({
                error: 'IP Banned',
                message: blockStatus.autoban ? 'Temporarily blocked for automated traffic.' : 'IP Banned',
            });
        }

        const isCatalogOrDownloadApi = (
            path.startsWith('/v2/search') ||
            path.startsWith('/v2/albums/') ||
            path.startsWith('/v2/artists/') ||
            path.startsWith('/v2/playlists/') ||
            path.startsWith('/v2/tracks/') ||
            path.startsWith('/v2/player/') ||
            path.startsWith('/v2/stash/') ||
            path.startsWith('/v2/downloads') ||
            path.startsWith('/v2/poll/') ||
            path.startsWith('/v2/forum') ||
            path.startsWith('/v2/guest/rate-limit') ||
            path.startsWith('/v2/rate-limit-status') ||
            path.startsWith('/v2/lyrics') ||
            path.startsWith('/v2/token-pool') ||
            path.startsWith('/v2/sonos/') ||
            path.startsWith('/v2/tidal/') ||
            path.startsWith('/api/sonos/') ||
            path.startsWith('/admin/') ||
            path === '/jobs' ||
            path.startsWith('/jobs/') ||
            path === '/artist-image' ||
            path.startsWith('/auth/')
        );
        // Arcod Desktop cannot hold the proxy HMAC secret, so /v2/desktop/* is exempt from the
        // signature guard below and is authenticated by the user's JWT alone (checked in each
        // handler). It is gated by the desktop policy (kill switch + minimum client version),
        // and it never receives trusted-proxy treatment, so anonymous access is impossible.
        // /v2/desktop/policy is public so the app can read the policy before sign-in.
        const isDesktopApi = path.startsWith('/v2/desktop/');
        if (isDesktopApi && path !== '/v2/desktop/policy') {
            const gate = checkDesktopGate(request.headers);
            if (!gate.ok) return reply.code(gate.status).send(gate.body);
        }
        const isSignedStreamPlayback = path === '/v2/stream/play';
        const isStreamIssuer = path.startsWith('/v2/stream/') && !isSignedStreamPlayback;
        const isStashApi = path.startsWith('/v2/stash/');
        const hasExternalStashAccess = isStashApi && hasValidStashApiKey(request);

        if (!hasAllowlistedApiAccess && isApiOriginAllowlisted(origin)) {
            const originUser = await authenticateRequest(request.headers.authorization || '');
            hasAllowlistedApiAccess = !!originUser && isAdmin(originUser);
        }

        if (isStashApi && !hasExternalStashAccess) {
            return reply.code(403).send({ error: 'Forbidden' });
        }

        if (hasExternalStashAccess && !checkStashDailyQuota()) {
            return reply.code(429).send({ error: 'Daily quota reached', resetAt: 'midnight UTC' });
        }

        if ((isCatalogOrDownloadApi || isStreamIssuer) && !hasProxySignature && !hasExternalStashAccess && !hasAllowlistedApiAccess) {
            return reply.code(403).send({ error: 'Forbidden' });
        }

        // The web/player proxies multiplex many users through one backend-facing IP.
        // Their HMAC signature already authenticates the caller, while each sensitive
        // route enforces its own per-account limits. Counting them in one global IP
        // bucket creates site-wide false positives.
        if (hasProxySignature && !isDesktopApi) {
            (request as any).trustedProxy = true;
            // Even behind the web/player proxy, each visitor carries their own clientIp via
            // X-Real-IP / CF-Connecting-IP. Enforce a generous per-IP anti-DDoS ceiling in RAM.
            if (!hasAllowlistedApiAccess && clientIp && clientIp !== '127.0.0.1' && clientIp !== '::1' && clientIp !== 'unknown') {
                const proxyIpLimit = checkGenericRouteRateLimit({
                    bucket: 'proxy-ip-guard',
                    ip: clientIp,
                    ipPerMinute: 240,
                    ipPerHour: 6000,
                    autobanIpPerMinute: 480,
                });
                if (!proxyIpLimit.allowed) {
                    if (proxyIpLimit.retryAfterSeconds) reply.header('Retry-After', String(proxyIpLimit.retryAfterSeconds));
                    return reply.code(proxyIpLimit.statusCode).send({ error: proxyIpLimit.error || 'Too many requests' });
                }
            }
            return;
        }

        const signedGlobalMinuteLimit = Math.max(config.security.globalPerIpPerMinute, 2400);
        const signedGlobalHourLimit = Math.max(config.security.globalPerIpPerHour, 36000);
        const unsignedGlobalMinuteLimit = config.security.globalPerIpPerMinute;
        const unsignedGlobalHourLimit = config.security.globalPerIpPerHour;

        const globalLimit = checkGenericRouteRateLimit({
            bucket: isWorkerRoute ? 'worker-global' : 'global',
            ip: clientIp,
            ipPerMinute: isWorkerRoute
                ? config.worker.ipPerMinute
                : hasProxySignature || hasAllowlistedApiAccess
                    ? signedGlobalMinuteLimit
                    : unsignedGlobalMinuteLimit,
            ipPerHour: isWorkerRoute
                ? config.worker.ipPerHour
                : hasProxySignature || hasAllowlistedApiAccess
                    ? signedGlobalHourLimit
                    : unsignedGlobalHourLimit,
            autobanIpPerMinute: isWorkerRoute
                ? config.worker.autobanIpPerMinute
                : hasProxySignature || hasAllowlistedApiAccess
                    ? Math.max(signedGlobalMinuteLimit * 2, 5000)
                    : Math.max(unsignedGlobalMinuteLimit * 2, 1000),
        });
        if (!globalLimit.allowed) {
            if (globalLimit.retryAfterSeconds) reply.header('Retry-After', String(globalLimit.retryAfterSeconds));
            return reply.code(globalLimit.statusCode).send({ error: globalLimit.error || 'Too many requests' });
        }

        if (path.startsWith('/v2/workers/')) return;
    });

    // ======================== Routes ========================

    // Health check
    fastify.get('/health', async () => ({
        status: 'ok',
        service: 'ARCOD Server',
        version: '1.0.0',
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
    }));

    // VPS "ping": event-loop latency measured by a setTimeout(0) round-trip.
    let cachedVpsPing = 1;
    setInterval(() => {
        const start = performance.now();
        setTimeout(() => { cachedVpsPing = Math.round(performance.now() - start); }, 0);
    }, 10_000);

    // Worker ping: TCP connect to port 22 (SSH, always open) on the EC2 instance, cached 60s.
    let cachedWorkerPing: number | null = null;
    let workerPingAt = 0;
    async function getWorkerPing(): Promise<number | null> {
        if (Date.now() - workerPingAt < 60_000) return cachedWorkerPing;
        const workerIp = (process.env.WORKER_ALLOWED_IPS || '').split(',')[0]?.trim();
        if (!workerIp) return null;
        workerPingAt = Date.now();
        return new Promise((resolve) => {
            const start = Date.now();
            const sock = net.createConnection({ host: workerIp, port: 22, timeout: 4000 }, () => {
                cachedWorkerPing = Date.now() - start;
                sock.destroy();
                resolve(cachedWorkerPing);
            });
            sock.on('error', () => { cachedWorkerPing = null; sock.destroy(); resolve(null); });
            sock.on('timeout', () => { cachedWorkerPing = null; sock.destroy(); resolve(null); });
        });
    }

    // Public stats endpoint for the Discord bot — no auth required, read-only aggregate data.

    fastify.get('/stats', async () => {
        const now = new Date().toISOString();
        const today = now.slice(0, 10) + 'T00:00:00';

        const downloads = (db as any).prepare(`
            SELECT
                COUNT(*) FILTER (WHERE status IN ('pending','downloading','processing','uploading')) AS active,
                COUNT(*) FILTER (WHERE createdAt > ?) AS today,
                COUNT(*) AS total
            FROM downloads
        `).get(today) || { active: 0, today: 0, total: 0 };

        const totalUsers = await getSupabaseUserCount();

        const tokens = getActiveQobuzTokens().length;

        const workerPing = await getWorkerPing();

        return {
            success: true,
            downloads: {
                active: downloads.active,
                today: downloads.today,
                allTime: downloads.total,
            },
            users: { total: totalUsers },
            server: { status: tokens > 0 ? 'online' : 'degraded', region: 'EU', tokens },
            tidal: { enabled: isTidalEnabled() },
            ping: { vps: cachedVpsPing, worker: workerPing },
            timestamp: now,
        };
    });

    // Register route modules
    await fastify.register(downloadRoutes);
    await fastify.register(jobRoutes);
    await fastify.register(albumRoutes);
    await fastify.register(pollRoutes);
    await fastify.register(issueRoutes, { db, authenticate: authenticateRequest, isAdmin, isBlocked: isUserBlocked });
    await fastify.register(forumRoutes, {
        db,
        authenticate: authenticateRequest,
        isAdmin,
        isBlocked: isUserBlocked,
        rateLimit: (req, bucket, user) => {
            const limits: Record<string, { userPerMinute?: number; userPerHour?: number; ipPerMinute: number; ipPerHour: number }> = {
                'forum-read': { ipPerMinute: 180, ipPerHour: 3600 },
                'forum-write-topic': { userPerMinute: 4, userPerHour: 12, ipPerMinute: 8, ipPerHour: 30 },
                'forum-write-reply': { userPerMinute: 12, userPerHour: 60, ipPerMinute: 20, ipPerHour: 120 },
                'forum-vote': { userPerMinute: 60, userPerHour: 600, ipPerMinute: 90, ipPerHour: 900 },
            };
            const cfgLimits = limits[bucket] || { ipPerMinute: 120, ipPerHour: 2400 };
            const check = checkGenericRouteRateLimit({
                bucket,
                userId: user?.uid,
                userEmail: user?.email,
                ip: getClientIP(req),
                ...cfgLimits,
            });
            return { allowed: check.allowed, error: check.error, retryAfterSeconds: check.retryAfterSeconds };
        },
    });
    await fastify.register(tokenPoolRoutes, {
        authenticate: authenticateRequest,
        isBlocked: isUserBlocked,
        // Per member. Few attempts: each one is a real call to Qobuz.
        rateLimit: (req, user) => {
            const result = checkGenericRouteRateLimit({
                bucket: 'token-pool-donate',
                userId: user.uid,
                userEmail: user.email,
                ip: getClientIP(req),
                userPerMinute: 3,
                userPerHour: 10,
            });
            return { allowed: result.allowed, error: result.error, retryAfterSeconds: result.retryAfterSeconds };
        },
        verify: verifyQobuzTokenForPool,
        hasToken: hasQobuzToken,
        addDonated: addDonatedQobuzToken,
        stats: getQobuzPoolStats,
        route: DONATED_TOKEN_EGRESS_ROUTE,
    });
    await fastify.register(lyricsRoutes);
    await fastify.register(authRoutes);
    await fastify.register(streamRoutes);
    await fastify.register(catalogRoutes);
    await fastify.register(workerRoutes);
    await fastify.register(artistImageRoutes);
    await fastify.register(sonosRoutes);
    await fastify.register(tidalStreamRoutes);
    await fastify.register(desktopRoutes);

    // ======================== Start ========================

    try {
        await fastify.listen({
            port: config.port,
            host: config.nodeEnv === 'production' ? '127.0.0.1' : '0.0.0.0',
        });
        console.log(`
╔═══════════════════════════════════════════════╗
║           ARCOD Server v1.0.0                 ║
║  Fastify + SQLite + Cloudflare R2             ║
╠═══════════════════════════════════════════════╣
║  Port:    ${String(config.port).padEnd(35)}║
║  Env:     ${config.nodeEnv.padEnd(35)}║
║  R2:      ${config.r2.bucket.padEnd(35)}║
║  DB:      ${config.dbPath.padEnd(35)}║
║  Tidal:   ${(isTidalEnabled() ? 'enabled' : 'disabled').padEnd(35)}║
╚═══════════════════════════════════════════════╝
    `);

        // Start scheduled tasks (cleanup, stale job sweeper)
        startScheduledTasks();

    } catch (err) {
        fastify.log.error(err);
        process.exit(1);
    }
}

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n[Server] Shutting down gracefully...');
    await fastify.close();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('[Server] SIGTERM received, shutting down...');
    await fastify.close();
    process.exit(0);
});

main();
