/**
 * Catalog Routes — /v2/search + /v2/tracks/:trackId/url
 * Supports both Qobuz and Tidal sources via ?source=qobuz|tidal query param.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { searchQobuz, getArtistFromQobuz, getArtistReleasesFromQobuz, getTrackInfoFromQobuz, getPlaylistFromQobuz, type QobuzRequestContext } from '../services/qobuz-api.js';
import { searchTidal, getTidalArtist, getTidalArtistReleases, getTidalTrack, isTidalEnabled } from '../services/tidal-api.js';
import { authenticateRequest } from '../auth/supabase.js';
import { checkCatalogSearchRateLimit, checkGenericRouteRateLimit, getClientIP } from '../services/antibot.js';
import { config } from '../config.js';
import { isUserBlocked } from '../db/client.js';
import { getAliased } from '../lib/route-alias.js';

type CatalogSource = 'qobuz' | 'tidal';

function resolveSource(req: FastifyRequest): CatalogSource {
    const raw = ((req.query as any)?.source || (req.headers as any)['x-arcod-source'] || 'qobuz').toString().toLowerCase();
    if (raw === 'tidal' && isTidalEnabled()) return 'tidal';
    return 'qobuz';
}

// Desktop requests reach the shared handlers through /v2/desktop/* aliases.
function isDesktopRequest(req: FastifyRequest): boolean {
    return req.url.startsWith('/v2/desktop/');
}

export async function catalogRoutes(fastify: FastifyInstance) {

    async function getRequestContext(req: FastifyRequest, appRoute: string, query?: string, country?: string): Promise<QobuzRequestContext> {
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user) {
            if ((req as any).trustedProxy) {
                return {
                    appRoute,
                    userId: `anon-player-${getClientIP(req)}`,
                    userEmail: '',
                    ip: getClientIP(req),
                    country,
                    query,
                    clientApp: appRoute.startsWith('/v2/stash/') ? 'stash' : appRoute.startsWith('/v2/player/') ? 'player' : isDesktopRequest(req) ? 'desktop' : 'web',
                };
            }
            throw new Error('AUTH_REQUIRED');
        }
        if (!user.emailVerified) throw new Error('EMAIL_NOT_VERIFIED');
        const blockedUser = isUserBlocked(user.uid, user.email);
        if (blockedUser.blocked) {
            throw new Error(`USER_BLOCKED:${blockedUser.reason || 'This account is blocked.'}`);
        }
        return {
            appRoute,
            userId: user?.uid,
            userEmail: user?.email,
            ip: getClientIP(req),
            country,
            query,
            clientApp: appRoute.startsWith('/v2/stash/')
                ? 'stash'
                : appRoute.startsWith('/v2/player/')
                    ? 'player'
                    : isDesktopRequest(req)
                        ? 'desktop'
                        : 'web',
        };
    }

    function sendCatalogAccessError(reply: FastifyReply, error: unknown): boolean {
        if (!(error instanceof Error)) return false;
        if (error.message === 'AUTH_REQUIRED') {
            reply.code(401).send({ success: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
            return true;
        }
        if (error.message === 'EMAIL_NOT_VERIFIED') {
            reply.code(403).send({ success: false, error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
            return true;
        }
        if (error.message.startsWith('USER_BLOCKED:')) {
            reply.code(403).send({ success: false, error: 'Access denied', code: 'USER_BLOCKED', message: error.message.replace('USER_BLOCKED:', '') });
            return true;
        }
        return false;
    }

    function enforceCatalogLimit(reply: FastifyReply, context: QobuzRequestContext, bucket: string, route: string) {
        const isStashRoute = route.startsWith('/v2/stash/');
        const hasAuthenticatedUser = !!(context.userEmail || context.userId);
        const userPerMinute = isStashRoute ? config.stashLimits.searchUserPerMinute : config.catalogLimits.defaultUserPerMinute;
        const userPerHour = isStashRoute ? config.stashLimits.searchUserPerHour : config.catalogLimits.defaultUserPerHour;
        const rawIpPerMinute = isStashRoute ? config.stashLimits.searchIpPerMinute : config.catalogLimits.defaultIpPerMinute;
        const rawIpPerHour = isStashRoute ? config.stashLimits.searchIpPerHour : config.catalogLimits.defaultIpPerHour;
        const ipPerMinute = hasAuthenticatedUser ? Math.max(rawIpPerMinute, userPerMinute * 25) : rawIpPerMinute;
        const ipPerHour = hasAuthenticatedUser ? Math.max(rawIpPerHour, userPerHour * 25) : rawIpPerHour;
        const limit = checkGenericRouteRateLimit({
            bucket,
            route,
            userId: context.userId,
            userEmail: context.userEmail,
            ip: context.ip,
            userPerMinute,
            userPerHour,
            ipPerMinute,
            ipPerHour,
            autobanIpPerMinute: isStashRoute ? undefined : ipPerMinute * 3,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            reply.code(limit.statusCode).send({ success: false, error: limit.error });
            return false;
        }
        return true;
    }

    async function handleSearch(req: FastifyRequest, reply: FastifyReply, appRoute: string, bucket = 'search') {
        const query = (req.query as any)?.q?.toString?.().trim?.() || '';
        const offsetRaw = (req.query as any)?.offset;
        const limitRaw = (req.query as any)?.limit;
        const country = req.headers['token-country'] as string || undefined;
        const source = resolveSource(req);

        if (!query) {
            return reply.code(400).send({ success: false, error: 'Missing query parameter q.' });
        }
        if (query.length > 200) {
            return reply.code(400).send({ success: false, error: 'Search query is too long.' });
        }

        const offset = Number.isFinite(Number(offsetRaw)) ? Math.max(0, Number(offsetRaw)) : 0;
        const limit = Number.isFinite(Number(limitRaw)) ? Math.min(50, Math.max(1, Number(limitRaw))) : 12;

        try {
            const requestContext = await getRequestContext(req, appRoute, query, country);
            const searchLimit = checkCatalogSearchRateLimit(requestContext);
            if (!searchLimit.allowed) {
                if (searchLimit.retryAfterSeconds) {
                    reply.header('Retry-After', String(searchLimit.retryAfterSeconds));
                }
                return reply.code(searchLimit.statusCode).send({
                    success: false,
                    error: searchLimit.error || 'Too many searches. Please wait before trying again.',
                    retryAfterSeconds: searchLimit.retryAfterSeconds,
                });
            }

            if (!enforceCatalogLimit(reply, requestContext, bucket, appRoute)) return;

            if (source === 'tidal') {
                const data = await searchTidal(query, limit, offset, country);
                return reply.send({ success: true, data, source: 'tidal' });
            }

            const data = await searchQobuz(query, limit, offset, country, requestContext);
            return reply.send({ success: true, data, source: 'qobuz' });
        } catch (error) {
            if (sendCatalogAccessError(reply, error)) return;
            console.error('Search catalog error:', error);
            return reply.code(500).send({
                success: false,
                error: error instanceof Error ? error.message : 'Internal search error',
            });
        }
    }

    // GET /v2/search?q=...
    fastify.get('/v2/search', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleSearch(req, reply, '/v2/search');
    });

    fastify.get('/v2/player/search', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleSearch(req, reply, '/v2/player/search', 'player-search');
    });

    fastify.get('/v2/stash/search', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleSearch(req, reply, '/v2/stash/search', 'stash-search');
    });

    fastify.get('/v2/desktop/search', async (req: FastifyRequest, reply: FastifyReply) => {
        return handleSearch(req, reply, '/v2/desktop/search', 'desktop-search');
    });

    // GET /v2/artists/:artistId
    getAliased(fastify, ['/v2/artists/:artistId', '/v2/desktop/artists/:artistId'], async (req: FastifyRequest, reply: FastifyReply) => {
        const { artistId } = req.params as { artistId: string };
        const country = req.headers['token-country'] as string || undefined;
        const source = resolveSource(req);
        if (!artistId || artistId.length > 120) return reply.code(400).send({ success: false, error: 'Invalid artist ID.' });
        try {
            const requestContext = await getRequestContext(req, '/v2/artists/:artistId', artistId, country);
            if (!enforceCatalogLimit(reply, requestContext, 'artist', '/v2/artists/:artistId')) return;
            if (source === 'tidal') {
                const data = await getTidalArtist(artistId, country);
                return reply.send({ success: true, data: { artist: data }, source: 'tidal' });
            }
            const data = await getArtistFromQobuz(artistId, country, requestContext);
            return reply.send({ success: true, data: { artist: data }, source: 'qobuz' });
        } catch (error) {
            if (sendCatalogAccessError(reply, error)) return;
            return reply.code(500).send({ success: false, error: error instanceof Error ? error.message : 'Artist fetch error' });
        }
    });

    // GET /v2/artists/:artistId/releases
    getAliased(fastify, ['/v2/artists/:artistId/releases', '/v2/desktop/artists/:artistId/releases'], async (req: FastifyRequest, reply: FastifyReply) => {
        const { artistId } = req.params as { artistId: string };
        const country = req.headers['token-country'] as string || undefined;
        const source = resolveSource(req);
        const q = req.query as any;
        if (!artistId || artistId.length > 120) return reply.code(400).send({ success: false, error: 'Invalid artist ID.' });
        const releaseType = q.release_type || 'album';
        const limit = Math.min(500, Math.max(1, Number(q.limit) || 10));
        const offset = Math.max(0, Number(q.offset) || 0);
        try {
            const requestContext = await getRequestContext(req, '/v2/artists/:artistId/releases', artistId, country);
            if (!enforceCatalogLimit(reply, requestContext, 'artist-releases', '/v2/artists/:artistId/releases')) return;
            if (source === 'tidal') {
                const data = await getTidalArtistReleases(artistId, releaseType, limit, offset, country);
                return reply.send({ success: true, data, source: 'tidal' });
            }
            const data = await getArtistReleasesFromQobuz(artistId, releaseType, limit, offset, country, requestContext);
            return reply.send({ success: true, data, source: 'qobuz' });
        } catch (error) {
            if (sendCatalogAccessError(reply, error)) return;
            return reply.code(500).send({ success: false, error: error instanceof Error ? error.message : 'Releases fetch error' });
        }
    });

    // GET /v2/playlists/:playlistId
    getAliased(fastify, ['/v2/playlists/:playlistId', '/v2/desktop/playlists/:playlistId'], async (req: FastifyRequest, reply: FastifyReply) => {
        const { playlistId } = req.params as { playlistId: string };
        const country = req.headers['token-country'] as string || undefined;
        const q = req.query as any;
        if (!playlistId || playlistId.length > 120) return reply.code(400).send({ success: false, error: 'Invalid playlist ID.' });
        const limit = Math.min(500, Math.max(1, Number(q.limit) || 500));
        const offset = Math.max(0, Number(q.offset) || 0);
        try {
            const requestContext = await getRequestContext(req, '/v2/playlists/:playlistId', playlistId, country);
            if (!enforceCatalogLimit(reply, requestContext, 'playlist', '/v2/playlists/:playlistId')) return;
            const data = await getPlaylistFromQobuz(playlistId, limit, offset, country, requestContext);
            return reply.send({ success: true, data });
        } catch (error) {
            if (sendCatalogAccessError(reply, error)) return;
            return reply.code(500).send({ success: false, error: error instanceof Error ? error.message : 'Playlist fetch error' });
        }
    });

    // GET /v2/tracks/:trackId — fetch track metadata
    getAliased(fastify, ['/v2/tracks/:trackId', '/v2/desktop/tracks/:trackId'], async (req: FastifyRequest, reply: FastifyReply) => {
        const { trackId } = req.params as { trackId: string };
        const country = req.headers['token-country'] as string || undefined;
        const source = resolveSource(req);
        if (!/^\d{1,20}$/.test(trackId)) return reply.code(400).send({ success: false, error: 'Invalid track ID.' });
        try {
            const requestContext = await getRequestContext(req, '/v2/tracks/:trackId', trackId, country);
            if (!enforceCatalogLimit(reply, requestContext, 'track', '/v2/tracks/:trackId')) return;
            if (source === 'tidal') {
                const data = await getTidalTrack(trackId, country);
                return reply.send({ success: true, data, source: 'tidal' });
            }
            const data = await getTrackInfoFromQobuz(trackId, country, requestContext);
            return reply.send({ success: true, data, source: 'qobuz' });
        } catch (error) {
            if (sendCatalogAccessError(reply, error)) return;
            return reply.code(500).send({ success: false, error: error instanceof Error ? error.message : 'Track fetch error' });
        }
    });

    // GET /v2/tracks/:trackId/url
    fastify.get('/v2/tracks/:trackId/url', async (_req: FastifyRequest, reply: FastifyReply) => {
        return reply.code(410).send({
            success: false,
            error: 'Legacy track URL route is disabled. Use a signed stream route.',
            code: 'LEGACY_ROUTE_DISABLED',
        });
    });
}
