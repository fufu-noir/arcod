import { jobAxios as axios, jobSignal, onJobAbort, withJobCancellation, cancelActiveJob } from './job-cancellation.js';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import archiver from 'archiver';
import { config } from './config.js';
import { WorkerJob, updateJob, releaseJobs } from './api-client.js';
import { getAlbumInfo, getTrackInfo, getTrackFileUrl, isRelayFetchEnabled, buildRelayFetchHeaders } from './upstream-api.js';
import { uploadToR2, buildPublicUrl, getUploadQueueLength } from './r2.js';
import { fetchLyricsForTrack, LyricsResult } from './lyrics.js';

const WORK_DIR = process.env.WORK_DIR || '/dev/shm/pipeline-tmp';
if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });

// Minimum free space (bytes) on the WORK_DIR filesystem before accepting new work.
// If free space drops below this, the worker stops claiming jobs and fails any track
// download that would hit ENOSPC. 2 GB keeps a healthy buffer for concurrent jobs.
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

function getFreeSpace(): number {
    try {
        const { execSync } = require('child_process');
        const output = execSync(`df --output=avail -B1 "${WORK_DIR}" 2>/dev/null | tail -1`, { encoding: 'utf-8' });
        return parseInt(output.trim()) || 0;
    } catch { return Infinity; }
}

export function hasSufficientSpace(): boolean {
    return getFreeSpace() > MIN_FREE_BYTES;
}

// Startup cleanup: purge any orphaned job dirs from previous runs
try {
    const orphaned = fs.readdirSync(WORK_DIR);
    if (orphaned.length > 0) {
        for (const dir of orphaned) {
            try { fs.rmSync(path.join(WORK_DIR, dir), { recursive: true, force: true }); } catch {}
        }
        console.log(`[init] Cleaned ${orphaned.length} orphaned job dir(s) from ${WORK_DIR}`);
    }
} catch {}

const MAX_JOB_DURATION_MS = 90 * 60 * 1000;

// Track how many times a job was re-queued after a transient interruption, so we don't
// loop forever on a job that genuinely can't complete. After this many retries we let it
// fail cleanly. In-memory only — a worker restart resets it (the job just gets a fresh budget).
const MAX_TRANSIENT_RETRIES = 2;
const transientRetries = new Map<string, number>();

