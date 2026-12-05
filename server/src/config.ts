import 'dotenv/config';

export const config = {
    port: parseInt(process.env.PORT || '3000'),
    nodeEnv: process.env.NODE_ENV || 'development',

    // R2
    r2: {
        accountId: process.env.R2_ACCOUNT_ID!,
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
        bucket: process.env.R2_BUCKET || 'arcod-downloads',
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        publicUrl: process.env.R2_PUBLIC_URL || 'https://dl.arcod.xyz',
    },

    // Supabase Auth
    supabase: {
        url: process.env.SUPABASE_URL || '',
        jwtSecret: process.env.SUPABASE_JWT_SECRET || '',
    },

    // Google OAuth
    google: {
        clientId: process.env.GOOGLE_CLIENT_ID || '1012349904662-ugvkb65ndmi8fcq4r69aaklcngahpoh0.apps.googleusercontent.com',
        clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    },

    // Qobuz
    qobuz: {
        appId: process.env.QOBUZ_APP_ID || '',
        secret: process.env.QOBUZ_SECRET || '',
    },

    // Public base URL of this API (used to build absolute stream URLs)
    apiPublicUrl: (process.env.API_PUBLIC_URL || 'https://api.arcod.xyz').replace(/\/+$/, ''),

    security: {
        allowedOrigins: (process.env.ALLOWED_ORIGINS || 'https://arcod.xyz,https://www.arcod.xyz,https://player.arcod.xyz,https://forum.arcod.xyz')
            .split(',')
            .map(origin => origin.trim().replace(/\/+$/, '').toLowerCase())
            .filter(Boolean),
        proxySecret: process.env.API_PROXY_SECRET || '',
        proxyMaxSkewSeconds: parseInt(process.env.API_PROXY_MAX_SKEW_SECONDS || '120'),
        globalPerIpPerMinute: parseInt(process.env.GLOBAL_IP_PER_MINUTE || '600'),
        globalPerIpPerHour: parseInt(process.env.GLOBAL_IP_PER_HOUR || '12000'),
        stashApiKey: process.env.STASH_API_KEY || '',
    },

    // Secure streaming (ARCOD ↔ Stash). Bytes are proxied through ARCOD; the
    // Qobuz CDN URL is never exposed. Access is gated by a short-lived signed ticket.
    stream: {
        secret: process.env.STREAM_SECRET || '',
        ticketTtlSec: 600,          // must survive the full track + seeks (browser re-requests the same URL)
        hourlyLimit: 120,           // stream-starts per user / hour (generous — an album is ~12)
        dailyLimit: 1000,           // stream-starts per user / day
        rapidPerMin: 40,            // > this many starts in 60s = rapid-fire abuse guard
        maxConcurrentPerUser: 4,    // simultaneous active streams per user
        allowedQualities: [5, 6, 7, 27] as number[],
    },

    sonos: {
        enabled: process.env.SONOS_SERVER_CONTROL_ENABLED === 'true',
        allowedIps: (process.env.SONOS_ALLOWED_IPS || '')
            .split(',')
            .map(ip => ip.trim())
            .filter(Boolean),
    },

    // Qobuz catalog search. This protects auth tokens from scripts that call
    // /v2/search directly; normal users now search manually with Enter/button.
    search: {
        perUserPerMinute: parseInt(process.env.SEARCH_USER_PER_MINUTE || '14'),
        perUserPerHour: parseInt(process.env.SEARCH_USER_PER_HOUR || '120'),
        perIpPerMinute: parseInt(process.env.SEARCH_IP_PER_MINUTE || '14'),
        perIpPerHour: parseInt(process.env.SEARCH_IP_PER_HOUR || '160'),
        prefixWindowMs: parseInt(process.env.SEARCH_PREFIX_WINDOW_MS || String(20 * 1000)),
        prefixDistinctLimit: parseInt(process.env.SEARCH_PREFIX_DISTINCT_LIMIT || '4'),
        disposablePerMinute: parseInt(process.env.SEARCH_DISPOSABLE_PER_MINUTE || '4'),
        disposablePerHour: parseInt(process.env.SEARCH_DISPOSABLE_PER_HOUR || '30'),
        disposableDomains: (process.env.SEARCH_DISPOSABLE_DOMAINS || 'vtmpj.net')
            .split(',')
            .map(domain => domain.trim().toLowerCase())
            .filter(Boolean),
        autobanPerMinute: parseInt(process.env.SEARCH_AUTOBAN_PER_MINUTE || '30'),
        tempBanDurationMs: parseInt(process.env.SEARCH_TEMP_BAN_MS || String(30 * 60 * 1000)),
    },

    catalogLimits: {
        defaultUserPerMinute: parseInt(process.env.CATALOG_USER_PER_MINUTE || '40'),
        defaultUserPerHour: parseInt(process.env.CATALOG_USER_PER_HOUR || '700'),
        defaultIpPerMinute: parseInt(process.env.CATALOG_IP_PER_MINUTE || '90'),
        defaultIpPerHour: parseInt(process.env.CATALOG_IP_PER_HOUR || '1400'),
        albumUserPerMinute: parseInt(process.env.ALBUM_USER_PER_MINUTE || '20'),
        albumUserPerHour: parseInt(process.env.ALBUM_USER_PER_HOUR || '350'),
        albumIpPerMinute: parseInt(process.env.ALBUM_IP_PER_MINUTE || '45'),
        albumIpPerHour: parseInt(process.env.ALBUM_IP_PER_HOUR || '900'),
        streamResolveUserPerMinute: parseInt(process.env.STREAM_RESOLVE_USER_PER_MINUTE || '60'),
        streamResolveUserPerHour: parseInt(process.env.STREAM_RESOLVE_USER_PER_HOUR || '600'),
        streamResolveIpPerMinute: parseInt(process.env.STREAM_RESOLVE_IP_PER_MINUTE || '160'),
        streamResolveIpPerHour: parseInt(process.env.STREAM_RESOLVE_IP_PER_HOUR || '1800'),
        tempBanDurationMs: parseInt(process.env.CATALOG_TEMP_BAN_MS || String(30 * 60 * 1000)),
    },

    stashLimits: {
        searchUserPerMinute: parseInt(process.env.STASH_SEARCH_USER_PER_MINUTE || '12'),
        searchUserPerHour: parseInt(process.env.STASH_SEARCH_USER_PER_HOUR || '150'),
        searchIpPerMinute: parseInt(process.env.STASH_SEARCH_IP_PER_MINUTE || '120'),
        searchIpPerHour: parseInt(process.env.STASH_SEARCH_IP_PER_HOUR || '3000'),
        albumUserPerMinute: parseInt(process.env.STASH_ALBUM_USER_PER_MINUTE || '60'),
        albumUserPerHour: parseInt(process.env.STASH_ALBUM_USER_PER_HOUR || '900'),
        albumIpPerMinute: parseInt(process.env.STASH_ALBUM_IP_PER_MINUTE || '300'),
        albumIpPerHour: parseInt(process.env.STASH_ALBUM_IP_PER_HOUR || '6000'),
        streamUserPerMinute: parseInt(process.env.STASH_STREAM_USER_PER_MINUTE || '120'),
        streamUserPerHour: parseInt(process.env.STASH_STREAM_USER_PER_HOUR || '1200'),
        streamIpPerMinute: parseInt(process.env.STASH_STREAM_IP_PER_MINUTE || '600'),
        streamIpPerHour: parseInt(process.env.STASH_STREAM_IP_PER_HOUR || '12000'),
    },

    // Worker
    worker: {
        apiKey: process.env.WORKER_API_KEY || '',
        leaseTimeoutMs: 5 * 60 * 1000,
        ipPerMinute: parseInt(process.env.WORKER_IP_PER_MINUTE || '120'),
        ipPerHour: parseInt(process.env.WORKER_IP_PER_HOUR || '4000'),
        autobanIpPerMinute: parseInt(process.env.WORKER_AUTOBAN_IP_PER_MINUTE || '400'),
        allowedIps: (process.env.WORKER_ALLOWED_IPS || '')
            .split(',')
            .map(ip => ip.trim())
            .filter(Boolean),
    },

    // DB
    dbPath: process.env.DB_PATH || './data/arcod.db',

    // Limits
    // Files are temporary (24h auth, 2h guest) — no storage limit needed
    guestHourlyLimit: 3,
    guestTracksPerHourLimit: 50,
    guestConcurrentLimit: 2,
    guestReleaseTrackLimit: 20,
    authUserHourlyLimit: 120,
    authUserDailyLimit: 600,
    // Counted in tracks, not albums: at ~12 tracks per album the old 300/hour stopped a
    // single artist discography, so ordinary users were being cut off mid-download.
    authUserTracksHourlyLimit: 600,
    authUserTracksDailyLimit: 2400,
    authUserConcurrentLimit: 15,
    ipHourlyLimit: 30,
    autobanHourlyThreshold: 50,
    autobanDailyThreshold: 200,
    autobanRapidThreshold: 40,
    rapidWindowMs: 5 * 60 * 1000,
    tempBanDurationMs: 15 * 60 * 1000,
};
