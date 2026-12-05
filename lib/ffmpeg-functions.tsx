import { formatArtists, formatTitle, getAlbum, QobuzTrack } from './qobuz-dl';
import { SettingsProps } from './settings-provider';
import { StatusBarProps } from '@/components/status-bar/status-bar';
import { fetchLocalCover, opusCoverComment } from './local-cover';
import { restoreFlacMd5 } from './flac-md5';

/** The engine keeps its wasm heap inside a dedicated Web Worker. */
type WasmFFmpegEngine = {
    loaded: boolean;
    load: (
        config: { coreURL: string; wasmURL: string; workerURL?: string },
        options?: { signal?: AbortSignal }
    ) => Promise<boolean>;
    exec: (args: string[], timeout?: number, options?: { signal?: AbortSignal }) => Promise<number>;
    writeFile: (path: string, data: Uint8Array, options?: { signal?: AbortSignal }) => Promise<boolean>;
    readFile: (path: string, encoding?: string, options?: { signal?: AbortSignal }) => Promise<Uint8Array | string>;
    deleteFile: (path: string, options?: { signal?: AbortSignal }) => Promise<boolean>;
    terminate: () => void;
    on?: (event: 'log', callback: FFmpegLogCallback) => void;
    off?: (event: 'log', callback: FFmpegLogCallback) => void;
};

type FFmpegWasmModule = { FFmpeg: new () => WasmFFmpegEngine };

type FFmpegLogCallback = (entry: { message: string; type?: string }) => void;

export type FFmpegInstance = {
    FS: (action: string, filename: string, fileData?: Uint8Array) => Promise<any>;
    run: (...args: string[]) => Promise<any>;
    exit: () => void;
    isLoaded: () => boolean;
    load: ({ signal }: { signal: AbortSignal }) => Promise<any>;
    on?: (event: 'log', callback: FFmpegLogCallback) => void;
    off?: (event: 'log', callback: FFmpegLogCallback) => void;
};

export type FFmpegType = FFmpegInstance | null;
export type FFmpegEngine = FFmpegInstance;

/**
 * The single-threaded core starts with a 32 MiB heap and grows on demand. The previous
 * 0.8.5 multithreaded core reserved 2 GiB of SharedArrayBuffer at startup, which some
 * browsers/devices reject outright (RangeError: WebAssembly.Memory(): could not allocate
 * memory) before the first track is even touched.
 */
export const FFMPEG_CORE_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js';
export const FFMPEG_WASM_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm';

function wrapFFmpegEngine(engine: WasmFFmpegEngine): FFmpegInstance {
    return {
        FS: async (action, filename, fileData) => {
            switch (action) {
                case 'writeFile':
                    if (!fileData) throw new Error('FFmpeg writeFile requires data');
                    // writeFile transfers the backing ArrayBuffer to the worker. Uint8Array
                    // instances built by callers are short-lived, but album cover bytes are
                    // reused for every track, so always hand over a private copy.
                    const copy = new Uint8Array(fileData.byteLength);
                    copy.set(fileData);
                    await engine.writeFile(filename, copy);
                    return true;
                case 'readFile':
                    return engine.readFile(filename);
                case 'unlink':
                    await engine.deleteFile(filename);
                    return true;
                default:
                    throw new Error(`Unsupported FFmpeg FS action: ${action}`);
            }
        },
        run: async (...args) => {
            // 0.9.7 silently dropped empty arguments; 0.12 passes them to ffmpeg and
            // rejects them. Callers use '' as conditional placeholders.
            const command = args.filter((arg) => typeof arg === 'string' && arg.length > 0);
            const diagnostics: string[] = [];
            const onLog: FFmpegLogCallback = ({ message, type }) => {
                if (type !== 'stderr' && type !== 'fferr') return;
                // Keep only the tail: long encodes emit thousands of progress lines.
                diagnostics.push(message);
                if (diagnostics.length > 20) diagnostics.shift();
            };
            engine.on?.('log', onLog);
            let code: number;
            try {
                code = await engine.exec(command);
            } catch (error) {
                throw new Error(`FFmpeg processing failed: ${String(error)}`);
            } finally {
                engine.off?.('log', onLog);
            }
            if (code !== 0) {
                // ffmpeg reports the actionable reason (unsupported codec, bad mux, ...)
                // on stderr; without it every failure looks like a bare exit code.
                const detail = diagnostics.filter(Boolean).slice(-12).join(' | ');
                throw new Error(`FFmpeg exited with code ${code}${detail ? `: ${detail}` : ''}`);
            }
            return code;
        },
        exit: () => engine.terminate(),
        on: (event, callback) => engine.on?.(event, callback),
        off: (event, callback) => engine.off?.(event, callback),
        isLoaded: () => engine.loaded === true,
        load: async ({ signal }: { signal: AbortSignal }) => {
            try {
                return await engine.load({ coreURL: FFMPEG_CORE_URL, wasmURL: FFMPEG_WASM_URL }, { signal });
            } catch (error) {
                if (signal.aborted) throw signal.reason;
                throw new Error(`Local download engine could not start: ${String(error)}`);
            }
        }
    };
}

