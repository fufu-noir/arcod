/**
 * Tidal Stream Routes — /v2/tidal/stream/:trackId and /v2/tidal/download/:trackId
 *
 * The download endpoint proxies Tidal audio through the server, remuxes DASH
 * segments with ffmpeg, and applies full metadata + cover art before sending
 * the finished file to the browser.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authenticateRequest } from '../auth/supabase.js';
import { getTidalStreamUrl, getTidalTrack, getTidalAlbum, isTidalEnabled } from '../services/tidal-api.js';
import { isUserBlocked } from '../db/client.js';
import { getAliased } from '../lib/route-alias.js';
import { getClientIP, checkGenericRouteRateLimit } from '../services/antibot.js';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import archiver from 'archiver';

export async function tidalStreamRoutes(fastify: FastifyInstance) {

    // Shared auth + rate limit check
    async function authCheck(req: FastifyRequest, reply: FastifyReply, bucket: string): Promise<{ uid: string; email: string } | null> {
        if (!isTidalEnabled()) { reply.code(503).send({ error: 'Tidal is not configured.' }); return null; }
        const user = await authenticateRequest(req.headers.authorization || '');
        if (!user) { reply.code(401).send({ error: 'Authentication required' }); return null; }
        if (!user.emailVerified) { reply.code(403).send({ error: 'Email verification required' }); return null; }
        const blocked = isUserBlocked(user.uid, user.email);
        if (blocked.blocked) { reply.code(403).send({ error: 'Access denied' }); return null; }
        const limit = checkGenericRouteRateLimit({
            bucket, route: `/v2/tidal/${bucket}`,
            userId: user.uid, userEmail: user.email, ip: getClientIP(req),
            userPerMinute: 60, userPerHour: 600, ipPerMinute: 120, ipPerHour: 1200,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            reply.code(limit.statusCode).send({ error: limit.error });
            return null;
        }
        return user;
    }

    // GET /v2/tidal/stream/:trackId — resolve stream URL (metadata only)
    fastify.get('/v2/tidal/stream/:trackId', async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authCheck(req, reply, 'stream');
        if (!user) return;
        const { trackId } = req.params as { trackId: string };
        if (!/^\d{1,20}$/.test(trackId)) return reply.code(400).send({ error: 'Invalid track ID' });
        const quality = Number((req.query as any)?.quality || 27);
        const country = (req.query as any)?.country || undefined;
        try {
            const info = await getTidalStreamUrl(trackId, quality, country);
            return reply.send(info);
        } catch (err: any) {
            return reply.code(err.httpStatus || 500).send({ error: err.message || 'Stream resolve failed' });
        }
    });

    // GET /v2/tidal/download/:trackId — download, remux, tag, and stream back a complete file
    // Desktop only gets /download (server-side egress). /stream hands out the raw Tidal CDN URL,
    // which would expose the client's IP to Tidal, so it is intentionally NOT aliased.
    getAliased(fastify, ['/v2/tidal/download/:trackId', '/v2/desktop/tidal/download/:trackId'], async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authCheck(req, reply, 'download');
        if (!user) return;
        const { trackId } = req.params as { trackId: string };
        if (!/^\d{1,20}$/.test(trackId)) return reply.code(400).send({ error: 'Invalid track ID' });
        const quality = Number((req.query as any)?.quality || 27);
        const country = (req.query as any)?.country || undefined;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidal-dl-'));
        const rawPath = path.join(tmpDir, 'raw.tmp');
        const outPath = path.join(tmpDir, 'output.flac');
        const coverPath = path.join(tmpDir, 'cover.jpg');

        try {
            // 1. Resolve stream
            const streamInfo = await getTidalStreamUrl(trackId, quality, country);

            // 2. Download raw audio
            if (streamInfo.manifestType === 'BTS') {
                const res = await fetch(streamInfo.url, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: AbortSignal.timeout(120_000),
                });
                if (!res.ok) throw new Error(`Tidal CDN ${res.status}`);
                fs.writeFileSync(rawPath, Buffer.from(await res.arrayBuffer()));
            } else {
                // DASH: download all segments and concatenate
                const chunks: Buffer[] = [];
                for (const url of streamInfo.urls) {
                    const seg = await fetch(url, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: AbortSignal.timeout(60_000),
                    });
                    if (!seg.ok) throw new Error(`Tidal segment ${seg.status}`);
                    chunks.push(Buffer.from(await seg.arrayBuffer()));
                }
                fs.writeFileSync(rawPath, Buffer.concat(chunks));
            }

            if (!fs.existsSync(rawPath) || fs.statSync(rawPath).size < 1000) {
                throw new Error('Downloaded file is empty');
            }

            // 3. Fetch metadata
            let track: any, albumInfo: any;
            try {
                track = await getTidalTrack(trackId, country);
                if (track?.album?.id) {
                    albumInfo = await getTidalAlbum(String(track.album.id), country);
                }
            } catch { /* metadata is optional, continue without */ }

            // 4. Download cover art
            let hasCover = false;
            try {
                const coverUrl = albumInfo?.image?.large || track?.album?.image?.large || '';
                if (coverUrl) {
                    const coverRes = await fetch(coverUrl, { signal: AbortSignal.timeout(10_000) });
                    if (coverRes.ok) {
                        fs.writeFileSync(coverPath, Buffer.from(await coverRes.arrayBuffer()));
                        hasCover = fs.statSync(coverPath).size > 100;
                    }
                }
            } catch { /* cover is optional */ }

            // 5. Remux + tag with ffmpeg
            const artist = track?.performer?.name || 'Unknown';
            const title = track?.version ? `${track.title} (${track.version})` : (track?.title || 'Unknown');
            const album = albumInfo?.title || track?.album?.title || '';
            const albumArtist = albumInfo?.artist?.name || artist;
            const trackNum = track?.track_number || 1;
            const totalTracks = albumInfo?.tracks?.total || albumInfo?.tracks?.items?.length || 0;
            const discNum = track?.media_number || 1;
            const totalDiscs = albumInfo?.media_count || 1;
            const date = albumInfo?.release_date_original || '';
            const year = date ? new Date(date).getFullYear().toString() : '';
            const genre = albumInfo?.genre?.name || '';
            const copyright = albumInfo?.copyright || '';
            const label = typeof albumInfo?.label === 'object' ? albumInfo.label.name : (albumInfo?.label || '');
            const isrc = track?.isrc || '';
            const upc = albumInfo?.upc || '';
            const composer = track?.composer?.name || '';

            const args: string[] = [
                '-i', rawPath,
                ...(hasCover ? ['-i', coverPath] : []),
                '-y',
                '-map_metadata', '-1',
                '-map', '0:a',
                ...(hasCover ? ['-map', '1:v', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'] : []),
                '-c:a', 'copy', // No re-encode, just remux + tag
                '-metadata', `TITLE=${title}`,
                '-metadata', `ARTIST=${artist}`,
                '-metadata', `ALBUM=${album}`,
                '-metadata', `ALBUMARTIST=${albumArtist}`,
                '-metadata', `TRACKNUMBER=${trackNum}/${totalTracks || trackNum}`,
                '-metadata', `DISCNUMBER=${discNum}/${totalDiscs}`,
                ...(date ? ['-metadata', `DATE=${date}`] : []),
                ...(year ? ['-metadata', `YEAR=${year}`] : []),
                ...(genre && genre !== 'ALBUM' ? ['-metadata', `GENRE=${genre}`] : []),
                ...(copyright ? ['-metadata', `COPYRIGHT=${copyright}`] : []),
                ...(label ? ['-metadata', `PUBLISHER=${label}`] : []),
                ...(isrc ? ['-metadata', `ISRC=${isrc}`] : []),
                ...(upc ? ['-metadata', `BARCODE=${upc}`] : []),
                ...(composer ? ['-metadata', `COMPOSER=${composer}`] : []),
                outPath,
            ];

            await new Promise<void>((resolve, reject) => {
                const ffmpeg = spawn('ffmpeg', args, { stdio: 'pipe' });
                let stderr = '';
                ffmpeg.stderr?.on('data', (d) => { stderr += d.toString(); });
                ffmpeg.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-500)}`));
                });
                ffmpeg.on('error', reject);
            });

            // For FLAC output, also embed cover via metaflac (more reliable than ffmpeg for FLAC covers)
            if (hasCover && outPath.endsWith('.flac')) {
                try {
                    await new Promise<void>((resolve, reject) => {
                        const metaflac = spawn('metaflac', ['--import-picture-from', coverPath, outPath], { stdio: 'pipe' });
                        metaflac.on('close', (code) => { if (code === 0) resolve(); else reject(new Error(`metaflac exit ${code}`)); });
                        metaflac.on('error', reject);
                    });
                } catch { /* metaflac is optional, ffmpeg already tried */ }
            }

            if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) {
                throw new Error('FFmpeg produced empty output');
            }

            // 6. Stream result to browser
            const stat = fs.statSync(outPath);
            const safeName = `${artist} - ${title}.flac`.replace(/[<>:"/\\|?*]/g, '_');
            reply.header('Content-Type', 'audio/flac');
            reply.header('Content-Length', String(stat.size));
            reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(safeName)}"`);
            reply.header('Access-Control-Allow-Origin', '*');

            const stream = fs.createReadStream(outPath);
            return reply.send(stream);
        } catch (err: any) {
            console.error(`[Tidal Download] track ${trackId}:`, err.message);
            return reply.code(500).send({ error: err.message || 'Download failed' });
        } finally {
            // Cleanup temp files after a delay (stream might still be reading)
            setTimeout(() => {
                try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
            }, 30_000);
        }
    });

    // Helper: download + remux + tag a single Tidal track to disk
    async function processTrackToFile(trackId: string, quality: number, country: string | undefined, outDir: string, index: number): Promise<{ filePath: string; fileName: string } | null> {
        const rawPath = path.join(outDir, `raw_${index}.tmp`);
        const outPath = path.join(outDir, `track_${index}.flac`);
        const coverPath = path.join(outDir, `cover_${index}.jpg`);

        try {
            const streamInfo = await getTidalStreamUrl(trackId, quality, country);

            // Download audio
            if (streamInfo.manifestType === 'BTS') {
                const res = await fetch(streamInfo.url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(120_000) });
                if (!res.ok) throw new Error(`CDN ${res.status}`);
                fs.writeFileSync(rawPath, Buffer.from(await res.arrayBuffer()));
            } else {
                const chunks: Buffer[] = [];
                for (const url of streamInfo.urls) {
                    const seg = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(60_000) });
                    if (!seg.ok) throw new Error(`Segment ${seg.status}`);
                    chunks.push(Buffer.from(await seg.arrayBuffer()));
                }
                fs.writeFileSync(rawPath, Buffer.concat(chunks));
            }

            if (fs.statSync(rawPath).size < 500) throw new Error('Empty download');

            // Fetch track + album metadata
            let track: any, albumInfo: any;
            try {
                track = await getTidalTrack(trackId, country);
                if (track?.album?.id) albumInfo = await getTidalAlbum(String(track.album.id), country);
            } catch { }

            // Cover
            let hasCover = false;
            try {
                const coverUrl = albumInfo?.image?.large || track?.album?.image?.large || '';
                if (coverUrl) {
                    const r = await fetch(coverUrl, { signal: AbortSignal.timeout(10_000) });
                    if (r.ok) { fs.writeFileSync(coverPath, Buffer.from(await r.arrayBuffer())); hasCover = fs.statSync(coverPath).size > 100; }
                }
            } catch { }

            // FFmpeg remux + tag
            const artist = track?.performer?.name || 'Unknown';
            const title = track?.version ? `${track.title} (${track.version})` : (track?.title || 'Unknown');
            const album = albumInfo?.title || track?.album?.title || '';
            const trackNum = track?.track_number || (index + 1);
            const totalTracks = albumInfo?.tracks?.total || albumInfo?.tracks?.items?.length || 0;
            const discNum = track?.media_number || 1;
            const totalDiscs = albumInfo?.media_count || 1;
            const date = albumInfo?.release_date_original || '';
            const year = date ? new Date(date).getFullYear().toString() : '';
            const label = typeof albumInfo?.label === 'object' ? albumInfo.label.name : (albumInfo?.label || '');

            const args = [
                '-i', rawPath,
                ...(hasCover ? ['-i', coverPath, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'] : ['-map', '0:a']),
                '-y', '-map_metadata', '-1', '-c:a', 'copy',
                '-metadata', `TITLE=${title}`, '-metadata', `ARTIST=${artist}`,
                '-metadata', `ALBUM=${album}`, '-metadata', `ALBUMARTIST=${albumInfo?.artist?.name || artist}`,
                '-metadata', `TRACKNUMBER=${trackNum}/${totalTracks || trackNum}`,
                '-metadata', `DISCNUMBER=${discNum}/${totalDiscs}`,
                ...(date ? ['-metadata', `DATE=${date}`] : []),
                ...(year ? ['-metadata', `YEAR=${year}`] : []),
                ...(label ? ['-metadata', `PUBLISHER=${label}`] : []),
                ...(track?.isrc ? ['-metadata', `ISRC=${track.isrc}`] : []),
                ...(albumInfo?.upc ? ['-metadata', `BARCODE=${albumInfo.upc}`] : []),
                outPath,
            ];

            await new Promise<void>((resolve, reject) => {
                const ffmpeg = spawn('ffmpeg', args, { stdio: 'pipe' });
                let stderr = '';
                ffmpeg.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
                ffmpeg.on('close', (code: number | null) => { code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-200)}`)); });
                ffmpeg.on('error', reject);
            });

            if (hasCover && outPath.endsWith('.flac')) {
                try {
                    await new Promise<void>((resolve, reject) => {
                        const m = spawn('metaflac', ['--import-picture-from', coverPath, outPath], { stdio: 'pipe' });
                        m.on('close', (c: number | null) => c === 0 ? resolve() : reject());
                        m.on('error', reject);
                    });
                } catch { }
            }

            // Clean filename
            const padded = String(trackNum).padStart(2, '0');
            const safeName = `${padded} - ${artist} - ${title}.flac`.replace(/[<>:"/\\|?*]/g, '_').substring(0, 200);
            const finalPath = path.join(outDir, safeName);
            fs.renameSync(outPath, finalPath);

            // Cleanup temps
            try { fs.unlinkSync(rawPath); } catch { }
            try { fs.unlinkSync(coverPath); } catch { }

            return { filePath: finalPath, fileName: safeName };
        } catch (err: any) {
            console.warn(`[Tidal Album] Track ${trackId} failed:`, err.message);
            try { fs.unlinkSync(rawPath); } catch { }
            return null;
        }
    }

    // GET /v2/tidal/download-album/:albumId — download entire album as ZIP, streamed
    fastify.get('/v2/tidal/download-album/:albumId', async (req: FastifyRequest, reply: FastifyReply) => {
        const user = await authCheck(req, reply, 'download-album');
        if (!user) return;
        const { albumId } = req.params as { albumId: string };
        if (!albumId || albumId.length > 30) return reply.code(400).send({ error: 'Invalid album ID' });
        const quality = Number((req.query as any)?.quality || 27);
        const country = (req.query as any)?.country || undefined;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidal-album-'));

        try {
            const albumInfo = await getTidalAlbum(albumId, country);
            if (!albumInfo?.tracks?.items?.length) throw new Error('No tracks found');

            const tracks = albumInfo.tracks.items;
            const artistName = albumInfo.artist?.name || 'Unknown';
            const albumTitle = albumInfo.title || 'Unknown Album';
            const zipName = `${artistName} - ${albumTitle}.zip`.replace(/[<>:"/\\|?*]/g, '_');

            reply.header('Content-Type', 'application/zip');
            reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(zipName)}"`);
            reply.header('Transfer-Encoding', 'chunked');

            const archive = archiver('zip', { zlib: { level: 0 } }); // store only, audio is already compressed
            reply.raw.on('close', () => archive.abort());

            // Process tracks sequentially (Tidal rate limits), stream each to ZIP as ready
            const CONCURRENCY = 2;
            const processedFiles: string[] = [];

            for (let i = 0; i < tracks.length; i += CONCURRENCY) {
                const batch = tracks.slice(i, i + CONCURRENCY);
                const results = await Promise.allSettled(
                    batch.map((t: any, j: number) => processTrackToFile(String(t.id), quality, country, tmpDir, i + j))
                );
                for (const r of results) {
                    if (r.status === 'fulfilled' && r.value) {
                        archive.file(r.value.filePath, { name: r.value.fileName });
                        processedFiles.push(r.value.filePath);
                    }
                }
            }

            if (processedFiles.length === 0) throw new Error('No tracks could be downloaded');

            // Download album cover for the ZIP
            try {
                const coverUrl = albumInfo.image?.large || '';
                if (coverUrl) {
                    const coverRes = await fetch(coverUrl, { signal: AbortSignal.timeout(10_000) });
                    if (coverRes.ok) {
                        const coverBuf = Buffer.from(await coverRes.arrayBuffer());
                        if (coverBuf.length > 100) {
                            const albumCoverPath = path.join(tmpDir, 'cover.jpg');
                            fs.writeFileSync(albumCoverPath, coverBuf);
                            archive.file(albumCoverPath, { name: 'cover.jpg' });
                        }
                    }
                }
            } catch { }

            archive.pipe(reply.raw);
            await archive.finalize();

            return reply;
        } catch (err: any) {
            console.error(`[Tidal Album] ${albumId}:`, err.message);
            if (!reply.sent) return reply.code(500).send({ error: err.message || 'Album download failed' });
        } finally {
            setTimeout(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { } }, 60_000);
        }
    });
}
