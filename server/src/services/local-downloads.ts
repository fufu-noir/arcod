/** Browser-only attempts: metadata, never a cloud job or an audio URL. */
import type { FastifyReply } from 'fastify';
import type { AuthUser } from '../auth/supabase.js';
import db, { createDownload, getDownload, checkUserRateLimit } from '../db/client.js';
import { checkAuthUserRateLimit } from './antibot.js';
import { config } from '../config.js';

const SOURCE = 'qobuz-local';
const ACTIONS = ['start', 'progress', 'heartbeat', 'complete', 'fail', 'cancel'] as const;
type Action = typeof ACTIONS[number];
const META_FIELDS = [
    'albumId', 'trackId', 'albumTitle', 'artistName', 'artistId', 'coverUrl', 'releaseDate',
    'tracksCount', 'quality', 'format', 'bitrate', 'embedLyrics', 'lyricsMode', 'attachCover',
    'zipName', 'trackName', 'country',
] as const;
const FAILURE_DESCRIPTIONS = {
    LOCAL_DOWNLOAD_FAILED: 'Local download failed',
    LOCAL_NETWORK_ERROR: 'Local download network error',
    LOCAL_ENCODING_ERROR: 'Local download encoding failed',
} as const;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILE_SIZE = 20 * 1024 ** 3;

type Metadata = Record<typeof META_FIELDS[number], string | number | boolean | null>;
type Event = {
    action: Action; attemptId: string; sequence: number; metadata?: Metadata;
    progress?: number; fileName?: string; fileSize?: number; errorCode?: keyof typeof FAILURE_DESCRIPTIONS;
};
class LocalRequestError extends Error {
    constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) {
        super(message);
    }
}
function invalid(): never { throw new LocalRequestError(400, 'INVALID_LOCAL_EVENT', 'Invalid local download event'); }
function text(value: unknown, limit: number, fallback = ''): string {
    if (value == null) return fallback;
    if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) invalid();
    return value.trim();
}
function integer(value: unknown, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid();
    return value;
}
function bool(value: unknown): boolean {
    if (value == null) return false;
    if (typeof value !== 'boolean') invalid();
    return value;
}
function parseMetadata(body: Record<string, unknown>): Metadata {
    const albumId = text(body.albumId, 120);
    if (!/^[a-z0-9_-]+$/i.test(albumId)) invalid();
    const trackId = body.trackId == null ? null : text(body.trackId, 20);
    if (trackId !== null && !/^\d{1,20}$/.test(trackId)) invalid();
    const artistId = text(body.artistId, 120);
    if (artistId && !/^\d{1,20}$/.test(artistId)) invalid();
    const format = text(body.format, 10, 'FLAC').toUpperCase();
    if (!['FLAC', 'MP3', 'WAV', 'ALAC', 'AAC', 'OGG', 'OPUS'].includes(format)) invalid();
    const quality = integer(body.quality ?? 27, 1, 27);
    if (!config.stream.allowedQualities.includes(quality)) invalid();
    const country = text(body.country, 2, 'FR').toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) invalid();
    const tracksCount = integer(body.tracksCount ?? 1, 1, 10000);
    if (trackId && tracksCount !== 1) invalid();
    const lyricsMode = text(body.lyricsMode, 20, 'embed');
    if (!['embed', 'sidecar'].includes(lyricsMode)) invalid();
    // Keep ordinary image-resizing queries, but never persist credentials or audio signatures.
    const coverUrl = text(body.coverUrl, 2000);
    if (coverUrl) {
        let url: URL;
        try { url = new URL(coverUrl); } catch { return invalid(); }
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) invalid();
        if ([...url.searchParams.keys()].some(key => /token|signature|authorization|credential|secret|api[_-]?key|^x-amz-|^x-goog-|^sig$|^hmac$|^auth$|^e$|^s$|^t$|^ts$/i.test(key))) invalid();
    }
    return {
        albumId, trackId, artistId, format, quality, country, tracksCount, lyricsMode, coverUrl,
        albumTitle: text(body.albumTitle, 300), artistName: text(body.artistName, 300),
        releaseDate: (typeof body.releaseDate === 'number'
            ? String(integer(body.releaseDate, 0, Number.MAX_SAFE_INTEGER))
            : text(body.releaseDate, 40)) || null,
        bitrate: body.bitrate == null ? null : integer(body.bitrate, 32, 320),
        embedLyrics: bool(body.embedLyrics), attachCover: bool(body.attachCover),
        zipName: text(body.zipName, 200) || null, trackName: text(body.trackName, 200) || null,
    };
}
function parseEvent(body: Record<string, unknown>): Event {
    if (!ACTIONS.includes(body.action as Action) || typeof body.attemptId !== 'string' || !UUID.test(body.attemptId)) invalid();
    const action = body.action as Action;
    const allowed = new Set<string>(['action', 'attemptId', 'sequence']);
    if (action === 'start') for (const field of META_FIELDS) allowed.add(field);
    if (action === 'progress') allowed.add('progress');
    if (action === 'complete') { allowed.add('fileName'); allowed.add('fileSize'); }
    if (action === 'fail') allowed.add('errorCode');
    if (Object.keys(body).some(key => !allowed.has(key))) invalid();
    const event: Event = { action, attemptId: body.attemptId.toLowerCase(), sequence: integer(body.sequence, 0, Number.MAX_SAFE_INTEGER) };
    if (action === 'start') event.metadata = parseMetadata(body);
    if (action === 'progress') {
        if (typeof body.progress !== 'number' || !Number.isFinite(body.progress) || body.progress < 0 || body.progress > 100) invalid();
        event.progress = Math.min(99, Math.floor(body.progress));
    }
    if (action === 'complete') {
        event.fileName = text(body.fileName, 300);
        if (!event.fileName || /[\\/]/.test(event.fileName) || ['.', '..'].includes(event.fileName)) invalid();
        event.fileSize = integer(body.fileSize, 0, MAX_FILE_SIZE);
    }
    if (action === 'fail') {
        const errorCode = body.errorCode ?? 'LOCAL_DOWNLOAD_FAILED';
        if (typeof errorCode !== 'string' || !Object.hasOwn(FAILURE_DESCRIPTIONS, errorCode)) invalid();
        event.errorCode = errorCode as keyof typeof FAILURE_DESCRIPTIONS;
    }
    return event;
}

