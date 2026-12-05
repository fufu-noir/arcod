import { fetchLocalCover } from './local-cover';
import { prepareDiscography } from './discography-queue';
import { stopLocalFFmpeg, waitForLocalWork } from './ffmpeg-functions';
import { DiscographyContentFilter } from './discography-filter';
import axios, { AxiosError } from 'axios';
import saveAs from 'file-saver';
import { applyMetadata, codecMap, FFmpegType, fixMD5Hash, loadFFmpeg } from './ffmpeg-functions';
import { cleanFileName, formatBytes, formatCustomTitle } from './utils';
import { createJob, downloadJobKey, downloadQueueDetails } from './status-bar/jobs';
import { Disc3Icon, DiscAlbumIcon } from 'lucide-react';
import { FetchedQobuzAlbum, formatTitle, getFullAlbumInfo, QobuzAlbum, QobuzArtistResults, QobuzTrack } from './qobuz-dl';
import { fetchLyrics } from './lyrics-fetcher';
import { SettingsProps } from './settings-provider';
import { StatusBarProps } from '@/components/status-bar/status-bar';
import { ToastAction } from '@/components/ui/toast';
import { addFileToZip, createLocalZipOutput, LocalZipOutput } from './local-zip';
import { extractAlbumInfoForV2, extractTrackInfoForV2 } from './download-service-v2';
import { createLocalDownloadId, createLocalDownloadTracker } from './local-download-tracker';
import { getFreshAuthToken } from './auth-token';
import { errorCode } from './error-codes';

async function getAuthToken(forceRefresh = false): Promise<string | undefined> {
    try {
        return await getFreshAuthToken(forceRefresh);
    } catch (error) {
        if (forceRefresh) throw error;
        return undefined;
    }
}

async function getLocalStreamUrl(trackId: string | number, quality: string, country?: string, signal?: AbortSignal, forceRefresh = false): Promise<string> {
    const token = await getAuthToken(forceRefresh);
    if (!token) throw new Error('Local mode requires an ARCOD account.');

    const response = await axios.get(`/api/player/stream/${trackId}`, {
        params: { quality, country },
        headers: {
            Authorization: token,
            ...(country ? { 'Token-Country': country } : {}),
        },
        signal,
    });

    return response.data.url;
}

/**
 * Resolve a Tidal track stream URL for local-mode download.
 * For BTS manifests, returns a single direct URL.
 * For DASH manifests, downloads all segments server-side and returns the concatenated URL.
 */
interface TidalStreamResponse {
    url: string;
    urls: string[];
    mimeType: string;
    codec: string;
    bitDepth: number;
    sampleRate: number;
    audioQuality: string;
    manifestType: 'BTS' | 'DASH';
}

async function getTidalLocalStreamInfo(trackId: string | number, quality: string, country?: string, signal?: AbortSignal, forceRefresh = false): Promise<TidalStreamResponse> {
    const token = await getAuthToken(forceRefresh);
    if (!token) throw new Error('Local mode requires an ARCOD account.');

    const response = await axios.get(`/api/tidal/stream`, {
        params: { trackId, quality, country },
        headers: {
            Authorization: token,
            ...(country ? { 'Token-Country': country } : {}),
        },
        signal,
    });

    return response.data;
}

/**
 * Download a Tidal track to an ArrayBuffer via our backend proxy (avoids CORS).
 */
async function downloadTidalTrackLocal(
    trackId: string | number,
    quality: string,
    country: string | undefined,
    signal: AbortSignal,
    onProgress?: (loaded: number, total: number) => void,
    forceRefresh = false
): Promise<ArrayBuffer> {
    const token = await getAuthToken(forceRefresh);
    if (!token) throw new Error('Local mode requires an ARCOD account.');

    const response = await axios.get('/api/tidal/download', {
        params: { trackId, quality, country },
        headers: {
            Authorization: token,
            ...(country ? { 'Token-Country': country } : {}),
        },
        responseType: 'arraybuffer',
        timeout: 180_000,
        signal,
        onDownloadProgress: (ev) => {
            if (onProgress) onProgress(ev.loaded, ev.total || 0);
        },
    });

    return response.data;
}

/** Check if a result item comes from Tidal */
function isTidalItem(item: any): boolean {
    return item?._source === 'tidal' || item?.album?._source === 'tidal';
}

function toBlob(value: Blob | ArrayBuffer | Uint8Array, type?: string): Blob {
    if (value instanceof Blob) return value;
    return new Blob([value as BlobPart], type ? { type } : undefined);
}