export async function processJob(job: WorkerJob): Promise<void> {
    return withJobCancellation(job.id, () => processJobInternal(job));
}
async function processJobInternal(job: WorkerJob): Promise<void> {
    const { id: downloadId } = job;
    const jobStartTime = Date.now();

    console.log(`[svc] Processing ${downloadId}: ${job.artistName} - ${job.albumTitle}`);

    try {
        await updateJob(downloadId, { status: 'processing', description: 'Fetching album info...' });

        let albumId = job.albumId;
        if (job.trackId && !albumId) {
            const trackInfo = await getTrackInfo(String(job.trackId), job.country);
            albumId = String(trackInfo.album?.id || '');
            if (albumId) await updateJob(downloadId, { albumId });
        }
        if (!albumId) throw new Error('No album ID available');

        const albumInfo = await getAlbumInfo(albumId, job.country, {
            albumTitle: job.albumTitle,
            artistName: job.artistName,
        });
        const tracks = albumInfo.tracks?.items || [];
        if (tracks.length === 0) throw new Error('No tracks found in this album. The release may be empty or unavailable in the current region.');

        let tracksToDownload = tracks;
        if (job.trackId) {
            const single = tracks.find((t: any) => String(t.id) === String(job.trackId));
            if (single) {
                tracksToDownload = [single];
            } else {
                const trackInfo = await getTrackInfo(String(job.trackId), job.country);
                tracksToDownload = [trackInfo];
            }
        }

        const totalTracks = tracksToDownload.length;
        const jobDir = path.join(WORK_DIR, downloadId);
        if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });

        await updateJob(downloadId, { status: 'processing', description: 'Downloading cover art...' });
        const coverPath = await downloadCoverArt(albumInfo, jobDir);

        const downloadedFiles: string[] = [];
        const sidecarFiles: string[] = [];
        const wantLyrics = job.embedLyrics !== false && job.embedLyrics !== 0;
        const lyricsSidecar = job.lyricsMode === 'sidecar';
        let completedTracks = 0;
        let bytesDownloaded = 0;

        // Pre-fetch all track URLs in parallel.
        // Quality 5 (MP3) often fails, so we always fetch q=6 (FLAC CD)
        
        const downloadQuality = job.quality === 5 ? 6 : job.quality;
        await updateJob(downloadId, { status: 'processing', description: `Resolving ${totalTracks} track URLs...` });
        const prefetchedUrls = new Map<string, { url: string; mimeType: string; egressId: number | null }>();
        await Promise.allSettled(
            tracksToDownload.map((track: any) =>
                getTrackFileUrl(String(track.id), downloadQuality, job.country)
                    .then(result => { prefetchedUrls.set(String(track.id), result); })
            )
        );
        console.log(`[svc] Pre-fetched ${prefetchedUrls.size}/${totalTracks} track URLs`);



        const multiDisc = tracksToDownload.some((t: any) => (t.media_number || 1) > 1);

        async function processTrack(track: any, i: number): Promise<{ outPath: string; lrcPath?: string } | null> {
            const trackPattern = job.trackName || '{track} - {name}';
            const resolvedName = applyNamingPattern(trackPattern, track, albumInfo, job, multiDisc);
            const rawPath = path.join(jobDir, `raw_${i}.tmp`);

            const lyricsPromise: Promise<LyricsResult | null> = wantLyrics
                ? fetchLyricsForTrack(
                    track.title,
                    track.performer?.name || job.artistName || '',
                    albumInfo.title,
                    track.duration || undefined
                ).catch(() => null)
                : Promise.resolve(null);

            let sourceMimeType = 'audio/flac';
            let downloaded = false;

            let trackBytes = 0;
            const relayBase = (process.env.RELAY_FETCH_URL || '').replace(/\/+$/, '');

            const streamTo = async (trackUrl: string, egressId?: number | null): Promise<void> => {
                trackBytes = 0;
                jobSignal()?.throwIfAborted();
                // When the relay is available, pipe the bytes through it so the
                // EC2 never contacts CDN hosts directly.
                let fetchUrl = trackUrl;
                let extraHeaders: Record<string, string> = {};
                if (relayBase && isRelayFetchEnabled()) {
                    fetchUrl = `${relayBase}/fetch`;
                    extraHeaders = buildRelayFetchHeaders(trackUrl, egressId);
                }
                const response = await axios.get(fetchUrl, {
                    responseType: 'stream', timeout: 120000,
                    headers: extraHeaders,
                });
                await new Promise<void>((resolve, reject) => {
                    const writer = fs.createWriteStream(rawPath);
                    response.data.on('data', (chunk: Buffer) => { trackBytes += chunk.length; });
                    response.data.pipe(writer);
                    writer.on('finish', resolve);
                    writer.on('error', reject);
                    response.data.on('error', (err: Error) => { writer.destroy(); reject(err); });
                });
                if (fs.statSync(rawPath).size < 1000) throw new Error('File too small');
            };

            const prefetched = prefetchedUrls.get(String(track.id));

            // Pass 1: pre-fetched URL
            if (prefetched) {
                try {
                    sourceMimeType = prefetched.mimeType;
                    await streamTo(prefetched.url, prefetched.egressId);
                    // ^ egressId not available from prefetch (resolved before tunnel wiring)
                    downloaded = true;
                } catch (e: any) {
                    console.error(`[svc] Track ${track.id} pass1 error: ${e.message}`);
                    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch {}
                    if (e.isPermanent) throw e;
                }
            }

            // Pass 2: fresh URL
            if (!downloaded) {
                try {
                    const { url, mimeType, egressId } = await getTrackFileUrl(String(track.id), downloadQuality, job.country);
                    sourceMimeType = mimeType;
                    await streamTo(url, egressId);
                    downloaded = true;
                } catch (e: any) {
                    console.error(`[svc] Track ${track.id} pass2 error: ${e.message}`);
                    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch {}
                    if (e.isPermanent) throw e;
                }
            }

            // Pass 3: CD quality fallback — always try q=6 if we haven't downloaded yet
            let lastDownloadError: any = null;
            if (!downloaded && downloadQuality !== 6) {
                try {
                    const { url, mimeType, egressId } = await getTrackFileUrl(String(track.id), 6, job.country);
                    sourceMimeType = mimeType;
                    await streamTo(url, egressId);
                    downloaded = true;
                } catch (e: any) {
                    lastDownloadError = e;
                    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch {}
                }
            }

            // If the track has no stream (region/tier restricted), upstream returns
            // no URL → treat as permanently unavailable (tolerated: other tracks still ship).
            // Any OTHER failure (network drop, ffmpeg killed mid-run on a restart/reboot, etc.)
            // is transient → throw `TransientTrackError` so the whole job is re-queued rather
            // than shipping an incomplete ZIP.
            if (!downloaded) {
                if (lastDownloadError?.isPermanent) throw lastDownloadError;
                const err: any = new Error(`Transient track failure (track ${track.id}): ${lastDownloadError?.message || 'all download attempts failed'}`);
                err.isTransient = true;
                throw err;
            }

            const lyricsResult = await lyricsPromise;
            const ext = getExtensionFromFormat(job.format, sourceMimeType);
            const outPath = path.join(jobDir, `${resolvedName}.${ext}`);
            const embedLyrics = wantLyrics && !lyricsSidecar ? lyricsResult : null;
            const metadata = buildMetadataTags(track, albumInfo, job, totalTracks, embedLyrics);
            const needsConv = needsConversion(job.format, sourceMimeType);
            await processWithMetadata(rawPath, outPath, job.format, job.bitrate || 320, metadata, coverPath, needsConv);

            try { fs.unlinkSync(rawPath); } catch {}

            completedTracks++;
            bytesDownloaded += trackBytes;
            const progress = Math.round((completedTracks / totalTracks) * 85);
            const estimatedTotal = Math.round((bytesDownloaded / completedTracks) * totalTracks);
            const bytesDesc = ` • ${formatBytes(bytesDownloaded)} / ~${formatBytes(estimatedTotal)}`;
            await updateJob(downloadId, {
                status: 'downloading',
                progress,
                description: `Downloaded ${completedTracks}/${totalTracks} tracks${bytesDesc}`,
            });

            let lrcPath: string | undefined;
            if (lyricsSidecar && lyricsResult) {
                const lrcContent = lyricsResult.synced || lyricsResult.plain || '';
                lrcPath = path.join(jobDir, `${resolvedName}.lrc`);
                fs.writeFileSync(lrcPath, lrcContent, 'utf-8');
            }

            return { outPath, lrcPath };
        }

        await updateJob(downloadId, { status: 'downloading', progress: 0, description: `Downloading ${totalTracks} tracks...` });

        const bytesUpdateInterval = setInterval(async () => {
            if (completedTracks > 0 && completedTracks < totalTracks) {
                const progress = Math.round((completedTracks / totalTracks) * 85);
                const estimatedTotal = Math.round((bytesDownloaded / completedTracks) * totalTracks);
                await updateJob(downloadId, {
                    status: 'downloading',
                    progress,
                    description: `Downloading ${completedTracks}/${totalTracks} tracks • ${formatBytes(bytesDownloaded)} / ~${formatBytes(estimatedTotal)}`,
                }).catch(() => {});
            }
        }, 3000);

        try {
            for (let batchStart = 0; batchStart < tracksToDownload.length; batchStart += config.trackConcurrency) {
                if (Date.now() - jobStartTime > MAX_JOB_DURATION_MS) {
                    throw new Error(`Job timed out after ${Math.round((Date.now() - jobStartTime) / 60000)} minutes`);
                }
                const batch = tracksToDownload.slice(batchStart, batchStart + config.trackConcurrency);
                const results = await Promise.allSettled(
                    batch.map((track: any, j: number) => processTrack(track, batchStart + j))
                );
                for (const result of results) {
                    if (result.status === 'fulfilled' && result.value) {
                        downloadedFiles.push(result.value.outPath);
                        if (result.value.lrcPath) sidecarFiles.push(result.value.lrcPath);
                    } else if (result.status === 'rejected') {
                        console.error(`[svc] Track failed:`, result.reason?.message);
                        // A transient failure (interrupted download/transcode) means we'd ship an
                        // INCOMPLETE album. Abort the whole job so it's re-queued and re-processed
                        // in full, rather than silently delivering a ZIP with missing tracks.
                        if (result.reason?.isTransient) {
                            throw new Error(`Track download interrupted — re-queueing job for a complete download. (${result.reason.message})`);
                        }
                        // Otherwise it's a permanently-unavailable track (region/tier): tolerate it,
                        // the rest of the album still ships.
                    }
                }
            }
        } finally {
            clearInterval(bytesUpdateInterval);
        }

        if (downloadedFiles.length === 0) {
            throw new Error(`None of the ${tracksToDownload.length} tracks could be downloaded. They may be unavailable in the current region or require a higher subscription tier.`);
        }

        // Cover & booklet
        const coverFiles: string[] = [];
        const wantAttachCover = job.attachCover !== false && job.attachCover !== 0;
        if (wantAttachCover && coverPath && fs.existsSync(coverPath)) coverFiles.push(coverPath);

        const bookletFiles: string[] = [];
        const wantBooklet = job.downloadBooklet !== false && job.downloadBooklet !== 0;
        if (wantBooklet) {
            try {
                const bookletPath = await downloadBooklet(albumInfo, jobDir);
                if (bookletPath) bookletFiles.push(bookletPath);
            } catch {}
        }

        // Upload
        const queueLen = getUploadQueueLength();
        if (queueLen > 0) {
            await updateJob(downloadId, { status: 'processing', progress: 90, description: `Upload queued (${queueLen} ahead)...` });
        } else {
            await updateJob(downloadId, { status: 'processing', progress: 90, description: 'Uploading...' });
        }

        let finalFileName: string;
        let contentType: string;
        let publicUrl: string;
        let fileSize: number = 0;

        const allFiles = [...downloadedFiles, ...sidecarFiles, ...coverFiles, ...bookletFiles];

        const reportUploadProgress = (uploaded: number, total: number) => {
            const uploadPct = Math.min(Math.round((uploaded / total) * 9), 9);
            const description = uploaded >= total
                ? 'Finalizing...'
                : `Uploading... ${Math.round(uploaded / 1024 / 1024)}/${Math.round(total / 1024 / 1024)} MB`;
            updateJob(downloadId, { progress: 90 + uploadPct, description }).catch(() => {});
        };

        if (downloadedFiles.length === 1 && sidecarFiles.length === 0 && coverFiles.length === 0 && bookletFiles.length === 0) {
            const filePath = downloadedFiles[0];
            const ext = path.extname(filePath);
            const track0 = tracksToDownload[0];
            finalFileName = applyNamingPattern(job.trackName || '{track} - {name}', track0, albumInfo, job) + ext;
            contentType = getContentType(job.format);
            const safeFileName = finalFileName.replace(/\s+/g, '_');
            fileSize = fs.statSync(filePath).size;
            publicUrl = await uploadToR2(filePath, `downloads/${downloadId}/${safeFileName}`, contentType, reportUploadProgress);
        } else {
            const zipPattern = job.zipName || '{artists} - {album}';
            finalFileName = applyZipNamingPattern(zipPattern, albumInfo, job) + '.zip';
            contentType = 'application/zip';
            const safeFileName = finalFileName.replace(/\s+/g, '_');
            const r2Key = `downloads/${downloadId}/${safeFileName}`;
            const zipPath = path.join(jobDir, safeFileName);
            const archive = archiver('zip', { zlib: { level: 0 } });
            const zipStream = fs.createWriteStream(zipPath);
            const zipClosed = new Promise<void>((resolve, reject) => {
                zipStream.on('close', resolve);
                zipStream.on('error', reject);
                archive.on('warning', error => {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                        console.warn(`[pkg] Skipped missing file: ${error.message}`);
                    } else {
                        reject(error);
                    }
                });
                archive.on('error', reject);
            });
            archive.pipe(zipStream);
            const usedNames = new Set<string>();
            for (const file of allFiles) {
                let name = path.basename(file);
                if (usedNames.has(name)) {
                    const ext = path.extname(name);
                    const base = name.slice(0, -ext.length);
                    let i = 2;
                    while (usedNames.has(`${base} (${i})${ext}`)) i++;
                    name = `${base} (${i})${ext}`;
                }
                usedNames.add(name);
                archive.file(file, { name });
            }
            const detach = onJobAbort(() => { archive.abort(); zipStream.destroy(new Error('cancelled')); });
            try { await Promise.all([archive.finalize(), zipClosed]); }
            finally { detach(); }
            jobSignal()?.throwIfAborted();
            fileSize = fs.statSync(zipPath).size;
            publicUrl = await uploadToR2(zipPath, r2Key, contentType, reportUploadProgress);
        }

        if (fileSize < 1000) throw new Error(`Output file suspiciously small (${fileSize} bytes)`);

        const deleteAfter = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        await updateJob(downloadId, {
            status: 'completed',
            progress: 100,
            description: 'Download ready!',
            fileName: finalFileName,
            fileSize,
            downloadUrl: publicUrl,
            guestDownloadIssuedAt: new Date().toISOString(),
            guestDeleteAfter: deleteAfter,
        });
        console.log(`[svc] Done ${downloadId}: ${finalFileName} (${formatBytes(fileSize)})`);

        transientRetries.delete(downloadId);
        cleanup(jobDir);
    } catch (error: any) {
        if (jobSignal()?.aborted) { cleanup(path.join(WORK_DIR, downloadId)); return; }
        console.error(`[svc] Failed ${downloadId}:`, error.message);

        // Transient interruption (download/transcode killed mid-run): re-queue the whole job
        // so the user gets a COMPLETE album, instead of marking it failed or shipping a partial
        // ZIP. Bounded by MAX_TRANSIENT_RETRIES to avoid an infinite loop on a truly-stuck job.
        const isInterrupted = error?.isTransient || /interrupted — re-queueing/.test(error?.message || '');
        if (isInterrupted) {
            const attempts = (transientRetries.get(downloadId) || 0) + 1;
            if (attempts <= MAX_TRANSIENT_RETRIES) {
                transientRetries.set(downloadId, attempts);
                console.log(`[svc] Re-queueing ${downloadId} (transient, attempt ${attempts}/${MAX_TRANSIENT_RETRIES})`);
                cleanup(path.join(WORK_DIR, downloadId));
                try {
                    await updateJob(downloadId, { status: 'processing', progress: 0, description: 'Retrying...' });
                    await releaseJobs([downloadId]); // back to pending → re-claimed
                } catch {}
                return;
            }
            console.error(`[svc] ${downloadId} exhausted transient retries — failing.`);
            transientRetries.delete(downloadId);
        }

        // Build a user-friendly description from the error
        let userDescription = 'Download failed';
        const msg = error.message || '';
        if (msg.includes('not available') || msg.includes('not found')) {
            userDescription = 'Content not available';
        } else if (msg.includes('unavailable for processing') || msg.includes('unavailable')) {
            userDescription = 'Tracks unavailable';
        } else if (msg.includes('Authentication error')) {
            userDescription = 'Authentication error';
        } else if (msg.includes('Rate limited — retry later')) {
            userDescription = 'Rate limited — please retry later';
        } else if (msg.includes('timed out')) {
            userDescription = 'Download timed out';
        } else if (msg.includes('cancelled')) {
            userDescription = 'Download cancelled';
        } else if (msg.includes('None of the')) {
            userDescription = 'No tracks available for download';
        }

        try {
            await updateJob(downloadId, {
                status: 'failed',
                description: userDescription,
                error: error.message || 'Unknown error',
            });
        } catch {}
        cleanup(path.join(WORK_DIR, downloadId));
    }
}

