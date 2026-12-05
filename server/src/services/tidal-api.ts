/**
 * Tidal API client — handles authentication, search, metadata, and stream URL resolution.
 *
 * Auth uses the Device Code flow (OAuth2). The admin provides client_id/client_secret
 * and at least one refresh_token obtained from the device auth dance.
 *
 * Quality tiers (mapped to Qobuz-compatible numeric values for the DB):
 *   LOW       = 96 kbps AAC   → quality 1
 *   HIGH      = 320 kbps AAC  → quality 5
 *   LOSSLESS  = CD FLAC       → quality 6
 *   HI_RES_LOSSLESS = 24-bit  → quality 27
 *
 * Stream manifests come in two forms:
 *   - BTS  (application/vnd.tidal.bts):  base64-encoded JSON with a direct `urls[]` array
 *   - DASH (application/dash+xml):       base64-encoded MPD; we parse the init+segment URLs
 */
import axios, { AxiosError } from 'axios';
import { config } from '../config.js';

// ======================== Constants ========================

const TIDAL_API_BASE = 'https://api.tidal.com/v1';
const TIDAL_AUTH_BASE = 'https://auth.tidal.com/v1/oauth2';
const REQUEST_TIMEOUT = 15_000;

const tidalClient = axios.create({ timeout: REQUEST_TIMEOUT });

// ======================== Token management ========================

export interface TidalTokenSet {
    clientId: string;
    clientSecret: string;
    accessToken: string;
    refreshToken: string;
    expiresAt: number; // epoch ms
    userId?: string;
    countryCode?: string;
}

// Active token sets loaded from env / config
let tokenSets: TidalTokenSet[] = [];
let currentTokenIndex = 0;

/** Quality string → Tidal quality tier */
export function qualityToTidalTier(quality: number): string {
    switch (quality) {
        case 27: return 'HI_RES_LOSSLESS';
        case 7:
        case 6:  return 'LOSSLESS';
        case 5:  return 'HIGH';
        default: return 'LOW';
    }
}

/** Map a Tidal audioQuality string back to our numeric quality */
export function tidalTierToQuality(tier: string): number {
    switch (tier) {
        case 'HI_RES_LOSSLESS': return 27;
        case 'HI_RES':          return 27;
        case 'LOSSLESS':        return 6;
        case 'HIGH':            return 5;
        default:                return 1;
    }
}

/**
 * Initialize Tidal tokens from environment.
 *
 * Expected env format:
 *   TIDAL_CLIENT_ID=...
 *   TIDAL_CLIENT_SECRET=...
 *   TIDAL_TOKENS=[{"refreshToken":"...","userId":"...","countryCode":"US"}, ...]
 *
 * Or a single token:
 *   TIDAL_REFRESH_TOKEN=...
 *   TIDAL_USER_ID=...
 *   TIDAL_COUNTRY_CODE=US
 */
export function initTidalTokens(): void {
    const clientId = process.env.TIDAL_CLIENT_ID || '';
    const clientSecret = process.env.TIDAL_CLIENT_SECRET || '';

    if (!clientId) {
        console.warn('[Tidal] No TIDAL_CLIENT_ID configured — Tidal features disabled');
        return;
    }

    // Try multi-token JSON array first
    const tokensJson = process.env.TIDAL_TOKENS || '';
    if (tokensJson) {
        try {
            const parsed = JSON.parse(tokensJson) as Array<{
                refreshToken: string;
                userId?: string;
                countryCode?: string;
            }>;
            tokenSets = parsed.map(t => ({
                clientId,
                clientSecret,
                accessToken: '',
                refreshToken: t.refreshToken,
                expiresAt: 0,
                userId: t.userId,
                countryCode: t.countryCode || 'US',
            }));
        } catch (e) {
            console.error('[Tidal] Failed to parse TIDAL_TOKENS JSON:', e);
        }
    }

    // Fallback: single token from env
    if (tokenSets.length === 0) {
        const refreshToken = process.env.TIDAL_REFRESH_TOKEN || '';
        if (refreshToken) {
            tokenSets.push({
                clientId,
                clientSecret,
                accessToken: '',
                refreshToken,
                expiresAt: 0,
                userId: process.env.TIDAL_USER_ID || '',
                countryCode: process.env.TIDAL_COUNTRY_CODE || 'US',
            });
        }
    }

    if (tokenSets.length > 0) {
        console.log(`[Tidal] Loaded ${tokenSets.length} Tidal token(s)`);
    } else {
        console.warn('[Tidal] No Tidal refresh tokens configured');
    }
}

