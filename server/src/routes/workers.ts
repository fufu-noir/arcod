import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { config } from '../config.js';
import {
    claimJobsForWorker, updateDownload, getDownload,
    releaseWorkerJobs, refreshWorkerLease, getRoutingConfig,
    getActiveQobuzTokens, getCurrentQobuzToken, getNextQobuzToken, getQobuzTokenEgressId, markQobuzTokenUsed,
    getAllQobuzTokenIds,
    getLatestAutoCredential,
} from '../db/client.js';
import { getClientIP, checkGenericRouteRateLimit } from '../services/antibot.js';
import { checkQobuzToken } from '../services/qobuz-api.js';

function constantTimeEquals(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function authenticateWorker(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!config.worker.apiKey) {
        reply.code(503).send({ error: 'Worker API not configured' });
        return false;
    }

    const clientIp = getClientIP(req);
    if (config.worker.allowedIps.length > 0 && !config.worker.allowedIps.includes(clientIp)) {
        reply.code(403).send({ error: 'Worker IP not allowed' });
        return false;
    }

    const auth = req.headers.authorization || '';
    if (!constantTimeEquals(auth, `Bearer ${config.worker.apiKey}`)) {
        reply.code(401).send({ error: 'Invalid worker API key' });
        return false;
    }
    return true;
}

function enforceWorkerRouteLimit(req: FastifyRequest, reply: FastifyReply, bucket: string): boolean {
    const clientIp = getClientIP(req);
    if (config.worker.allowedIps.length > 0 && config.worker.allowedIps.includes(clientIp)) {
        return true;
    }

    const limit = checkGenericRouteRateLimit({
        bucket,
        ip: clientIp,
        ipPerMinute: bucket === 'worker-token' ? 20 : config.worker.ipPerMinute,
        ipPerHour: bucket === 'worker-token' ? 600 : config.worker.ipPerHour,
        autobanIpPerMinute: bucket === 'worker-token' ? 80 : config.worker.autobanIpPerMinute,
    });
    if (!limit.allowed) {
        if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
        reply.code(limit.statusCode).send({ error: limit.error || 'Too many worker requests' });
        return false;
    }
    return true;
}

const WORKER_UPDATE_FIELDS = new Set([
    'status', 'progress', 'description', 'error', 'albumId',
    'fileName', 'fileSize', 'downloadUrl', 'guestDownloadIssuedAt', 'guestDeleteAfter',
]);
const WORKER_STATUSES = new Set(['processing', 'downloading', 'completed', 'failed']);
const JOB_ID_PATTERN = /^[0-9a-f-]{36}$/i;

function validWorkerId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(value);
}

function validJobIds(value: unknown): value is string[] {
    return Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === 'string' && JOB_ID_PATTERN.test(id));
}

function serializeWorkerJob(job: any) {
    const fields = [
        'id', 'albumId', 'trackId', 'artistName', 'albumTitle', 'quality', 'format',
        'bitrate', 'country', 'userId', 'tracksCount', 'trackName', 'zipName',
        'embedLyrics', 'lyricsMode', 'attachCover', 'downloadBooklet',
    ];
    return Object.fromEntries(fields.map(field => [field, job[field]]));
}