const invalidated = new WeakSet<FFmpegInstance>();
export function stopLocalFFmpeg() {
    const engine = sharedFFmpeg;
    sharedFFmpeg = null;
    sharedFFmpegLoad = null;
    if (engine) {
        invalidated.add(engine);
        try { engine.exit(); } catch { /* not loaded yet */ }
    }
}
let sharedFFmpeg: FFmpegInstance | null = null;
let sharedFFmpegLoad: Promise<FFmpegInstance> | null = null;

export const codecMap = {
    FLAC: {
        extension: 'flac',
        codec: 'flac'
    },
    WAV: {
        extension: 'wav',
        codec: 'pcm_s16le'
    },
    ALAC: {
        extension: 'm4a',
        codec: 'alac'
    },
    MP3: {
        extension: 'mp3',
        codec: 'libmp3lame'
    },
    AAC: {
        extension: 'm4a',
        codec: 'aac'
    },
    OPUS: {
        extension: 'opus',
        codec: 'opus'
    }
};

/**
 * FFMETADATA treats =, ;, # and \ as structural, so a title like "Best of; Vol. 2" would
 * truncate every tag after it. Escape them in values, never in keys.
 */
function escapeMetadataValue(value: string | number): string {
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/=/g, '\\=')
        .replace(/;/g, '\\;')
        .replace(/#/g, '\\#')
        .replace(/\n/g, '\\n');
}

/** Totals used for "3/12"-style track and disc tags; omitted when the album isn't known. */
export type MetadataTotals = {
    totalTracks?: number;
    totalDiscs?: number;
};