export function isTidalEnabled(): boolean {
    return tokenSets.length > 0;
}

/** Rotate to next token in the pool */
function getNextToken(): TidalTokenSet {
    if (tokenSets.length === 0) throw new Error('No Tidal tokens configured');
    const token = tokenSets[currentTokenIndex % tokenSets.length];
    currentTokenIndex = (currentTokenIndex + 1) % tokenSets.length;
    return token;
}

/** Refresh the access token using the refresh token */
async function refreshAccessToken(tokenSet: TidalTokenSet): Promise<void> {
    try {
        const params: Record<string, string> = {
            grant_type: 'refresh_token',
            refresh_token: tokenSet.refreshToken,
            client_id: tokenSet.clientId,
        };
        // Only include client_secret if provided (not needed for public/PKCE clients like the web player)
        if (tokenSet.clientSecret) {
            params.client_secret = tokenSet.clientSecret;
        }

        const response = await tidalClient.post(
            `${TIDAL_AUTH_BASE}/token`,
            new URLSearchParams(params).toString(),
            {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 10_000,
            }
        );

        tokenSet.accessToken = response.data.access_token;
        // Refresh 5 min before expiry
        tokenSet.expiresAt = Date.now() + (response.data.expires_in - 300) * 1000;
        if (response.data.user?.countryCode) {
            tokenSet.countryCode = response.data.user.countryCode;
        }
        if (response.data.user?.userId) {
            tokenSet.userId = String(response.data.user.userId);
        }
        console.log(`[Tidal] Token refreshed (user: ${tokenSet.userId || 'unknown'}, country: ${tokenSet.countryCode})`);
    } catch (err: any) {
        console.error(`[Tidal] Token refresh failed: ${err.response?.data?.error_description || err.message}`);
        throw new Error('Tidal authentication failed — token may be expired or revoked');
    }
}

/** Get a valid access token, refreshing if needed */
async function getValidToken(): Promise<TidalTokenSet> {
    const tokenSet = getNextToken();
    if (!tokenSet.accessToken || Date.now() >= tokenSet.expiresAt) {
        await refreshAccessToken(tokenSet);
    }
    return tokenSet;
}

/** Make an authenticated GET request to the Tidal API */
async function tidalGet(path: string, params: Record<string, any> = {}, retries = 2): Promise<any> {
    for (let attempt = 0; attempt <= retries; attempt++) {
        const tokenSet = await getValidToken();
        try {
            const response = await tidalClient.get(`${TIDAL_API_BASE}${path}`, {
                params: {
                    ...params,
                    countryCode: params.countryCode || tokenSet.countryCode || 'US',
                },
                headers: {
                    'Authorization': `Bearer ${tokenSet.accessToken}`,
                    'User-Agent': 'TIDAL/2.26.1 (Linux)',
                    'Accept': 'application/json',
                },
                timeout: REQUEST_TIMEOUT,
            });
            return response.data;
        } catch (err: any) {
            const status = err.response?.status;
            if (status === 401 && attempt < retries) {
                // Force refresh and retry
                tokenSet.expiresAt = 0;
                continue;
            }
            if (status === 404) {
                const error = new Error('Content not found on Tidal');
                (error as any).httpStatus = 404;
                (error as any).isPermanent = true;
                throw error;
            }
            if (status === 429 && attempt < retries) {
                await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
                continue;
            }
            throw err;
        }
    }
    throw new Error('Tidal API request failed after retries');
}

// ======================== Cache ========================