// ======================== Cover art ========================

async function downloadCoverArt(albumInfo: any, jobDir: string): Promise<string | null> {
    const coverUrl = albumInfo.image?.large || albumInfo.image?.extralarge
        || albumInfo.image?.mega || albumInfo.image?.small || albumInfo.image?.thumbnail || null;

    if (!coverUrl) {
        if (albumInfo.image?.small) {
            const hiRes = albumInfo.image.small.replace(/_\d+\.jpg/, '_max.jpg');
            try {
                const res = await axios.get(hiRes, { responseType: 'arraybuffer', timeout: 20000 });
                const coverPath = path.join(jobDir, 'cover.jpg');
                fs.writeFileSync(coverPath, Buffer.from(res.data));
                console.log(`[asset] Downloaded (hi-res fallback): ${res.data.byteLength} bytes`);
                return coverPath;
            } catch (e: any) {
                console.warn(`[asset] Hi-res fallback failed: ${e.message}`);
            }
        }
        console.warn(`[asset] No cover URL available for album`);
        return null;
    }

    const urls: string[] = [];
    let maxUrl = coverUrl;
    if (maxUrl.includes('_600.jpg')) maxUrl = maxUrl.replace('_600.jpg', '_max.jpg');
    else if (maxUrl.includes('_230.jpg')) maxUrl = maxUrl.replace('_230.jpg', '_max.jpg');
    else if (maxUrl.includes('_50.jpg')) maxUrl = maxUrl.replace('_50.jpg', '_max.jpg');
    if (maxUrl !== coverUrl) urls.push(maxUrl);
    urls.push(coverUrl);

    for (let attempt = 0; attempt < 3; attempt++) {
        for (const url of urls) {
            try {
                const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
                const buf = Buffer.from(res.data);
                if (buf.byteLength < 100) continue;
                const isJPEG = buf[0] === 0xFF && buf[1] === 0xD8;
                const isPNG = buf[0] === 0x89 && buf[1] === 0x50;
                if (!isJPEG && !isPNG) {
                    console.warn(`[asset] Not a valid image (magic: ${buf[0].toString(16)}${buf[1].toString(16)}), skipping`);
                    continue;
                }
                const coverPath = path.join(jobDir, 'cover.jpg');
                fs.writeFileSync(coverPath, buf);
                console.log(`[asset] Downloaded: ${buf.byteLength} bytes (attempt ${attempt + 1})`);
                return coverPath;
            } catch { }
        }
        if (attempt < 2) await new Promise(r => setTimeout(r, 1000));
    }

    console.warn(`[asset] Failed after 3 attempts (url: ${coverUrl})`);
    return null;
}

