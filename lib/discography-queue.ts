import axios from 'axios';
import { getCatalogRequestHeaders, parseArtistAlbumData, type QobuzAlbum, type QobuzArtistResults } from './qobuz-dl';
import { matchesDiscographyContent, type DiscographyContentFilter } from './discography-filter';
import { registerQueuePreparation } from './status-bar/jobs';

export type ReleaseCategory = 'album' | 'epSingle' | 'live' | 'compilation';

/** Collect a complete snapshot before enqueueing anything. Never read React state to advance a cursor. */
export async function prepareDiscography(
    artist: QobuzArtistResults,
    type: ReleaseCategory | 'all',
    country: string | undefined,
    filter: DiscographyContentFilter,
    enqueue: (album: QobuzAlbum) => Promise<boolean>,
    signal?: AbortSignal
): Promise<number> {
    const controller = new AbortController();
    const abort = () => controller.abort(new DOMException('Preparation cancelled', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const unregister = registerQueuePreparation(abort);
    try {
        const headers = await getCatalogRequestHeaders(country);
        const albums = new Map<string, QobuzAlbum>();
        const categories: ReleaseCategory[] = type === 'all' ? ['album', 'epSingle', 'live', 'compilation'] : [type];
        for (const category of categories) {
            let offset = 0;
            const seen = new Set<string>();
            for (;;) {
                controller.signal.throwIfAborted();
                const response = await axios.get('/api/get-releases', {
                    params: { artist_id: artist.artist.id, release_type: category, offset, limit: 100 },
                    headers, signal: controller.signal, timeout: 25000
                });
                controller.signal.throwIfAborted();
                const page = response.data?.data;
                if (!Array.isArray(page?.items)) throw new Error('Invalid discography response');
                if (!page.items.length) {
                    if (page.has_more) throw new Error('Discography pagination did not advance');
                    break;
                }
                let newItems = 0;
                for (const raw of page.items) {
                    const id = String(raw.id || raw.qobuz_id || '');
                    if (!id) throw new Error('Discography release has no ID');
                    if (seen.has(id)) continue;
                    seen.add(id);
                    newItems++;
                    let album = { ...raw, id };
                    if (raw.audio_info && raw.rights && raw.dates) album = parseArtistAlbumData(album);
                    if (matchesDiscographyContent(album, filter) && !albums.has(id)) albums.set(id, album);
                }
                if (!newItems) throw new Error('Discography pagination did not advance');
                offset += page.items.length;
                if (!(page.has_more ?? page.items.length >= 100)) break;
            }
        }
        let added = 0;
        for (const album of albums.values()) {
            controller.signal.throwIfAborted();
            if (await enqueue(album)) added++;
        }
        return added;
    } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw error;
    } finally {
        unregister();
        signal?.removeEventListener('abort', abort);
    }
}