const metadataCache = new Map<string, { data: any; expiresAt: number }>();
const METADATA_CACHE_TTL = 24 * 60 * 60 * 1000; // 24h
const IMMUTABLE_CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days
const SEARCH_CACHE_TTL = 60 * 60 * 1000; // 1h

function getCached(key: string): any | null {
    const entry = metadataCache.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
        metadataCache.delete(key);
        return null;
    }
    return entry.data;
}

function setCache(key: string, data: any, ttl: number): void {
    metadataCache.set(key, { data, expiresAt: Date.now() + ttl });
}

// ======================== Search ========================

export interface TidalSearchResults {
    albums: { limit: number; offset: number; total: number; items: any[] };
    tracks: { limit: number; offset: number; total: number; items: any[] };
    artists: { limit: number; offset: number; total: number; items: any[] };
}

/**
 * Search the Tidal catalog.
 * Returns results normalized to look similar to our QobuzSearchResults structure.
 */
export async function searchTidal(query: string, limit = 12, offset = 0, countryCode?: string): Promise<TidalSearchResults> {
    const cacheKey = `tidal-search:${query}:${limit}:${offset}:${countryCode || ''}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const data = await tidalGet('/search', {
        query,
        limit: Math.min(50, limit),
        offset,
        types: 'ARTISTS,ALBUMS,TRACKS',
        countryCode,
    });

    const result: TidalSearchResults = {
        albums: {
            limit,
            offset,
            total: data.albums?.totalNumberOfItems || 0,
            items: (data.albums?.items || []).map(normalizeTidalAlbum),
        },
        tracks: {
            limit,
            offset,
            total: data.tracks?.totalNumberOfItems || 0,
            items: (data.tracks?.items || []).map(normalizeTidalTrack),
        },
        artists: {
            limit,
            offset,
            total: data.artists?.totalNumberOfItems || 0,
            items: (data.artists?.items || []).map(normalizeTidalArtist),
        },
    };

    setCache(cacheKey, result, SEARCH_CACHE_TTL);
    return result;
}

// ======================== Album info ========================

export async function getTidalAlbum(albumId: string, countryCode?: string): Promise<any> {
    const cacheKey = `tidal-album:${albumId}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const [albumData, tracksData] = await Promise.all([
        tidalGet(`/albums/${albumId}`, { countryCode }),
        tidalGet(`/albums/${albumId}/tracks`, { countryCode, limit: 500 }),
    ]);

    const normalized = normalizeTidalAlbumFull(albumData, tracksData);
    setCache(cacheKey, normalized, IMMUTABLE_CACHE_TTL);
    return normalized;
}

// ======================== Track info ========================

export async function getTidalTrack(trackId: string, countryCode?: string): Promise<any> {
    const cacheKey = `tidal-track:${trackId}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const data = await tidalGet(`/tracks/${trackId}`, { countryCode });
    const normalized = normalizeTidalTrack(data);
    setCache(cacheKey, normalized, IMMUTABLE_CACHE_TTL);
    return normalized;
}

// ======================== Artist info ========================

export async function getTidalArtist(artistId: string, countryCode?: string): Promise<any> {
    const cacheKey = `tidal-artist:${artistId}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const data = await tidalGet(`/artists/${artistId}`, { countryCode });
    const normalized = normalizeTidalArtist(data);
    setCache(cacheKey, normalized, METADATA_CACHE_TTL);
    return normalized;
}

