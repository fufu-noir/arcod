import 'dotenv/config';

// Generic label used in process title and sparse log lines.
export const SERVICE_LABEL = process.env.SERVICE_LABEL || 'pipeline';

export const config = {
    server: {
        url: process.env.SERVER_URL || '',
        apiKey: process.env.WORKER_API_KEY || '',
    },
    workerId: process.env.WORKER_ID || `node-${Date.now()}`,

    ssh: {
        user: process.env.SSH_USER || 'root',
        host: process.env.SSH_HOST || '',
        port: parseInt(process.env.SSH_PORT || '22'),
        password: process.env.SSH_PASSWORD || '',
        socksPort: parseInt(process.env.SOCKS_PORT || '41080'),
    },

    upstream: {
        appId: process.env.UPSTREAM_APP_ID || process.env.QOBUZ_APP_ID || '',
        secret: process.env.UPSTREAM_SECRET || process.env.QOBUZ_SECRET || '',
    },

    r2: {
        accountId: process.env.R2_ACCOUNT_ID || '',
        accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
        bucket: process.env.R2_BUCKET || '',
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        publicUrl: process.env.R2_PUBLIC_URL || '',
    },

    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || '3000'),
    claimCount: parseInt(process.env.CLAIM_COUNT || '4'),
    maxTracks: process.env.MAX_TRACKS ? parseInt(process.env.MAX_TRACKS) : undefined,
    minTracks: process.env.MIN_TRACKS ? parseInt(process.env.MIN_TRACKS) : undefined,
    trackConcurrency: parseInt(process.env.TRACK_CONCURRENCY || '4'),
    heartbeatIntervalMs: 60_000,
};