// Independent, bounded per-process event budgets. No database writes, timers, or admission counting.
const eventWindows = new Map<string, { until: number; count: number }>();
function limitEvent(userId: string, attemptId: string): void {
    const now = Date.now();
    for (const [key, window] of eventWindows) if (window.until <= now) eventWindows.delete(key);
    const budgets = [[`user:${userId}`, 600], [`attempt:${attemptId}`, 60]] as const;
    for (const [key, maximum] of budgets) {
        const window = eventWindows.get(key);
        if (window && window.count >= maximum) throw new LocalRequestError(429, 'LOCAL_EVENT_RATE_LIMITED', 'Too many local download events', Math.max(1, Math.ceil((window.until - now) / 1000)));
    }
    if (eventWindows.size + budgets.filter(([key]) => !eventWindows.has(key)).length > 20000) {
        throw new LocalRequestError(429, 'LOCAL_EVENT_RATE_LIMITED', 'Too many local download events', 60);
    }
    for (const [key] of budgets) {
        const window = eventWindows.get(key);
        if (window) window.count++;
        else eventWindows.set(key, { until: now + 60000, count: 1 });
    }
}
function authorize(job: any, user: AuthUser): void {
    if (job.userId !== user.uid) throw new LocalRequestError(403, 'LOCAL_ACCESS_DENIED', 'Access denied');
    if (job.source !== SOURCE || job.localSequence == null) throw new LocalRequestError(409, 'LOCAL_ATTEMPT_CONFLICT', 'Incompatible local download attempt');
}
function state(job: any) {
    return { success: true, id: job.id, status: job.status, progress: job.progress, sequence: job.localSequence, hasFile: false };
}