export async function getTidalArtistReleases(
    artistId: string,
    releaseType = 'album',
    limit = 50,
    offset = 0,
    countryCode?: string
): Promise<any> {
    const cacheKey = `tidal-artist-releases:${artistId}:${releaseType}:${limit}:${offset}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    // Tidal uses /artists/{id}/albums with a filter param
    const filterMap: Record<string, string> = {
        album: 'ALBUMS',
        live: 'ALBUMS',
        compilation: 'COMPILATIONS',
        epSingle: 'EPSANDSINGLES',
    };

    const data = await tidalGet(`/artists/${artistId}/albums`, {
        countryCode,
        limit,
        offset,
        filter: filterMap[releaseType] || 'ALBUMS',
    });

    const result = {
        has_more: data.totalNumberOfItems > offset + limit,
        items: (data.items || []).map(normalizeTidalAlbum),
        total: data.totalNumberOfItems || 0,
        offset,
        limit,
    };

    setCache(cacheKey, result, METADATA_CACHE_TTL);
    return result;
}

// ======================== Stream URL resolution ========================

export interface TidalStreamInfo {
    url: string;
    urls: string[]; // For DASH, multiple segment URLs
    mimeType: string;
    codec: string;
    bitDepth: number;
    sampleRate: number;
    audioQuality: string;
    manifestType: 'BTS' | 'DASH';
}

/**
 * Get the stream/download URL for a track at the requested quality.
 * Resolves the manifest (BTS = direct URL, DASH = segment URLs).
 */
export async function getTidalStreamUrl(trackId: string, quality: number, countryCode?: string): Promise<TidalStreamInfo> {
    const tidalQuality = qualityToTidalTier(quality);

    const data = await tidalGet(`/tracks/${trackId}/playbackinfopostpaywall`, {
        audioquality: tidalQuality,
        playbackmode: 'STREAM',
        assetpresentation: 'FULL',
        countryCode,
    });

    if (!data.manifest) {
        throw new Error('No playback manifest returned from Tidal — track may be unavailable');
    }

    const manifestMime = data.manifestMimeType || '';
    const manifestRaw = Buffer.from(data.manifest, 'base64').toString('utf-8');

    if (manifestMime === 'application/vnd.tidal.bts' || manifestMime.includes('bts')) {
        // BTS format: JSON with direct URLs
        const bts = JSON.parse(manifestRaw);
        return {
            url: bts.urls[0],
            urls: bts.urls,
            mimeType: bts.mimeType || 'audio/flac',
            codec: bts.codecs || 'flac',
            bitDepth: data.bitDepth || 16,
            sampleRate: data.sampleRate || 44100,
            audioQuality: data.audioQuality || tidalQuality,
            manifestType: 'BTS',
        };
    }

    if (manifestMime === 'application/dash+xml' || manifestMime.includes('dash')) {
        // DASH/MPD format: parse XML to extract segment URLs
        const { initUrl, segmentUrls } = parseDashManifest(manifestRaw);
        return {
            url: initUrl,
            urls: [initUrl, ...segmentUrls],
            mimeType: 'audio/flac',
            codec: 'flac',
            bitDepth: data.bitDepth || 24,
            sampleRate: data.sampleRate || 44100,
            audioQuality: data.audioQuality || tidalQuality,
            manifestType: 'DASH',
        };
    }

    throw new Error(`Unknown Tidal manifest type: ${manifestMime}`);
}

/**
 * Download a Tidal track to a file.
 * BTS = single GET, DASH = download init + all segments and concatenate.
 */
export async function downloadTidalTrack(
    streamInfo: TidalStreamInfo,
    outputPath: string,
    signal?: AbortSignal
): Promise<string> {
    const fs = await import('fs');
    const path = await import('path');

    if (streamInfo.manifestType === 'BTS') {
        // Simple: single URL download
        const response = await axios.get(streamInfo.url, {
            responseType: 'stream',
            timeout: 120_000,
            signal,
            headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        await new Promise<void>((resolve, reject) => {
            const writer = fs.createWriteStream(outputPath);
            response.data.pipe(writer);
            writer.on('finish', resolve);
            writer.on('error', reject);
            response.data.on('error', reject);
        });
        return outputPath;
    }

    // DASH: download init segment + numbered segments, concatenate
    const tmpDir = path.dirname(outputPath);
    const writer = fs.createWriteStream(outputPath);

    for (const url of streamInfo.urls) {
        signal?.throwIfAborted();
        const response = await axios.get(url, {
            responseType: 'stream',
            timeout: 60_000,
            signal,
            headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        await new Promise<void>((resolve, reject) => {
            response.data.pipe(writer, { end: false });
            response.data.on('end', resolve);
            response.data.on('error', reject);
        });
    }

    writer.end();
    await new Promise<void>((resolve, reject) => {
        writer.on('finish', resolve);
        writer.on('error', reject);
    });

    return outputPath;
}

// ======================== DASH manifest parser ========================

function parseDashManifest(xml: string): { initUrl: string; segmentUrls: string[] } {
    // Extract initialization URL
    const initMatch = xml.match(/initialization="([^"]+)"/);
    const initUrl = initMatch?.[1] || '';

    // Extract media template
    const mediaMatch = xml.match(/media="([^"]+)"/);
    const mediaTemplate = mediaMatch?.[1] || '';

    // Extract segment timeline
    const segmentUrls: string[] = [];
    const timelineMatch = xml.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/);

    if (timelineMatch && mediaTemplate) {
        const sElements = timelineMatch[1].matchAll(/<S\s+d="(\d+)"(?:\s+r="(\d+)")?/g);
        let segmentNumber = 1;

        for (const match of sElements) {
            const repeat = parseInt(match[2] || '0');
            for (let i = 0; i <= repeat; i++) {
                segmentUrls.push(mediaTemplate.replace('$Number$', String(segmentNumber)));
                segmentNumber++;
            }
        }
    }

    return { initUrl, segmentUrls };
}

// ======================== Data normalization ========================
// Normalize Tidal responses to match the Qobuz-like structure our frontend expects

function tidalCoverUrl(coverId: string | null, size = 1280): string {
    if (!coverId) return '';
    const formatted = coverId.replace(/-/g, '/');
    return `https://resources.tidal.com/images/${formatted}/${size}x${size}.jpg`;
}