function isCancelledRequest(error: unknown, signal: AbortSignal): boolean {
    return signal.aborted
        || (error instanceof AxiosError && error.code === 'ERR_CANCELED')
        || (error instanceof DOMException && error.name === 'AbortError');
}

async function waitBeforeLocalRetry(attempt: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timeout);
            reject(new DOMException('Download cancelled', 'AbortError'));
        };
        const timeout = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, attempt * 250);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

/** The bytes Qobuz serves already match the requested output, so no re-encode is needed. */
function canUseOriginalFile(settings: SettingsProps): boolean {
    return (
        (settings.outputQuality !== '5' && settings.outputCodec === 'FLAC') ||
        (settings.outputQuality === '5' && settings.outputCodec === 'MP3' && settings.bitrate === 320)
    );
}

/**
 * True only when the download can be written out completely untouched — the format already
 * matches AND the user turned tagging off. Matching format alone is not enough: skipping
 * FFmpeg entirely also skips metadata, which is why local downloads used to arrive with no
 * tags and no cover. With tagging on we still run FFmpeg, but applyMetadata's own
 * skip-re-encode branch means the audio stream is copied, not re-compressed.
 */
function canSkipProcessing(settings: SettingsProps): boolean {
    return canUseOriginalFile(settings) && !settings.applyMetadata;
}

function getAudioMimeType(codec: SettingsProps['outputCodec']): string {
    switch (codec) {
        case 'FLAC':
            return 'audio/flac';
        case 'WAV':
            return 'audio/wav';
        case 'MP3':
            return 'audio/mpeg';
        case 'AAC':
        case 'ALAC':
            return 'audio/mp4';
        case 'OPUS':
            return 'audio/ogg';
        default:
            return 'application/octet-stream';
    }
}

function trackTemplateIncludesTrackNumber(template: string): boolean {
    return /\{\s*track\s*\}/i.test(template);
}

function getTrackFileStem(track: QobuzTrack, settings: SettingsProps, position: number, totalTracks: number): string {
    const template = settings.trackName || '{track} - {name}';
    const formattedTitle = formatCustomTitle(template, track);
    const trackNumber = String(track.track_number || position + 1).padStart(Math.max(String(totalTracks).length, 2), '0');
    const title = trackTemplateIncludesTrackNumber(template) ? formattedTitle : `${trackNumber} ${formattedTitle}`;
    return cleanFileName(title);
}

function createTrackerForLocalDownload(
    item: QobuzAlbum | QobuzTrack,
    settings: SettingsProps,
    albumData?: FetchedQobuzAlbum | null,
    country?: string
) {
    const isTrack = !!(item as QobuzTrack).album;
    const base = isTrack
        ? extractTrackInfoForV2(item, (item as QobuzTrack).album || albumData)
        : extractAlbumInfoForV2(item);
    let coverUrl = '';
    try {
        const cover = new URL(base.coverUrl || '');
        if (cover.protocol === 'https:' || cover.protocol === 'http:') {
            cover.search = '';
            cover.hash = '';
            cover.username = '';
            cover.password = '';
            coverUrl = cover.toString();
        }
    } catch { /* a cover is optional */ }
    return createLocalDownloadTracker({
        getToken: getAuthToken,
        onAbort: stopLocalFFmpeg,
        metadata: {
            albumId: base.albumId || '',
            trackId: base.trackId,
            albumTitle: base.albumTitle || 'Unknown Album',
            artistName: base.artistName || 'Unknown Artist',
            artistId: base.artistId || '',
            coverUrl,
            releaseDate: base.releaseDate == null ? undefined : String(base.releaseDate),
            tracksCount: isTrack ? 1 : Math.max(1, base.tracksCount || 1),
            quality: parseInt(settings.outputQuality || '27', 10),
            format: settings.outputCodec,
            bitrate: settings.bitrate,
            embedLyrics: settings.embedLyrics !== false,
            lyricsMode: settings.lyricsMode === 'sidecar' ? 'sidecar' : 'embed',
            attachCover: settings.attachCover !== false,
            zipName: settings.zipName,
            trackName: settings.trackName,
            country,
        },
    });
}