// ======================== Booklet ========================

async function downloadBooklet(albumInfo: any, jobDir: string): Promise<string | null> {
    const goodies = albumInfo.goodies;
    if (!Array.isArray(goodies) || goodies.length === 0) return null;
    const booklet = goodies.find((g: any) => g.file_format_id === 21) || goodies[0];
    const url = booklet?.url || booklet?.original_url;
    if (!url) return null;

    try {
        const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
        const contentType = String(response.headers['content-type'] || '');
        let ext = 'pdf';
        if (contentType.includes('jpeg') || contentType.includes('jpg')) ext = 'jpg';
        else if (contentType.includes('png')) ext = 'png';
        const bookletPath = path.join(jobDir, `booklet.${ext}`);
        fs.writeFileSync(bookletPath, Buffer.from(response.data));
        return bookletPath;
    } catch {
        return null;
    }
}

// ======================== Metadata ========================

interface MetadataTags {
    title: string; artist: string; album: string; album_artist: string;
    date: string; year: string; track: string; disc: string;
    genre: string; copyright: string; publisher: string; isrc: string;
    barcode: string; composer: string;
    syncedLyrics: string | null; plainLyrics: string | null;
}

function buildMetadataTags(track: any, albumInfo: any, job: any, totalTracks: number, lyrics: LyricsResult | null): MetadataTags {
    const artist = track.performer?.name || job.artistName || 'Unknown';
    const title = track.version ? `${track.title} (${track.version})` : (track.title || 'Unknown');
    const album = albumInfo.title || job.albumTitle || 'Unknown Album';
    const albumArtist = albumInfo.artist?.name || artist;
    const releaseDate = albumInfo.release_date_original || albumInfo.released_at?.split('T')[0] || '';
    const year = releaseDate ? new Date(releaseDate).getFullYear().toString() : '';
    const trackNumber = track.track_number || 1;
    const discNumber = track.media_number || 1;
    const totalDiscs = albumInfo.media_count || 1;

    return {
        title, artist, album, album_artist: albumArtist,
        date: releaseDate, year,
        track: `${trackNumber}/${totalTracks}`,
        disc: `${discNumber}/${totalDiscs}`,
        genre: albumInfo.genre?.name || '',
        copyright: albumInfo.copyright || '',
        publisher: albumInfo.label?.name || '',
        isrc: track.isrc || '',
        barcode: albumInfo.upc || '',
        composer: track.composer?.name || '',
        syncedLyrics: lyrics?.synced || null,
        plainLyrics: lyrics?.plain || null,
    };
}