function normalizeTidalAlbum(album: any): any {
    const coverId = album.cover || '';
    return {
        id: String(album.id),
        title: album.title || '',
        version: album.version || null,
        duration: album.duration || 0,
        tracks_count: album.numberOfTracks || 0,
        parental_warning: album.explicit || false,
        maximum_bit_depth: album.audioQuality === 'HI_RES_LOSSLESS' ? 24 : 16,
        maximum_sampling_rate: album.audioQuality === 'HI_RES_LOSSLESS' ? 96 : 44.1,
        hires: album.audioQuality === 'HI_RES_LOSSLESS' || album.audioQuality === 'HI_RES',
        streamable: album.allowStreaming !== false,
        release_date_original: album.releaseDate || '',
        released_at: album.releaseDate ? new Date(album.releaseDate).getTime() / 1000 : 0,
        upc: album.upc || '',
        genre: { name: album.type || 'Music', id: 0, path: [], color: '' },
        label: { name: album.label || '', id: 0, albums_count: 0 },
        image: {
            small: tidalCoverUrl(coverId, 160),
            thumbnail: tidalCoverUrl(coverId, 80),
            large: tidalCoverUrl(coverId, 640),
            back: null,
        },
        artist: {
            name: album.artist?.name || album.artists?.[0]?.name || 'Unknown',
            id: album.artist?.id || album.artists?.[0]?.id || 0,
            image: null,
            albums_count: 0,
        },
        artists: (album.artists || []).map((a: any) => ({
            id: a.id,
            name: a.name,
            roles: [a.type || 'MAIN'],
        })),
        // Tidal-specific fields
        _source: 'tidal',
        _tidalCoverId: coverId,
        _audioQuality: album.audioQuality || '',
        _audioModes: album.audioModes || [],
    };
}

function normalizeTidalAlbumFull(album: any, tracksData: any): any {
    const base = normalizeTidalAlbum(album);
    const tracks = (tracksData.items || []).map((t: any) => normalizeTidalTrack(t, base));

    return {
        ...base,
        copyright: album.copyright || '',
        description: album.description || '',
        goodies: [], // Tidal doesn't have booklets
        tracks: {
            offset: 0,
            limit: tracks.length,
            total: tracksData.totalNumberOfItems || tracks.length,
            items: tracks,
        },
        media_count: album.numberOfVolumes || 1,
    };
}

