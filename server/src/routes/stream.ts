/**
 * Stream Routes — /v2/stream
 *
 * Secure streaming for the ARCOD Player and for partner apps (Stash).
 *
 *  1. GET /v2/stream/:trackId   — auth required. Issues a short-lived signed ticket
 *                                 and returns an ARCOD play URL (the Qobuz URL is
 *                                 NEVER exposed to the client).
 *  2. GET /v2/stream/play?t=…   — verifies the ticket and proxies the audio bytes
 *                                 from Qobuz through ARCOD, with HTTP Range support.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import axios from 'axios';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { getTrackFileUrl, getRelayFetchTarget, buildRelayStreamUrl, invalidateTrackFileUrl } from '../services/qobuz-api.js';
import { authenticateRequest } from '../auth/supabase.js';
import { config } from '../config.js';
import { signTicket, verifyTicket } from '../lib/stream-ticket.js';
import { isUserBlocked } from '../db/client.js';
import {
    getClientIP,
    isBotUserAgent,
    checkStreamRateLimit,
    acquireStreamSlot,
    releaseStreamSlot,
    checkGenericRouteRateLimit,
} from '../services/antibot.js';

const STREAM_UPSTREAM_TIMEOUT_MS = 20_000;
const STREAM_RESUME_ATTEMPTS = 5;
const STREAM_PREFETCH_BYTES = 64 * 1024;

type AudioChunk = Buffer | Uint8Array;

interface PrefetchedStream {
    iterator: AsyncIterator<AudioChunk>;
    chunks: Buffer[];
    bytes: number;
    ended: boolean;
}

function parseContentRange(value: unknown): { start: number; end: number; total?: number } | null {
    if (typeof value !== 'string') return null;
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
    if (!match) return null;
    return {
        start: Number(match[1]),
        end: Number(match[2]),
        total: match[3] === '*' ? undefined : Number(match[3]),
    };
}

function parseRequestedRangeStart(value: unknown): number {
    if (typeof value !== 'string') return 0;
    const match = /^bytes=(\d+)-/i.exec(value.trim());
    return match ? Number(match[1]) : 0;
}

async function waitForDrain(stream: PassThrough): Promise<void> {
    if (!stream.writableNeedDrain) return;
    await once(stream, 'drain');
}

async function prefetchStream(stream: AsyncIterable<AudioChunk>): Promise<PrefetchedStream> {
    const iterator = stream[Symbol.asyncIterator]();
    const chunks: Buffer[] = [];
    let bytes = 0;
    let ended = false;

    while (bytes < STREAM_PREFETCH_BYTES) {
        const next = await iterator.next();
        if (next.done) {
            ended = true;
            break;
        }
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        chunks.push(chunk);
        bytes += chunk.length;
    }

    return { iterator, chunks, bytes, ended };
}

export async function streamRoutes(fastify: FastifyInstance) {

    async function issueStreamTicket(req: FastifyRequest, reply: FastifyReply, appRoute: string) {
        const { trackId } = req.params as { trackId: string };
        const { quality, country } = req.query as { quality?: string; country?: string };

        if (!/^\d{1,20}$/.test(trackId)) {
            return reply.code(400).send({ error: 'Invalid track ID' });
        }

        // Login required — streaming is gated to ARCOD accounts (Stash users sign in
        // with their own account).
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user && !(req as any).trustedProxy) {
            return reply.code(401).send({ error: 'Authentication required' });
        }
        if (user && !user.emailVerified) {
            return reply.code(403).send({ error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
        }
        if (user) {
            const blockedUser = isUserBlocked(user.uid, user.email);
            if (blockedUser.blocked) {
                return reply.code(403).send({ error: 'Access denied', code: 'USER_BLOCKED', message: blockedUser.reason || 'This account is blocked.' });
            }
        }

        // Bot user-agent guard
        const botCheck = isBotUserAgent(String(req.headers['user-agent'] || ''));
        if (botCheck.isBot) {
            return reply.code(403).send({ error: 'Access denied' });
        }

        // Per-user stream rate limit
        const uid = user?.uid || `anon-${getClientIP(req)}`;
        const email = user?.email || '';
        const rl = checkStreamRateLimit(uid, getClientIP(req));
        if (!rl.allowed) {
            if (rl.retryAfterSeconds) reply.header('Retry-After', String(rl.retryAfterSeconds));
            return reply.code(rl.statusCode).send({ error: rl.error || 'Rate limit exceeded' });
        }

        const isStashRoute = appRoute.includes('stash');
        const userPerMinute = isStashRoute ? config.stashLimits.streamUserPerMinute : config.catalogLimits.streamResolveUserPerMinute;
        const userPerHour = isStashRoute ? config.stashLimits.streamUserPerHour : config.catalogLimits.streamResolveUserPerHour;
        const rawIpPerMinute = isStashRoute ? config.stashLimits.streamIpPerMinute : config.catalogLimits.streamResolveIpPerMinute;
        const rawIpPerHour = isStashRoute ? config.stashLimits.streamIpPerHour : config.catalogLimits.streamResolveIpPerHour;
        const ipPerMinute = Math.max(rawIpPerMinute, userPerMinute * 25);
        const ipPerHour = Math.max(rawIpPerHour, userPerHour * 25);
        const resolveLimit = checkGenericRouteRateLimit({
            bucket: isStashRoute ? 'stash-stream' : appRoute.includes('player') ? 'player-stream' : appRoute.includes('desktop') ? 'desktop-stream' : 'stream',
            route: appRoute,
            userId: uid,
            userEmail: email,
            ip: getClientIP(req),
            userPerMinute,
            userPerHour,
            ipPerMinute,
            ipPerHour,
            autobanIpPerMinute: isStashRoute ? undefined : ipPerMinute * 2,
        });
        if (!resolveLimit.allowed) {
            if (resolveLimit.retryAfterSeconds) reply.header('Retry-After', String(resolveLimit.retryAfterSeconds));
            return reply.code(resolveLimit.statusCode).send({ error: resolveLimit.error || 'Rate limit exceeded' });
        }

        // Quality: default Hi-Res for logged-in users; must be in the allowed set
        const qualityId = quality ? parseInt(quality, 10) : 27;
        if (!config.stream.allowedQualities.includes(qualityId)) {
            return reply.code(400).send({ error: 'Invalid quality' });
        }

        const rawCountry = country || (req.headers['token-country'] as string | undefined);
        if (rawCountry && !/^[a-z]{2}$/i.test(rawCountry)) {
            return reply.code(400).send({ error: 'Invalid country' });
        }
        const tokenCountry = rawCountry?.toUpperCase();

        // MIME advertised up front so clients can pick the right decoder (FLAC vs MP3)
        const mimeType = qualityId === 5 ? 'audio/mpeg' : 'audio/flac';

        // NOTE: handing the raw Qobuz CDN URL to clients (the old ?direct=1 mode) is disabled
        // on purpose. Clients then fetched the audio from their own residential IPs, so Qobuz
        // saw one account session serving dozens of different IPs worldwide — the textbook
        // account-sharing signature — and revoked every token on the account within hours.
        // All audio must keep flowing through our own egress, so the account looks like one user.
        // The `direct` query param is intentionally ignored (old cached clients still send it).

        // Preferred path: stream from the relay. The client still never sees a Qobuz URL, but
        // the bytes skip the VPS (~4 MB/s) and leave from this account's own address.
        try {
            const file = await getTrackFileUrl(trackId, qualityId, tokenCountry, {
                appRoute,
                userId: uid,
                userEmail: email,
                ip: getClientIP(req),
                country: tokenCountry,
                query: trackId,
            });
            const relayUrl = buildRelayStreamUrl(file.url, (file as any).egressId);
            if (relayUrl) {
                return reply.send({
                    url: relayUrl,
                    mimeType: file.mimeType || mimeType,
                    quality: qualityId,
                    trackId,
                });
            }
        } catch (error) {
            // Fall through to the VPS byte proxy, which resolves the URL again at play time.
            console.warn(`[Stream] relay URL unavailable for ${trackId}:`, (error as Error).message);
        }

        const ticket = signTicket({ trackId, quality: qualityId, uid, country: tokenCountry, email, ip: getClientIP(req) });

        return reply.send({
            url: `${config.apiPublicUrl}/v2/stream/play?t=${encodeURIComponent(ticket)}`,
            mimeType,
            quality: qualityId,
            trackId,
        });
    }

    // ── 1. Ticket issuer ────────────────────────────────────────────────────
    // GET /v2/stream/:trackId?quality=N — returns { url, mimeType, quality, trackId }
    fastify.get('/v2/stream/:trackId', async (_req: FastifyRequest, reply: FastifyReply) => {
        return reply.code(410).send({
            error: 'Legacy stream route is disabled. Use the player or Stash stream route.',
            code: 'LEGACY_ROUTE_DISABLED',
        });
    });

    fastify.get('/v2/player/stream/:trackId', async (req: FastifyRequest, reply: FastifyReply) => {
        return issueStreamTicket(req, reply, '/v2/player/stream/:trackId');
    });

    fastify.get('/v2/stash/stream/:trackId', async (req: FastifyRequest, reply: FastifyReply) => {
        return issueStreamTicket(req, reply, '/v2/stash/stream/:trackId');
    });

    // Arcod Desktop: same ticket / relay flow. Bytes still leave through Arcod's own egress
    // (relay or /v2/stream/play) — the raw Qobuz CDN URL is never handed to the client.
    fastify.get('/v2/desktop/stream/:trackId', async (req: FastifyRequest, reply: FastifyReply) => {
        return issueStreamTicket(req, reply, '/v2/desktop/stream/:trackId');
    });

    // ── 2. Byte proxy ───────────────────────────────────────────────────────
    // GET /v2/stream/play?t=<ticket> — streams the audio bytes (Range supported)
    fastify.get('/v2/stream/play', async (req: FastifyRequest, reply: FastifyReply) => {
        const { t } = req.query as { t?: string };

        const result = verifyTicket(t || '');
        if (!result.ok) {
            if (result.reason === 'expired') {
                return reply.code(410).send({ error: 'Stream link expired' });
            }
            return reply.code(401).send({ error: 'Invalid stream ticket' });
        }

        const { trackId, quality, uid, country } = result.ticket;

        // Concurrency cap per user
        if (!acquireStreamSlot(uid)) {
            reply.header('Retry-After', '5');
            return reply.code(429).send({ error: 'Too many simultaneous streams' });
        }

        let released = false;
        const release = () => { if (!released) { released = true; releaseStreamSlot(uid); } };

        try {
            // Resolve the Qobuz CDN URL server-side (never sent to the client)
            const qobuzContext = {
                appRoute: '/v2/stream/play',
                userId: uid,
                userEmail: (result.ticket as any).email,
                ip: (result.ticket as any).ip || getClientIP(req),
                country,
                query: trackId,
            };
            let file = await getTrackFileUrl(trackId, quality, country, qobuzContext);

            const controller = new AbortController();
            // Abort the upstream fetch if the client goes away
            reply.raw.on('close', () => controller.abort());

            const rangeHeader = req.headers['range'];
            // Pull the audio through the egress relay so the CDN sees this account's own IP.
            // Fetching straight from here would put every account behind the same address.
            const openUpstream = (url: string, range?: string) => {
                const relay = getRelayFetchTarget(url, (file as any).egressId);
                return axios.get(relay ? relay.url : url, {
                    responseType: 'stream',
                    signal: controller.signal,
                    timeout: STREAM_UPSTREAM_TIMEOUT_MS,
                    // Don't throw on 206/416 — relay whatever the CDN returns
                    validateStatus: (status) => status >= 200 && status < 417,
                    headers: {
                        'User-Agent': 'Mozilla/5.0',
                        ...(range ? { Range: range } : {}),
                        ...(relay ? relay.headers : {}),
                    },
                });
            };
            let upstream = await openUpstream(file.url, rangeHeader ? String(rangeHeader) : undefined);

            // A cached CDN link can expire on Qobuz's side before our own TTL. Drop it and
            // resolve the track once more rather than serving a dead URL for the rest of
            // the cache window.
            if (upstream.status === 403 || upstream.status === 410) {
                upstream.data.destroy();
                console.warn(`[Stream] CDN rejected cached URL for track ${trackId} (HTTP ${upstream.status}); re-resolving`);
                invalidateTrackFileUrl(trackId, quality, country);
                file = await getTrackFileUrl(trackId, quality, country, qobuzContext);
                upstream = await openUpstream(file.url, rangeHeader ? String(rangeHeader) : undefined);
            }

            // Error responses do not contain resumable audio data.
            if (upstream.status !== 200 && upstream.status !== 206) {
                reply.code(upstream.status);
                upstream.data.on('close', release);
                upstream.data.on('end', release);
                upstream.data.on('error', release);
                return reply.send(upstream.data);
            }

            let prefetched: PrefetchedStream;
            try {
                prefetched = await prefetchStream(upstream.data);
                const announcedLength = Number(upstream.headers['content-length']);
                if (prefetched.ended && Number.isSafeInteger(announcedLength) && prefetched.bytes < announcedLength) {
                    throw new Error(`CDN ended after ${prefetched.bytes}/${announcedLength} prefetched bytes`);
                }
            } catch (error) {
                upstream.data.destroy();
                const canFallbackToCdQuality = quality > 6 && parseRequestedRangeStart(rangeHeader) === 0;
                if (!canFallbackToCdQuality) throw error;

                console.warn(`[Stream] Hi-Res object failed validation for track ${trackId}; falling back to FLAC CD quality`);
                file = await getTrackFileUrl(trackId, 6, country, qobuzContext);
                upstream = await openUpstream(file.url, rangeHeader ? String(rangeHeader) : undefined);
                if (upstream.status !== 200 && upstream.status !== 206) {
                    throw new Error(`FLAC fallback returned HTTP ${upstream.status}`);
                }
                prefetched = await prefetchStream(upstream.data);
                const fallbackLength = Number(upstream.headers['content-length']);
                if (prefetched.ended && Number.isSafeInteger(fallbackLength) && prefetched.bytes < fallbackLength) {
                    throw new Error(`FLAC fallback ended after ${prefetched.bytes}/${fallbackLength} prefetched bytes`);
                }
            }

            // Relay status (200 full / 206 partial / 416 range-not-satisfiable)
            reply.code(upstream.status);
            reply.header('Content-Type', file.mimeType || 'audio/flac');
            reply.header('Accept-Ranges', 'bytes');
            reply.header('Cache-Control', 'private, no-store');
            reply.header('Content-Disposition', 'inline');
            const passthrough = ['content-length', 'content-range'];
            for (const h of passthrough) {
                if (upstream.headers[h]) reply.header(h, upstream.headers[h] as string);
            }
            reply.header('X-Accel-Buffering', 'no');

            const initialContentRange = parseContentRange(upstream.headers['content-range']);
            const responseStart = initialContentRange?.start ?? parseRequestedRangeStart(rangeHeader);
            const contentLength = Number(upstream.headers['content-length']);
            const expectedBytes = Number.isSafeInteger(contentLength) && contentLength >= 0
                ? contentLength
                : undefined;
            const responseEnd = initialContentRange?.end
                ?? (expectedBytes !== undefined ? responseStart + expectedBytes - 1 : undefined);
            const output = new PassThrough({ highWaterMark: 1024 * 1024 });

            output.on('close', release);
            output.on('end', release);
            output.on('error', release);

            void (async () => {
                let delivered = 0;
                let resumeAttempts = 0;
                let lastError: unknown = null;
                let iterator = prefetched.iterator;
                let bufferedChunks = prefetched.chunks;

                while (!controller.signal.aborted) {
                    try {
                        for (const chunk of bufferedChunks) {
                            delivered += chunk.length;
                            if (!output.write(chunk)) await waitForDrain(output);
                        }
                        bufferedChunks = [];

                        while (true) {
                            const next = await iterator.next();
                            if (next.done) break;
                            if (controller.signal.aborted) return;
                            const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
                            delivered += chunk.length;
                            if (!output.write(chunk)) await waitForDrain(output);
                        }

                        if (expectedBytes === undefined || delivered >= expectedBytes) {
                            output.end();
                            return;
                        }
                        lastError = new Error(`Upstream ended after ${delivered}/${expectedBytes} bytes`);
                    } catch (error) {
                        lastError = error;
                    }

                    let resumed = false;
                    while (!controller.signal.aborted && resumeAttempts < STREAM_RESUME_ATTEMPTS) {
                        resumeAttempts++;
                        const resumeStart = responseStart + delivered;
                        if (responseEnd !== undefined && resumeStart > responseEnd) {
                            output.end();
                            return;
                        }

                        console.warn(`[Stream] upstream interrupted for track ${trackId}; resuming at byte ${resumeStart} (${resumeAttempts}/${STREAM_RESUME_ATTEMPTS})`);
                        await new Promise(resolve => setTimeout(resolve, resumeAttempts * 300));

                        try {
                            upstream = await axios.get(file.url, {
                                responseType: 'stream',
                                signal: controller.signal,
                                timeout: STREAM_UPSTREAM_TIMEOUT_MS,
                                validateStatus: (status) => status === 206,
                                headers: {
                                    'User-Agent': 'Mozilla/5.0',
                                    Range: `bytes=${resumeStart}-${responseEnd ?? ''}`,
                                },
                            });
                            const resumedRange = parseContentRange(upstream.headers['content-range']);
                            if (!resumedRange || resumedRange.start !== resumeStart) {
                                upstream.data.destroy();
                                throw new Error('CDN returned an invalid resume range');
                            }
                            iterator = (upstream.data as AsyncIterable<AudioChunk>)[Symbol.asyncIterator]();
                            resumed = true;
                            break;
                        } catch (error) {
                            lastError = error;
                        }
                    }

                    if (!resumed) break;
                }

                if (!controller.signal.aborted) {
                    const error = lastError instanceof Error ? lastError : new Error('Upstream stream interrupted');
                    console.error(`[Stream] resumable transfer failed for track ${trackId}:`, error.message);
                    output.destroy(error);
                }
            })().catch((error) => {
                if (!controller.signal.aborted) output.destroy(error instanceof Error ? error : new Error(String(error)));
            });

            return reply.send(output);
        } catch (err: any) {
            release();
            if (axios.isCancel?.(err) || err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') {
                return; // client disconnected — nothing to send
            }
            console.error(`[Stream] play failed for track ${trackId}:`, err?.message || err);
            if (!reply.sent) {
                return reply.code(502).send({ error: 'Failed to stream track' });
            }
        }
    });
}