export function handleLocalDownloadEvent(body: Record<string, unknown>, user: AuthUser, clientIp: string, reply: FastifyReply) {
    try {
        const event = parseEvent(body);
        // BEGIN IMMEDIATE keeps existence, ownership, admission and mutation atomic across processes.
        const result = db.transaction(() => {
            const job = getDownload(event.attemptId);
            if (job) authorize(job, user);
            if (event.action === 'start') {
                const metadata = event.metadata!;
                if (job) {
                    if (META_FIELDS.some(key => (typeof metadata[key] === 'boolean' ? !!job[key] : job[key]) !== metadata[key])) {
                        throw new LocalRequestError(409, 'LOCAL_ATTEMPT_CONFLICT', 'Local download metadata does not match');
                    }
                    return { created: false, job };
                }
                const admission = checkAuthUserRateLimit(user.uid, user.email, clientIp);
                if (!admission.allowed) throw new LocalRequestError(429, 'USER_RATE_LIMITED', admission.reason, admission.retryAfterSeconds);
                const manual = checkUserRateLimit(user.uid, user.email, clientIp);
                if (manual.limited) throw new LocalRequestError(429, 'USER_RATE_LIMITED', 'Download rate limit reached');
                const now = new Date().toISOString();
                createDownload({
                    ...metadata, id: event.attemptId, userId: user.uid, userEmail: user.email, ip: clientIp,
                    source: SOURCE, status: 'processing', progress: 0, description: 'Preparing local download',
                    downloadBooklet: false, downloadAccessToken: null, createdAt: now, updatedAt: now,
                });
                // Generic cloud/legacy insertion intentionally leaves this discriminator NULL.
                db.prepare('UPDATE downloads SET localSequence = ? WHERE id = ?').run(event.sequence, event.attemptId);
                return { created: true, job: getDownload(event.attemptId) };
            }
            if (!job) throw new LocalRequestError(404, 'LOCAL_ATTEMPT_NOT_FOUND', 'Local download attempt not found');
            limitEvent(user.uid, event.attemptId);
            // Retransmissions and terminal rows must never extend the heartbeat expiry.
            if (TERMINAL.has(job.status) || event.sequence <= job.localSequence) return { created: false, job };
            let status = job.status;
            let progress = job.progress;
            let description = job.description;
            let error: string | null = null;
            if (event.action === 'progress') { status = 'downloading'; progress = Math.max(progress, event.progress!); description = 'Downloading locally'; }
            if (event.action === 'complete') { status = 'completed'; progress = 100; description = 'Prepared for browser download'; }
            if (event.action === 'fail') { status = 'failed'; error = event.errorCode!; description = FAILURE_DESCRIPTIONS[event.errorCode!]; }
            if (event.action === 'cancel') { status = 'cancelled'; description = 'Local download cancelled'; }
            db.prepare(`UPDATE downloads SET status = ?, progress = ?, description = ?, error = ?,
                fileName = ?, fileSize = ?, downloadUrl = NULL, claimedBy = NULL, claimedAt = NULL,
                localSequence = ?, updatedAt = ? WHERE id = ?`).run(
                status, progress, description, error,
                event.action === 'complete' ? event.fileName : null, event.action === 'complete' ? event.fileSize : null,
                event.sequence, new Date().toISOString(), event.attemptId,
            );
            return { created: false, job: getDownload(event.attemptId) };
        }).immediate();
        return reply.code(result.created ? 201 : 200).send(state(result.job));
    } catch (error) {
        if (!(error instanceof LocalRequestError)) throw error;
        if (error.retryAfter) reply.header('Retry-After', String(error.retryAfter));
        return reply.code(error.status).send({ error: error.message, code: error.code });
    }
}