export function waitForLocalWork<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        if (signal.aborted) abort();
    });
}
export async function applyMetadata(...args: Parameters<typeof applyMetadataInternal>) {
    const signal = args[9];
    signal?.throwIfAborted();
    const work = applyMetadataInternal(...args);
    return signal ? waitForLocalWork(work, signal) : work;
}
async function applyMetadataInternal(
    trackBuffer: ArrayBuffer,
    resultData: QobuzTrack,
    ffmpeg: FFmpegType,
    settings: SettingsProps,
    setStatusBar?: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    albumArt?: ArrayBuffer | false,
    upc?: string,
    lyrics?: string | null,
    totals?: MetadataTotals,
    signal?: AbortSignal
) {
    const skipRencode =
        (settings.outputQuality != '5' && settings.outputCodec === 'FLAC') ||
        (settings.outputQuality === '5' && settings.outputCodec === 'MP3' && settings.bitrate === 320);
    if (skipRencode && !settings.applyMetadata) return trackBuffer;
    if (!ffmpeg) {
        throw new Error('Local download engine is not ready. Please refresh the page and try again.');
    }
    const extension = codecMap[settings.outputCodec].extension;
    if (!skipRencode) {
        const inputExtension = settings.outputQuality === '5' ? 'mp3' : 'flac';
        if (setStatusBar)
            setStatusBar((prev) => {
                if (prev.processing) {
                    return { ...prev, description: 'Re-encoding track...' };
                } else return prev;
            });
        await ffmpeg.FS('writeFile', 'input.' + inputExtension, new Uint8Array(trackBuffer));
        signal?.throwIfAborted();
        const isOpus = settings.outputCodec === 'OPUS';
        await ffmpeg.run(
            '-i',
            'input.' + inputExtension,
            '-c:a',
            codecMap[settings.outputCodec].codec,
            settings.bitrate ? '-b:a' : '',
            settings.bitrate ? settings.bitrate + 'k' : '',
            isOpus ? '-vbr' : '',
            isOpus ? 'on' : '',
            // The 0.12 core's bundled libopus wrapper aborts when it reports progress
            // through the wasm entry point. FFmpeg's own Opus encoder uses the same
            // libopus and completes; -strict experimental is required for it.
            isOpus ? '-strict' : '',
            isOpus ? 'experimental' : '',
            // Hardware players (iPod, car head units) only decode AAC up to 48 kHz and turn
            // hi-res above it into loud glitching. 44.1 kHz is listed first so CD-rate
            // material passes through without a needless resample.
            settings.outputCodec === 'AAC' ? '-af' : '',
            settings.outputCodec === 'AAC' ? 'aformat=sample_rates=44100|48000' : '',
            'output.' + extension
        );
        trackBuffer = await ffmpeg.FS('readFile', 'output.' + extension);
        await ffmpeg.FS('unlink', 'input.' + inputExtension);
        await ffmpeg.FS('unlink', 'output.' + extension);
    }
    if (!settings.applyMetadata) return trackBuffer;
    if (settings.outputCodec === 'WAV') return trackBuffer;
    if (setStatusBar) setStatusBar((prev) => ({ ...prev, description: 'Applying metadata...' }));
    // Mirrors the tag set the cloud worker writes, so a file downloaded locally is
    // indistinguishable from the same file downloaded through the queue.
    const album = getAlbum(resultData);
    const artists = album?.artists === undefined ? [resultData.performer] : album.artists;
    const isMP3 = settings.outputCodec === 'MP3';

    const tags: string[] = [];
    const addTag = (key: string, value: string | number | null | undefined) => {
        if (value === null || value === undefined || value === '') return;
        tags.push(`${key}=${escapeMetadataValue(value)}`);
    };

    const artistNames = artists.length > 0 ? formatArtists(resultData) : 'Various Artists';
    addTag('title', formatTitle(resultData));
    addTag('artist', artistNames);
    addTag('album_artist', album?.artist?.name || artists[0]?.name || resultData.performer?.name || artistNames);
    if (album) addTag('album', formatTitle(album));
    addTag('genre', album?.genre?.name);

    const releaseDate = album?.release_date_original;
    if (releaseDate) {
        addTag('date', releaseDate);
        const year = new Date(releaseDate).getFullYear();
        if (Number.isFinite(year)) addTag('year', year);
    }

    // Publisher and organization are the tags Foobar/MusicBee/Plex actually read; label
    // alone is a Vorbis-only convention, so write all three like the worker does.
    const label = album?.label?.name;
    addTag('label', label);
    addTag('publisher', label);
    addTag('organization', label);

    addTag('copyright', resultData.copyright);
    addTag('isrc', resultData.isrc);
    addTag('composer', resultData.composer?.name);

    // The single-track path has no album context to pass, but the track carries its own.
    const barcode = upc || album?.upc;
    addTag('barcode', barcode);
    addTag('upc', barcode);

    if (resultData.track_number) {
        addTag('track', totals?.totalTracks ? `${resultData.track_number}/${totals.totalTracks}` : resultData.track_number);
    }
    const discNumber = resultData.media_number || 1;
    addTag('disc', totals?.totalDiscs ? `${discNumber}/${totals.totalDiscs}` : discNumber);

    if (lyrics) {
        addTag('lyrics', lyrics);
        // Players that can't read LRC timing fall back to the unsynced tag, so strip the
        // timestamps rather than leaving them with nothing.
        addTag('unsyncedlyrics', lyrics.replace(/\[\d{2}:\d{2}\.\d{2,3}\]\s*/g, ''));
    }

    if (albumArt === undefined) albumArt = await fetchLocalCover(resultData, settings.albumArtSize, settings.albumArtQuality, signal);
    if (albumArt && settings.outputCodec === 'OPUS') addTag('METADATA_BLOCK_PICTURE', opusCoverComment(albumArt));
    const metadata = `;FFMETADATA1\n${tags.join('\n')}`;
    // 0.12 transfers the ArrayBuffer held by Uint8Array to its worker; give it its own copy.
    await ffmpeg.FS('writeFile', 'input.' + extension, new Uint8Array(trackBuffer));
    const encoder = new TextEncoder();
    await ffmpeg.FS('writeFile', 'metadata.txt', encoder.encode(metadata));
    if (albumArt && settings.outputCodec !== 'OPUS') await ffmpeg.FS('writeFile', 'albumArt.jpg', new Uint8Array(albumArt));

    // Tags and cover can be muxed together: avoid a second full-file read/write.
    const withCover = settings.outputCodec !== 'OPUS' && !!albumArt;
    const withExistingCover = settings.outputCodec !== 'OPUS' && !albumArt;
    const metadataArgs = ['-i', 'input.' + extension];
    if (withCover) metadataArgs.push('-i', 'albumArt.jpg');
    // FFMETADATA is not an input stream: `-f ffmetadata` reads it as metadata only.
    // Its input index depends on whether the cover was provided.
    const metadataInputIndex = withCover ? 2 : 1;
    metadataArgs.push('-f', 'ffmetadata', '-i', 'metadata.txt', '-map', '0:a', '-map_metadata', String(metadataInputIndex), '-codec', 'copy');
    // Do not title the picture stream: FLAC/MP3 expose stream tags and the picture's
    // title would shadow the track title in players that flatten metadata.
    if (withCover) metadataArgs.push('-map', '1:v', '-disposition:v:0', 'attached_pic', '-metadata:s:v:0', 'comment=Cover (front)');
    else if (withExistingCover) metadataArgs.push('-map', '0:v?', '-disposition:v:0', 'attached_pic');
    if (isMP3) metadataArgs.push('-id3v2_version', '3');
    metadataArgs.push('output.' + extension);
    try {
        signal?.throwIfAborted();
        await ffmpeg.run(...metadataArgs);
        return await ffmpeg.FS('readFile', 'output.' + extension);
    } finally {
        for (const name of ['input.' + extension, 'metadata.txt', 'albumArt.jpg', 'output.' + extension]) {
            try { await ffmpeg.FS('unlink', name); } catch { /* optional or not created */ }
        }
    }

}