// ======================== FFmpeg ========================

async function processWithMetadata(
    inputPath: string, outputPath: string, format: string, bitrate: number,
    metadata: MetadataTags, coverPath: string | null, needsConv: boolean,
): Promise<void> {
    const fmt = format?.toUpperCase() || 'FLAC';
    const isFLAC = fmt === 'FLAC' || (!needsConv && outputPath.endsWith('.flac'));
    const isMP3 = fmt === 'MP3' || outputPath.toLowerCase().endsWith('.mp3');
    const isOGG = fmt === 'OGG' || fmt === 'OPUS';
    const isWAV = fmt === 'WAV';

    await new Promise<void>((resolve, reject) => {
        const args: string[] = ['-i', inputPath];

        // OGG/OPUS containers don't support attached_pic — embed cover separately after
        const embedCoverViaFFmpeg = coverPath && fs.existsSync(coverPath) && !isFLAC && !isWAV && !isOGG;
        if (embedCoverViaFFmpeg) args.push('-i', coverPath!);

        args.push('-y', '-map_metadata', '-1', '-map', '0:a');

        if (embedCoverViaFFmpeg) {
            args.push('-map', '1:v', '-c:v', 'copy', '-disposition:v:0', 'attached_pic');
        }

        if (needsConv) {
            switch (fmt) {
                case 'MP3': args.push('-codec:a', 'libmp3lame', '-b:a', `${bitrate}k`); break;
                case 'WAV': args.push('-codec:a', 'pcm_s16le'); break;
                // Hardware players (iPod, car head units) only decode AAC up to 48 kHz and
                // turn hi-res above it into loud glitching, so cap the rate here. 44.1 kHz
                // is listed first so CD-rate material passes through untouched.
                case 'AAC': args.push('-codec:a', 'aac', '-b:a', `${bitrate}k`, '-af', 'aformat=sample_rates=44100|48000'); break;
                case 'OGG': args.push('-codec:a', 'libvorbis', '-b:a', `${bitrate}k`); break;
                case 'OPUS': args.push('-codec:a', 'libopus', '-b:a', `${bitrate}k`); break;
                case 'ALAC': args.push('-codec:a', 'alac'); break;
                default: args.push('-codec:a', 'flac');
            }
        } else {
            args.push('-codec:a', 'copy');
        }

        if (isMP3) {
            args.push('-id3v2_version', '3');
        }

        args.push('-metadata', `TITLE=${metadata.title}`);
        args.push('-metadata', `ARTIST=${metadata.artist}`);
        args.push('-metadata', `ALBUM=${metadata.album}`);
        args.push('-metadata', `ALBUMARTIST=${metadata.album_artist}`);
        args.push('-metadata', `TRACKNUMBER=${metadata.track}`);
        args.push('-metadata', `track=${metadata.track}`);
        args.push('-metadata', `DISCNUMBER=${metadata.disc}`);
        args.push('-metadata', `disc=${metadata.disc}`);
        if (metadata.date) args.push('-metadata', `DATE=${metadata.date}`);
        if (metadata.year) args.push('-metadata', `YEAR=${metadata.year}`);
        if (metadata.genre) args.push('-metadata', `GENRE=${metadata.genre}`);
        if (metadata.copyright) args.push('-metadata', `COPYRIGHT=${metadata.copyright}`);
        if (metadata.publisher) {
            args.push('-metadata', `PUBLISHER=${metadata.publisher}`);
            args.push('-metadata', `LABEL=${metadata.publisher}`);
            args.push('-metadata', `ORGANIZATION=${metadata.publisher}`);
        }
        if (metadata.isrc) args.push('-metadata', `ISRC=${metadata.isrc}`);
        if (metadata.barcode) {
            args.push('-metadata', `BARCODE=${metadata.barcode}`);
            args.push('-metadata', `UPC=${metadata.barcode}`);
        }
        if (metadata.composer) args.push('-metadata', `COMPOSER=${metadata.composer}`);
        if (metadata.syncedLyrics) args.push('-metadata', `LYRICS=${metadata.syncedLyrics}`);
        if (metadata.plainLyrics) {
            args.push('-metadata', `UNSYNCEDLYRICS=${metadata.plainLyrics}`);
        } else if (metadata.syncedLyrics) {
            args.push('-metadata', `UNSYNCEDLYRICS=${metadata.syncedLyrics.replace(/\[\d{2}:\d{2}\.\d{2,3}\]\s*/g, '')}`);
        }

        args.push(outputPath);

        const ffmpeg = spawn('ffmpeg', args, { stdio: 'pipe', signal: jobSignal(), killSignal: 'SIGKILL' });
        let stderr = '';
        ffmpeg.stderr?.on('data', (data) => { stderr += data.toString(); });
        ffmpeg.on('close', (code) => {
            if (code === 0) resolve();
            else {
                console.error(`[proc] stderr: ${stderr.slice(-500)}`);
                // Non-zero ffmpeg exit (esp. 255 = killed mid-run on a restart/reboot) is
                // transient — the track should be retried via a job re-queue, not dropped.
                const err: any = new Error(`ffmpeg exit ${code}`);
                err.isTransient = true;
                reject(err);
            }
        });
        ffmpeg.on('error', reject);
    });

    if (isFLAC && coverPath && fs.existsSync(coverPath) && fs.existsSync(outputPath)) {
        try { await embedFLACCover(outputPath, coverPath); }
        catch (e: any) { console.warn(`[asset] metaflac embed failed: ${e.message}`); }
    }

    if (isOGG && coverPath && fs.existsSync(coverPath) && fs.existsSync(outputPath)) {
        try { await embedOggCover(outputPath, coverPath); }
        catch (e: any) { console.warn(`[asset] OGG/OPUS cover embed failed: ${e.message}`); }
    }
}