export function sanitizeWorkerUpdates(downloadId: string, updates: unknown): Record<string, string | number | null> | null {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return null;

    const clean: Record<string, string | number | null> = {};
    for (const [key, value] of Object.entries(updates as Record<string, unknown>)) {
        if (!WORKER_UPDATE_FIELDS.has(key)) return null;
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') return null;
        clean[key] = value;
    }

    if (typeof clean.status === 'string' && !WORKER_STATUSES.has(clean.status)) return null;
    if (typeof clean.progress === 'number') clean.progress = Math.min(100, Math.max(0, Math.round(clean.progress)));
    if (typeof clean.fileSize === 'number') clean.fileSize = Math.min(20 * 1024 ** 3, Math.max(0, Math.round(clean.fileSize)));
    for (const field of ['description', 'error', 'albumId', 'fileName'] as const) {
        if (typeof clean[field] === 'string') clean[field] = clean[field].slice(0, field === 'error' ? 2000 : 500);
    }

    if (typeof clean.downloadUrl === 'string') {
        try {
            const expectedBase = new URL(config.r2.publicUrl);
            const supplied = new URL(clean.downloadUrl);
            const expectedPrefix = `/downloads/${encodeURIComponent(downloadId)}/`;
            if (supplied.origin !== expectedBase.origin || !supplied.pathname.startsWith(expectedPrefix)) return null;
        } catch {
            return null;
        }
    }

    return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Authenticate the egress relay, which holds PROXY_SECRET but not the worker API key.
 * Same AES-256-GCM envelope the relay already accepts, in the opposite direction: the
 * timestamp inside makes a captured header useless after a couple of minutes.
 */
function authenticateRelay(req: FastifyRequest, reply: FastifyReply): boolean {
    const secret = process.env.PROXY_SECRET || '';
    if (!/^[a-f0-9]{64}$/i.test(secret)) {
        reply.code(503).send({ error: 'Relay authentication is not configured' });
        return false;
    }

    const encrypted = req.headers['x-encrypted-auth'];
    if (typeof encrypted !== 'string' || !encrypted) {
        reply.code(401).send({ error: 'Encrypted credentials required' });
        return false;
    }

    try {
        const buf = Buffer.from(encrypted, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), buf.subarray(0, 12));
        decipher.setAuthTag(buf.subarray(12, 28));
        const payload = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
        const timestamp = Number(payload._ts);
        if (!Number.isFinite(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > config.security.proxyMaxSkewSeconds) {
            reply.code(401).send({ error: 'Expired credentials' });
            return false;
        }
    } catch {
        reply.code(401).send({ error: 'Invalid credentials' });
        return false;
    }
    return true;
}

export async function workerRoutes(fastify: FastifyInstance) {

    // The relay reconciles its dedicated egress IPs against this list and releases the
    // ones whose token is gone, so deleting a token in the admin panel frees its address
    // instead of leaving it pinned to the relay's interface forever.
    fastify.get('/v2/internal/egress-ids', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateRelay(req, reply)) return;
        return reply.send({ ids: getAllQobuzTokenIds() });
    });

    fastify.get('/v2/workers/credentials', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        const latest = getLatestAutoCredential();
        const appId = latest?.appId || config.qobuz.appId;
        const appSecret = latest?.appSecret || config.qobuz.secret;
        return reply.send({ appId, appSecret });
    });

    fastify.post('/v2/workers/claim', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-claim')) return;
        const { workerId, count, maxTracks, minTracks } = req.body as any;
        const safeCount = Number(count);
        const safeMaxTracks = maxTracks == null ? undefined : Number(maxTracks);
        const safeMinTracks = minTracks == null ? undefined : Number(minTracks);
        if (!validWorkerId(workerId) || !Number.isInteger(safeCount) || safeCount < 1 || safeCount > 100) {
            return reply.code(400).send({ error: 'Invalid workerId or count' });
        }
        if ((safeMaxTracks != null && (!Number.isInteger(safeMaxTracks) || safeMaxTracks < 1 || safeMaxTracks > 10000))
            || (safeMinTracks != null && (!Number.isInteger(safeMinTracks) || safeMinTracks < 1 || safeMinTracks > 10000))) {
            return reply.code(400).send({ error: 'Invalid track filters' });
        }
        const routing = getRoutingConfig();
        if (routing.mode === 'vps_only') return reply.send({ jobs: [] });
        const cap = routing.workerMaxClaim || 20;
        const jobs = claimJobsForWorker(workerId, Math.min(safeCount, cap), safeMaxTracks, safeMinTracks);
        return reply.send({ jobs: jobs.map(serializeWorkerJob) });
    });

    fastify.post('/v2/workers/update', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-update')) return;
        const { downloadId, workerId, updates } = req.body as any;
        if (!JOB_ID_PATTERN.test(String(downloadId || '')) || !validWorkerId(workerId) || !updates) {
            return reply.code(400).send({ error: 'Invalid fields' });
        }

        const job = getDownload(downloadId);
        if (!job) return reply.code(404).send({ error: 'Job not found' });
        if (job.source === 'qobuz-local') return reply.code(403).send({ error: 'Local downloads cannot be updated by workers' });
        if (job.claimedBy !== workerId) return reply.code(403).send({ error: 'Not your job' });
        if (job.status === 'cancelled') return reply.code(409).send({ error: 'Job is cancelled' });

        const cleanUpdates = sanitizeWorkerUpdates(downloadId, updates);
        if (!cleanUpdates) return reply.code(400).send({ error: 'Invalid update fields' });

        updateDownload(downloadId, cleanUpdates);
        return reply.send({ success: true });
    });

    fastify.post('/v2/workers/heartbeat', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-heartbeat')) return;
        const { workerId, activeJobIds } = req.body as any;
        if (!validWorkerId(workerId) || !validJobIds(activeJobIds)) return reply.code(400).send({ error: 'Invalid fields' });
        const refreshed = refreshWorkerLease(workerId, activeJobIds);
        const cancelled = activeJobIds.filter((id: string) => {
            const job = getDownload(id);
            return job?.claimedBy === workerId && job.status === 'cancelled';
        });
        return reply.send({ refreshed, cancelled });
    });

    fastify.post('/v2/workers/release', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-release')) return;
        const { workerId, jobIds } = req.body as any;
        if (!validWorkerId(workerId) || (jobIds != null && !validJobIds(jobIds))) return reply.code(400).send({ error: 'Invalid fields' });
        const released = releaseWorkerJobs(workerId, jobIds);
        return reply.send({ released });
    });

    // GET /v2/workers/token — Get the current queued token for workers
    fastify.get('/v2/workers/token', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-token')) return;
        // Round-robin so the worker's download traffic is spread over the pool instead of
        // pinning every job on one account (workers cache this token for 60s at a time).
        const token = getNextQobuzToken();
        if (!token) return reply.code(503).send({ error: 'No tokens available' });
        markQobuzTokenUsed(token);
        // egressId lets the worker ask the relay for this account's dedicated public IP.
        return reply.send({ token, egressId: getQobuzTokenEgressId(token), totalActive: getActiveQobuzTokens().length });
    });

    // POST /v2/workers/token/failed — Let workers immediately trigger token failover
    fastify.post('/v2/workers/token/failed', async (req: FastifyRequest, reply: FastifyReply) => {
        if (!authenticateWorker(req, reply)) return;
        if (!enforceWorkerRouteLimit(req, reply, 'worker-token-failed')) return;
        const { token } = req.body as any;
        if (!token || typeof token !== 'string' || token.length < 10) {
            return reply.code(400).send({ error: 'Invalid token' });
        }
        const isKnownToken = getActiveQobuzTokens().some(candidate => constantTimeEquals(candidate, token));
        if (!isKnownToken) return reply.code(404).send({ error: 'Token not found' });
        const result = await checkQobuzToken(token, 'reported by worker');
        return reply.send({ success: true, ...result, totalActive: getActiveQobuzTokens().length });
    });
}
