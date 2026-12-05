type CoverSource = { image?: Record<string, unknown>; album?: { image?: Record<string, unknown> } };

export function coverCandidates(source: CoverSource): string[] {
    const images = source.image || source.album?.image || {};
    const advertised = ['large', 'extralarge', 'small', 'thumbnail']
        .map(key => images[key]).filter((value): value is string => {
            if (typeof value !== 'string') return false;
            try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
        });
    const original = advertised.flatMap(value => {
        const url = new URL(value);
        if (url.hostname !== 'static.qobuz.com' || !/_\d+\.jpg$/i.test(url.pathname)) return [];
        url.pathname = url.pathname.replace(/_\d+\.jpg$/i, '_org.jpg');
        return [url.href];
    });
    return [...new Set([...original, ...advertised])];
}

async function jpegCover(bytes: ArrayBuffer, size: number, quality: number, signal: AbortSignal): Promise<ArrayBuffer> {
    const url = URL.createObjectURL(new Blob([bytes]));
    try {
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            const cleanup = () => signal.removeEventListener('abort', abort);
            const abort = () => { cleanup(); img.src = ''; reject(signal.reason); };
            signal.addEventListener('abort', abort, { once: true });
            img.onload = () => { cleanup(); resolve(img); };
            img.onerror = () => { cleanup(); reject(new Error('Invalid cover image')); };
            if (signal.aborted) abort(); else img.src = url;
        });
        signal.throwIfAborted();
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Cover processing unavailable');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Cover processing failed')), 'image/jpeg', quality));
        signal.throwIfAborted();
        return blob.arrayBuffer();
    } finally { URL.revokeObjectURL(url); }
}

export async function fetchLocalCover(source: CoverSource, maxSize: number, quality: number, signal?: AbortSignal): Promise<ArrayBuffer | false> {
    signal?.throwIfAborted();
    const size = Number.isFinite(maxSize) ? Math.max(64, Math.min(4000, maxSize)) : 1200;
    for (const url of coverCandidates(source)) {
        signal?.throwIfAborted();
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) continue;
            return await jpegCover(await response.arrayBuffer(), size, Number.isFinite(quality) ? Math.max(0.1, Math.min(1, quality)) : 0.8, controller.signal);
        } catch { signal?.throwIfAborted(); }
        finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
    }
    return false;
}

/** FLAC picture block carried in the standard Vorbis/Opus metadata comment. */
export function opusCoverComment(jpeg: ArrayBuffer): string {
    const mime = new TextEncoder().encode('image/jpeg');
    const bytes = new Uint8Array(32 + mime.length + jpeg.byteLength);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 3); // Front cover
    view.setUint32(4, mime.length);
    bytes.set(mime, 8);
    view.setUint32(28 + mime.length, jpeg.byteLength);
    bytes.set(new Uint8Array(jpeg), 32 + mime.length);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(binary);
}