function embedFLACCover(flacPath: string, coverPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const metaflac = spawn('metaflac', ['--import-picture-from', coverPath, flacPath], { stdio: 'pipe', signal: jobSignal(), killSignal: 'SIGKILL' });
        let stderr = '';
        metaflac.stderr?.on('data', (d) => { stderr += d.toString(); });
        metaflac.on('close', (code) => { if (code === 0) resolve(); else reject(new Error(`metaflac exit ${code}: ${stderr}`)); });
        metaflac.on('error', reject);
    });
}

async function embedOggCover(oggPath: string, coverPath: string): Promise<void> {
    const imageData = fs.readFileSync(coverPath);
    const mimeType = 'image/jpeg';

    const mimeBytes = Buffer.from(mimeType, 'ascii');
    const blockSize = 4 + 4 + mimeBytes.length + 4 + 0 + 4 + 4 + 4 + 4 + 4 + imageData.length;
    const block = Buffer.alloc(blockSize);
    let offset = 0;

    block.writeUInt32BE(3, offset); offset += 4;
    block.writeUInt32BE(mimeBytes.length, offset); offset += 4;
    mimeBytes.copy(block, offset); offset += mimeBytes.length;
    block.writeUInt32BE(0, offset); offset += 4;
    block.writeUInt32BE(0, offset); offset += 4;
    block.writeUInt32BE(0, offset); offset += 4;
    block.writeUInt32BE(0, offset); offset += 4;
    block.writeUInt32BE(0, offset); offset += 4;
    block.writeUInt32BE(imageData.length, offset); offset += 4;
    imageData.copy(block, offset);

    const base64Block = block.toString('base64');

    const tmpPath = oggPath + '.cover.ogg';
    await new Promise<void>((resolve, reject) => {
        const args = [
            '-i', oggPath, '-y', '-f', 'ogg', '-codec', 'copy',
            '-metadata', `METADATA_BLOCK_PICTURE=${base64Block}`,
            tmpPath
        ];
        const ffmpeg = spawn('ffmpeg', args, { stdio: 'pipe', signal: jobSignal(), killSignal: 'SIGKILL' });
        let stderr = '';
        ffmpeg.stderr?.on('data', (d) => { stderr += d.toString(); });
        ffmpeg.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg ogg cover exit ${code}: ${stderr.slice(-200)}`));
        });
        ffmpeg.on('error', reject);
    });

    fs.renameSync(tmpPath, oggPath);
    console.log(`[asset] OGG/OPUS cover embedded via METADATA_BLOCK_PICTURE`);
}

// ======================== Helpers ========================

function sanitizeFilename(name: string): string {
    const normalized = name
        .replace(/</g, '＜')
        .replace(/>/g, '＞')
        .replace(/:/g, '：')
        .replace(/"/g, '＂')
        .replace(/\//g, '∕')
        .replace(/\\/g, '⧵')
        .replace(/\|/g, '｜')
        .replace(/\?/g, '？')
        .replace(/\*/g, '＊')
        .replace(/\.+$/, '')
        .replace(/\s+/g, ' ')
        .trim();

    let result = '';
    let bytes = 0;
    for (const character of normalized) {
        const characterBytes = Buffer.byteLength(character, 'utf8');
        if (bytes + characterBytes > 180) break;
        result += character;
        bytes += characterBytes;
    }
    return result || 'Unknown';
}

function applyNamingPattern(pattern: string, track: any, albumInfo: any, job: any, multiDisc?: boolean): string {
    const artist = (track.performer?.name || job.artistName || 'Unknown').trim();
    const title = (track.version ? `${track.title} (${track.version})` : (track.title || 'Unknown')).trim();
    const album = albumInfo.title || job.albumTitle || 'Unknown Album';
    const year = albumInfo.release_date_original ? new Date(albumInfo.release_date_original).getFullYear().toString() : '';
    const trackNum = String(track.track_number || 1).padStart(2, '0');
    const discNum = String(track.media_number || 1).padStart(2, '0');

    let resolved = pattern
        .replace(/\{artists?\}/gi, artist)
        .replace(/\{name\}/gi, title)
        .replace(/\{album\}/gi, album)
        .replace(/\{year\}/gi, year)
        .replace(/\{track\}/gi, trackNum)
        .replace(/\{disc\}/gi, discNum)
        .replace(/\{genre\}/gi, albumInfo.genre?.name || '')
        .replace(/\{version\}/gi, track.version || '');

    if (multiDisc && !pattern.includes('{disc}')) {
        resolved = `${discNum}-${resolved}`;
    }

    return sanitizeFilename(resolved);
}

function applyZipNamingPattern(pattern: string, albumInfo: any, job: any): string {
    const artist = albumInfo.artist?.name || job.artistName || 'Unknown';
    const name = albumInfo.title || job.albumTitle || 'Unknown Album';
    const year = albumInfo.release_date_original ? new Date(albumInfo.release_date_original).getFullYear().toString() : '';

    return sanitizeFilename(pattern
        .replace(/\{artists?\}/gi, artist)
        .replace(/\{name\}/gi, name)
        .replace(/\{album\}/gi, name)
        .replace(/\{year\}/gi, year)
        .replace(/\{genre\}/gi, albumInfo.genre?.name || ''));
}

function getExtensionFromFormat(format: string, mimeType: string): string {
    switch (format?.toUpperCase()) {
        case 'MP3': return 'mp3'; case 'WAV': return 'wav';
        case 'ALAC': case 'AAC': return 'm4a';
        case 'OGG': return 'ogg'; case 'OPUS': return 'opus';
        default: return 'flac';
    }
}

function getContentType(format: string): string {
    switch (format?.toUpperCase()) {
        case 'MP3': return 'audio/mpeg'; case 'WAV': return 'audio/wav';
        case 'AAC': return 'audio/mp4'; case 'OGG': return 'audio/ogg';
        case 'OPUS': return 'audio/opus'; default: return 'audio/flac';
    }
}

function needsConversion(targetFormat: string, sourceMimeType: string): boolean {
    const fmt = targetFormat?.toUpperCase() || 'FLAC';
    const mime = sourceMimeType?.toLowerCase() || '';
    if (fmt === 'FLAC' && (mime.includes('flac') || mime.includes('x-flac'))) return false;
    if (fmt === 'MP3' && mime.includes('mpeg')) return false;
    if (fmt === 'WAV' && (mime.includes('wav') || mime.includes('wave'))) return false;
    if (fmt === 'AAC' && (mime.includes('aac') || mime.includes('mp4'))) return false;
    if (fmt === 'ALAC' && mime.includes('alac')) return false;
    if (fmt === 'OPUS' && mime.includes('opus')) return false;
    if (fmt === 'OGG' && mime.includes('ogg')) return false;
    return true;
}

function cleanup(dir: string): void {
    try {
        if (fs.existsSync(dir)) {
            const files = fs.readdirSync(dir);
            let size = 0;
            for (const f of files) {
                try { size += fs.statSync(path.join(dir, f)).size; } catch {}
            }
            fs.rmSync(dir, { recursive: true, force: true });
            console.log(`[gc] Deleted ${dir} (${files.length} files, ${(size / 1024 / 1024).toFixed(1)} MB)`);
        }
    } catch (err: any) {
        console.error(`[gc] FAILED to delete ${dir}:`, err.message);
    }
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