// The legacy encoder holds input, output and its WASM heap simultaneously. Once it
// hits a resource limit, avoid retrying it for every remaining track this session.
let md5EncoderResourceLimited = false;

export async function fixMD5Hash(track: Blob | ArrayBuffer | Uint8Array, setStatusBar?: React.Dispatch<React.SetStateAction<StatusBarProps>>, signal?: AbortSignal, unchangedSource?: ArrayBuffer, onSkipped?: () => void): Promise<Blob> {
    signal?.throwIfAborted();
    const blob = track instanceof Blob ? track : new Blob([track as BlobPart], { type: 'audio/flac' });
    if (unchangedSource) {
        const restored = await restoreFlacMd5(blob, unchangedSource);
        signal?.throwIfAborted();
        if (restored) return restored;
    }
    const header = new Uint8Array(await blob.slice(0, 42).arrayBuffer());
    signal?.throwIfAborted();
    const validFlac = header.length === 42 && header[0] === 102 && header[1] === 76 && header[2] === 97 && header[3] === 67
        && (header[4] & 127) === 0 && header[5] === 0 && header[6] === 0 && header[7] === 34;
    if (!validFlac) throw new Error('Invalid FLAC header during MD5 processing');
    // Encoding may already have populated STREAMINFO, so no second encode is needed.
    if (header.slice(26, 42).some(value => value !== 0)) return blob;
    const skipOptionalHash = () => {
        signal?.throwIfAborted();
        onSkipped?.();
        // A zero STREAMINFO MD5 is explicitly allowed by FLAC. Preserve every byte,
        // including the audio and artwork, instead of losing the completed download.
        return blob;
    };
    const memory = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined;
    const maxEncoderBytes = (memory !== undefined && memory <= 4 ? 64 : 128) * 1024 * 1024;
    if (md5EncoderResourceLimited || blob.size > maxEncoderBytes) return skipOptionalHash();
    const trackBuffer = await blob.arrayBuffer();
    return new Promise<Blob>((resolve, reject) => {
        signal?.throwIfAborted();
        setStatusBar?.((prev) => ({ ...prev, description: 'Fixing MD5 hash...', progress: 0 }));
        const worker = new Worker('/flac/EmsWorkerProxy.js');
        const timeout = setTimeout(() => { dispose(); reject(new Error('FLAC MD5 processing timed out. Try disabling MD5 fixing.')); }, 300_000);
        const dispose = () => { clearTimeout(timeout); worker.terminate(); signal?.removeEventListener('abort', abort); };
        const abort = () => { dispose(); reject(signal?.reason); };
        signal?.addEventListener('abort', abort, { once: true });
        worker.onerror = event => { dispose(); reject(new Error(event.message)); };
        worker.onmessageerror = () => { dispose(); reject(new Error('FLAC MD5 worker returned an unreadable result')); };
        worker.onmessage = function (e) {
            if (e.data && e.data.reply === 'progress') {
                const vals = e.data.values;
                if (vals[1]) {
                    setStatusBar?.((prev) => ({ ...prev, progress: Math.floor((vals[0] / vals[1]) * 100) }));
                }
            } else if (e.data && e.data.reply === 'err') {
                dispose();
                reject(new Error('FLAC MD5 processing failed: ' + String(e.data.values)));
            } else if (e.data && e.data.reply === 'done') {
                dispose();
                const result = e.data.values?.['output.flac']?.blob;
                if (result instanceof Blob && result.size > 0) resolve(result);
                else reject(new Error('FLAC MD5 worker produced no output'));
            }
        };
        worker.postMessage({
            command: 'encode',
            args: ['input.flac', '-o', 'output.flac'],
            outData: {
                'output.flac': {
                    MIME: 'audio/flac'
                }
            },
            fileData: {
                'input.flac': new Uint8Array(trackBuffer)
            }
        }, [trackBuffer]);
    }).catch(error => {
        signal?.throwIfAborted();
        if (/invalid array length|out of memory|memory access out of bounds|allocation failed|cannot enlarge memory|array buffer allocation failed|MD5 processing timed out/i.test(String(error))) {
            md5EncoderResourceLimited = true;
            return skipOptionalHash();
        }
        throw error;
    });
}

