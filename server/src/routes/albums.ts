/**
 * Album Info Routes — /v2/albums/:albumId
 * Supports both Qobuz and Tidal sources via ?source=qobuz|tidal query param.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getAlbumInfoFromQobuz } from '../services/qobuz-api.js';
import { getTidalAlbum, isTidalEnabled } from '../services/tidal-api.js';
import { authenticateRequest } from '../auth/supabase.js';
import { checkGenericRouteRateLimit, getClientIP } from '../services/antibot.js';
import { config } from '../config.js';
import { isUserBlocked } from '../db/client.js';

type AlbumSource = 'qobuz' | 'tidal';

function resolveAlbumSource(req: FastifyRequest): AlbumSource {
    const raw = ((req.query as any)?.source || (req.headers as any)['x-arcod-source'] || 'qobuz').toString().toLowerCase();
    if (raw === 'tidal' && isTidalEnabled()) return 'tidal';
    return 'qobuz';
}

function isTrustedProxy(req: FastifyRequest): boolean {
    return !!(req as any).trustedProxy;
}

export async function albumRoutes(fastify: FastifyInstance) {

    async function handleAlbum(req: FastifyRequest, reply: FastifyReply, appRoute: string, bucket = 'album') {
        const { albumId } = req.params as { albumId: string };
        const country = req.headers['token-country'] as string || undefined;
        const source = resolveAlbumSource(req);
        const q = req.query as any;

        if (!albumId || albumId.length > 120) return reply.code(400).send({ error: 'Invalid album ID' });

        try {
            const user = await authenticateRequest(req.headers.authorization || '');
            if (!user && !isTrustedProxy(req)) {
                return reply.code(401).send({ success: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
            }
            if (user && !user.emailVerified) {
                return reply.code(403).send({ success: false, error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
            }
            if (user) {
                const blockedUser = isUserBlocked(user.uid, user.email);
                if (blockedUser.blocked) {
                    return reply.code(403).send({ success: false, error: 'Access denied', code: 'USER_BLOCKED', message: blockedUser.reason || 'This account is blocked.' });
                }
            }
            const isStashRoute = appRoute.startsWith('/v2/stash/');
            const clientIp = getClientIP(req);
            const hasAuthenticatedUser = !!(user?.email || user?.uid);
            const userPerMinute = isStashRoute ? config.stashLimits.albumUserPerMinute : config.catalogLimits.albumUserPerMinute;
            const userPerHour = isStashRoute ? config.stashLimits.albumUserPerHour : config.catalogLimits.albumUserPerHour;
            const rawIpPerMinute = isStashRoute ? config.stashLimits.albumIpPerMinute : config.catalogLimits.albumIpPerMinute;
            const rawIpPerHour = isStashRoute ? config.stashLimits.albumIpPerHour : config.catalogLimits.albumIpPerHour;
            const ipPerMinute = hasAuthenticatedUser ? Math.max(rawIpPerMinute, userPerMinute * 25) : rawIpPerMinute;
            const ipPerHour = hasAuthenticatedUser ? Math.max(rawIpPerHour, userPerHour * 25) : rawIpPerHour;
            const limit = checkGenericRouteRateLimit({
                bucket,
                route: appRoute,
                userId: user?.uid,
                userEmail: user?.email,
                ip: clientIp,
                userPerMinute,
                userPerHour,
                ipPerMinute,
                ipPerHour,
                autobanIpPerMinute: isStashRoute ? undefined : ipPerMinute * 3,
            });
            if (!limit.allowed) {
                if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
                return reply.code(limit.statusCode).send({ success: false, error: limit.error });
            }

            if (source === 'tidal') {
                const albumInfo = await getTidalAlbum(albumId, country);
                return reply.send({ success: true, data: albumInfo, source: 'tidal' });
            }

            const albumInfo = await getAlbumInfoFromQobuz(
                albumId, country,
                { albumTitle: q.title, artistName: q.artist },
                {
                    appRoute,
                    userId: user?.uid,
                    userEmail: user?.email,
                    ip: clientIp,
                    country,
                    query: albumId,
                }
            );
            return reply.send({ success: true, data: albumInfo, source: 'qobuz' });
        } catch (error) {
            console.error('Get album info error:', error);
            // Propagate a genuine "not found on Qobuz" as 404 instead of a scary 500,
            // so unavailable/region-locked releases read as "not available", not a crash.
            const status = (error as any)?.httpStatus === 404 ? 404 : 500;
            return reply.code(status).send({
                success: false,
                error: error instanceof Error ? error.message : 'Internal error',
            });
        }
    }

    // GET /v2/albums/:albumId
    fastify.get('/v2/albums/:albumId', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleAlbum(req, reply, '/v2/albums/:albumId');
    });

    fastify.get('/v2/player/albums/:albumId', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleAlbum(req, reply, '/v2/player/albums/:albumId', 'player-album');
    });

    fastify.get('/v2/stash/albums/:albumId', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleAlbum(req, reply, '/v2/stash/albums/:albumId', 'stash-album');
    });

    fastify.get('/v2/desktop/albums/:albumId', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleAlbum(req, reply, '/v2/desktop/albums/:albumId', 'desktop-album');
    });
}
