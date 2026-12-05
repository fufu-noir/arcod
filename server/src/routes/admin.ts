/**
 * admin routes — jobs, blocked ips, rate limits, routing config
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authenticateRequest, isAdmin } from '../auth/supabase.js';
import {
    getAllDownloadsForAdmin, getDownload, updateDownload, deleteDownload as dbDeleteDownload,
    getAllBlockedIPs, blockIP, unblockIP,
    getAllBlockedUsers, blockUser, unblockUser, isUserBlocked, getUserSecuritySummary,
    getAllRateLimitedIPs, addRateLimitedIP, removeRateLimitedIP,
    getRoutingConfig, setRoutingConfig,
    getAllUserRateLimits, addUserRateLimit, removeUserRateLimit,
    addQobuzToken, removeQobuzToken, toggleQobuzToken, getAllQobuzTokens, resetQobuzTokenFailCount,
    getQobuzTokenById, reactivateAllQobuzTokens, setQobuzTokenQueueOrders, setQobuzTokenEgressRoute,
    getAllTokenStats,
    getAllAppCredentials, addAppCredential, removeAppCredential, setTokenAppCredential,
    getTokenRotationStatus,
    getQobuzTrafficStats,
    getQobuzIdentityTrafficDetails,
    addApiAllowlistEntry,
    removeApiAllowlistEntry,
    getApiAllowlistEntries,
    isApiIPAllowlisted,
    isApiOriginAllowlisted,
    purgePersistentApiCaches,
} from '../db/client.js';
import db from '../db/client.js';
import { getLocalPolicy, setLocalPolicy, DEFAULT_LOCAL_MESSAGE } from '../lib/local-mode-policy.js';
import { getDesktopPolicy, setDesktopPolicy, isValidDesktopVersion, DEFAULT_DESKTOP_MESSAGE } from '../lib/desktop-policy.js';
import { deleteFolder, extractKeyFromUrl } from '../storage/r2.js';
import { config } from '../config.js';
import { availableEgressRoutes, checkQobuzToken, clearQobuzMemoryCaches } from '../services/qobuz-api.js';
import { getClientIP } from '../services/antibot.js';
import { clearLyricsCache } from './lyrics.js';

let maintenanceMode = false;
let maintenanceMessage = 'We are performing a quick update. Please try again in a few minutes.';

export function isMaintenanceMode(): boolean { return maintenanceMode; }
export function getMaintenanceMessage(): string { return maintenanceMessage; }

export async function jobRoutes(fastify: FastifyInstance) {

    function serializeJob(job: any, includeOwner: boolean) {
        return {
            id: job.id,
            type: job.trackId ? 'track' : 'album',
            status: job.status,
            source: job.source,
            progress: job.progress,
            description: job.description,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            albumId: job.albumId,
            albumTitle: job.albumTitle,
            artistName: job.artistName,
            trackCount: job.tracksCount,
            trackId: job.trackId,
            fileName: job.fileName,
            fileSize: job.fileSize,
            error: job.error,
            ...(includeOwner ? { userId: job.userId, userEmail: job.userEmail, ip: job.ip } : {}),
        };
    }

    function getTokensWithStats() {
        const allStats = getAllTokenStats();
        return getAllQobuzTokens().map(token => ({
            ...token,
            stats: allStats.filter(stat => stat.tokenHash === token.tokenHash),
        }));
    }

    // GET /admin/maintenance — Get maintenance status
    fastify.get('/admin/maintenance', async (req: FastifyRequest, reply: FastifyReply) => {
        return reply.header('Cache-Control', 'no-store').send({ enabled: maintenanceMode, message: maintenanceMessage, localPolicy: getLocalPolicy(), cloudPolicy: { enabled: false, message: '' } });
    });

    fastify.post('/admin/local-mode-policy', async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        const body = req.body as { enabled?: unknown; message?: unknown } | null;
        if (!body || typeof body.enabled !== 'boolean' || typeof body.message !== 'string' || body.message.length > 300) {
            return reply.code(400).send({ error: 'Provide an enabled flag and a message of at most 300 characters.' });
        }
        return reply.send(setLocalPolicy({ enabled: body.enabled, message: body.message.trim() || DEFAULT_LOCAL_MESSAGE }));
    });

    // GET/POST /admin/desktop-policy — kill switch + minimum client version for /v2/desktop/*
    fastify.get('/admin/desktop-policy', async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        return reply.header('Cache-Control', 'no-store').send(getDesktopPolicy());
    });

    fastify.post('/admin/desktop-policy', async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        const body = req.body as { enabled?: unknown; minVersion?: unknown; message?: unknown } | null;
        if (
            !body
            || typeof body.enabled !== 'boolean'
            || !isValidDesktopVersion(body.minVersion)
            || typeof body.message !== 'string'
            || body.message.length > 300
        ) {
            return reply.code(400).send({ error: 'Provide enabled (boolean), minVersion ("major.minor.patch") and a message of at most 300 characters.' });
        }
        return reply.send(setDesktopPolicy({
            enabled: body.enabled,
            minVersion: body.minVersion,
            message: body.message.trim() || DEFAULT_DESKTOP_MESSAGE,
        }));
    });

    // GET /admin/dashboard - Aggregate the frequently-polled admin data.
    fastify.get('/admin/dashboard', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        return reply.send({
            success: true,
            jobs: getAllDownloadsForAdmin().map((job: any) => serializeJob(job, true)),
            blockedIPs: getAllBlockedIPs(),
            rateLimitedIPs: getAllRateLimitedIPs(),
            maintenance: {
                enabled: maintenanceMode,
                message: maintenanceMessage,
            },
            routing: getRoutingConfig(),
            localPolicy: getLocalPolicy(),
            desktopPolicy: getDesktopPolicy(),
            userRateLimits: getAllUserRateLimits(),
            tokens: getTokensWithStats(),
        });
    });

    // POST /admin/maintenance — Toggle maintenance mode (admin only)
    fastify.post('/admin/maintenance', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        maintenanceMode = !!body.enabled;
        if (typeof body.message === 'string' && body.message.trim()) maintenanceMessage = body.message.trim().slice(0, 300);
        console.log(`[Admin] Maintenance mode ${maintenanceMode ? 'ENABLED' : 'DISABLED'} by ${user.email}`);
        return reply.send({ success: true, enabled: maintenanceMode, message: maintenanceMessage });
    });

    // POST /admin/cache/purge - Clear derived API response caches (admin only)
    fastify.post('/admin/cache/purge', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user) return reply.code(401).send({ error: 'Unauthorized' });
        if (!isAdmin(user)) return reply.code(403).send({ error: 'Forbidden' });

        const persistent = purgePersistentApiCaches();
        const qobuzMemory = clearQobuzMemoryCaches();
        const lyrics = clearLyricsCache();
        const deleted = {
            ...persistent,
            streamUrls: qobuzMemory.streamUrls,
            lyrics,
        };
        const totalDeleted = Object.values(deleted).reduce((total, count) => total + count, 0);
        const purgedAt = new Date().toISOString();

        console.log(`[Admin] API caches purged by ${user.email}: ${JSON.stringify(deleted)}`);
        return reply.send({ success: true, deleted, totalDeleted, purgedAt });
    });

    // GET /jobs — List all jobs (admin)
    fastify.get('/jobs', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);

        if (!user) return reply.code(401).send({ error: 'Unauthorized' });

        // For admins return all jobs, for users return their own
        const isAdminUser = isAdmin(user);
        let jobs;

        if (isAdminUser) {
            jobs = getAllDownloadsForAdmin();
        } else {
            const { getDownloadsByEmail } = await import('../db/client.js');
            jobs = getDownloadsByEmail(user.email, 50);
        }

        return reply.send({ success: true, jobs: jobs.map((job: any) => serializeJob(job, isAdminUser)) });
    });

    // POST /jobs/:id/cancel — Cancel a job
    fastify.post('/jobs/:id/cancel', async (req: FastifyRequest, reply: FastifyReply) => {
        const { id } = req.params as { id: string };
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);

        if (!user) return reply.code(401).send({ error: 'Unauthorized' });

        const job = getDownload(id);
        if (!job) return reply.code(404).send({ error: 'Job not found' });

        if (!isAdmin(user) && user.uid !== job.userId) {
            return reply.code(403).send({ error: 'Access denied' });
        }

        updateDownload(id, { status: 'cancelled', description: 'Cancelled by admin' });

        // Clean up R2 files
        if (job.downloadUrl) {
            try {
                const key = extractKeyFromUrl(job.downloadUrl);
                const prefix = key.substring(0, key.lastIndexOf('/') + 1);
                if (prefix) await deleteFolder(prefix);
            } catch (err) {
                console.warn('Failed to cleanup R2:', err);
            }
        }

        return reply.send({ success: true });
    });

    // POST /admin/jobs/cancel-bulk — Cancel jobs by status filter (admin only)
    fastify.post('/admin/jobs/cancel-bulk', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { statuses, mode = 'all' } = (req.body ?? {}) as { statuses?: string[]; mode?: string };
        if (!['all', 'cloud', 'local'].includes(mode)) {
            return reply.code(400).send({ error: 'Invalid mode; expected all, cloud or local' });
        }
        if (!Array.isArray(statuses) || statuses.length === 0) {
            return reply.code(400).send({ error: 'Missing statuses array' });
        }

        const allowed = ['pending', 'processing', 'downloading', 'queued'];
        const filtered = statuses.filter(s => allowed.includes(s));
        if (filtered.length === 0) return reply.code(400).send({ error: 'No cancellable statuses provided' });

        const placeholders = filtered.map(() => '?').join(',');
        const sourceFilter = mode === 'local' ? ' AND source = ?' : mode === 'cloud' ? ' AND source IS NOT ?' : '';
        const params = mode === 'all' ? filtered : [...filtered, 'qobuz-local'];
        const result = db.prepare(
            `UPDATE downloads SET status='cancelled', description='Cancelled by admin', updatedAt=datetime('now') WHERE status IN (${placeholders})${sourceFilter}`
        ).run(...params);

        return reply.send({ success: true, cancelled: result.changes });
    });

    // GET /admin/blocked-ips
    fastify.get('/admin/blocked-ips', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const blockedIPs = getAllBlockedIPs();
        return reply.send({ success: true, blockedIPs });
    });

    // POST /admin/blocked-ips — Block an IP
    fastify.post('/admin/blocked-ips', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.ip) return reply.code(400).send({ error: 'Missing IP' });

        const isPermanent = body.permanent !== false;
        const durationMs = isPermanent ? undefined : (body.durationMinutes || 15) * 60 * 1000;

        blockIP(body.ip, body.reason || 'Manually blocked', {
            permanent: isPermanent,
            durationMs,
            blockedBy: 'admin',
            blockType: body.blockType,
        });

        return reply.code(201).send({ success: true });
    });

    // DELETE /admin/blocked-ips/:ip — Unblock an IP
    fastify.delete('/admin/blocked-ips/:ip', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { ip } = req.params as { ip: string };
        unblockIP(decodeURIComponent(ip));
        return reply.send({ success: true });
    });

    // POST /admin/api-allowlist — Allow direct API access for a trusted IP/origin
    fastify.post('/admin/api-allowlist', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        const type = body.type === 'origin' ? 'origin' : 'ip';
        const value = typeof body.value === 'string' ? body.value.trim() : '';
        if (!value) return reply.code(400).send({ error: 'Missing allowlist value' });

        addApiAllowlistEntry(type, value, body.reason || 'Trusted dev/test access', user.email || 'admin');
        return reply.code(201).send({ success: true });
    });

    // DELETE /admin/api-allowlist/:id — Remove trusted API access
    fastify.delete('/admin/api-allowlist/:id', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        const numericId = Number(id);
        if (!Number.isInteger(numericId) || numericId <= 0) return reply.code(400).send({ error: 'Invalid allowlist id' });
        removeApiAllowlistEntry(numericId);
        return reply.send({ success: true });
    });

    // GET /admin/api-allowlist/debug — Show what the API sees for this admin request
    fastify.get('/admin/api-allowlist/debug', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const clientIp = getClientIP(req);
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
        return reply.send({
            success: true,
            clientIp,
            origin,
            ipAllowlisted: isApiIPAllowlisted(clientIp),
            originAllowlisted: isApiOriginAllowlisted(origin),
        });
    });

    // GET /admin/blocked-users
    fastify.get('/admin/blocked-users', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        return reply.send({ success: true, blockedUsers: getAllBlockedUsers() });
    });

    // POST /admin/blocked-users — Block a user by email or Supabase uid
    fastify.post('/admin/blocked-users', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.identifier) return reply.code(400).send({ error: 'Missing identifier' });

        const isPermanent = body.permanent !== false;
        const durationMs = isPermanent ? undefined : (body.durationMinutes || 60) * 60 * 1000;
        blockUser(body.identifier, body.reason || 'Blocked by admin', {
            identifierType: body.identifierType || 'email',
            permanent: isPermanent,
            durationMs,
            blockedBy: user.email || 'admin',
        });

        return reply.code(201).send({ success: true });
    });

    // DELETE /admin/blocked-users/:identifier — Unblock by email or uid
    fastify.delete('/admin/blocked-users/:identifier', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { identifier } = req.params as { identifier: string };
        unblockUser(decodeURIComponent(identifier));
        return reply.send({ success: true });
    });

    // GET /admin/users/:identifier/security — User ban status + observed IPs
    fastify.get('/admin/users/:identifier/security', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { identifier } = req.params as { identifier: string };
        return reply.send({ success: true, ...getUserSecuritySummary(decodeURIComponent(identifier)) });
    });

    // GET /admin/rate-limits
    fastify.get('/admin/rate-limits', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const rateLimitedIPs = getAllRateLimitedIPs();
        return reply.send({ success: true, rateLimitedIPs });
    });

    // POST /admin/rate-limits — Add rate limit
    fastify.post('/admin/rate-limits', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.ip) return reply.code(400).send({ error: 'Missing IP' });

        addRateLimitedIP(body.ip, body.maxDownloadsPerHour || 10, body.reason || 'Rate limit applied');
        return reply.code(201).send({ success: true });
    });

    // DELETE /admin/rate-limits/:ip — Remove rate limit
    fastify.delete('/admin/rate-limits/:ip', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { ip } = req.params as { ip: string };
        removeRateLimitedIP(ip);
        return reply.send({ success: true });
    });

    // GET /admin/user-rate-limits
    fastify.get('/admin/user-rate-limits', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        return reply.send({ success: true, limits: getAllUserRateLimits() });
    });

    // POST /admin/user-rate-limits
    fastify.post('/admin/user-rate-limits', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.identifier) return reply.code(400).send({ error: 'Missing identifier' });

        addUserRateLimit(
            body.identifier,
            body.identifierType || 'email',
            body.limitType || 'jobs',
            body.maxPerWindow || 50,
            body.windowHours || 1,
            body.reason || ''
        );
        return reply.code(201).send({ success: true });
    });

    // DELETE /admin/user-rate-limits/:identifier
    fastify.delete('/admin/user-rate-limits/:identifier', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { identifier } = req.params as { identifier: string };
        removeUserRateLimit(decodeURIComponent(identifier));
        return reply.send({ success: true });
    });

    // GET /admin/routing — Get routing config
    fastify.get('/admin/routing', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        return reply.send({ success: true, routing: getRoutingConfig() });
    });

    // POST /admin/routing — Update routing config
    fastify.post('/admin/routing', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        const body = req.body as any;
        const updated = setRoutingConfig(body);
        console.log(`[Admin] Routing config updated by ${user.email}:`, updated);
        return reply.send({ success: true, routing: updated });
    });

    // GET /admin/tokens — List tokens (only shows preview, never full token)
    fastify.get('/admin/tokens', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        return reply.send({ success: true, tokens: getTokensWithStats() });
    });

    // POST /admin/tokens — Add a new token
    fastify.post('/admin/tokens', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.token || typeof body.token !== 'string' || body.token.length < 10) {
            return reply.code(400).send({ error: 'Invalid token' });
        }

        try {
            const result = addQobuzToken(body.token.trim(), body.label || '');
            console.log(`[Admin] Qobuz token record ${result.id} added by ${user.email}`);
            return reply.code(201).send({ success: true, ...result });
        } catch (err: any) {
            return reply.code(409).send({ error: err.message });
        }
    });

    // DELETE /admin/tokens/:id — Remove a token
    fastify.delete('/admin/tokens/:id', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        removeQobuzToken(parseInt(id));
        console.log(`[Admin] Token ${id} removed by ${user.email}`);
        return reply.send({ success: true });
    });

    // POST /admin/tokens/:id/toggle — Enable/disable a token
    fastify.post('/admin/tokens/:id/toggle', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        const body = req.body as any;
        toggleQobuzToken(parseInt(id), !!body.enabled);
        return reply.send({ success: true });
    });

    // POST /admin/tokens/:id/reset — Reset fail count
    fastify.post('/admin/tokens/:id/reset', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        resetQobuzTokenFailCount(parseInt(id));
        return reply.send({ success: true });
    });

    // GET /admin/egress-routes — List available egress routes for the dropdown
    fastify.get('/admin/egress-routes', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        return reply.send({ routes: availableEgressRoutes() });
    });

    // POST /admin/tokens/:id/egress — Set egress route for a token
    fastify.post('/admin/tokens/:id/egress', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        const body = req.body as any;
        const route = String(body?.route || 'local').trim();
        if (!availableEgressRoutes().includes(route)) {
            return reply.code(400).send({ error: `Unknown or unconfigured egress route: ${route}` });
        }
        setQobuzTokenEgressRoute(parseInt(id), route);
        return reply.send({ success: true, route });
    });

    // POST /admin/tokens/:id/check — Test one token now
    fastify.post('/admin/tokens/:id/check', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        const tokenId = parseInt(id);
        if (!Number.isFinite(tokenId)) return reply.code(400).send({ error: 'Invalid token id' });

        const token = getQobuzTokenById(tokenId);
        if (!token) return reply.code(404).send({ error: 'Token not found' });

        const result = await checkQobuzToken(token);
        return reply.send({ success: true, ...result });
    });

    // POST /admin/tokens/reactivate — Reset failed tokens and rebuild the queue
    fastify.post('/admin/tokens/reactivate', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const changed = reactivateAllQobuzTokens();
        return reply.send({ success: true, changed });
    });

    // POST /admin/tokens/reorder — Replace queue order with the provided id list
    fastify.post('/admin/tokens/reorder', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!Array.isArray(body?.ids)) return reply.code(400).send({ error: 'Missing ids array' });

        const ids = body.ids
            .map((id: unknown) => Number(id))
            .filter((id: number) => Number.isInteger(id) && id > 0);
        if (ids.length === 0 || ids.length !== body.ids.length) {
            return reply.code(400).send({ error: 'Invalid token ids' });
        }

        setQobuzTokenQueueOrders(ids);
        return reply.send({ success: true });
    });

    // GET /admin/app-credentials — List all Qobuz app_id/secret pairs
    fastify.get('/admin/app-credentials', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        return reply.send({ success: true, credentials: getAllAppCredentials() });
    });

    // POST /admin/app-credentials — Add a new app_id/secret pair
    fastify.post('/admin/app-credentials', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const body = req.body as any;
        if (!body.appId || !body.appSecret) {
            return reply.code(400).send({ error: 'appId and appSecret are required' });
        }
        const result = addAppCredential(body.appId.trim(), body.appSecret.trim(), body.label || '');
        console.log(`[Admin] App credential ${result.id} added by ${user.email}`);
        return reply.code(201).send({ success: true, ...result });
    });

    // DELETE /admin/app-credentials/:id — Remove an app credential
    fastify.delete('/admin/app-credentials/:id', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        removeAppCredential(parseInt(id));
        console.log(`[Admin] App credential ${id} removed by ${user.email}`);
        return reply.send({ success: true });
    });

    // POST /admin/tokens/:id/app-credential — Assign an app credential to a token
    fastify.post('/admin/tokens/:id/app-credential', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = req.params as { id: string };
        const body = req.body as any;
        const credentialId = body.credentialId === null || body.credentialId === undefined ? null : parseInt(body.credentialId);
        setTokenAppCredential(parseInt(id), credentialId);
        console.log(`[Admin] Token ${id} assigned to app credential ${credentialId ?? 'global'} by ${user.email}`);
        return reply.send({ success: true });
    });

    // GET /admin/token-rotation — Status of token shift rotation
    fastify.get('/admin/token-rotation', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });
        return reply.send({ success: true, tokens: getTokenRotationStatus() });
    });

    // GET /admin/qobuz-traffic — Live Qobuz request telemetry (admin only)
    fastify.get('/admin/qobuz-traffic', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const query = req.query as any;
        const rawWindowSeconds = Number(query.windowSeconds);
        const windowSeconds = rawWindowSeconds === 0 ? 0 : Math.min(24 * 60 * 60, Math.max(60, rawWindowSeconds || 3600));
        const tokenId = Number(query.tokenId) || undefined;
        return reply.send({ success: true, ...getQobuzTrafficStats(windowSeconds, tokenId) });
    });

    // GET /admin/qobuz-traffic/identity — Live per-user/IP request details (admin only)
    fastify.get('/admin/qobuz-traffic/identity', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const query = req.query as any;
        const identityType = query.identityType === 'ip' ? 'ip' : 'email';
        const identity = typeof query.identity === 'string' ? query.identity.trim() : '';
        if (!identity) return reply.code(400).send({ error: 'Missing identity' });

        const rawWindowSeconds = Number(query.windowSeconds);
        const windowSeconds = rawWindowSeconds === 0 ? 0 : Math.min(24 * 60 * 60, Math.max(60, rawWindowSeconds || 3600));
        const tokenId = Number(query.tokenId) || undefined;
        return reply.send({
            success: true,
            ...getQobuzIdentityTrafficDetails({ windowSeconds, tokenId, identityType, identity }),
        });
    });

    // GET /admin/security-stats — Full security dashboard data
    fastify.get('/admin/security-stats', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user || !isAdmin(user)) return reply.code(401).send({ error: 'Unauthorized' });

        const { default: db } = await import('../db/client.js');
        const now = new Date();
        const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
        const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

        // Stats
        const hourlyStats = db.prepare(`
            SELECT
                COUNT(*) as total,
                SUM(CASE WHEN userId LIKE 'guest_%' THEN 1 ELSE 0 END) as guests,
                SUM(CASE WHEN userId NOT LIKE 'guest_%' THEN 1 ELSE 0 END) as authenticated,
                COUNT(DISTINCT CASE WHEN userId NOT LIKE 'guest_%' THEN userEmail END) as uniqueUsers,
                COUNT(DISTINCT ip) as uniqueIPs
            FROM downloads WHERE createdAt >= ?
        `).get(hourAgo) as any;

        const dailyStats = db.prepare(`
            SELECT
                COUNT(*) as total,
                SUM(CASE WHEN userId LIKE 'guest_%' THEN 1 ELSE 0 END) as guests,
                SUM(CASE WHEN userId NOT LIKE 'guest_%' THEN 1 ELSE 0 END) as authenticated,
                COUNT(DISTINCT CASE WHEN userId NOT LIKE 'guest_%' THEN userEmail END) as uniqueUsers,
                COUNT(DISTINCT ip) as uniqueIPs
            FROM downloads WHERE createdAt >= ?
        `).get(dayAgo) as any;

        // Top users
        const topUsersHourly = db.prepare(`
            SELECT userEmail as email, COUNT(*) as count, COALESCE(SUM(fileSize), 0) as size,
                   CASE WHEN userId LIKE 'guest_%' THEN 1 ELSE 0 END as isGuest
            FROM downloads WHERE createdAt >= ?
            GROUP BY userEmail ORDER BY count DESC LIMIT 20
        `).all(hourAgo).map((r: any) => ({ ...r, isGuest: !!r.isGuest }));

        const topUsersDaily = db.prepare(`
            SELECT userEmail as email, COUNT(*) as count, COALESCE(SUM(fileSize), 0) as size,
                   CASE WHEN userId LIKE 'guest_%' THEN 1 ELSE 0 END as isGuest
            FROM downloads WHERE createdAt >= ?
            GROUP BY userEmail ORDER BY count DESC LIMIT 20
        `).all(dayAgo).map((r: any) => ({ ...r, isGuest: !!r.isGuest }));

        // Top IPs
        const topIPsHourly = db.prepare(`
            SELECT ip, COUNT(*) as count, COALESCE(SUM(fileSize), 0) as size
            FROM downloads WHERE createdAt >= ? AND ip IS NOT NULL
            GROUP BY ip ORDER BY count DESC LIMIT 20
        `).all(hourAgo);

        const topIPsDaily = db.prepare(`
            SELECT ip, COUNT(*) as count, COALESCE(SUM(fileSize), 0) as size
            FROM downloads WHERE createdAt >= ? AND ip IS NOT NULL
            GROUP BY ip ORDER BY count DESC LIMIT 20
        `).all(dayAgo);

        // Blocked IPs/users
        const blockedItems = getAllBlockedIPs();
        const autobanned = blockedItems.filter((b: any) => b.autoban).length;
        const blockedUsers = getAllBlockedUsers();
        const apiAllowlist = getApiAllowlistEntries();

        // Recent downloads
        const recentDownloads = db.prepare(`
            SELECT id, userEmail, albumTitle, artistName, createdAt, status, fileSize
            FROM downloads ORDER BY createdAt DESC LIMIT 25
        `).all();

        const blockedUserEmails = new Set(blockedUsers.map((item: any) => String(item.identifier || '').toLowerCase()));
        const decorateUser = (row: any) => ({
            ...row,
            blocked: blockedUserEmails.has(String(row.email || '').toLowerCase()),
        });

        return reply.send({
            stats: {
                hourly: { total: hourlyStats.total || 0, guests: hourlyStats.guests || 0, authenticated: hourlyStats.authenticated || 0, uniqueUsers: hourlyStats.uniqueUsers || 0, uniqueIPs: hourlyStats.uniqueIPs || 0 },
                daily: { total: dailyStats.total || 0, guests: dailyStats.guests || 0, authenticated: dailyStats.authenticated || 0, uniqueUsers: dailyStats.uniqueUsers || 0, uniqueIPs: dailyStats.uniqueIPs || 0 },
            },
            topUsers: { hourly: topUsersHourly.map(decorateUser), daily: topUsersDaily.map(decorateUser) },
            topIPs: { hourly: topIPsHourly, daily: topIPsDaily },
            blocked: { total: blockedItems.length, autobanned, items: blockedItems },
            blockedUsers: { total: blockedUsers.length, items: blockedUsers },
            apiAllowlist: { total: apiAllowlist.length, items: apiAllowlist },
            recentDownloads,
            limits: {
                authHourly: config.authUserHourlyLimit,
                authDaily: config.authUserDailyLimit,
                ipHourly: config.ipHourlyLimit,
                guestHourly: config.guestHourlyLimit,
                concurrent: config.authUserConcurrentLimit,
                autoBanRapid: config.autobanRapidThreshold,
                autoBanHourly: config.autobanHourlyThreshold,
                autoBanDaily: config.autobanDailyThreshold,
            },
        });
    });
}