export function isSharedArrayBufferAvailable(): boolean {
    try {
        return typeof SharedArrayBuffer !== 'undefined';
    } catch {
        return false;
    }
}

export function createFFmpeg(): FFmpegType {
    if (sharedFFmpeg) return sharedFFmpeg;

    // The engine is served from our own origin (public/ffmpeg/0.12.15). It is a plain
    // UMD global, so it can be instantiated synchronously; loading the 32 MiB wasm
    // core remains lazy until a download actually needs FFmpeg.
    const wasmModule = (globalThis as typeof globalThis & { FFmpegWASM?: FFmpegWasmModule }).FFmpegWASM;
    if (!wasmModule?.FFmpeg) return null;
    sharedFFmpeg = wrapFFmpegEngine(new wasmModule.FFmpeg());
    return sharedFFmpeg;
}

async function waitForFFmpeg(signal: AbortSignal, timeoutMs = 15000): Promise<FFmpegInstance> {
    if (globalThis.isSecureContext === false) {
        throw new Error('Local audio processing requires HTTPS or localhost. An HTTP LAN address cannot load FFmpeg.');
    }

    const startedAt = Date.now();
    while (!signal.aborted && Date.now() - startedAt < timeoutMs) {
        const ffmpeg = createFFmpeg();
        if (ffmpeg) return ffmpeg;
        await new Promise((resolve) => setTimeout(resolve, 150));
    }

    if (signal.aborted) {
        throw new DOMException('Download cancelled', 'AbortError');
    }
    throw new Error('Local download engine did not load. Please refresh the page and try again.');
}

export async function loadFFmpeg(ffmpeg: FFmpegType, signal: AbortSignal): Promise<FFmpegInstance> {
    signal.throwIfAborted();
    if (ffmpeg && invalidated.has(ffmpeg)) ffmpeg = null;
    ffmpeg = ffmpeg ?? (await waitForFFmpeg(signal));
    sharedFFmpeg = ffmpeg;
    if (!ffmpeg.isLoaded()) {
        sharedFFmpegLoad = sharedFFmpegLoad ?? ffmpeg.load({ signal }).then(() => ffmpeg);
        try {
            await waitForLocalWork(sharedFFmpegLoad, signal);
        } catch (error) {
            sharedFFmpegLoad = null;
            throw error;
        }
    }
    return ffmpeg;
}