function normalizeTidalTrack(track: any, parentAlbum?: any): any {
    const album = track.album || parentAlbum || {};
    const coverId = album.cover || album._tidalCoverId || '';

    return {
        id: track.id,
        title: track.title || '',
        version: track.version || null,
        duration: track.duration || 0,
        track_number: track.trackNumber || 1,
        media_number: track.volumeNumber || 1,
        isrc: track.isrc || null,
        copyright: track.copyright || '',
        maximum_bit_depth: track.audioQuality === 'HI_RES_LOSSLESS' ? 24 : 16,
        maximum_sampling_rate: track.audioQuality === 'HI_RES_LOSSLESS' ? 96 : 44.1,
        hires: track.audioQuality === 'HI_RES_LOSSLESS' || track.audioQuality === 'HI_RES',
        streamable: track.allowStreaming !== false,
        parental_warning: track.explicit || false,
        released_at: track.streamStartDate ? new Date(track.streamStartDate).getTime() / 1000 : 0,
        performer: {
            name: track.artist?.name || track.artists?.[0]?.name || 'Unknown',
            id: track.artist?.id || track.artists?.[0]?.id || 0,
        },
        composer: track.artists?.find((a: any) => a.type === 'COMPOSER')
            ? { name: track.artists.find((a: any) => a.type === 'COMPOSER').name, id: track.artists.find((a: any) => a.type === 'COMPOSER').id }
            : undefined,
        album: {
            id: String(album.id || ''),
            title: album.title || '',
            version: album.version || null,
            image: {
                small: tidalCoverUrl(coverId, 160),
                thumbnail: tidalCoverUrl(coverId, 80),
                large: tidalCoverUrl(coverId, 640),
                back: null,
            },
            artist: {
                name: album.artist?.name || album.artists?.[0]?.name || 'Unknown',
                id: album.artist?.id || album.artists?.[0]?.id || 0,
                image: null,
                albums_count: 0,
            },
            release_date_original: album.releaseDate || '',
            genre: album.genre || { name: 'Music', id: 0, path: [], color: '' },
            label: album.label ? (typeof album.label === 'string' ? { name: album.label, id: 0, albums_count: 0 } : album.label) : { name: '', id: 0, albums_count: 0 },
            upc: album.upc || '',
            _source: 'tidal',
        },
        _source: 'tidal',
        _audioQuality: track.audioQuality || '',
    };
}

function normalizeTidalArtist(artist: any): any {
    const pictureId = artist.picture || '';
    return {
        name: artist.name || '',
        id: artist.id || 0,
        albums_count: 0,
        image: pictureId ? {
            small: tidalCoverUrl(pictureId, 160),
            medium: tidalCoverUrl(pictureId, 320),
            large: tidalCoverUrl(pictureId, 640),
            extralarge: tidalCoverUrl(pictureId, 750),
            mega: tidalCoverUrl(pictureId, 1280),
        } : null,
        _source: 'tidal',
    };
}

// ======================== Tidal URL parsing ========================

export function parseTidalUrl(input: string): { type: 'album' | 'track' | 'artist' | 'playlist'; id: string } | null {
    const trimmed = input.trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
        const u = new URL(trimmed);
        if (!/tidal\.com|listen\.tidal\.com/i.test(u.hostname)) return null;
        const segments = u.pathname.split('/').filter(Boolean);
        const typeMap: Record<string, 'album' | 'track' | 'artist' | 'playlist'> = {
            album: 'album',
            track: 'track',
            artist: 'artist',
            playlist: 'playlist',
            browse: 'album', // /browse/album/...
        };
        // Patterns: /browse/album/12345, /track/12345, /album/12345, etc.
        for (let i = 0; i < segments.length; i++) {
            const type = typeMap[segments[i].toLowerCase()];
            if (!type) continue;
            const nextSeg = segments[i + 1];
            if (nextSeg && /^[a-z0-9-]+$/i.test(nextSeg)) {
                return { type, id: nextSeg };
            }
        }
    } catch { /* ignore */ }
    return null;
}
