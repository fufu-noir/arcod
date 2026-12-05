import { matchesDownloadToken } from '../lib/download-access.js';
import { hasLocalCloudAccess } from '../lib/local-cloud-access.js';
import { getLocalPolicy } from '../lib/local-mode-policy.js';
import { cancelActiveJob } from '../services/job-cancellation.js';
/**
 * download routes — /v2/downloads/*
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { authenticateRequest } from '../auth/supabase.js';
import {
    createDownload, createCompletedLocalDownload, getDownload, updateDownload, deleteDownload as dbDeleteDownload,
    deleteDownloadsByEmail,
    getDownloadsByEmail, countActiveJobsForUser, findActiveDownloadForUser,
    findReusableCompletedDownloadForUser, findPreviousDownloadForUser,
    checkUserRateLimit, getUserRateLimitStatus, countTracksFromIPSince, checkUrlRateLimit,
    isUserBlocked,
} from '../db/client.js';
import { deleteFolder, buildPublicUrl, extractKeyFromUrl, objectExistsInR2 } from '../storage/r2.js';
import { getClientIP, checkAuthUserRateLimit, checkIPRateLimit } from '../services/antibot.js';
import { getAlbumInfoFromQobuz } from '../services/qobuz-api.js';
import { config } from '../config.js';
import { isMaintenanceMode, getMaintenanceMessage } from './admin.js';
import { handleLocalDownloadEvent } from '../services/local-downloads.js';

export async function downloadRoutes(fastify: FastifyInstance) {
    function safeDisplayText(value: unknown, maxLength = 300): string {
        if (typeof value === 'string') return value.trim().slice(0, maxLength);
        if (value && typeof value === 'object') {
            const candidate = (value as any).display ?? (value as any).name;
            if (typeof candidate === 'string') return candidate.trim().slice(0, maxLength);
        }
        return '';
    }

    const localDownloadHandler = async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        if (!user) return reply.code(401).send({ error: 'Authentication required' });
        if (!user.emailVerified) return reply.code(403).send({ error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
        const blockedUser = isUserBlocked(user.uid, user.email);
        if (blockedUser.blocked) {
            return reply.code(403).send({ error: 'Access denied', code: 'USER_BLOCKED', message: blockedUser.reason || 'This account is blocked.' });
        }

        const body = req.body as any;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return reply.code(400).send({ error: 'Invalid local download event' });
        }
        if (Object.hasOwn(body, 'action')) {
            return handleLocalDownloadEvent(body, user, getClientIP(req), reply);
        }
        const id = uuidv4();
        const now = new Date().toISOString();
        const clientIp = getClientIP(req);
        const userLimit = checkAuthUserRateLimit(user.uid, user.email, clientIp);
        if (!userLimit.allowed) {
            if (userLimit.retryAfterSeconds) reply.header('Retry-After', String(userLimit.retryAfterSeconds));
            return reply.code(429).send({ error: userLimit.reason, code: 'USER_RATE_LIMITED' });
        }

        const manualRateLimitCheck = checkUserRateLimit(user.uid, user.email, clientIp);
        if (manualRateLimitCheck.limited) {
            const r = manualRateLimitCheck.rule;
            return reply.code(429).send({
                error: `Rate limited: ${manualRateLimitCheck.current}/${r.maxPerWindow} ${r.limitType} in ${r.windowHours}h`,
                code: 'USER_RATE_LIMITED',
                limitType: r.limitType,
                current: manualRateLimitCheck.current,
                max: r.maxPerWindow,
                windowHours: r.windowHours,
            });
        }

        if (typeof body.albumId !== 'string' || body.albumId.length < 1 || body.albumId.length > 120) {
            return reply.code(400).send({ error: 'Invalid album ID' });
        }
        if (body.trackId != null && !/^\d{1,20}$/.test(String(body.trackId))) {
            return reply.code(400).send({ error: 'Invalid track ID' });
        }
        const localFormat = String(body.format || 'FLAC').toUpperCase();
        if (!new Set(['FLAC', 'MP3', 'WAV', 'ALAC', 'AAC', 'OGG', 'OPUS']).has(localFormat)) {
            return reply.code(400).send({ error: 'Invalid format' });
        }
        const localQuality = Number(body.quality ?? 27);
        if (!config.stream.allowedQualities.includes(localQuality)) return reply.code(400).send({ error: 'Invalid quality' });
        if (body.country && !/^[a-z]{2}$/i.test(String(body.country))) return reply.code(400).send({ error: 'Invalid country' });
        const tracksCount = Math.floor(Number(body.tracksCount) || 1);
        if (tracksCount < 1 || tracksCount > 10000) return reply.code(400).send({ error: 'Invalid track count' });
        const fileName = typeof body.fileName === 'string' ? body.fileName.slice(0, 300) : null;
        const fileSize = Number.isFinite(Number(body.fileSize)) ? Math.min(20 * 1024 ** 3, Math.max(0, Number(body.fileSize))) : null;

        createCompletedLocalDownload({
            id,
            userId: user.uid,
            userEmail: user.email,
            albumId: body.albumId,
            trackId: body.trackId || null,
            albumTitle: safeDisplayText(body.albumTitle),
            artistName: safeDisplayText(body.artistName),
            artistId: safeDisplayText(body.artistId, 120),
            coverUrl: typeof body.coverUrl === 'string' ? body.coverUrl.slice(0, 2000) : '',
            releaseDate: typeof body.releaseDate === 'string' ? body.releaseDate.slice(0, 40) : null,
            tracksCount,
            quality: localQuality,
            format: localFormat,
            bitrate: body.bitrate || null,
            embedLyrics: body.embedLyrics || false,
            lyricsMode: body.lyricsMode || 'embed',
            downloadBooklet: false,
            attachCover: body.attachCover || false,
            zipName: typeof body.zipName === 'string' ? body.zipName.slice(0, 200) : null,
            trackName: typeof body.trackName === 'string' ? body.trackName.slice(0, 200) : null,
            source: 'qobuz-local',
            country: String(body.country || 'FR').toUpperCase(),
            ip: clientIp,
            fileName,
            fileSize,
            createdAt: now,
            updatedAt: now,
        });

        return reply.code(201).send({ success: true, id, hasFile: false });
    };
    fastify.post('/v2/downloads/local', localDownloadHandler);
    // Arcod Desktop reports its local download attempts here (same admission + tracking protocol).
    fastify.post('/v2/desktop/downloads/local', localDownloadHandler);

    // POST /v2/downloads — Create new download job
    fastify.post('/v2/downloads', async (req: FastifyRequest, reply: FastifyReply) => {
        if (isMaintenanceMode()) {
            return reply.code(503).send({ error: getMaintenanceMessage(), code: 'MAINTENANCE' });
        }

        const body = req.body as any;
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        const clientIp = getClientIP(req);

        if (!user) {
            return reply.code(401).send({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
        }
        if (!user.emailVerified) {
            return reply.code(403).send({ error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
        }

        const isGuest = false;
        const userId = user.uid;
        const userEmail = user.email;
        const blockedUser = isUserBlocked(user.uid, user.email);
        if (blockedUser.blocked) {
            return reply.code(403).send({ error: 'Access denied', code: 'USER_BLOCKED', message: blockedUser.reason || 'This account is blocked.' });
        }

        const localPolicy = getLocalPolicy();
        if (localPolicy.enabled) return reply.code(503).send({ error: localPolicy.message, code: 'LOCAL_MODE_REQUIRED' });

        if (process.env.CLOUD_DOWNLOADS_DISABLED === 'true' && !hasLocalCloudAccess(req)) {
            return reply.code(503).send({
                error: 'Cloud downloads are temporarily unavailable. Downloads are being prepared locally on your device. Please refresh the page.',
                code: 'CLOUD_DOWNLOADS_DISABLED',
            });
        }

        if (!isGuest) {
            const userLimit = checkAuthUserRateLimit(userId, userEmail, clientIp);
            if (!userLimit.allowed) {
                if (userLimit.retryAfterSeconds) reply.header('Retry-After', String(userLimit.retryAfterSeconds));
                return reply.code(429).send({
                    error: userLimit.reason,
                    code: 'USER_RATE_LIMITED',
                    current: userLimit.hourlyCount,
                    hourlyLimit: userLimit.hourlyLimit,
                    dailyCount: userLimit.dailyCount,
                    dailyLimit: userLimit.dailyLimit,
                });
            }
        }

        // User rate limit check — enforced server-side, impossible to bypass
        const rateLimitCheck = checkUserRateLimit(userId, userEmail, clientIp);
        if (rateLimitCheck.limited) {
            const r = rateLimitCheck.rule;
            return reply.code(429).send({
                error: `Rate limited: ${rateLimitCheck.current}/${r.maxPerWindow} ${r.limitType} in ${r.windowHours}h`,
                code: 'USER_RATE_LIMITED',
                limitType: r.limitType,
                current: rateLimitCheck.current,
                max: r.maxPerWindow,
                windowHours: r.windowHours,
            });
        }

        // IP-only limits caused false positives on VPN/shared networks. Authenticated
        // abuse is handled per account; guests remain capped by tracks/hour below.
        if (isGuest) {
            const ipRateLimit = checkIPRateLimit(clientIp);
            if (!ipRateLimit.allowed) {
                if (ipRateLimit.retryAfterSeconds) reply.header('Retry-After', String(ipRateLimit.retryAfterSeconds));
                return reply.code(429).send({
                    error: ipRateLimit.reason,
                    code: 'IP_RATE_LIMITED',
                });
            }
        }

        // Guest hard limit: 50 tracks/hour per IP — impossible to bypass
        if (isGuest) {
            const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
            const guestTracks = countTracksFromIPSince(clientIp, oneHourAgo);
            if (guestTracks >= config.guestTracksPerHourLimit) {
                return reply.code(429).send({
                    error: `Too many downloads — Rate limit ${guestTracks}/${config.guestTracksPerHourLimit} tracks in 1h`,
                    code: 'GUEST_RATE_LIMITED',
                    limitType: 'tracks',
                    current: guestTracks,
                    max: config.guestTracksPerHourLimit,
                    windowHours: 1,
                });
            }
        }

        // Guest users are locked to MP3 320kbps — server-side enforcement
        const requestedAlbumId = typeof body.albumId === 'string' ? body.albumId.trim() : '';
        const requestedTrackId = body.trackId == null ? null : String(body.trackId);
        if (!requestedAlbumId || requestedAlbumId.length > 120) {
            return reply.code(400).send({ error: 'Invalid album ID' });
        }
        if (requestedTrackId && !/^\d{1,20}$/.test(requestedTrackId)) {
            return reply.code(400).send({ error: 'Invalid track ID' });
        }

        const requestedFormat = String(body.format || 'FLAC').toUpperCase();
        const allowedFormats = new Set(['FLAC', 'MP3', 'WAV', 'ALAC', 'AAC', 'OGG', 'OPUS']);
        if (!allowedFormats.has(requestedFormat)) return reply.code(400).send({ error: 'Invalid format' });
        const effectiveFormat = isGuest ? 'MP3' : requestedFormat;

        const requestedQuality = Number(body.quality ?? 27);
        if (!config.stream.allowedQualities.includes(requestedQuality)) return reply.code(400).send({ error: 'Invalid quality' });
        const effectiveQuality = isGuest ? 5 : requestedQuality;

        const requestedBitrate = body.bitrate == null ? null : Number(body.bitrate);
        if (requestedBitrate !== null && (!Number.isFinite(requestedBitrate) || requestedBitrate < 32 || requestedBitrate > 320)) {
            return reply.code(400).send({ error: 'Invalid bitrate' });
        }
        const requestedSource = body.source || 'qobuz';
        if (requestedSource !== 'qobuz' && requestedSource !== 'tidal') return reply.code(400).send({ error: 'Invalid source' });
        if (body.country && !/^[a-z]{2}$/i.test(String(body.country))) return reply.code(400).send({ error: 'Invalid country' });
        if (body.trackName != null && (typeof body.trackName !== 'string' || body.trackName.length > 200)) return reply.code(400).send({ error: 'Invalid track naming pattern' });
        if (body.zipName != null && (typeof body.zipName !== 'string' || body.zipName.length > 200)) return reply.code(400).send({ error: 'Invalid archive naming pattern' });
        let effectiveTracksCount = requestedTrackId
            ? 1
            : Math.max(1, Math.floor(Number(body.tracksCount) || 1));

        if (!isGuest && requestedAlbumId) {
            const existingDownload = findReusableCompletedDownloadForUser({
                userId,
                albumId: requestedAlbumId,
                trackId: requestedTrackId,
                format: effectiveFormat,
                quality: effectiveQuality,
                bitrate: requestedBitrate,
                source: requestedSource,
            });

            // Only reuse if the file is still available on R2
            if (existingDownload && existingDownload.downloadUrl) {
                const existingKey = extractKeyFromUrl(existingDownload.downloadUrl);
                if (await objectExistsInR2(existingKey)) {
                    return reply.send({
                        id: existingDownload.id,
                        accessToken: null,
                        status: 'completed',
                        reusedFromLibrary: true,
                        albumTitle: existingDownload.albumTitle,
                        artistName: existingDownload.artistName,
                        coverUrl: existingDownload.coverUrl,
                        fileName: existingDownload.fileName,
                    });
                }

                updateDownload(existingDownload.id, {
                    downloadUrl: null,
                    guestDeleteAfter: null,
                    description: 'File expired',
                });
            }
        }

        if (requestedAlbumId) {
            const existingActiveDownload = findActiveDownloadForUser({
                userId,
                albumId: requestedAlbumId,
                trackId: requestedTrackId,
                format: effectiveFormat,
                quality: effectiveQuality,
                bitrate: requestedBitrate,
                source: requestedSource,
            });

            if (existingActiveDownload) {
                return reply.send({
                    id: existingActiveDownload.id,
                    accessToken: existingActiveDownload.downloadAccessToken || null,
                    status: existingActiveDownload.status,
                    deduplicated: true,
                    albumTitle: existingActiveDownload.albumTitle,
                    artistName: existingActiveDownload.artistName,
                    coverUrl: existingActiveDownload.coverUrl,
                    progress: existingActiveDownload.progress,
                    description: existingActiveDownload.description,
                });
            }
        }

        if (requestedAlbumId && !requestedTrackId) {
            let albumInfo;
            try {
                if (requestedSource === 'tidal') {
                    const { getTidalAlbum } = await import('../services/tidal-api.js');
                    albumInfo = await getTidalAlbum(requestedAlbumId, body.country || null);
                } else {
                    albumInfo = await getAlbumInfoFromQobuz(requestedAlbumId, body.country || null, undefined, {
                        appRoute: '/v2/downloads:release-check',
                        userId,
                        userEmail,
                        ip: clientIp,
                        country: body.country || null,
                        query: requestedAlbumId,
                    });
                }
            } catch (error) {
                // Unavailable/region-locked release → clean 404, not an opaque 500.
                if ((error as any)?.httpStatus === 404) {
                    const sourceName = requestedSource === 'tidal' ? 'Tidal' : 'Qobuz';
                    return reply.code(404).send({
                        success: false,
                        error: error instanceof Error ? error.message : `This release is not available on ${sourceName}.`,
                        code: 'RELEASE_NOT_FOUND',
                    });
                }
                throw error;
            }
            const releaseTrackCount = albumInfo.tracks?.items?.length || 0;
            if (releaseTrackCount > 0) effectiveTracksCount = releaseTrackCount;

            if (isGuest && releaseTrackCount > config.guestReleaseTrackLimit) {
                return reply.code(403).send({
                    error: `Guest downloads are limited to releases with at most ${config.guestReleaseTrackLimit} tracks.`,
                    code: 'GUEST_RELEASE_TRACK_LIMIT_EXCEEDED',
                    maxTracks: config.guestReleaseTrackLimit,
                    trackCount: releaseTrackCount,
                });
            }
        }

        // Recycle a previous failed/cancelled/expired job instead of creating a new one
        if (requestedAlbumId) {
            const previousDownload = findPreviousDownloadForUser({
                userId,
                albumId: requestedAlbumId,
                trackId: requestedTrackId,
                format: effectiveFormat,
                quality: effectiveQuality,
                bitrate: requestedBitrate,
                source: requestedSource,
            });

            if (previousDownload) {
                const now = new Date().toISOString();
                updateDownload(previousDownload.id, {
                    status: 'pending',
                    progress: 0,
                    description: 'Queued...',
                    error: null,
                    fileName: null,
                    fileSize: null,
                    downloadUrl: null,
                    guestDownloadIssuedAt: null,
                    guestDeleteAfter: null,
                    claimedBy: null,
                    claimedAt: null,
                    updatedAt: now,
                    // Update metadata in case user changed settings
                    embedLyrics: body.embedLyrics || false,
                    lyricsMode: body.lyricsMode || 'embed',
                    downloadBooklet: body.downloadBooklet || false,
                    attachCover: body.attachCover || false,
                    zipName: body.zipName || null,
                    trackName: body.trackName || null,
                    tracksCount: effectiveTracksCount,
                });
                (req as any).createdDownloadId = previousDownload.id;
                return reply.code(201).send({
                    id: previousDownload.id,
                    accessToken: previousDownload.downloadAccessToken || null,
                    status: 'pending',
                    recycled: true,
                    albumTitle: previousDownload.albumTitle,
                    artistName: previousDownload.artistName,
                    coverUrl: previousDownload.coverUrl,
                });
            }
        }

        const concurrentLimit = isGuest ? config.guestConcurrentLimit : config.authUserConcurrentLimit;
        const activeJobs = countActiveJobsForUser(userId);
        if (activeJobs >= concurrentLimit) {
            return reply.code(429).send({
                error: `You already have ${activeJobs} job(s) queued or processing. Max allowed: ${concurrentLimit}.`,
                code: 'QUEUE_LIMIT_REACHED',
                limit: concurrentLimit,
                activeJobs,
            });
        }

        // Create job
        const id = uuidv4();
        const accessToken = uuidv4();
        const now = new Date().toISOString();

        const job = {
            id,
            userId,
            userEmail,
            status: 'pending',
            progress: 0,
            description: 'Queued...',
            albumId: requestedAlbumId,
            trackId: requestedTrackId,
            albumTitle: typeof body.albumTitle === 'object' ? (body.albumTitle?.display || body.albumTitle?.name || JSON.stringify(body.albumTitle)) : (body.albumTitle || ''),
            artistName: typeof body.artistName === 'object' ? (body.artistName?.display || body.artistName?.name || JSON.stringify(body.artistName)) : (body.artistName || ''),
            artistId: typeof body.artistId === 'object' ? String(body.artistId) : (body.artistId || ''),
            coverUrl: body.coverUrl || '',
            releaseDate: body.releaseDate || null,
            tracksCount: effectiveTracksCount,
            quality: effectiveQuality,
            format: effectiveFormat,
            bitrate: requestedBitrate,
            embedLyrics: body.embedLyrics || false,
            lyricsMode: body.lyricsMode || 'embed',
            downloadBooklet: body.downloadBooklet || false,
            attachCover: body.attachCover || false,
            zipName: body.zipName || null,
            trackName: body.trackName || null,
            source: requestedSource,
            downloadAccessToken: isGuest ? accessToken : null,
            country: body.country || 'FR',
            ip: clientIp,
            createdAt: now,
            updatedAt: now,
        };

        createDownload(job);
        (req as any).createdDownloadId = id;

        return reply.code(201).send({
            id,
            accessToken: isGuest ? accessToken : null,
            status: 'pending',
            albumTitle: body.albumTitle,
            artistName: body.artistName,
            coverUrl: body.coverUrl,
        });
    });

    // GET /v2/downloads/:id — Get download status
    fastify.get('/v2/downloads/:id', async (req: FastifyRequest, reply: FastifyReply) => {
        const { id } = req.params as { id: string };
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        const accessToken = req.headers['x-download-token'] as string;

        const job = getDownload(id);
        if (!job) return reply.code(404).send({ error: 'Job not found' });

        // Access control
        if (user?.uid !== job.userId && !matchesDownloadToken(job.downloadAccessToken, accessToken)) {
            const isAdminUser = user && Array.isArray(user.groups) && user.groups.includes('Admins');
            if (!isAdminUser) return reply.code(403).send({ error: 'Access denied' });
        }

        return reply.send({
            id: job.id,
            status: job.status,
            progress: job.progress,
            description: job.description,
            error: job.error,
            fileName: job.fileName,
            fileSize: job.fileSize,
            albumTitle: job.albumTitle,
            artistName: job.artistName,
            coverUrl: job.coverUrl,
        });
    });

    // GET /v2/downloads — List user downloads (library)
    fastify.get('/v2/downloads', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);

        if (!user) return reply.code(401).send({ error: 'Authentication required' });

        const downloads = getDownloadsByEmail(user.email, 500);
        const completed = downloads
            .filter((d: any) => d.status === 'completed')
            .map((d: any) => ({
                id: d.id,
                albumId: d.albumId,
                trackId: d.trackId,
                artistId: d.artistId,
                type: d.trackId ? 'track' : 'album',
                albumTitle: d.albumTitle,
                artistName: d.artistName,
                coverUrl: d.coverUrl,
                fileName: d.fileName,
                fileSize: d.fileSize,
                format: d.format,
                quality: d.quality,
                source: d.source,
                hasFile: !!d.downloadUrl,
                createdAt: d.createdAt,
            }));

        return reply.send({ success: true, downloads: completed });
    });

    // DELETE /v2/downloads — Clear the authenticated user's whole library.
    fastify.delete('/v2/downloads', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);

        if (!user) return reply.code(401).send({ error: 'Authentication required' });

        const downloads = getDownloadsByEmail(user.email, 100000);
        let r2DeleteFailures = 0;
        const deletedPrefixes = new Set<string>();

        for (const job of downloads) {
            if (!job.downloadUrl) continue;
            try {
                const key = extractKeyFromUrl(job.downloadUrl);
                const prefix = key.substring(0, key.lastIndexOf('/') + 1);
                if (prefix && !deletedPrefixes.has(prefix)) {
                    deletedPrefixes.add(prefix);
                    await deleteFolder(prefix);
                }
            } catch (err) {
                r2DeleteFailures++;
                console.warn(`Failed to delete R2 files while clearing library for ${user.email}:`, err);
            }
        }

        const deleted = deleteDownloadsByEmail(user.email);
        return reply.send({ success: true, deleted, r2DeleteFailures });
    });

    // POST /v2/downloads/:id/url — Generate signed download URL
    fastify.post('/v2/downloads/:id/url', async (req: FastifyRequest, reply: FastifyReply) => {
        const { id } = req.params as { id: string };
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        const accessToken = (req.headers['x-download-token'] as string) || (req.body as any)?.accessToken;

        const job = getDownload(id);
        if (!job) return reply.code(404).send({ error: 'Job not found' });


        // Access control
        const isOwner = user?.uid === job.userId;
        const isGuestOwner = !user && matchesDownloadToken(job.downloadAccessToken, accessToken);
        if (!isOwner && !isGuestOwner) return reply.code(403).send({ error: 'Access denied' });
        if (job.status !== 'completed') {
            return reply.code(400).send({ error: 'Download not ready' });
        }

        const urlLimit = checkUrlRateLimit(user?.uid || `guest_${job.id}`, id);
        if (!urlLimit.allowed) {
            reply.header('Retry-After', '60');
            return reply.code(429).send({ error: urlLimit.reason || 'Too many download link requests' });
        }

        // File expired — client must create a new job to re-download
        if (!job.downloadUrl) {
            return reply.code(410).send({
                error: 'File expired',
                needsRedownload: true,
                albumId: job.albumId,
                trackId: job.trackId,
                albumTitle: job.albumTitle,
                artistName: job.artistName,
                coverUrl: job.coverUrl,
                quality: job.quality,
                format: job.format,
            });
        }

        // Generate presigned URL (5 min expiry)
        const key = extractKeyFromUrl(job.downloadUrl);
        if (!(await objectExistsInR2(key))) {
            updateDownload(id, {
                downloadUrl: null,
                guestDeleteAfter: null,
                description: 'File expired',
            });

            return reply.code(410).send({
                error: 'File expired',
                needsRedownload: true,
                albumId: job.albumId,
                trackId: job.trackId,
                albumTitle: job.albumTitle,
                artistName: job.artistName,
                coverUrl: job.coverUrl,
                quality: job.quality,
                format: job.format,
            });
        }

        // Hand back the custom-domain URL, not a presigned one. Presigning targets R2's S3
        // API host, which terminates in few locations: users on a poor path to it stall part
        // way through a large ZIP and Chrome reports ERR_CONNECTION_TIMED_OUT, while small
        // files squeak through — hence "only some releases fail, and only for some people".
        // The custom domain is served from Cloudflare's anycast edge and is already public,
        // so the signature was buying no access control, only a worse route. The object
        // carries its own Content-Disposition, so it still downloads as an attachment.
        return reply.send({
            downloadUrl: buildPublicUrl(key),
            fileName: job.fileName,
        });
    });

    // DELETE /v2/downloads/:id — Delete a download
    fastify.delete('/v2/downloads/:id', async (req: FastifyRequest, reply: FastifyReply) => {
        const { id } = req.params as { id: string };
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);

        if (!user) return reply.code(401).send({ error: 'Authentication required' });

        const job = getDownload(id);
        if (!job) return reply.code(404).send({ error: 'Job not found' });
        if (user.uid !== job.userId && user.email !== job.userEmail) {
            if (!(user.groups || []).includes('Admins')) {
                return reply.code(403).send({ error: 'Access denied' });
            }
        }

        // Delete files from R2
        try {
            if (job.downloadUrl) {
                const key = extractKeyFromUrl(job.downloadUrl);
                const prefix = key.substring(0, key.lastIndexOf('/') + 1);
                if (prefix) await deleteFolder(prefix);
            }
        } catch (err) {
            console.warn(`Failed to delete R2 files for ${id}:`, err);
        }

        dbDeleteDownload(id);
        return reply.send({ success: true });
    });

    // POST /v2/downloads/:id/cancel
    fastify.post('/v2/downloads/:id/cancel', async (req: FastifyRequest, reply: FastifyReply) => {
        const { id } = req.params as { id: string };
        const user = await authenticateRequest(req.headers.authorization || '');
        const job = getDownload(id);
        if (!job) return reply.code(404).send({ error: 'Job not found' });
        const token = req.headers['x-download-token'];
        const owner = !!user && user.uid === job.userId;
        const admin = !!user && (user.groups || []).includes('Admins');
        const guest = matchesDownloadToken(job.downloadAccessToken, token);
        if (!owner && !admin && !guest) return reply.code(403).send({ error: 'Access denied' });
        if (job.status === 'cancelled') return reply.send({ success: true });
        if (['completed', 'failed'].includes(job.status)) return reply.code(409).send({ error: 'Job already finished' });
        updateDownload(id, { status: 'cancelled', description: 'Cancelled by user' });
        cancelActiveJob(id);
        return reply.send({ success: true });
    });

    // GET /v2/storage — No storage limits (files are temporary)
    fastify.get('/v2/storage', async (req: FastifyRequest, reply: FastifyReply) => {
        return reply.send({
            success: true,
            storage: {
                unlimited: true,
            }
        });
    });

    // GET /v2/guest/rate-limit — Guest rate limit info (returns unlimited)
    fastify.get('/v2/guest/rate-limit', async (req: FastifyRequest, reply: FastifyReply) => {
        return reply.send({
            ip: getClientIP(req),
            downloadsThisHour: 0,
            limit: 999999,
            remaining: 999999,
            resetsAt: new Date(Date.now() + 3600000).toISOString(),
            isLimited: false,
        });
    });

    // GET /v2/rate-limit-status — Check if current user is rate limited (for frontend banner)
    fastify.get('/v2/rate-limit-status', async (req: FastifyRequest, reply: FastifyReply) => {
        const authHeader = req.headers.authorization || '';
        const user = await authenticateRequest(authHeader);
        const clientIp = getClientIP(req);

        const userId = user?.uid || `guest_${clientIp}`;
        const userEmail = user?.email || `guest_${clientIp}`;

        const status = getUserRateLimitStatus(userId, userEmail, clientIp);
        return reply.send(status);
    });
}