export const createDownloadJob = async (
    result: QobuzAlbum | QobuzTrack,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    ffmpegState: FFmpegType,
    settings: SettingsProps,
    toast: (toast: any) => void,
    fetchedAlbumData?: FetchedQobuzAlbum | null,
    setFetchedAlbumData?: React.Dispatch<React.SetStateAction<FetchedQobuzAlbum | null>>,
    country?: string
) => {
    if (process.env.NEXT_PUBLIC_CLOUD_DOWNLOADS_DISABLED === 'true' && !(await getFreshAuthToken())) {
        toast({ title: 'Sign in required', description: 'Please sign in to download in Local mode.' });
        return false;
    }
    settings = { ...settings };
    let md5WarningShown = false;
    const warnSkippedMD5 = () => {
        if (md5WarningShown) return;
        md5WarningShown = true;
        toast({ title: 'Download continuing', description: 'MD5 recalculation was skipped to keep this download within device limits. Audio quality and metadata are unchanged.', duration: 12000 });
    };
    const key = downloadJobKey('local', result, settings, country);
    if ((result as QobuzTrack).album) {
        const formattedTitle = formatCustomTitle(settings.trackName, result as QobuzTrack);
        return createJob(setStatusBar, formatTitle(result), Disc3Icon, async () => {
                // The queue callback owns the attempt; enqueueing alone never creates a server row.
                const tracker = createTrackerForLocalDownload(result, settings, fetchedAlbumData, country);
                const signal = tracker.signal;
                let cancelled = false;
                try {
                    setStatusBar((prev) => ({
                        ...prev,
                        progress: 0,
                        title: `Downloading ${formatTitle(result)}`,
                        description: canSkipProcessing(settings)
                            ? `Preparing download`
                            : `Loading FFmpeg`,
                        onCancel: () => {
                            cancelled = true;
                            return tracker.cancel();
                        }
                    }));
                    await tracker.start();
                    tracker.throwIfStopped();
                    const forceFastPath = canSkipProcessing(settings);
                    let ffmpeg = ffmpegState;
                    if (!forceFastPath) ffmpeg = await loadFFmpeg(ffmpegState, signal);
                    tracker.throwIfStopped();
                    // Fetch optional lyrics while audio is in flight, rather than afterwards.
                    const lyricsPromise = !forceFastPath && settings.embedLyrics && settings.applyMetadata
                        ? fetchLyrics(result as QobuzTrack, signal).catch(() => null)
                        : Promise.resolve(null);
                    setStatusBar((prev) => ({ ...prev, description: 'Fetching track...' }));
                    let inputFile: ArrayBuffer;
                    const tidalMode = isTidalItem(result);

                    if (tidalMode) {
                        // ─── Tidal local download path (proxied through backend) ───
                        for (let attempt = 0; attempt < 2; attempt++) {
                            try {
                                inputFile = await downloadTidalTrackLocal(
                                    (result as QobuzTrack).id,
                                    settings.outputQuality,
                                    country,
                                    signal,
                                    (loaded, total) => {
                                        if (!signal.aborted && total) tracker.progress(Math.floor((loaded / total) * 95));
                                        setStatusBar((statusbar) => {
                                            if (statusbar.processing && !cancelled)
                                                return {
                                                    ...statusbar,
                                                    progress: total ? Math.floor((loaded / total) * 100) : statusbar.progress,
                                                    description: total
                                                        ? `${formatBytes(loaded)} / ${formatBytes(total)}`
                                                        : formatBytes(loaded)
                                                };
                                            else return statusbar;
                                        });
                                    },
                                    attempt === 1
                                );
                                break;
                            } catch (error) {
                                if (isCancelledRequest(error, signal)) throw error;
                                const status = error instanceof AxiosError ? error.response?.status : undefined;
                                if (status !== 401 || attempt === 1) throw error;
                                setStatusBar((prev) => ({ ...prev, description: 'Refreshing session...' }));
                            }
                        }
                        inputFile = inputFile!;
                    } else {
                        // ─── Qobuz local download path ───
                        let response;
                        for (let attempt = 0; attempt < 2; attempt++) {
                            try {
                                const trackURL = await getLocalStreamUrl(
                                    (result as QobuzTrack).id,
                                    settings.outputQuality,
                                    country,
                                    signal,
                                    attempt === 1
                                );
                                response = await axios.get(trackURL, {
                                    responseType: 'arraybuffer',
                                    onDownloadProgress: (progressEvent) => {
                                        const total = progressEvent.total || 0;
                                        if (!signal.aborted && total) tracker.progress(Math.floor((progressEvent.loaded / total) * 95));
                                        setStatusBar((statusbar) => {
                                            if (statusbar.processing && !cancelled)
                                                return {
                                                    ...statusbar,
                                                    progress: total ? Math.floor((progressEvent.loaded / total) * 100) : statusbar.progress,
                                                    description: total
                                                        ? `${formatBytes(progressEvent.loaded)} / ${formatBytes(total)}`
                                                        : formatBytes(progressEvent.loaded)
                                                };
                                            else return statusbar;
                                        });
                                    },
                                    signal
                                });
                                break;
                            } catch (error) {
                                if (isCancelledRequest(error, signal)) throw error;
                                const status = error instanceof AxiosError ? error.response?.status : undefined;
                                if (status !== 401 || attempt === 1) throw error;
                                setStatusBar((prev) => ({ ...prev, description: 'Refreshing session...' }));
                            }
                        }
                        if (!response) throw new Error('Could not download track');
                        inputFile = response.data;
                    }

                    tracker.throwIfStopped();
                    tracker.progress(96);
                    setStatusBar((prev) => ({
                        ...prev,
                        description: forceFastPath ? `Preparing file...` : `Processing file...`,
                        progress: 96
                    }));
                    const lyrics = await waitForLocalWork(lyricsPromise, signal);
                    tracker.throwIfStopped();
                    let outputFile: Blob | ArrayBuffer | Uint8Array = inputFile;
                    if (!forceFastPath) {
                        const cover = settings.applyMetadata && settings.outputCodec !== 'WAV'
                            ? await fetchLocalCover(result as QobuzTrack, settings.albumArtSize, settings.albumArtQuality, signal) : false;
                        if (settings.applyMetadata && settings.outputCodec !== 'WAV' && !cover) toast({ title: 'Cover unavailable', description: 'The track will be saved, but its cover could not be fetched.' });
                        outputFile = await applyMetadata(inputFile, result as QobuzTrack, ffmpeg, settings, setStatusBar, cover, undefined, lyrics, undefined, signal);
                        tracker.throwIfStopped();
                        if (settings.outputCodec === 'FLAC' && settings.fixMD5) {
                            outputFile = await fixMD5Hash(outputFile, setStatusBar, signal, settings.outputQuality !== '5' ? inputFile : undefined, warnSkippedMD5);
                        }
                    }
                    const title = formattedTitle + '.' + codecMap[settings.outputCodec].extension;
                    const fileBlob = toBlob(outputFile, getAudioMimeType(settings.outputCodec));
                    tracker.throwIfStopped();
                    tracker.progress(99);
                    setStatusBar((prev) => ({ ...prev, description: `Saving file...`, progress: 99 }));
                    tracker.throwIfStopped();
                    saveAs(fileBlob, title);
                    await tracker.complete({ fileName: title, fileSize: fileBlob.size });
                } catch (e) {
                    const wasCancelled = isCancelledRequest(e, signal);
                    try { await (wasCancelled ? tracker.cancel() : tracker.fail()); } catch { /* best effort */ }
                    if (!wasCancelled) {
                        toast({
                            title: 'Error',
                            description: errorCode(e),
                            action: (
                                <ToastAction altText='Copy Stack' onClick={() => navigator.clipboard.writeText((e as Error).stack!)}>
                                    Copy Stack
                                </ToastAction>
                            )
                        });
                    }
                    throw wasCancelled ? new DOMException("Download cancelled", "AbortError") : e;
                } finally {
                    tracker.dispose();
                }
        }, key, downloadQueueDetails(result));
    } else {
        const formattedZipTitle = formatCustomTitle(settings.zipName, result as QobuzAlbum);

        // ─── Tidal album: server-side download + ZIP (avoids browser memory limits) ───
        if (isTidalItem(result)) {
            return createJob(setStatusBar, formatTitle(result), DiscAlbumIcon, async () => {
                const tracker = createTrackerForLocalDownload(result, settings, fetchedAlbumData, country);
                const signal = tracker.signal;
                try {
                    setStatusBar((prev) => ({
                        ...prev,
                        progress: 0,
                        title: `Downloading ${formatTitle(result)}`,
                        description: `Preparing album download...`,
                        onCancel: () => tracker.cancel(),
                    }));
                    await tracker.start();
                    tracker.throwIfStopped();

                    const token = await getAuthToken();
                    if (!token) throw new Error('Sign in required for Tidal downloads.');

                    setStatusBar((prev) => ({ ...prev, progress: 5, description: 'Downloading & processing on server...' }));

                    const params = new URLSearchParams({
                        albumId: String((result as QobuzAlbum).id),
                        quality: settings.outputQuality,
                        ...(country ? { country } : {}),
                    });

                    const response = await axios.get(`/api/tidal/download-album?${params}`, {
                        responseType: 'blob',
                        headers: { Authorization: token },
                        timeout: 600_000,
                        signal,
                        onDownloadProgress: (ev) => {
                            const loaded = ev.loaded || 0;
                            const total = ev.total || 0;
                            const progress = total ? Math.min(95, Math.floor((loaded / total) * 95)) : Math.min(90, 5 + Math.floor(loaded / (1024 * 1024)));
                            tracker.progress(progress);
                            setStatusBar((sb) => sb.processing ? ({
                                ...sb,
                                progress,
                                description: total
                                    ? `Downloading album... ${formatBytes(loaded)} / ${formatBytes(total)}`
                                    : `Downloading album... ${formatBytes(loaded)}`,
                            }) : sb);
                        },
                    });

                    tracker.throwIfStopped();
                    tracker.progress(98);
                    setStatusBar((prev) => ({ ...prev, progress: 98, description: 'Saving file...' }));

                    const blob = response.data as Blob;
                    const fileName = formattedZipTitle + '.zip';
                    saveAs(blob, fileName);

                    await tracker.complete({ fileName, fileSize: blob.size });
                } catch (e) {
                    const wasCancelled = isCancelledRequest(e, signal);
                    try { await (wasCancelled ? tracker.cancel() : tracker.fail()); } catch { }
                    if (!wasCancelled) {
                        toast({ title: 'Error', description: errorCode(e), action: (<ToastAction altText='Copy Stack' onClick={() => navigator.clipboard.writeText((e as Error).stack!)}>Copy Stack</ToastAction>) });
                    }
                    throw wasCancelled ? new DOMException('Download cancelled', 'AbortError') : e;
                } finally {
                    tracker.dispose();
                }
            }, key, downloadQueueDetails(result));
        }

        // ─── Qobuz album: local browser-side processing ───
        return createJob(setStatusBar, formatTitle(result), DiscAlbumIcon, async () => {
                const tracker = createTrackerForLocalDownload(result, settings, fetchedAlbumData, country);
                const signal = tracker.signal;
                // Also stop prefetched audio requests when a non-cancellation processing error occurs.
                const downloads = new AbortController();
                const abortDownloads = () => downloads.abort();
                signal.addEventListener('abort', abortDownloads, { once: true });
                let cancelled = false;
                let zipOutput: LocalZipOutput | null = null;
                try {
                    setStatusBar((prev) => ({
                        ...prev,
                        progress: 0,
                        title: `Downloading ${formatTitle(result)}`,
                        description: `Loading FFmpeg...`,
                        onCancel: () => {
                            cancelled = true;
                            return tracker.cancel();
                        }
                    }));
                    await tracker.start();
                    tracker.throwIfStopped();
                    const zipForceFastPath = canSkipProcessing(settings);
                    let ffmpeg = ffmpegState;
                    if (!zipForceFastPath) ffmpeg = await loadFFmpeg(ffmpegState, signal);
                    tracker.throwIfStopped();
                    setStatusBar((prev) => ({ ...prev, description: 'Fetching album data...' }));
                    if (!fetchedAlbumData) {
                        fetchedAlbumData = await getFullAlbumInfo(
                            null,
                            setFetchedAlbumData,
                            result as QobuzAlbum,
                            country,
                            signal
                        );
                    }
                    tracker.throwIfStopped();
                    if (!fetchedAlbumData?.tracks?.items) throw new Error('Could not load album tracks');
                    const albumTracks = (fetchedAlbumData?.tracks?.items || []).map((track: QobuzTrack) => ({
                        ...track,
                        album: fetchedAlbumData
                    })) as QobuzTrack[];
                    const playableTracks = albumTracks
                        .map((track, index) => ({ track, index }))
                        .filter(({ track }) => track.streamable)
                        .sort((a, b) => {
                            const discDiff = (a.track.media_number || 1) - (b.track.media_number || 1);
                            if (discDiff !== 0) return discDiff;
                            return (a.track.track_number || a.index + 1) - (b.track.track_number || b.index + 1);
                        });
                    const totalTracks = playableTracks.length;
                    // Qobuz doesn't always send media_count, so derive it from the tracks we have.
                    const totalDiscs = Math.max(1, ...albumTracks.map((track) => track.media_number || 1));
                    if (totalTracks === 0) throw new Error('No streamable tracks found');
                    setStatusBar((prev) => ({ ...prev, description: 'Preparing album...' }));
                    const shouldEmbedAlbumArt = !zipForceFastPath && settings.applyMetadata && settings.outputCodec !== 'WAV';
                    const shouldAddCoverFile = settings.attachCover !== false;
                    let albumArt: ArrayBuffer | false = false;
                    if (shouldEmbedAlbumArt || shouldAddCoverFile) {
                        setStatusBar((statusBar) => ({ ...statusBar, progress: 2, description: `Fetching album art...` }));
                        albumArt = await fetchLocalCover(fetchedAlbumData!, settings.albumArtSize, settings.albumArtQuality, signal);
                        tracker.throwIfStopped();
                        if (!albumArt) toast({ title: 'Cover unavailable', description: 'The album will be saved, but its cover could not be fetched.' });
                    }


                    tracker.throwIfStopped();
                    tracker.progress(3);
                    zipOutput = await createLocalZipOutput();
                    tracker.throwIfStopped();
                    if (shouldAddCoverFile && albumArt !== false) {
                        await addFileToZip(zipOutput, 'cover.jpg', new Blob([albumArt]), signal);
                        await zipOutput.flush();
                    }

                    type TrackDownloadResult = { ok: true; data: ArrayBuffer } | { ok: false; error: unknown };
                    let activeDisplayPosition = -1;
                    const startTrackDownload = ({ track }: { track: QobuzTrack; index: number }, position: number): Promise<TrackDownloadResult> => {
                        const trackNumber = position + 1;
                        const shouldUpdateDisplay = () => position === activeDisplayPosition || (activeDisplayPosition === -1 && position === 0);
                        return (async () => {
                            const downloadBase = 5 + Math.floor((position / totalTracks) * 82);
                            const downloadRange = Math.max(1, Math.floor(82 / totalTracks));
                            if (shouldUpdateDisplay()) {
                                setStatusBar((statusBar) => ({
                                    ...statusBar,
                                    progress: Math.max(statusBar.progress, downloadBase),
                                    description: `Preparing track ${trackNumber}/${totalTracks}...`
                                }));
                            }
                            let responseData: ArrayBuffer | null = null;
                            let forceAuthRefresh = false;
                            const albumIsTidal = isTidalItem(fetchedAlbumData) || isTidalItem(track);

                            for (let attempt = 1; attempt <= 3; attempt++) {
                                try {
                                    tracker.throwIfStopped();

                                    if (albumIsTidal) {
                                        // ─── Tidal track download (proxied) ───
                                        responseData = await downloadTidalTrackLocal(
                                            track.id,
                                            settings.outputQuality,
                                            country,
                                            downloads.signal,
                                            (loaded, total) => {
                                                const trackFraction = total ? loaded / total : 0;
                                                const progress = Math.min(87, downloadBase + Math.floor(trackFraction * downloadRange));
                                                if (!signal.aborted && shouldUpdateDisplay()) tracker.progress(progress);
                                                setStatusBar((statusBar) => {
                                                    if (statusBar.processing && !cancelled && shouldUpdateDisplay())
                                                        return {
                                                            ...statusBar,
                                                            progress: Math.max(statusBar.progress, progress),
                                                            description: total
                                                                ? `Downloading track ${trackNumber}/${totalTracks} - ${formatBytes(loaded)} / ${formatBytes(total)}`
                                                                : `Downloading track ${trackNumber}/${totalTracks} - ${formatBytes(loaded)}`
                                                        };
                                                    else return statusBar;
                                                });
                                            },
                                            forceAuthRefresh
                                        );
                                        forceAuthRefresh = false;
                                    } else {
                                        // ─── Qobuz track download ───
                                        const url = await getLocalStreamUrl(track.id, settings.outputQuality, country, downloads.signal, forceAuthRefresh);
                                        forceAuthRefresh = false;
                                        const response = await axios.get<ArrayBuffer>(url, {
                                            responseType: 'arraybuffer',
                                            timeout: 120_000,
                                            onDownloadProgress: (progressEvent) => {
                                                const total = progressEvent.total || 0;
                                                const trackFraction = total ? progressEvent.loaded / total : 0;
                                                const progress = Math.min(87, downloadBase + Math.floor(trackFraction * downloadRange));
                                                if (!signal.aborted && shouldUpdateDisplay()) tracker.progress(progress);
                                                setStatusBar((statusBar) => {
                                                    if (statusBar.processing && !cancelled && shouldUpdateDisplay())
                                                        return {
                                                            ...statusBar,
                                                            progress: Math.max(statusBar.progress, progress),
                                                            description: total
                                                                ? `Downloading track ${trackNumber}/${totalTracks} - ${formatBytes(progressEvent.loaded)} / ${formatBytes(total)}`
                                                                : `Downloading track ${trackNumber}/${totalTracks} - ${formatBytes(progressEvent.loaded)}`
                                                        };
                                                    else return statusBar;
                                                });
                                            },
                                            signal: downloads.signal
                                        });
                                        responseData = response.data;
                                    }

                                    tracker.throwIfStopped();
                                    if (!responseData || (responseData instanceof ArrayBuffer && responseData.byteLength < 1000)) {
                                        throw new Error('Downloaded track is empty or incomplete');
                                    }
                                    break;
                                } catch (error) {
                                    if (isCancelledRequest(error, downloads.signal)) throw error;
                                    const status = error instanceof AxiosError ? error.response?.status : undefined;
                                    const permanentFailure = status === 400 || status === 403 || status === 404;
                                    if (attempt === 3 || permanentFailure) throw error;
                                    forceAuthRefresh = status === 401;
                                    if (shouldUpdateDisplay()) {
                                        setStatusBar((statusBar) => ({
                                            ...statusBar,
                                            description: `Connection interrupted on track ${trackNumber}/${totalTracks}. Retrying ${attempt + 1}/3...`
                                        }));
                                    }
                                    await waitBeforeLocalRetry(attempt, downloads.signal);
                                }
                            }
                            if (!responseData) throw new Error(`Could not download track ${trackNumber}/${totalTracks}`);
                            if (shouldUpdateDisplay()) {
                                setStatusBar((statusBar) => ({
                                    ...statusBar,
                                    progress: Math.max(statusBar.progress, Math.min(88, downloadBase + downloadRange)),
                                    description: `Downloaded track ${trackNumber}/${totalTracks}`
                                }));
                            }
                            return responseData;
                        })()
                            .then((data): TrackDownloadResult => ({ ok: true, data }))
                            .catch((error): TrackDownloadResult => ({ ok: false, error }));
                    };
                    const readTrackDownload = async (download: Promise<TrackDownloadResult>): Promise<ArrayBuffer> => {
                        const result = await download;
                        if (!result.ok) throw result.error;
                        return result.data;
                    };

                    // Bound memory: hi-res tracks can each occupy hundreds of megabytes.
                    const PREFETCH_AHEAD = 1;
                    const prefetchQueue: Promise<TrackDownloadResult>[] = [];
                    const lyricsQueue: Promise<string | null>[] = [];
                    const prefetchLyrics = (track: QobuzTrack) => !zipForceFastPath && settings.embedLyrics && settings.applyMetadata
                        ? fetchLyrics(track, signal).catch(() => null)
                        : Promise.resolve(null);
                    for (let i = 0; i < Math.min(PREFETCH_AHEAD, playableTracks.length); i++) {
                        prefetchQueue.push(startTrackDownload(playableTracks[i], i));
                        lyricsQueue.push(prefetchLyrics(playableTracks[i].track));
                    }

                    for (const [position, { track }] of playableTracks.entries()) {
                        tracker.throwIfStopped();
                        const trackNumber = position + 1;
                        activeDisplayPosition = position;
                        const downloadBase = 5 + Math.floor((position / totalTracks) * 82);
                        const downloadRange = Math.max(1, Math.floor(82 / totalTracks));
                        const lyricsPromise = lyricsQueue.shift()!;
                        const inputFile = await readTrackDownload(prefetchQueue.shift()!);
                        tracker.throwIfStopped();
                        tracker.progress(Math.min(88, downloadBase + downloadRange));
                        setStatusBar((statusBar) => ({
                            ...statusBar,
                            progress: Math.max(statusBar.progress, Math.min(88, downloadBase + downloadRange)),
                            description: zipForceFastPath
                                ? `Adding track ${trackNumber}/${totalTracks} to ZIP...`
                                : `Processing track ${trackNumber}/${totalTracks}...`
                        }));

                        const lyrics = await waitForLocalWork(lyricsPromise, signal);

                        tracker.throwIfStopped();
                        let outputFile: Blob | ArrayBuffer | Uint8Array = inputFile;
                        if (!zipForceFastPath) {
                            setStatusBar((statusBar) => ({
                                ...statusBar,
                                progress: Math.max(statusBar.progress, Math.min(91, downloadBase + downloadRange)),
                                description: `Processing track ${trackNumber}/${totalTracks}...`
                            }));
                            outputFile = await applyMetadata(
                                inputFile,
                                track,
                                ffmpeg,
                                settings,
                                undefined,
                                shouldEmbedAlbumArt ? albumArt : false,
                                fetchedAlbumData!.upc,
                                lyrics,
                                { totalTracks, totalDiscs }, signal
                            );
                            tracker.throwIfStopped();
                            if (settings.outputCodec === 'FLAC' && settings.fixMD5) {
                                outputFile = await fixMD5Hash(outputFile, undefined, signal, settings.outputQuality !== '5' ? inputFile : undefined, warnSkippedMD5);
                            }
                        } else {
                            setStatusBar((statusBar) => ({
                                ...statusBar,
                                progress: Math.max(statusBar.progress, Math.min(91, downloadBase + downloadRange)),
                                description: `Adding track ${trackNumber}/${totalTracks} to ZIP...`
                            }));
                        }
                        const fileName = `${getTrackFileStem(track, settings, position, totalTracks)}.${codecMap[settings.outputCodec].extension}`;
                        tracker.throwIfStopped();
                        await addFileToZip(zipOutput, fileName, toBlob(outputFile), signal);
                        await zipOutput.flush();
                        tracker.throwIfStopped();
                        // Keep the prefetch pool filled
                        const nextPrefetch = playableTracks[position + PREFETCH_AHEAD];
                        if (nextPrefetch) {
                            prefetchQueue.push(startTrackDownload(nextPrefetch, position + PREFETCH_AHEAD));
                            lyricsQueue.push(prefetchLyrics(nextPrefetch.track));
                        }

                        tracker.progress(Math.min(94, downloadBase + downloadRange));
                        setStatusBar((statusBar) => ({
                            ...statusBar,
                            progress: Math.max(statusBar.progress, Math.min(94, downloadBase + downloadRange)),
                            description: `Added track ${trackNumber}/${totalTracks} to ZIP`
                        }));
                    }
                    tracker.throwIfStopped();
                    tracker.progress(98);
                    setStatusBar((statusBar) => ({ ...statusBar, progress: 98, description: `Finalizing ZIP...` }));
                    tracker.throwIfStopped();
                    const zipBlob = await zipOutput.finalize();
                    tracker.throwIfStopped();
                    tracker.progress(99);
                    setStatusBar((prev) => ({ ...prev, progress: 99, description: 'Saving ZIP to device...' }));
                    const zipFileName = formattedZipTitle + '.zip';
                    tracker.throwIfStopped();
                    saveAs(zipBlob, zipFileName);
                    // Keep the OPFS snapshot alive: saveAs cannot acknowledge download completion.
                    // Removing it on a timer can invalidate a large or delayed browser download.
                    toast({
                        title: 'ZIP ready',
                        description: 'If your download did not start, click Save ZIP.',
                        duration: Infinity,
                        action: <ToastAction altText='Save ZIP' onClick={() => saveAs(zipBlob, zipFileName)}>Save ZIP</ToastAction>,
                    });
                    zipOutput = null;
                    await tracker.complete({ fileName: zipFileName, fileSize: zipBlob.size });
                } catch (e) {
                    downloads.abort();
                    const wasCancelled = isCancelledRequest(e, signal);
                    try { await (wasCancelled ? tracker.cancel() : tracker.fail()); } catch { /* best effort */ }
                    if (!wasCancelled) {
                        toast({
                            title: 'Error',
                            description: errorCode(e),
                            action: (
                                <ToastAction altText='Copy Stack' onClick={() => navigator.clipboard.writeText((e as Error).stack!)}>
                                    Copy Stack
                                </ToastAction>
                            )
                        });
                    }
                    throw wasCancelled ? new DOMException("Download cancelled", "AbortError") : e;
                } finally {
                    downloads.abort();
                    signal.removeEventListener('abort', abortDownloads);
                    try {
                        if (zipOutput) await zipOutput.cleanup();
                    } finally {
                        tracker.dispose();
                    }
                }
        }, key, downloadQueueDetails(result));
    }
};

export async function downloadArtistDiscography(
    artistResults: QobuzArtistResults,
    _setArtistResults: React.Dispatch<React.SetStateAction<QobuzArtistResults | null>>,
    _fetchMore: (searchField: any, artistResults: QobuzArtistResults) => Promise<void>,
    type: 'album' | 'epSingle' | 'live' | 'compilation' | 'all',
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    ffmpegState: FFmpegType,
    country?: string,
    contentFilter: DiscographyContentFilter = 'all',
    signal?: AbortSignal
) {
    if (process.env.NEXT_PUBLIC_CLOUD_DOWNLOADS_DISABLED === 'true' && !(await getFreshAuthToken())) {
        toast({ title: 'Sign in required', description: 'Please sign in to download in Local mode.' });
        return;
    }
    const snapshot = { ...settings };
    const added = await prepareDiscography(artistResults, type, country, contentFilter,
        album => createDownloadJob(album, setStatusBar, ffmpegState, snapshot, toast, undefined, undefined, country), signal);
    toast({ title: 'Discography queue', description: added ? `${added} releases added to the queue` : 'No new matching releases to add' });
}
