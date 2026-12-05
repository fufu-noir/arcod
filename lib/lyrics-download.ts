import saveAs from 'file-saver';
import { strToU8, zipSync } from 'fflate';
import { fetchLyrics } from './lyrics-fetcher';
import { cleanFileName } from './utils';
import { FetchedQobuzAlbum, formatTitle, getFullAlbumInfo, QobuzAlbum, QobuzTrack } from './qobuz-dl';

export async function downloadLyricsOnly(
    item: QobuzAlbum | QobuzTrack,
    cachedAlbum: FetchedQobuzAlbum | null,
    country?: string
): Promise<{ saved: number; missing: number }> {
    const single = !!(item as QobuzTrack).album;
    const album = single ? null : await getFullAlbumInfo(cachedAlbum, undefined, item as QobuzAlbum, country);
    if (!single && !Array.isArray(album?.tracks?.items)) throw new Error('Could not load album tracks');
    const tracks: QobuzTrack[] = single ? [item as QobuzTrack] : album.tracks.items.map((track: QobuzTrack) => ({ ...track, album }));
    const files: { name: string; text: string }[] = new Array(tracks.length);
    let next = 0;
    let missing = 0;
    // Limit lyrics requests; no audio downloads, FFmpeg or cloud jobs are needed.
    await Promise.all(Array.from({ length: Math.min(4, tracks.length) }, async () => {
        while (next < tracks.length) {
            const index = next++;
            const track = tracks[index];
            const text = await fetchLyrics(track);
            if (!text?.trim()) { missing++; continue; }
            const extension = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(text) ? 'lrc' : 'txt';
            // Position prefix keeps duplicate titles and multi-disc releases distinct.
            const prefix = single ? '' : `${String(index + 1).padStart(2, '0')} - `;
            files[index] = { name: `${prefix}${cleanFileName(formatTitle(track)) || 'Lyrics'}.${extension}`, text };
        }
    }));
    const available = files.filter(Boolean);
    if (!available.length) return { saved: 0, missing };
    if (single) {
        saveAs(new Blob([available[0].text], { type: 'text/plain;charset=utf-8' }), available[0].name);
    } else {
        const entries = Object.fromEntries(available.map(file => [file.name, strToU8(file.text)]));
        const zip = zipSync(entries);
        saveAs(new Blob([zip as BlobPart], { type: 'application/zip' }), `${cleanFileName(formatTitle(item)) || 'Album'} - Lyrics.zip`);
    }
    return { saved: available.length, missing };
}
