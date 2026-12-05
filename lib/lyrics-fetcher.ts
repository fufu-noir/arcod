import axios from 'axios';
import { QobuzTrack } from './qobuz-dl';
import { getFreshAuthToken } from './auth-token';

/**
 * Lyrics result with source info
 */
export interface LyricsResult {
    lyrics: string;
    synced: boolean;
    source: string;
    timing?: string; // 'Line' or 'Word' for Apple Music TTML
}

// Defaults to the signed Next.js proxy; direct backend lyrics access is blocked.
const LYRICS_SERVICE_URL = process.env.NEXT_PUBLIC_LYRICS_SERVICE_URL || '/api';


// Cache for lyrics to avoid re-fetching
const lyricsCache = new Map<string, string>();
const pendingLyrics = new Map<string, Promise<string | null>>();
const MAX_CACHED_LYRICS = 500;

/**
 * Clean track/artist names for better API matching
 */
function cleanForSearch(text: string): string {
    return text
        .replace(/\s*\(feat\..*?\)/gi, '') // Remove (feat. ...)
        .replace(/\s*\[.*?\]/g, '')         // Remove [...]
        .replace(/\s*-\s*Remaster(ed)?.*$/gi, '') // Remove remaster info
        .replace(/\s*-\s*\d{4}\s*(Remaster)?.*$/gi, '') // Remove year/remaster
        .replace(/\s*\(Deluxe.*?\)/gi, '') // Remove (Deluxe Edition)
        .replace(/\s*\(Bonus.*?\)/gi, '') // Remove bonus track info
        .trim();
}

/**
 * Fetches lyrics from Apple Music TTML via microservice
 * Returns synced lyrics in LRC format (converted from TTML)
 */
async function fetchFromAppleMusic(
    trackTitle: string,
    artistName: string,
    albumTitle: string,
    duration: number,
    signal?: AbortSignal
): Promise<LyricsResult | null> {
    try {
        console.log(`[Apple Music] Fetching TTML lyrics for: ${artistName} - ${trackTitle}`);
        const accessToken = await getFreshAuthToken();
        if (!accessToken) return null;

        const response = await axios.post(
            `${LYRICS_SERVICE_URL}/lyrics`,
            {
                title: cleanForSearch(trackTitle),
                artist: cleanForSearch(artistName),
                album: cleanForSearch(albumTitle),
                duration: Math.round(duration)
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                },
                signal,
                timeout: 15000
            }
        );

        const data = response.data;

        if (data.lyrics && !data.error) {
            console.log(`[Apple Music] Found ${data.timing || 'synced'} lyrics for: ${trackTitle}`);
            return {
                lyrics: data.lyrics,
                synced: data.synced || false,
                source: data.source || 'applemusic-ttml',
                timing: data.timing
            };
        }

        if (data.error) {
            console.log(`[Apple Music] ${data.error} for: ${trackTitle}`);
        }

    } catch (error) {
        if (axios.isAxiosError(error)) {
            if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
                console.log(`[Apple Music] Lyrics service unavailable`);
            } else {
                console.log(`[Apple Music] Error: ${error.message}`);
            }
        } else {
            console.log(`[Apple Music] Error: ${error instanceof Error ? error.message : 'Unknown'}`);
        }
    }
    return null;
}

/**
 * Main function to fetch lyrics from Apple Music TTML
 * Uses only Apple Music as the source for high-quality synced lyrics
 */
export async function fetchLyrics(
    track: QobuzTrack,
    signal?: AbortSignal
): Promise<string | null> {
    signal?.throwIfAborted();
    const trackTitle = track.title;
    const artistName = track.performer?.name || track.album?.artist?.name || 'Unknown Artist';
    const albumTitle = track.album?.title || 'Unknown Album';
    const duration = track.duration;

    const cacheKey = JSON.stringify([trackTitle, artistName, albumTitle, duration]);

    // Check cache first
    if (lyricsCache.has(cacheKey)) {
        const cached = lyricsCache.get(cacheKey);
        if (cached) console.log(`[Lyrics] Cache hit for: ${trackTitle}`);
        return cached || null;
    }

    const pending = signal ? undefined : pendingLyrics.get(cacheKey);
    if (pending) return pending;

    const request = (async () => {
        const result = await fetchFromAppleMusic(trackTitle, artistName, albumTitle, duration, signal);
        if (!result?.lyrics) return null;
        if (lyricsCache.size >= MAX_CACHED_LYRICS) {
            lyricsCache.delete(lyricsCache.keys().next().value!);
        }
        lyricsCache.set(cacheKey, result.lyrics);
        return result.lyrics;
    })();
    if (!signal) pendingLyrics.set(cacheKey, request);
    try {
        return await request;
    } finally {
        if (!signal) pendingLyrics.delete(cacheKey);
    }
}
