/**
 * sqlite database client
 */
import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { config } from '../config.js';
import fs from 'fs';
import path from 'path';

// Ensure the data directory exists
const dbDir = path.dirname(config.dbPath);
if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
}

const db: DatabaseType = new Database(config.dbPath);

// Enable WAL mode for better concurrent performance
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

// Initialize schema
db.exec(`
  -- Downloads V2 (replaces qobuz-downloads-v2)
  CREATE TABLE IF NOT EXISTS downloads (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    userEmail TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    progress INTEGER DEFAULT 0,
    description TEXT DEFAULT '',
    error TEXT,

    albumId TEXT NOT NULL,
    trackId TEXT,
    albumTitle TEXT NOT NULL,
    artistName TEXT NOT NULL,
    artistId TEXT DEFAULT '',
    coverUrl TEXT DEFAULT '',
    releaseDate TEXT,
    tracksCount INTEGER DEFAULT 0,

    quality INTEGER DEFAULT 27,
    format TEXT DEFAULT 'FLAC',
    bitrate INTEGER,
    embedLyrics INTEGER DEFAULT 1,
    lyricsMode TEXT DEFAULT 'embed',
    downloadBooklet INTEGER DEFAULT 1,
    attachCover INTEGER DEFAULT 1,
    zipName TEXT,
    trackName TEXT,
    source TEXT DEFAULT 'qobuz',
    localSequence INTEGER DEFAULT NULL,
    downloadAccessToken TEXT,

    fileName TEXT,
    fileSize INTEGER,
    downloadUrl TEXT,
    guestDownloadIssuedAt TEXT,
    guestDeleteAfter TEXT,

    country TEXT,
    ip TEXT,
    createdAt TEXT DEFAULT (datetime('now')),
    updatedAt TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_downloads_userId ON downloads(userId, createdAt);
  CREATE INDEX IF NOT EXISTS idx_downloads_userEmail ON downloads(userEmail, createdAt);
  CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status, createdAt);
  CREATE INDEX IF NOT EXISTS idx_downloads_status_updated ON downloads(status, updatedAt);
  CREATE INDEX IF NOT EXISTS idx_downloads_createdAt ON downloads(createdAt DESC);

  -- Users table for self-hosted authentication
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    encryptedPassword TEXT,
    displayName TEXT,
    avatarUrl TEXT,
    role TEXT DEFAULT 'user',
    provider TEXT DEFAULT 'email',
    emailVerified INTEGER DEFAULT 1,
    createdAt TEXT DEFAULT (datetime('now')),
    updatedAt TEXT DEFAULT (datetime('now')),
    lastSignInAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

  -- Separate tables keep this migration additive for existing local accounts.
  CREATE TABLE IF NOT EXISTS user_auth_versions (
    userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    tokenHash TEXT PRIMARY KEY,
    userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    authVersion INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(userId);
  CREATE INDEX IF NOT EXISTS idx_password_resets_expiry ON password_resets(expiresAt);
  CREATE TABLE IF NOT EXISTS password_reset_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_password_reset_limits_expiry ON password_reset_limits(expiresAt);

  -- Blocked IPs (replaces qobuz-blocked-ips)
  CREATE TABLE IF NOT EXISTS blocked_ips (
    ip TEXT PRIMARY KEY,
    originalIp TEXT,
    blockType TEXT DEFAULT 'ip',
    reason TEXT,
    blockedAt TEXT DEFAULT (datetime('now')),
    blockedBy TEXT DEFAULT 'system',
    expiresAt TEXT,
    permanent INTEGER DEFAULT 0,
    autoban INTEGER DEFAULT 0
  );

  -- Rate limited IPs (replaces qobuz-rate-limited-ips)
  CREATE TABLE IF NOT EXISTS rate_limited_ips (
    ip TEXT PRIMARY KEY,
    originalIp TEXT,
    maxDownloadsPerHour INTEGER DEFAULT 10,
    reason TEXT,
    createdAt TEXT DEFAULT (datetime('now')),
    createdBy TEXT DEFAULT 'system'
  );

  -- Admin-managed API allowlist for local/dev access.
  CREATE TABLE IF NOT EXISTS api_allowlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK(type IN ('ip', 'origin')),
    value TEXT NOT NULL,
    normalizedValue TEXT NOT NULL,
    reason TEXT,
    createdAt TEXT DEFAULT (datetime('now')),
    createdBy TEXT DEFAULT 'admin',
    UNIQUE(type, normalizedValue)
  );

  -- Routing config (admin-managed download routing)
  CREATE TABLE IF NOT EXISTS routing_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Guest rate limits (replaces qobuz-guest-downloads)
  CREATE TABLE IF NOT EXISTS guest_limits (
    id TEXT PRIMARY KEY,
    ip TEXT NOT NULL,
    hourKey TEXT NOT NULL,
    count INTEGER DEFAULT 0,
    createdAt TEXT DEFAULT (datetime('now')),
    updatedAt TEXT DEFAULT (datetime('now'))
  );

  -- URL rate limits (replaces qobuz-url-rate-limits)
  CREATE TABLE IF NOT EXISTS url_rate_limits (
    pk TEXT PRIMARY KEY,
    minuteCount INTEGER DEFAULT 0,
    minuteWindow TEXT,
    hourCount INTEGER DEFAULT 0,
    hourWindow TEXT,
    dayCount INTEGER DEFAULT 0,
    dayWindow TEXT,
    updatedAt TEXT DEFAULT (datetime('now'))
  );

  -- Artist image cache (Spotify)
  CREATE TABLE IF NOT EXISTS artist_images (
    lookupKey TEXT PRIMARY KEY,
    artistName TEXT NOT NULL,
    imageUrl TEXT,
    cachedAt INTEGER NOT NULL
  );

  -- Persistent Qobuz metadata cache. Audio URLs are intentionally never cached.
  CREATE TABLE IF NOT EXISTS qobuz_response_cache (
    cacheKey TEXT PRIMARY KEY,
    responseJson TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    lastHitAt INTEGER,
    hitCount INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_qobuz_response_cache_expiresAt
    ON qobuz_response_cache(expiresAt);

  -- Resolved Qobuz CDN URLs. Kept apart from the metadata cache because these are signed,
  -- short-lived and account-bound. Persisted so a restart doesn't throw away a warm cache
  -- and force every track to be resolved against Qobuz again.
  CREATE TABLE IF NOT EXISTS qobuz_stream_url_cache (
    cacheKey TEXT PRIMARY KEY,
    payloadJson TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    lastHitAt INTEGER,
    hitCount INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_qobuz_stream_url_cache_expiresAt
    ON qobuz_stream_url_cache(expiresAt);

  -- Polls (replaces qobuz-polls)
  CREATE TABLE IF NOT EXISTS polls (
    pk TEXT NOT NULL,
    sk TEXT NOT NULL,
    data TEXT,
    pollId TEXT,
    userId TEXT,
    userEmail TEXT,
    optionId TEXT,
    totalVotes INTEGER DEFAULT 0,
    createdAt TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (pk, sk)
  );
`);

try { db.exec("ALTER TABLE blocked_ips ADD COLUMN blockType TEXT DEFAULT 'ip'"); } catch { /* column already exists */ }

// User rate limits table
db.exec(`
  CREATE TABLE IF NOT EXISTS user_rate_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identifier TEXT NOT NULL,
    identifierType TEXT NOT NULL DEFAULT 'email',
    limitType TEXT NOT NULL DEFAULT 'jobs',
    maxPerWindow INTEGER NOT NULL DEFAULT 50,
    windowHours INTEGER NOT NULL DEFAULT 1,
    reason TEXT,
    createdAt TEXT DEFAULT (datetime('now')),
    createdBy TEXT DEFAULT 'admin',
    UNIQUE(identifier, limitType)
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS blocked_users (
    identifier TEXT PRIMARY KEY,
    identifierType TEXT NOT NULL DEFAULT 'email',
    reason TEXT,
    blockedAt TEXT DEFAULT (datetime('now')),
    blockedBy TEXT DEFAULT 'admin',
    expiresAt TEXT,
    permanent INTEGER DEFAULT 1
  );
`);

// Qobuz tokens table — encrypted at rest
db.exec(`
  CREATE TABLE IF NOT EXISTS qobuz_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tokenHash TEXT NOT NULL UNIQUE,
    tokenEncrypted TEXT NOT NULL,
    label TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1,
    failCount INTEGER DEFAULT 0,
    queueOrder INTEGER DEFAULT 0,
    status TEXT DEFAULT 'standby',
    lastCheckAt TEXT,
    lastCheckStatus TEXT,
    lastCheckMessage TEXT,
    lastUsedAt TEXT,
    lastFailAt TEXT,
    createdAt TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS qobuz_token_stats (
    tokenHash TEXT NOT NULL,
    requestType TEXT NOT NULL,
    dateKey TEXT NOT NULL,
    count INTEGER DEFAULT 0,
    PRIMARY KEY (tokenHash, requestType, dateKey)
  );

  -- Qobuz request telemetry for admin abuse monitoring.
  CREATE TABLE IF NOT EXISTS qobuz_request_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    requestType TEXT NOT NULL,
    qobuzPath TEXT,
    appRoute TEXT,
    userId TEXT,
    userEmail TEXT,
    ip TEXT,
    country TEXT,
    query TEXT,
    tokenHash TEXT,
    status TEXT NOT NULL DEFAULT 'success',
    httpStatus INTEGER,
    durationMs INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_qobuz_events_createdAt ON qobuz_request_events(createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_qobuz_events_ip_createdAt ON qobuz_request_events(ip, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_qobuz_events_user_createdAt ON qobuz_request_events(userEmail, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_qobuz_events_userId_createdAt ON qobuz_request_events(userId, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_qobuz_events_type_createdAt ON qobuz_request_events(requestType, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_qobuz_events_token_createdAt ON qobuz_request_events(tokenHash, createdAt DESC);
`);

// Migrations for existing databases
// Serialize the schema check and ALTER across concurrent starts. Unexpected database
// errors must abort startup, not silently leave local tracking without its sequence.
db.transaction(() => {
    const columns = db.pragma('table_info(downloads)') as { name: string }[];
    if (!columns.some(column => column.name === 'localSequence')) {
        db.exec('ALTER TABLE downloads ADD COLUMN localSequence INTEGER DEFAULT NULL');
    }
}).immediate();
try { db.exec('ALTER TABLE downloads ADD COLUMN downloadBooklet INTEGER DEFAULT 1'); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE downloads ADD COLUMN attachCover INTEGER DEFAULT 1'); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE downloads ADD COLUMN claimedBy TEXT DEFAULT NULL'); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE downloads ADD COLUMN claimedAt TEXT DEFAULT NULL'); } catch { /* column already exists */ }
db.exec('CREATE INDEX IF NOT EXISTS idx_downloads_claimedBy ON downloads(claimedBy, status)');
try { db.exec('ALTER TABLE qobuz_tokens ADD COLUMN queueOrder INTEGER DEFAULT 0'); } catch { /* column already exists */ }
try { db.exec("ALTER TABLE qobuz_tokens ADD COLUMN status TEXT DEFAULT 'standby'"); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE qobuz_tokens ADD COLUMN lastCheckAt TEXT'); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE qobuz_tokens ADD COLUMN lastCheckStatus TEXT'); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE qobuz_tokens ADD COLUMN lastCheckMessage TEXT'); } catch { /* column already exists */ }
try { db.exec("ALTER TABLE qobuz_tokens ADD COLUMN egressRoute TEXT DEFAULT 'local'"); } catch { /* column already exists */ }
try { db.exec('ALTER TABLE qobuz_tokens ADD COLUMN appCredentialId INTEGER DEFAULT NULL'); } catch { /* column already exists */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS qobuz_app_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    appId TEXT NOT NULL,
    appSecret TEXT NOT NULL,
    label TEXT DEFAULT '',
    createdAt TEXT DEFAULT (datetime('now'))
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_qobuz_tokens_queue ON qobuz_tokens(enabled, status, queueOrder, id)');
db.exec(`
  UPDATE qobuz_tokens
  SET queueOrder = id
  WHERE queueOrder IS NULL OR queueOrder = 0
`);
db.exec(`
  UPDATE qobuz_tokens
  SET status = CASE
    WHEN enabled = 0 THEN 'disabled'
    WHEN failCount > 0 THEN 'failed'
    ELSE 'standby'
  END
  WHERE status IS NULL OR status = ''
`);

export default db;

// ======================== Download Helpers ========================

export function createDownload(job: any): void {
    const stmt = db.prepare(`
    INSERT INTO downloads (id, userId, userEmail, status, progress, description,
      albumId, trackId, albumTitle, artistName, artistId, coverUrl, releaseDate, tracksCount,
      quality, format, bitrate, embedLyrics, lyricsMode, downloadBooklet, attachCover, zipName, trackName, source,
      downloadAccessToken, country, ip, createdAt, updatedAt)
    VALUES (@id, @userId, @userEmail, @status, @progress, @description,
      @albumId, @trackId, @albumTitle, @artistName, @artistId, @coverUrl, @releaseDate, @tracksCount,
      @quality, @format, @bitrate, @embedLyrics, @lyricsMode, @downloadBooklet, @attachCover, @zipName, @trackName, @source,
      @downloadAccessToken, @country, @ip, @createdAt, @updatedAt)
  `);
    stmt.run({
        ...job,
        embedLyrics: job.embedLyrics ? 1 : 0,
        downloadBooklet: job.downloadBooklet !== false ? 1 : 0,
        attachCover: job.attachCover !== false ? 1 : 0,
        trackId: job.trackId || null,
        bitrate: job.bitrate || null,
        zipName: job.zipName || null,
        trackName: job.trackName || null,
        releaseDate: job.releaseDate || null,
        country: job.country || null,
        ip: job.ip || null,
    });
}

export function createCompletedLocalDownload(job: any): void {
    const now = job.createdAt || new Date().toISOString();
    createDownload({
        ...job,
        status: 'completed',
        progress: 100,
        description: 'Downloaded locally',
        downloadAccessToken: null,
        createdAt: now,
        updatedAt: now,
    });
    updateDownload(job.id, {
        fileName: job.fileName || null,
        fileSize: job.fileSize || null,
        downloadUrl: null,
    });
}

export function getDownload(id: string): any | null {
    const row = db.prepare('SELECT * FROM downloads WHERE id = ?').get(id) as any;
    if (!row) return null;
    row.embedLyrics = !!row.embedLyrics;
    return row;
}

const DOWNLOAD_MUTABLE_COLUMNS = new Set([
    'status', 'progress', 'description', 'error',
    'albumId', 'trackId', 'albumTitle', 'artistName', 'artistId', 'coverUrl', 'releaseDate', 'tracksCount',
    'quality', 'format', 'bitrate', 'embedLyrics', 'lyricsMode', 'downloadBooklet', 'attachCover',
    'zipName', 'trackName', 'source', 'fileName', 'fileSize', 'downloadUrl',
    'guestDownloadIssuedAt', 'guestDeleteAfter', 'country', 'claimedBy', 'claimedAt', 'updatedAt',
]);

export function updateDownload(id: string, updates: Record<string, any>): void {
    updates.updatedAt = new Date().toISOString();
    const keys = Object.keys(updates).filter(k => updates[k] !== undefined);
    if (keys.length === 0) return;
    const invalidKey = keys.find(key => !DOWNLOAD_MUTABLE_COLUMNS.has(key));
    if (invalidKey) throw new Error(`Invalid download update field: ${invalidKey}`);

    const sanitized: Record<string, any> = { id };
    for (const k of keys) {
        const v = updates[k];
        if (typeof v === 'boolean') sanitized[k] = v ? 1 : 0;
        else if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') sanitized[k] = v;
        else if (Buffer.isBuffer(v)) sanitized[k] = v;
        else sanitized[k] = String(v);
    }

    const setClauses = keys.map(k => `"${k}" = @${k}`).join(', ');
    const stmt = db.prepare(`UPDATE downloads SET ${setClauses} WHERE id = @id`);
    stmt.run(sanitized);
}

export function deleteDownload(id: string): void {
    db.prepare('DELETE FROM downloads WHERE id = ?').run(id);
}

export function deleteDownloadsByEmail(email: string): number {
    return db.prepare('DELETE FROM downloads WHERE userEmail = ?').run(email).changes;
}

export function getDownloadsByEmail(email: string, limit = 100): any[] {
    return db.prepare(
        'SELECT * FROM downloads WHERE userEmail = ? ORDER BY createdAt DESC LIMIT ?'
    ).all(email, limit).map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

export function getDownloadsByUserId(userId: string, limit = 100): any[] {
    return db.prepare(
        'SELECT * FROM downloads WHERE userId = ? ORDER BY createdAt DESC LIMIT ?'
    ).all(userId, limit).map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

export function countUserDownloadsSince(userId: string, since: string): number {
    const result = db.prepare(
        'SELECT COUNT(*) as count FROM downloads WHERE userId = ? AND createdAt >= ?'
    ).get(userId, since) as any;
    return result?.count || 0;
}

export function countUserTracksSince(userId: string, since: string): number {
    const result = db.prepare(
        'SELECT COALESCE(SUM(CASE WHEN tracksCount > 0 THEN tracksCount ELSE 1 END), 0) as total FROM downloads WHERE userId = ? AND createdAt >= ?'
    ).get(userId, since) as any;
    return result?.total || 0;
}

export function countActiveJobsForUser(userId: string): number {
    const now = Date.now();
    const lookbackSince = new Date(now - 60 * 60 * 1000).toISOString();

    const rows = db.prepare(`
    SELECT id, status, createdAt, updatedAt FROM downloads
    WHERE userId = ? AND createdAt >= ? AND status IN ('pending', 'processing', 'downloading')
      AND source IS NOT 'qobuz-local'
  `).all(userId, lookbackSince) as any[];

    let count = 0;
    for (const row of rows) {
        const updatedMs = new Date(row.updatedAt || row.createdAt).getTime();

        // Auto-fail active jobs with no progress for 30+ min (covers both VPS and worker jobs)
        if ((row.status === 'processing' || row.status === 'downloading') && now - updatedMs > 30 * 60 * 1000) {
            updateDownload(row.id, { status: 'failed', description: 'Job timed out', error: 'Stale active job' });
            continue;
        }
        count++;
    }
    return count;
}

export function findActiveDownloadForUser(params: {
    userId: string; albumId: string; trackId?: string | null;
    format: string; quality: number; bitrate?: number | null; source?: string;
}): any | null {
    const rows = db.prepare(`
    SELECT * FROM downloads
    WHERE userId = ? AND albumId = ? AND status IN ('pending', 'processing', 'downloading')
    ORDER BY createdAt DESC LIMIT 10
  `).all(params.userId, params.albumId) as any[];

    for (const row of rows) {
        if ((params.trackId || null) !== (row.trackId || null)) continue;
        if (params.format !== row.format) continue;
        if (params.quality !== row.quality) continue;
        if ((params.bitrate || null) !== (row.bitrate || null)) continue;
        if ((params.source || 'qobuz') !== (row.source || 'qobuz')) continue;
        row.embedLyrics = !!row.embedLyrics;
        return row;
    }
    return null;
}

export function findPreviousDownloadForUser(params: {
    userId: string; albumId: string; trackId?: string | null;
    format: string; quality: number; bitrate?: number | null; source?: string;
}): any | null {
    const rows = db.prepare(`
    SELECT * FROM downloads
    WHERE userId = ? AND albumId = ? AND status IN ('failed', 'cancelled')
    ORDER BY createdAt DESC LIMIT 10
  `).all(params.userId, params.albumId) as any[];

    for (const row of rows) {
        if ((params.trackId || null) !== (row.trackId || null)) continue;
        if (params.format !== row.format) continue;
        if (params.quality !== row.quality) continue;
        if ((params.bitrate || null) !== (row.bitrate || null)) continue;
        if ((params.source || 'qobuz') !== (row.source || 'qobuz')) continue;
        row.embedLyrics = !!row.embedLyrics;
        return row;
    }
    return null;
}

export function findReusableCompletedDownloadForUser(params: {
    userId: string; albumId: string; trackId?: string | null;
    format: string; quality: number; bitrate?: number | null; source?: string;
}): any | null {
    const rows = db.prepare(`
    SELECT * FROM downloads
    WHERE userId = ? AND albumId = ? AND status = 'completed'
    ORDER BY createdAt DESC LIMIT 10
  `).all(params.userId, params.albumId) as any[];

    for (const row of rows) {
        if ((params.trackId || null) !== (row.trackId || null)) continue;
        if (params.format !== row.format) continue;
        if (params.quality !== row.quality) continue;
        if ((params.bitrate || null) !== (row.bitrate || null)) continue;
        if ((params.source || 'qobuz') !== (row.source || 'qobuz')) continue;
        row.embedLyrics = !!row.embedLyrics;
        return row;
    }
    return null;
}

export function getUserStorageUsed(email: string): number {
    const result = db.prepare(`
    SELECT COALESCE(SUM(fileSize), 0) as total FROM downloads
    WHERE userEmail = ? AND status = 'completed' AND downloadUrl IS NOT NULL AND fileSize > 0
  `).get(email) as any;
    return result?.total || 0;
}

export function getPendingDownloads(): any[] {
    return db.prepare(
        "SELECT * FROM downloads WHERE status = 'pending' AND source IS NOT 'qobuz-local' AND claimedBy IS NULL AND createdAt > datetime('now', '-24 hours') ORDER BY createdAt ASC"
    ).all().map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

export function claimJobsForWorker(workerId: string, count: number, maxTracks?: number, minTracks?: number): any[] {
    const now = new Date().toISOString();
    let trackFilter = '';
    const filterParams: number[] = [];
    if (maxTracks != null) {
        trackFilter += ' AND (trackId IS NOT NULL OR tracksCount <= ?)';
        filterParams.push(maxTracks);
    }
    if (minTracks != null) {
        trackFilter += ' AND (trackId IS NULL AND tracksCount >= ?)';
        filterParams.push(minTracks);
    }
    db.prepare(`
        UPDATE downloads SET claimedBy = ?, claimedAt = ?, status = 'processing',
        description = 'Claimed by worker', updatedAt = ?
        WHERE id IN (
            SELECT id FROM downloads WHERE status = 'pending' AND source IS NOT 'qobuz-local' AND claimedBy IS NULL ${trackFilter}
            ORDER BY createdAt ASC LIMIT ?
        )
    `).run(workerId, now, now, ...filterParams, count);
    return db.prepare(
        "SELECT * FROM downloads WHERE claimedBy = ? AND claimedAt = ? AND source IS NOT 'qobuz-local'"
    ).all(workerId, now).map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

export function releaseWorkerJobs(workerId: string, jobIds?: string[]): number {
    if (jobIds && jobIds.length > 0) {
        const placeholders = jobIds.map(() => '?').join(',');
        return db.prepare(
            `UPDATE downloads SET claimedBy = NULL, claimedAt = NULL, status = 'pending',
             description = 'Queued...', progress = 0, updatedAt = datetime('now')
             WHERE claimedBy = ? AND source IS NOT 'qobuz-local' AND id IN (${placeholders})`
        ).run(workerId, ...jobIds).changes;
    }
    return db.prepare(
        "UPDATE downloads SET claimedBy = NULL, claimedAt = NULL, status = 'pending', description = 'Queued...', progress = 0, updatedAt = datetime('now') WHERE claimedBy = ? AND source IS NOT 'qobuz-local' AND status IN ('processing', 'downloading')"
    ).run(workerId).changes;
}

export function refreshWorkerLease(workerId: string, jobIds: string[]): number {
    if (jobIds.length === 0) return 0;
    const placeholders = jobIds.map(() => '?').join(',');
    return db.prepare(
        `UPDATE downloads SET claimedAt = datetime('now'), updatedAt = datetime('now')
         WHERE claimedBy = ? AND source IS NOT 'qobuz-local' AND id IN (${placeholders})`
    ).run(workerId, ...jobIds).changes;
}

export function releaseExpiredWorkerJobs(leaseTimeoutMs: number): number {
    return db.prepare(
        `UPDATE downloads SET claimedBy = NULL, claimedAt = NULL, status = 'pending',
         description = 'Queued...', progress = 0, updatedAt = datetime('now')
         WHERE claimedBy IS NOT NULL AND source IS NOT 'qobuz-local' AND status IN ('processing', 'downloading')
         AND (strftime('%s','now') - strftime('%s', updatedAt)) * 1000 > ?`
    ).run(leaseTimeoutMs).changes;
}

export function resetOrphanedActiveJobs(): number {
    // Fail jobs that have been active for more than 2 hours — they're unrecoverable
    db.prepare(
        "UPDATE downloads SET status='failed', description='Job timed out', error='Orphaned: active for 2+ hours at restart', updatedAt=datetime('now') WHERE status IN ('processing', 'downloading') AND source IS NOT 'qobuz-local' AND (strftime('%s','now') - strftime('%s', createdAt)) > 7200"
    ).run();
    // Reset only recent jobs (< 2h old) back to pending
    const result = db.prepare(
        "UPDATE downloads SET status='pending', description='Queued...', progress=0, updatedAt=datetime('now') WHERE status IN ('processing', 'downloading') AND source IS NOT 'qobuz-local'"
    ).run();
    // Release claimedBy on any pending jobs that are still marked as claimed (orphaned from crash)
    db.prepare(
        "UPDATE downloads SET claimedBy=NULL, claimedAt=NULL WHERE status='pending' AND claimedBy IS NOT NULL AND source IS NOT 'qobuz-local'"
    ).run();
    return result.changes;
}

export function failStaleActiveJobs(thresholdMs: number = 10 * 60 * 1000): number {
    const result = db.prepare(
        "UPDATE downloads SET status='failed', description='Job timed out', error='No progress for 10+ minutes', updatedAt=datetime('now') WHERE status IN ('processing', 'downloading') AND source IS NOT 'qobuz-local' AND (strftime('%s','now') - strftime('%s', updatedAt)) * 1000 > ?"
    ).run(thresholdMs);
    return result.changes;
}

export function failStaleLocalDownloads(): number {
    // Local rows only record browser activity: interruption is terminal, never a
    // reason to enqueue cloud work. Include malformed pending locals defensively.
    return db.prepare(`
        UPDATE downloads
        SET status = 'failed', description = 'Local download interrupted',
            error = 'No local heartbeat for 15 minutes', updatedAt = datetime('now')
        WHERE source = 'qobuz-local' AND status IN ('pending', 'processing', 'downloading')
          AND julianday(updatedAt) < julianday('now', '-15 minutes')
    `).run().changes;
}

export function getAllDownloadsForAdmin(): any[] {
    // Active jobs must not disappear behind the bounded terminal history. The
    // disjoint status sets make UNION ALL safe without dropping or duplicating jobs.
    return db.prepare(`
        SELECT * FROM (
            SELECT * FROM downloads WHERE status IN ('pending', 'processing', 'downloading', 'queued')
            UNION ALL
            SELECT * FROM (
                SELECT * FROM downloads WHERE status IN ('completed', 'failed', 'cancelled')
                  AND createdAt >= datetime('now', '-25 hours')
                  AND julianday(createdAt) > julianday('now', '-24 hours')
                ORDER BY julianday(createdAt) DESC, id DESC LIMIT 200
            )
        ) ORDER BY julianday(createdAt) DESC, id DESC
    `).all().map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

// ======================== Blocked IPs ========================

function normalizeIPKey(ip: string): string {
    return String(ip || '').trim().replace(/\./g, '_');
}

function normalizeIPPattern(pattern: string): string {
    return String(pattern || '').trim();
}

function ipPatternToRegex(pattern: string): RegExp | null {
    const normalized = normalizeIPPattern(pattern).replace(/_/g, '.');
    if (!normalized || normalized.includes('/')) return null;
    const escaped = normalized
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    try {
        return new RegExp(`^${escaped}$`, 'i');
    } catch {
        return null;
    }
}

function ipv4ToBigInt(ip: string): bigint | null {
    const parts = ip.split('.').map(part => Number(part));
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    return parts.reduce((acc, part) => (acc << 8n) + BigInt(part), 0n);
}

function ipv6ToBigInt(ip: string): bigint | null {
    const value = ip.split('%')[0].toLowerCase();
    const [leftRaw, rightRaw = ''] = value.split('::');
    if (value.split('::').length > 2) return null;
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (!value.includes('::') && missing !== 0)) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;
    let result = 0n;
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        result = (result << 16n) + BigInt(parseInt(group, 16));
    }
    return result;
}

function ipToBigIntValue(ip: string): { value: bigint; bits: 32 | 128; version: 4 | 6 } | null {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
        const value = ipv4ToBigInt(ip);
        return value == null ? null : { value, bits: 32, version: 4 };
    }
    if (ip.includes(':')) {
        const value = ipv6ToBigInt(ip);
        return value == null ? null : { value, bits: 128, version: 6 };
    }
    return null;
}

function cidrContainsIP(ip: string, cidr: string): boolean {
    const [rangeIp, prefixRaw] = cidr.split('/');
    const ipParsed = ipToBigIntValue(ip);
    const rangeParsed = ipToBigIntValue(rangeIp);
    const prefix = Number(prefixRaw);
    if (!ipParsed || !rangeParsed || ipParsed.version !== rangeParsed.version) return false;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > ipParsed.bits) return false;
    const shift = BigInt(ipParsed.bits - prefix);
    return (ipParsed.value >> shift) === (rangeParsed.value >> shift);
}

function isBlockedIPRowExpired(row: any): boolean {
    if (!row?.expiresAt) return false;
    if (new Date(row.expiresAt).getTime() >= Date.now()) return false;
    db.prepare('DELETE FROM blocked_ips WHERE ip = ?').run(row.ip);
    return true;
}

function blockedIPRowToResult(row: any): { blocked: boolean; reason?: string; expiresAt?: string; permanent?: boolean; autoban?: boolean; blockType?: string; matched?: string } {
    return {
        blocked: true,
        reason: row.reason,
        expiresAt: row.expiresAt,
        permanent: !!row.permanent,
        autoban: !!row.autoban,
        blockType: row.blockType || 'ip',
        matched: row.originalIp || row.ip,
    };
}

type BlockedIPCheckResult = { blocked: boolean; reason?: string; expiresAt?: string; permanent?: boolean; autoban?: boolean; blockType?: string; matched?: string };
const ipBlockResultCache = new Map<string, { result: BlockedIPCheckResult; expiresAt: number }>();
const IP_BLOCK_CACHE_TTL_MS = 15_000;

function invalidateIPBlockCache(): void {
    ipBlockResultCache.clear();
}

export function isIPBlocked(ip: string): BlockedIPCheckResult {
    const cleanIp = normalizeIPPattern(ip);
    if (!cleanIp || cleanIp === '127.0.0.1' || cleanIp === '::1') return { blocked: false };
    const now = Date.now();
    const cached = ipBlockResultCache.get(cleanIp);
    if (cached && cached.expiresAt > now) {
        if (cached.result.blocked && cached.result.expiresAt && new Date(cached.result.expiresAt).getTime() <= now) {
            ipBlockResultCache.delete(cleanIp);
        } else {
            return cached.result;
        }
    }

    const normalizedIP = normalizeIPKey(cleanIp);
    let row = db.prepare('SELECT * FROM blocked_ips WHERE ip = ?').get(normalizedIP) as any;
    if (!row) row = db.prepare('SELECT * FROM blocked_ips WHERE ip = ?').get(cleanIp) as any;
    let result: BlockedIPCheckResult = { blocked: false };
    if (row) {
        if (!isBlockedIPRowExpired(row)) {
            result = blockedIPRowToResult(row);
        }
    } else {
        const ranges = db.prepare("SELECT * FROM blocked_ips WHERE blockType IN ('range', 'cidr') OR originalIp LIKE '%*%' OR originalIp LIKE '%/%'").all() as any[];
        for (const rangeRow of ranges) {
            if (isBlockedIPRowExpired(rangeRow)) continue;
            const pattern = normalizeIPPattern(rangeRow.originalIp || rangeRow.ip).replace(/_/g, '.');
            const matches = pattern.includes('/')
                ? cidrContainsIP(cleanIp, pattern)
                : !!ipPatternToRegex(pattern)?.test(cleanIp);
            if (matches) {
                result = blockedIPRowToResult(rangeRow);
                break;
            }
        }
    }

    if (ipBlockResultCache.size >= 20_000) {
        ipBlockResultCache.clear();
    }
    ipBlockResultCache.set(cleanIp, { result, expiresAt: now + IP_BLOCK_CACHE_TTL_MS });
    return result;
}

export function blockIP(ip: string, reason: string, opts?: { permanent?: boolean; durationMs?: number; blockedBy?: string; blockType?: 'ip' | 'range' | 'cidr' }): void {
    const originalIp = normalizeIPPattern(ip);
    if (!originalIp) throw new Error('Missing IP');
    const blockType = opts?.blockType || (originalIp.includes('/') ? 'cidr' : originalIp.includes('*') ? 'range' : 'ip');
    const normalizedIP = normalizeIPKey(originalIp);
    const now = new Date();
    const expiresAt = opts?.permanent ? null : new Date(now.getTime() + (opts?.durationMs || config.tempBanDurationMs)).toISOString();

    db.prepare(`
    INSERT OR REPLACE INTO blocked_ips (ip, originalIp, blockType, reason, blockedAt, blockedBy, expiresAt, permanent, autoban)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(normalizedIP, originalIp, blockType, reason, now.toISOString(), opts?.blockedBy || 'system', expiresAt, opts?.permanent ? 1 : 0, opts?.blockedBy === 'antibot-system' ? 1 : 0);
    invalidateIPBlockCache();
}

export function unblockIP(ip: string): void {
    const normalizedIP = normalizeIPKey(ip);
    db.prepare('DELETE FROM blocked_ips WHERE ip = ?').run(normalizedIP);
    invalidateIPBlockCache();
}

export function getAllBlockedIPs(): any[] {
    return db.prepare('SELECT * FROM blocked_ips').all();
}

export function cleanupAutobannedIPs(): number {
    const changes = db.prepare('DELETE FROM blocked_ips WHERE autoban = 1 AND permanent = 0').run().changes;
    if (changes > 0) invalidateIPBlockCache();
    return changes;
}

// ======================== Qobuz Response Cache ========================

export function getQobuzCachedResponse(cacheKey: string): any | null {
    const now = Date.now();
    const row = db.prepare(`
        SELECT responseJson FROM qobuz_response_cache
        WHERE cacheKey = ? AND expiresAt > ?
    `).get(cacheKey, now) as { responseJson?: string } | undefined;
    if (!row?.responseJson) return null;

    try {
        const parsed = JSON.parse(row.responseJson);
        db.prepare(`
            UPDATE qobuz_response_cache
            SET lastHitAt = ?, hitCount = hitCount + 1
            WHERE cacheKey = ?
        `).run(now, cacheKey);
        return parsed;
    } catch {
        db.prepare('DELETE FROM qobuz_response_cache WHERE cacheKey = ?').run(cacheKey);
        return null;
    }
}

export function setQobuzCachedResponse(cacheKey: string, value: any, ttlMs = 24 * 60 * 60 * 1000): void {
    const now = Date.now();
    db.prepare(`
        INSERT INTO qobuz_response_cache (cacheKey, responseJson, createdAt, expiresAt, lastHitAt, hitCount)
        VALUES (?, ?, ?, ?, NULL, 0)
        ON CONFLICT(cacheKey) DO UPDATE SET
            responseJson = excluded.responseJson,
            createdAt = excluded.createdAt,
            expiresAt = excluded.expiresAt,
            lastHitAt = NULL,
            hitCount = 0
    `).run(cacheKey, JSON.stringify(value), now, now + Math.max(60_000, ttlMs));
}

export function cleanupExpiredQobuzResponseCache(): number {
    return db.prepare('DELETE FROM qobuz_response_cache WHERE expiresAt <= ?').run(Date.now()).changes;
}

// ======================== Qobuz Stream URL Cache ========================

export function getQobuzCachedStreamUrl(cacheKey: string): { value: any; expiresAt: number } | null {
    const now = Date.now();
    const row = db.prepare(`
        SELECT payloadJson, expiresAt FROM qobuz_stream_url_cache
        WHERE cacheKey = ? AND expiresAt > ?
    `).get(cacheKey, now) as { payloadJson?: string; expiresAt?: number } | undefined;
    if (!row?.payloadJson) return null;

    try {
        const value = JSON.parse(row.payloadJson);
        db.prepare(`
            UPDATE qobuz_stream_url_cache
            SET lastHitAt = ?, hitCount = hitCount + 1
            WHERE cacheKey = ?
        `).run(now, cacheKey);
        return { value, expiresAt: Number(row.expiresAt) };
    } catch {
        db.prepare('DELETE FROM qobuz_stream_url_cache WHERE cacheKey = ?').run(cacheKey);
        return null;
    }
}

export function setQobuzCachedStreamUrl(cacheKey: string, value: any, expiresAt: number): void {
    db.prepare(`
        INSERT INTO qobuz_stream_url_cache (cacheKey, payloadJson, createdAt, expiresAt, lastHitAt, hitCount)
        VALUES (?, ?, ?, ?, NULL, 0)
        ON CONFLICT(cacheKey) DO UPDATE SET
            payloadJson = excluded.payloadJson,
            createdAt = excluded.createdAt,
            expiresAt = excluded.expiresAt,
            lastHitAt = NULL,
            hitCount = 0
    `).run(cacheKey, JSON.stringify(value), Date.now(), expiresAt);
}

/** Drop a single entry — used when Qobuz rejects a URL we had cached. */
export function deleteQobuzCachedStreamUrl(cacheKey: string): void {
    db.prepare('DELETE FROM qobuz_stream_url_cache WHERE cacheKey = ?').run(cacheKey);
}

export function clearQobuzStreamUrlCache(): number {
    return db.prepare('DELETE FROM qobuz_stream_url_cache').run().changes;
}

export function cleanupExpiredQobuzStreamUrlCache(): number {
    return db.prepare('DELETE FROM qobuz_stream_url_cache WHERE expiresAt <= ?').run(Date.now()).changes;
}

export function purgePersistentApiCaches(): { qobuzResponses: number; artistImages: number } {
    return db.transaction(() => ({
        qobuzResponses: db.prepare('DELETE FROM qobuz_response_cache').run().changes,
        artistImages: db.prepare('DELETE FROM artist_images').run().changes,
    }))();
}

// ======================== API Allowlist ========================

function normalizeOrigin(origin: string): string {
    return String(origin || '').trim().replace(/\/+$/, '').toLowerCase();
}

function normalizeAllowlistValue(type: 'ip' | 'origin', value: string): string {
    const raw = String(value || '').trim();
    if (type === 'origin') return normalizeOrigin(raw);
    return normalizeIPKey(normalizeIPPattern(raw));
}

export function addApiAllowlistEntry(type: 'ip' | 'origin', value: string, reason?: string, createdBy = 'admin'): void {
    const cleanType = type === 'origin' ? 'origin' : 'ip';
    const cleanValue = cleanType === 'origin' ? normalizeOrigin(value) : normalizeIPPattern(value);
    const normalizedValue = normalizeAllowlistValue(cleanType, cleanValue);
    if (!cleanValue || !normalizedValue) throw new Error('Missing allowlist value');

    db.prepare(`
        INSERT OR REPLACE INTO api_allowlist (type, value, normalizedValue, reason, createdAt, createdBy)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(cleanType, cleanValue, normalizedValue, reason || null, new Date().toISOString(), createdBy);
}

export function removeApiAllowlistEntry(id: number): void {
    db.prepare('DELETE FROM api_allowlist WHERE id = ?').run(Math.floor(Number(id)));
}

export function getApiAllowlistEntries(): any[] {
    return db.prepare('SELECT id, type, value, reason, createdAt, createdBy FROM api_allowlist ORDER BY createdAt DESC').all();
}

export function isApiIPAllowlisted(ip: string): boolean {
    const cleanIp = normalizeIPPattern(ip);
    const normalizedIP = normalizeIPKey(cleanIp);
    const exact = db.prepare("SELECT id FROM api_allowlist WHERE type = 'ip' AND normalizedValue = ?").get(normalizedIP);
    if (exact) return true;

    const ranges = db.prepare("SELECT value FROM api_allowlist WHERE type = 'ip' AND (value LIKE '%*%' OR value LIKE '%/%')").all() as any[];
    for (const row of ranges) {
        const pattern = normalizeIPPattern(row.value).replace(/_/g, '.');
        const matches = pattern.includes('/')
            ? cidrContainsIP(cleanIp, pattern)
            : !!ipPatternToRegex(pattern)?.test(cleanIp);
        if (matches) return true;
    }
    return false;
}

export function isApiOriginAllowlisted(origin?: string | null): boolean {
    const normalized = normalizeOrigin(origin || '');
    if (!normalized) return false;
    return !!db.prepare("SELECT id FROM api_allowlist WHERE type = 'origin' AND normalizedValue = ?").get(normalized);
}

export function isApiRequestAllowlisted(ip: string, origin?: string | null): boolean {
    return isApiIPAllowlisted(ip) || isApiOriginAllowlisted(origin);
}

// ======================== Blocked Users ========================

function normalizeBlockedUserIdentifier(identifier: string, identifierType = 'email'): string {
    const trimmed = String(identifier || '').trim();
    if (identifierType === 'domain') return trimmed.toLowerCase().replace(/^@+/, '');
    return identifierType === 'email' ? trimmed.toLowerCase() : trimmed;
}

export function blockUser(identifier: string, reason: string, opts?: { identifierType?: string; permanent?: boolean; durationMs?: number; blockedBy?: string }): void {
    const identifierType = opts?.identifierType || 'email';
    const normalized = normalizeBlockedUserIdentifier(identifier, identifierType);
    if (!normalized) throw new Error('Missing user identifier');
    const now = new Date();
    const isPermanent = opts?.permanent !== false;
    const expiresAt = isPermanent ? null : new Date(now.getTime() + (opts?.durationMs || config.tempBanDurationMs)).toISOString();

    db.prepare(`
    INSERT OR REPLACE INTO blocked_users (identifier, identifierType, reason, blockedAt, blockedBy, expiresAt, permanent)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(normalized, identifierType, reason, now.toISOString(), opts?.blockedBy || 'admin', expiresAt, isPermanent ? 1 : 0);
}

export function unblockUser(identifier: string): void {
    const email = normalizeBlockedUserIdentifier(identifier, 'email');
    const domain = normalizeBlockedUserIdentifier(identifier, 'domain');
    const raw = normalizeBlockedUserIdentifier(identifier, 'userId');
    db.prepare('DELETE FROM blocked_users WHERE identifier = ? OR identifier = ? OR identifier = ? OR identifier = ?').run(email, raw, domain, `@${domain}`);
}

export function getAllBlockedUsers(): any[] {
    return db.prepare('SELECT * FROM blocked_users ORDER BY blockedAt DESC').all();
}

export function isUserBlocked(userId?: string | null, userEmail?: string | null): { blocked: boolean; reason?: string; expiresAt?: string; permanent?: boolean; row?: any } {
    const email = userEmail ? normalizeBlockedUserIdentifier(userEmail, 'email') : null;
    const domain = email?.includes('@') ? email.split('@').pop() || null : null;
    const uid = userId ? normalizeBlockedUserIdentifier(userId, 'userId') : null;
    if (!email && !uid) return { blocked: false };

    let row = null as any;
    if (email && uid && domain) {
        row = db.prepare(`
            SELECT * FROM blocked_users
            WHERE identifier IN (?, ?, ?, ?) OR (identifierType = 'domain' AND identifier = ?)
            ORDER BY permanent DESC, blockedAt DESC LIMIT 1
        `).get(email, uid, domain, `@${domain}`, domain);
    } else if (email && uid) {
        row = db.prepare('SELECT * FROM blocked_users WHERE identifier IN (?, ?) ORDER BY permanent DESC, blockedAt DESC LIMIT 1').get(email, uid);
    } else if (email && domain) {
        row = db.prepare(`
            SELECT * FROM blocked_users
            WHERE identifier IN (?, ?, ?) OR (identifierType = 'domain' AND identifier = ?)
            ORDER BY permanent DESC, blockedAt DESC LIMIT 1
        `).get(email, domain, `@${domain}`, domain);
    } else {
        row = db.prepare('SELECT * FROM blocked_users WHERE identifier = ? ORDER BY permanent DESC, blockedAt DESC LIMIT 1').get(email || uid);
    }
    if (!row) return { blocked: false };

    if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) {
        db.prepare('DELETE FROM blocked_users WHERE identifier = ?').run(row.identifier);
        return { blocked: false };
    }

    return { blocked: true, reason: row.reason, expiresAt: row.expiresAt, permanent: !!row.permanent, row };
}

export function checkSignupPolicy(email?: string | null, ip?: string | null): { allowed: boolean; code?: 'DOMAIN_BANNED' | 'EMAIL_BANNED' | 'IP_BANNED'; message?: string; reason?: string } {
    const normalizedEmail = email ? normalizeBlockedUserIdentifier(email, 'email') : '';
    if (normalizedEmail) {
        const blocked = isUserBlocked(undefined, normalizedEmail);
        if (blocked.blocked) {
            const type = blocked.row?.identifierType === 'domain' || !blocked.row?.identifier?.includes('@') ? 'DOMAIN_BANNED' : 'EMAIL_BANNED';
            return {
                allowed: false,
                code: type,
                message: type === 'DOMAIN_BANNED' ? 'Domain Banned' : 'Email Banned',
                reason: blocked.reason,
            };
        }
    }

    if (ip) {
        const blockedIP = isIPBlocked(ip);
        if (blockedIP.blocked) {
            return {
                allowed: false,
                code: 'IP_BANNED',
                message: 'IP Banned',
                reason: blockedIP.reason,
            };
        }
    }

    return { allowed: true };
}

export function getUserSecuritySummary(identifier: string): any {
    const normalized = normalizeBlockedUserIdentifier(identifier, 'email');
    const blocked = isUserBlocked(undefined, normalized);
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const ips = db.prepare(`
        SELECT ip, COUNT(*) as downloads, COALESCE(SUM(CASE WHEN tracksCount > 0 THEN tracksCount ELSE 1 END), 0) as tracks, MAX(createdAt) as lastSeen
        FROM downloads
        WHERE userEmail = ? AND ip IS NOT NULL AND ip <> ''
        GROUP BY ip
        ORDER BY lastSeen DESC
        LIMIT 50
    `).all(normalized);
    const qobuzIps = db.prepare(`
        SELECT ip, COUNT(*) as requests, MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE userEmail = ? AND ip IS NOT NULL AND ip <> '' AND createdAt >= ?
        GROUP BY ip
        ORDER BY requests DESC
        LIMIT 50
    `).all(normalized, dayAgo);
    return {
        email: normalized,
        blocked,
        ips,
        qobuzIps,
    };
}

// ======================== Rate Limited IPs ========================

export function getAllRateLimitedIPs(): any[] {
    return db.prepare('SELECT * FROM rate_limited_ips').all();
}

export function addRateLimitedIP(ip: string, maxPerHour: number, reason: string): void {
    const normalizedIP = ip.replace(/\./g, '_');
    db.prepare(`
    INSERT OR REPLACE INTO rate_limited_ips (ip, originalIp, maxDownloadsPerHour, reason, createdAt, createdBy)
    VALUES (?, ?, ?, ?, datetime('now'), 'admin')
  `).run(normalizedIP, ip, maxPerHour, reason);
}

export function getRateLimitedIP(ip: string): any | null {
    const normalizedIP = ip.replace(/\./g, '_');
    return (
        db.prepare('SELECT * FROM rate_limited_ips WHERE ip = ?').get(normalizedIP) ||
        db.prepare('SELECT * FROM rate_limited_ips WHERE ip = ? OR originalIp = ?').get(ip, ip) ||
        null
    );
}

export function removeRateLimitedIP(ip: string): void {
    const normalizedIP = ip.replace(/\./g, '_');
    db.prepare('DELETE FROM rate_limited_ips WHERE ip = ?').run(normalizedIP);
    db.prepare('DELETE FROM rate_limited_ips WHERE ip = ? OR originalIp = ?').run(ip, ip);
}

// ======================== User Rate Limits ========================

export function getAllUserRateLimits(): any[] {
    return db.prepare('SELECT * FROM user_rate_limits ORDER BY createdAt DESC').all();
}

export function addUserRateLimit(identifier: string, identifierType: string, limitType: string, maxPerWindow: number, windowHours: number, reason: string): void {
    db.prepare(`
    INSERT INTO user_rate_limits (identifier, identifierType, limitType, maxPerWindow, windowHours, reason, createdAt, createdBy)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'), 'admin')
    ON CONFLICT(identifier, limitType) DO UPDATE SET maxPerWindow=excluded.maxPerWindow, windowHours=excluded.windowHours, reason=excluded.reason
  `).run(identifier, identifierType, limitType, maxPerWindow, windowHours, reason);
}

export function removeUserRateLimit(identifier: string): void {
    db.prepare('DELETE FROM user_rate_limits WHERE identifier = ?').run(identifier);
}

export function checkUserRateLimit(userId: string, userEmail: string, ip: string): { limited: boolean; rule?: any; current?: number } {
    const rules = db.prepare(
        'SELECT * FROM user_rate_limits WHERE identifier IN (?, ?, ?)'
    ).all(userEmail, userId, ip) as any[];

    if (rules.length === 0) return { limited: false };

    for (const rule of rules) {
        const windowStart = new Date(Date.now() - rule.windowHours * 60 * 60 * 1000).toISOString();
        let current: number;

        if (rule.limitType === 'tracks') {
            const row = db.prepare(
                `SELECT COALESCE(SUM(tracksCount), 0) as total FROM downloads
                 WHERE (userId = ? OR userEmail = ? OR ip = ?) AND createdAt > ?`
            ).get(userId, userEmail, ip, windowStart) as any;
            current = row.total;
        } else {
            const row = db.prepare(
                `SELECT COUNT(*) as total FROM downloads
                 WHERE (userId = ? OR userEmail = ? OR ip = ?) AND createdAt > ?`
            ).get(userId, userEmail, ip, windowStart) as any;
            current = row.total;
        }

        if (current >= rule.maxPerWindow) {
            return { limited: true, rule, current };
        }
    }
    return { limited: false };
}

export function getUserRateLimitStatus(userId: string, userEmail: string, ip: string): { limited: boolean; limitType?: string; current?: number; max?: number; windowHours?: number } {
    const result = checkUserRateLimit(userId, userEmail, ip);
    if (!result.limited) return { limited: false };
    return {
        limited: true,
        limitType: result.rule.limitType,
        current: result.current,
        max: result.rule.maxPerWindow,
        windowHours: result.rule.windowHours,
    };
}

export function countTracksFromIPSince(ip: string, since: string): number {
    const row = db.prepare(
        `SELECT COALESCE(SUM(tracksCount), 0) as total FROM downloads WHERE ip = ? AND createdAt > ?`
    ).get(ip, since) as any;
    return row.total;
}

export function countDownloadsFromIPSince(ip: string, since: string): number {
    const row = db.prepare(
        `SELECT COUNT(*) as total FROM downloads WHERE ip = ? AND createdAt > ?`
    ).get(ip, since) as any;
    return row.total;
}

// ======================== Guest Limits ========================

export function getGuestCount(ip: string, hourKey: string): number {
    const compositeKey = `${ip}#${hourKey}`;
    const row = db.prepare('SELECT count FROM guest_limits WHERE id = ?').get(compositeKey) as any;
    return row?.count || 0;
}

export function incrementGuestCount(ip: string, hourKey: string): number {
    const compositeKey = `${ip}#${hourKey}`;
    db.prepare(`
    INSERT INTO guest_limits (id, ip, hourKey, count, updatedAt)
    VALUES (?, ?, ?, 1, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET count = count + 1, updatedAt = datetime('now')
  `).run(compositeKey, ip, hourKey);

    const row = db.prepare('SELECT count FROM guest_limits WHERE id = ?').get(compositeKey) as any;
    return row?.count || 1;
}

export function getIPTotalCount(ip: string, hourKey: string): number {
    const key = `ip_total_${ip}#${hourKey}`;
    const row = db.prepare('SELECT count FROM guest_limits WHERE id = ?').get(key) as any;
    return row?.count || 0;
}

export function incrementIPTotalCount(ip: string, hourKey: string): void {
    const key = `ip_total_${ip}#${hourKey}`;
    db.prepare(`
    INSERT INTO guest_limits (id, ip, hourKey, count, updatedAt)
    VALUES (?, ?, ?, 1, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET count = count + 1, updatedAt = datetime('now')
  `).run(key, ip, hourKey);
}

// ======================== URL Rate Limits ========================

export function checkUrlRateLimit(userId: string, jobId: string): { allowed: boolean; reason?: string } {
    const pk = `${userId}#${jobId}`;
    const now = new Date();
    const minuteKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}-${now.getUTCMinutes()}`;
    const hourKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}`;
    const dayKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}`;

    const row = db.prepare('SELECT * FROM url_rate_limits WHERE pk = ?').get(pk) as any;

    if (row) {
        const minCount = row.minuteWindow === minuteKey ? row.minuteCount : 0;
        if (minCount >= 2) return { allowed: false, reason: 'Max 2 downloads per minute for this file.' };

        const hrCount = row.hourWindow === hourKey ? row.hourCount : 0;
        if (hrCount >= 8) return { allowed: false, reason: 'Max 8 downloads per hour for this file.' };

        const dCount = row.dayWindow === dayKey ? row.dayCount : 0;
        if (dCount >= 20) return { allowed: false, reason: 'Max 20 downloads per day for this file.' };
    }

    // Increment
    db.prepare(`
    INSERT INTO url_rate_limits (pk, minuteCount, minuteWindow, hourCount, hourWindow, dayCount, dayWindow, updatedAt)
    VALUES (?, 1, ?, 1, ?, 1, ?, datetime('now'))
    ON CONFLICT(pk) DO UPDATE SET
      minuteCount = CASE WHEN minuteWindow = ? THEN minuteCount + 1 ELSE 1 END,
      minuteWindow = ?,
      hourCount = CASE WHEN hourWindow = ? THEN hourCount + 1 ELSE 1 END,
      hourWindow = ?,
      dayCount = CASE WHEN dayWindow = ? THEN dayCount + 1 ELSE 1 END,
      dayWindow = ?,
      updatedAt = datetime('now')
  `).run(pk, minuteKey, hourKey, dayKey, minuteKey, minuteKey, hourKey, hourKey, dayKey, dayKey);

    return { allowed: true };
}

// ======================== Polls ========================

export function getPollResults(pollId: string): any {
    return db.prepare('SELECT * FROM polls WHERE pk = ? AND sk = ?').get(pollId, 'results');
}

export function getUserVote(pollId: string, userId: string): string | null {
    const row = db.prepare('SELECT optionId FROM polls WHERE pk = ? AND sk = ?').get(`${pollId}#${userId}`, 'vote') as any;
    return row?.optionId || null;
}

export function castVote(pollId: string, userId: string, userEmail: string, optionId: string): boolean {
    const voteKey = `${pollId}#${userId}`;

    // Check if already voted
    const existing = db.prepare('SELECT pk FROM polls WHERE pk = ? AND sk = ?').get(voteKey, 'vote');
    if (existing) return false;

    const txn = db.transaction(() => {
        // Insert vote
        db.prepare(`
      INSERT INTO polls (pk, sk, pollId, userId, userEmail, optionId, createdAt)
      VALUES (?, 'vote', ?, ?, ?, ?, datetime('now'))
    `).run(voteKey, pollId, userId, userEmail, optionId);

        // Upsert results — increment vote count
        const colName = `votes_${optionId}`;
        // Check if results row exists
        const resultsRow = db.prepare('SELECT pk FROM polls WHERE pk = ? AND sk = ?').get(pollId, 'results');

        if (!resultsRow) {
            // Create results row with this vote
            db.prepare(`
        INSERT INTO polls (pk, sk, pollId, totalVotes, data, createdAt)
        VALUES (?, 'results', ?, 1, ?, datetime('now'))
      `).run(pollId, pollId, JSON.stringify({ [colName]: 1 }));
        } else {
            // Update existing results
            const current = db.prepare('SELECT data, totalVotes FROM polls WHERE pk = ? AND sk = ?').get(pollId, 'results') as any;
            const data = JSON.parse(current?.data || '{}');
            data[colName] = (data[colName] || 0) + 1;
            const totalVotes = (current?.totalVotes || 0) + 1;
            db.prepare('UPDATE polls SET data = ?, totalVotes = ? WHERE pk = ? AND sk = ?')
                .run(JSON.stringify(data), totalVotes, pollId, 'results');
        }
    });

    txn();
    return true;
}

// ======================== Cleanup ========================

export function cleanupExpiredBans(): number {
    const result = db.prepare("DELETE FROM blocked_ips WHERE expiresAt IS NOT NULL AND expiresAt < datetime('now')").run();
    if (result.changes > 0) invalidateIPBlockCache();
    return result.changes;
}

export function cleanupOldGuestLimits(): number {
    // Delete guest limits older than 3 hours
    const cutoff = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const result = db.prepare('DELETE FROM guest_limits WHERE updatedAt < ?').run(cutoff);
    return result.changes;
}

export function cleanupOldUrlRateLimits(): number {
    const cutoff = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const result = db.prepare('DELETE FROM url_rate_limits WHERE updatedAt < ?').run(cutoff);
    return result.changes;
}

export function getExpiredGuestDownloads(): any[] {
    const now = new Date().toISOString();
    return db.prepare(`
    SELECT * FROM downloads
    WHERE status = 'completed'
      AND userId LIKE 'guest_%'
      AND guestDeleteAfter IS NOT NULL
      AND guestDeleteAfter <= ?
  `).all(now).map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

export function getExpiredDownloadsWithFiles(): any[] {
    const now = new Date().toISOString();
    return db.prepare(`
    SELECT * FROM downloads
    WHERE status = 'completed'
      AND downloadUrl IS NOT NULL
      AND guestDeleteAfter IS NOT NULL
      AND guestDeleteAfter <= ?
  `).all(now).map((row: any) => ({ ...row, embedLyrics: !!row.embedLyrics }));
}

// ======================== Routing Config ========================

export interface RoutingConfig {
    mode: 'vps_only' | 'worker_only' | 'hybrid';
    vpsMaxConcurrent: number;
    vpsMaxTracks: number;
    workerMaxClaim: number;
}

const ROUTING_DEFAULTS: RoutingConfig = {
    mode: 'hybrid',
    vpsMaxConcurrent: 3,
    vpsMaxTracks: 3,
    workerMaxClaim: 20,
};

export function getRoutingConfig(): RoutingConfig {
    const rows = db.prepare("SELECT key, value FROM routing_config WHERE key IN ('mode','vpsMaxConcurrent','vpsMaxTracks','workerMaxClaim')").all() as { key: string; value: string }[];
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    return {
        mode: ['vps_only', 'worker_only', 'hybrid'].includes(map.mode)
            ? (map.mode as RoutingConfig['mode'])
            : ROUTING_DEFAULTS.mode,
        vpsMaxConcurrent: parseInt(map.vpsMaxConcurrent) || ROUTING_DEFAULTS.vpsMaxConcurrent,
        vpsMaxTracks: parseInt(map.vpsMaxTracks) || ROUTING_DEFAULTS.vpsMaxTracks,
        workerMaxClaim: parseInt(map.workerMaxClaim) || ROUTING_DEFAULTS.workerMaxClaim,
    };
}

export function setRoutingConfig(cfg: Partial<RoutingConfig>): RoutingConfig {
    const upsert = db.prepare("INSERT INTO routing_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    const tx = db.transaction(() => {
        if (cfg.mode) upsert.run('mode', cfg.mode);
        if (cfg.vpsMaxConcurrent != null) upsert.run('vpsMaxConcurrent', String(cfg.vpsMaxConcurrent));
        if (cfg.vpsMaxTracks != null) upsert.run('vpsMaxTracks', String(cfg.vpsMaxTracks));
        if (cfg.workerMaxClaim != null) upsert.run('workerMaxClaim', String(cfg.workerMaxClaim));
    });
    tx();
    return getRoutingConfig();
}

// ======================== Qobuz Tokens ========================

import * as crypto from 'crypto';

function parseTokenEncryptionKey(value: string | undefined): Buffer | null {
    const normalized = value?.trim();
    if (!normalized || !/^[a-f0-9]{64}$/i.test(normalized)) return null;
    return Buffer.from(normalized, 'hex');
}

const legacyZeroTokenKey = '0'.repeat(64);
const explicitLegacyTokenKeys = (process.env.TOKEN_ENCRYPTION_LEGACY_KEYS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
const TOKEN_ENCRYPTION_KEYS = [
    process.env.TOKEN_ENCRYPTION_KEY,
    ...explicitLegacyTokenKeys,
    ...(config.nodeEnv === 'production' ? [] : [process.env.API_PROXY_SECRET, process.env.PROXY_SECRET, process.env.STREAM_SECRET, legacyZeroTokenKey]),
]
    .map(parseTokenEncryptionKey)
    .filter((key): key is Buffer => !!key);
const PRIMARY_TOKEN_ENCRYPTION_KEY = TOKEN_ENCRYPTION_KEYS[0] || Buffer.from(legacyZeroTokenKey, 'hex');

function encryptToken(token: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', PRIMARY_TOKEN_ENCRYPTION_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptTokenWithKey(encrypted: string): { token: string; keyIndex: number } {
    const buf = Buffer.from(encrypted, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    let lastError: unknown;

    for (const [keyIndex, key] of TOKEN_ENCRYPTION_KEYS.entries()) {
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
            decipher.setAuthTag(tag);
            return {
                token: Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'),
                keyIndex,
            };
        } catch (error) {
            lastError = error;
        }
    }

    throw lastError instanceof Error ? lastError : new Error('Unable to decrypt token');
}

function decryptToken(encrypted: string): string {
    return decryptTokenWithKey(encrypted).token;
}

function decryptAndUpgradeToken(row: { id: number; tokenEncrypted: string }): string {
    const result = decryptTokenWithKey(row.tokenEncrypted);
    if (result.keyIndex > 0) {
        db.prepare('UPDATE qobuz_tokens SET tokenEncrypted = ? WHERE id = ?').run(encryptToken(result.token), row.id);
    }
    return result.token;
}

function hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

export interface QobuzTokenRow {
    id: number;
    tokenHash: string;
    preview: string;
    label: string;
    enabled: boolean;
    failCount: number;
    queueOrder: number;
    status: 'active' | 'standby' | 'failed' | 'disabled';
    lastCheckAt: string | null;
    lastCheckStatus: string | null;
    lastCheckMessage: string | null;
    lastUsedAt: string | null;
    lastFailAt: string | null;
    createdAt: string;
    egressRoute: string;
    appCredentialId: number | null;
}

// Max active tokens at once. Tokens beyond this limit are replacements.
const ACTIVE_TOKEN_COUNT = Math.max(1, Number(process.env.QOBUZ_ACTIVE_TOKENS || 6));

// When a token fails, replacements wait a random delay before taking over.
const REPLACE_DELAY_MIN_MS = 30_000;
const REPLACE_DELAY_MAX_MS = 10 * 60 * 1000;

// Pending replacement promotions (token id → scheduled time)
const pendingPromotions = new Map<number, NodeJS.Timeout>();

function scheduleReplacement(candidateId: number): void {
    if (pendingPromotions.has(candidateId)) return;
    const delay = Math.floor(REPLACE_DELAY_MIN_MS + Math.random() * (REPLACE_DELAY_MAX_MS - REPLACE_DELAY_MIN_MS));
    console.log(`[Tokens] Replacement #${candidateId} scheduled in ${Math.round(delay / 1000)}s`);
    const timer = setTimeout(() => {
        pendingPromotions.delete(candidateId);
        db.prepare("UPDATE qobuz_tokens SET status = 'active' WHERE id = ? AND enabled = 1 AND status = 'standby'").run(candidateId);
        console.log(`[Tokens] Replacement #${candidateId} promoted to active`);
    }, delay);
    pendingPromotions.set(candidateId, timer);
}

function normalizeQobuzTokenStatuses(): void {
    const allHealthy = db.prepare('SELECT id FROM qobuz_tokens WHERE enabled = 1 AND status != ? ORDER BY queueOrder ASC, id ASC').all('failed') as any[];
    const healthyIds = allHealthy.map(r => r.id as number);

    const currentlyActive = new Set(
        (db.prepare("SELECT id FROM qobuz_tokens WHERE enabled = 1 AND status = 'active'").all() as any[]).map(r => r.id as number)
    );

    // Disabled tokens
    db.prepare("UPDATE qobuz_tokens SET status = 'disabled' WHERE enabled = 0").run();

    if (currentlyActive.size === 0) {
        // First boot or all dead: promote up to ACTIVE_TOKEN_COUNT immediately
        const toPromote = healthyIds.slice(0, ACTIVE_TOKEN_COUNT);
        const tx = db.transaction(() => {
            db.prepare("UPDATE qobuz_tokens SET status = 'standby' WHERE enabled = 1 AND status NOT IN ('failed')").run();
            for (const id of toPromote) {
                db.prepare("UPDATE qobuz_tokens SET status = 'active' WHERE id = ?").run(id);
            }
        });
        tx();

        // If there are standby replacements, schedule one with random delay
        const standby = healthyIds.filter(id => !toPromote.includes(id));
        if (toPromote.length === 0 && standby.length > 0) {
            for (const id of standby) {
                if (!pendingPromotions.has(id)) {
                    scheduleReplacement(id);
                    break;
                }
            }
        }
    } else {
        // Normal operation: keep current actives, don't auto-promote anyone
        // Just ensure non-active healthy tokens are in standby (not some other state)
        for (const id of healthyIds) {
            if (!currentlyActive.has(id)) {
                db.prepare("UPDATE qobuz_tokens SET status = 'standby' WHERE id = ? AND status NOT IN ('failed', 'active')").run(id);
            }
        }
        // Cap: if somehow more than ACTIVE_TOKEN_COUNT are active, demote the extras
        if (currentlyActive.size > ACTIVE_TOKEN_COUNT) {
            const activeList = [...currentlyActive];
            const extras = activeList.slice(ACTIVE_TOKEN_COUNT);
            for (const id of extras) {
                db.prepare("UPDATE qobuz_tokens SET status = 'standby' WHERE id = ?").run(id);
            }
        }
    }
}

export function getTokenRotationStatus(): { id: number; status: string; pendingPromotion: boolean }[] {
    const all = db.prepare('SELECT id, status FROM qobuz_tokens WHERE enabled = 1 ORDER BY queueOrder ASC').all() as any[];
    return all.map(r => ({
        id: r.id,
        status: r.status,
        pendingPromotion: pendingPromotions.has(r.id),
    }));
}

export function addQobuzToken(token: string, label?: string, egressRoute?: string): { id: number; preview: string } {
    const hash = hashToken(token);
    const existing = db.prepare('SELECT id FROM qobuz_tokens WHERE tokenHash = ?').get(hash);
    if (existing) throw new Error('Token already exists');

    const encrypted = encryptToken(token);
    const maxOrder = db.prepare('SELECT COALESCE(MAX(queueOrder), 0) as maxOrder FROM qobuz_tokens').get() as any;
    const queueOrder = Number(maxOrder?.maxOrder || 0) + 1;
    const result = db.prepare(
        'INSERT INTO qobuz_tokens (tokenHash, tokenEncrypted, label, queueOrder, status, egressRoute) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(hash, encrypted, label || '', queueOrder, 'standby', egressRoute || 'local');
    normalizeQobuzTokenStatuses();
    return { id: result.lastInsertRowid as number, preview: token.slice(0, 8) + '...' };
}

/** Label stamped on member-donated tokens so admins can tell them apart in the panel. */
export const DONATED_TOKEN_LABEL = 'community';

/** Donated accounts leave from the VPS itself, not the AWS relay. Admins can still change it per token. */
export const DONATED_TOKEN_EGRESS_ROUTE = 'local';

db.exec(`
  CREATE TABLE IF NOT EXISTS qobuz_token_donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT NOT NULL,
    tokenHash TEXT NOT NULL,
    createdAt TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_qobuz_token_donations_user ON qobuz_token_donations(userId, createdAt);
`);

export function hasQobuzToken(token: string): boolean {
    return !!db.prepare('SELECT 1 FROM qobuz_tokens WHERE tokenHash = ?').get(hashToken(token));
}

/**
 * Put a member's already-verified token in the pool and remember who gave it.
 * Both writes happen together: a token never enters the pool without its donor on record.
 * Verification is the caller's job and must happen before this is called.
 */
export function addDonatedQobuzToken(token: string, userId: string): { status: 'added'; id: number } | { status: 'duplicate' } {
    try {
        return db.transaction(() => {
            const { id } = addQobuzToken(token, DONATED_TOKEN_LABEL, DONATED_TOKEN_EGRESS_ROUTE);
            db.prepare('INSERT INTO qobuz_token_donations (userId, tokenHash) VALUES (?, ?)').run(userId, hashToken(token));
            return { status: 'added' as const, id: Number(id) };
        })();
    } catch (error) {
        if (error instanceof Error && error.message === 'Token already exists') return { status: 'duplicate' };
        throw error;
    }
}

export interface QobuzPoolStats {
    total: number;
    usable: number;
    active: number;
    standby: number;
    unavailable: number;
}

/** Aggregate counts only. Same definition of "usable" as getActiveQobuzTokens (enabled and not failed). */
export function getQobuzPoolStats(): QobuzPoolStats {
    normalizeQobuzTokenStatuses();
    const row = db.prepare(`
        SELECT COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN enabled = 1 AND status = 'active' THEN 1 ELSE 0 END), 0) AS active,
               COALESCE(SUM(CASE WHEN enabled = 1 AND status = 'standby' THEN 1 ELSE 0 END), 0) AS standby
        FROM qobuz_tokens
    `).get() as { total: number; active: number; standby: number };
    const usable = row.active + row.standby;
    return { total: row.total, usable, active: row.active, standby: row.standby, unavailable: row.total - usable };
}

export function removeQobuzToken(id: number): void {
    db.prepare('DELETE FROM qobuz_tokens WHERE id = ?').run(id);
    // A token added again later gets a new row: forget the old id so its route follows the new row.
    for (const [hash, cachedId] of egressIdCache) if (cachedId === id) egressIdCache.delete(hash);
    normalizeQobuzTokenStatuses();
}

export function toggleQobuzToken(id: number, enabled: boolean): void {
    db.prepare("UPDATE qobuz_tokens SET enabled = ?, status = ?, failCount = CASE WHEN ? = 1 THEN 0 ELSE failCount END WHERE id = ?")
        .run(enabled ? 1 : 0, enabled ? 'standby' : 'disabled', enabled ? 1 : 0, id);
    normalizeQobuzTokenStatuses();
}

export function getAllQobuzTokens(): QobuzTokenRow[] {
    normalizeQobuzTokenStatuses();
    const rows = db.prepare(`
        SELECT id, tokenHash, tokenEncrypted, label, enabled, failCount, queueOrder, status,
               lastCheckAt, lastCheckStatus, lastCheckMessage, lastUsedAt, lastFailAt, createdAt,
               COALESCE(egressRoute, 'local') as egressRoute,
               appCredentialId
        FROM qobuz_tokens
        ORDER BY queueOrder ASC, id ASC
    `).all() as any[];
    return rows.map(r => {
        let preview = '???';
        try { preview = decryptAndUpgradeToken(r).slice(0, 8) + '...'; } catch {}
        return {
            id: r.id,
            tokenHash: r.tokenHash,
            preview,
            label: r.label || '',
            enabled: !!r.enabled,
            failCount: r.failCount,
            queueOrder: r.queueOrder || r.id,
            status: r.status || (r.enabled ? 'standby' : 'disabled'),
            lastCheckAt: r.lastCheckAt,
            lastCheckStatus: r.lastCheckStatus,
            lastCheckMessage: r.lastCheckMessage,
            lastUsedAt: r.lastUsedAt,
            lastFailAt: r.lastFailAt,
            createdAt: r.createdAt,
            egressRoute: r.egressRoute || 'local',
            appCredentialId: r.appCredentialId || null,
        };
    });
}

export function getActiveQobuzTokens(): string[] {
    normalizeQobuzTokenStatuses();
    const rows = db.prepare(`
        SELECT id, tokenEncrypted FROM qobuz_tokens
        WHERE enabled = 1 AND status != 'failed'
        ORDER BY queueOrder ASC, id ASC
    `).all() as any[];
    const tokens: string[] = [];
    for (const r of rows) {
        try { tokens.push(decryptAndUpgradeToken(r)); } catch {}
    }
    return tokens;
}

// Round-robin cursor over the healthy pool. Qobuz bans an account on its own request
// volume, so serving every request from a single "active" token concentrates 10-20k
// requests/day onto one account and gets it revoked. Spreading the same traffic over
// the whole pool divides each account's footprint by the number of tokens.
let tokenCursor = 0;

// Row id of a token, used by the egress relay to pin each account to its own public IP.
// Cached because it is looked up on every outbound Qobuz call.
const egressIdCache = new Map<string, number>();

export function getQobuzTokenEgressId(token: string): number | null {
    const hash = hashToken(token);
    const cached = egressIdCache.get(hash);
    if (cached !== undefined) return cached;
    const row = db.prepare('SELECT id FROM qobuz_tokens WHERE tokenHash = ?').get(hash) as any;
    if (!row) return null;
    egressIdCache.set(hash, Number(row.id));
    return Number(row.id);
}

export function getQobuzTokenEgressRoute(tokenId: number): string {
    const row = db.prepare('SELECT egressRoute FROM qobuz_tokens WHERE id = ?').get(tokenId) as any;
    return row?.egressRoute || 'local';
}

export function setQobuzTokenEgressRoute(tokenId: number, route: string): void {
    db.prepare('UPDATE qobuz_tokens SET egressRoute = ? WHERE id = ?').run(route, tokenId);
}

/** Only the tokens currently carrying traffic; standby ones are held in reserve. */
export function getRotationQobuzTokens(): string[] {
    normalizeQobuzTokenStatuses();
    const rows = db.prepare(`
        SELECT id, tokenEncrypted FROM qobuz_tokens
        WHERE enabled = 1 AND status = 'active'
        ORDER BY queueOrder ASC, id ASC
    `).all() as any[];
    const tokens: string[] = [];
    for (const r of rows) {
        try { tokens.push(decryptAndUpgradeToken(r)); } catch {}
    }
    return tokens;
}

export function getNextQobuzToken(): string | null {
    const tokens = getRotationQobuzTokens();
    if (tokens.length === 0) return null;
    const token = tokens[tokenCursor % tokens.length];
    tokenCursor = (tokenCursor + 1) % 1_000_000;
    return token;
}

export function getCurrentQobuzToken(): string | null {
    normalizeQobuzTokenStatuses();
    const row = db.prepare(`
        SELECT id, tokenEncrypted FROM qobuz_tokens
        WHERE enabled = 1 AND status = 'active'
        ORDER BY queueOrder ASC, id ASC LIMIT 1
    `).get() as any;
    if (!row) return null;
    try { return decryptAndUpgradeToken(row); } catch { return null; }
}

/**
 * Every token row id, including disabled ones. The egress relay uses this to decide which
 * dedicated IPs it may release: an id missing here belongs to a token that was deleted, so
 * its address is holding an interface slot for nothing. Disabled tokens stay in the list —
 * they keep their address so re-enabling one doesn't hand it a different public IP.
 */
export function getAllQobuzTokenIds(): number[] {
    return (db.prepare('SELECT id FROM qobuz_tokens').all() as any[]).map(row => Number(row.id));
}

export function getQobuzTokenById(id: number): string | null {
    const row = db.prepare('SELECT id, tokenEncrypted FROM qobuz_tokens WHERE id = ?').get(id) as any;
    if (!row) return null;
    try { return decryptAndUpgradeToken(row); } catch { return null; }
}

export function markQobuzTokenUsed(token: string): void {
    const hash = hashToken(token);
    db.prepare('UPDATE qobuz_tokens SET lastUsedAt = datetime(\'now\') WHERE tokenHash = ?').run(hash);
}

export function markQobuzTokenFailed(token: string): void {
    const hash = hashToken(token);
    db.prepare(`
        UPDATE qobuz_tokens
        SET failCount = failCount + 1,
            lastFailAt = datetime('now'),
            lastCheckAt = datetime('now'),
            lastCheckStatus = 'failed',
            lastCheckMessage = 'Token failed during Qobuz request',
            status = 'failed'
        WHERE tokenHash = ?
    `).run(hash);
    normalizeQobuzTokenStatuses();
}

export function resetQobuzTokenFailCount(id: number): void {
    db.prepare(`
        UPDATE qobuz_tokens
        SET failCount = 0,
            lastFailAt = NULL,
            lastCheckStatus = NULL,
            lastCheckMessage = NULL,
            status = CASE WHEN enabled = 1 THEN 'standby' ELSE 'disabled' END
        WHERE id = ?
    `).run(id);
    normalizeQobuzTokenStatuses();
}

export function setQobuzTokenQueueOrder(id: number, queueOrder: number): void {
    db.prepare('UPDATE qobuz_tokens SET queueOrder = ? WHERE id = ?').run(queueOrder, id);
    normalizeQobuzTokenStatuses();
}

export function updateQobuzTokenCheck(token: string, status: 'ok' | 'failed' | 'warning', message?: string): void {
    const hash = hashToken(token);
    if (status === 'ok') {
        db.prepare(`
            UPDATE qobuz_tokens
            SET lastCheckAt = datetime('now'),
                lastCheckStatus = 'ok',
                lastCheckMessage = ?,
                failCount = 0,
                lastFailAt = NULL,
                status = CASE WHEN enabled = 1 THEN 'standby' ELSE 'disabled' END
            WHERE tokenHash = ?
        `).run(message || 'Token check passed', hash);
    } else if (status === 'warning') {
        db.prepare(`
            UPDATE qobuz_tokens
            SET lastCheckAt = datetime('now'),
                lastCheckStatus = 'warning',
                lastCheckMessage = ?
            WHERE tokenHash = ?
        `).run(message || 'Token check warning', hash);
    } else {
        db.prepare(`
            UPDATE qobuz_tokens
            SET lastCheckAt = datetime('now'),
                lastCheckStatus = 'failed',
                lastCheckMessage = ?,
                failCount = failCount + 1,
                lastFailAt = datetime('now'),
                status = 'failed'
            WHERE tokenHash = ?
        `).run(message || 'Token check failed', hash);
    }
    normalizeQobuzTokenStatuses();
}

export function reactivateAllQobuzTokens(): number {
    const changes = db.prepare(`
        UPDATE qobuz_tokens
        SET failCount = 0,
            lastFailAt = NULL,
            lastCheckStatus = NULL,
            lastCheckMessage = NULL,
            status = CASE WHEN enabled = 1 THEN 'standby' ELSE 'disabled' END
    `).run().changes;
    normalizeQobuzTokenStatuses();
    return changes;
}

export function setQobuzTokenQueueOrders(ids: number[]): void {
    const update = db.prepare('UPDATE qobuz_tokens SET queueOrder = ? WHERE id = ?');
    const tx = db.transaction(() => {
        ids.forEach((id, index) => update.run(index + 1, id));
    });
    tx();
    normalizeQobuzTokenStatuses();
}

// ======================== App Credentials ========================

export interface QobuzAppCredential {
    id: number;
    appId: string;
    appSecret: string;
    label: string;
    createdAt: string;
}

export function getAllAppCredentials(): QobuzAppCredential[] {
    return db.prepare('SELECT id, appId, appSecret, label, createdAt FROM qobuz_app_credentials ORDER BY id ASC').all() as QobuzAppCredential[];
}

export function addAppCredential(appId: string, appSecret: string, label?: string): { id: number } {
    const result = db.prepare(
        'INSERT INTO qobuz_app_credentials (appId, appSecret, label) VALUES (?, ?, ?)'
    ).run(appId, appSecret, label || '');
    return { id: result.lastInsertRowid as number };
}

export function removeAppCredential(id: number): void {
    db.prepare('UPDATE qobuz_tokens SET appCredentialId = NULL WHERE appCredentialId = ?').run(id);
    db.prepare('DELETE FROM qobuz_app_credentials WHERE id = ?').run(id);
}

export function setTokenAppCredential(tokenId: number, credentialId: number | null): void {
    db.prepare('UPDATE qobuz_tokens SET appCredentialId = ? WHERE id = ?').run(credentialId, tokenId);
    appCredentialCache.clear();
}

const appCredentialCache = new Map<string, { appId: string; appSecret: string } | null>();

export function getAppCredentialForToken(token: string): { appId: string; appSecret: string } | null {
    const hash = hashToken(token);
    const cached = appCredentialCache.get(hash);
    if (cached !== undefined) return cached;
    const row = db.prepare(`
        SELECT c.appId, c.appSecret
        FROM qobuz_tokens t
        JOIN qobuz_app_credentials c ON c.id = t.appCredentialId
        WHERE t.tokenHash = ?
    `).get(hash) as any;
    const result = row ? { appId: row.appId, appSecret: row.appSecret } : null;
    appCredentialCache.set(hash, result);
    return result;
}

let latestAutoCredentialCache: { appId: string; appSecret: string } | null | undefined = undefined;

export function getLatestAutoCredential(): { appId: string; appSecret: string } | null {
    if (latestAutoCredentialCache !== undefined) return latestAutoCredentialCache;
    const row = db.prepare(
        "SELECT appId, appSecret FROM qobuz_app_credentials WHERE label = 'web-player-auto' ORDER BY id DESC LIMIT 1"
    ).get() as any;
    latestAutoCredentialCache = row ? { appId: row.appId, appSecret: row.appSecret } : null;
    return latestAutoCredentialCache;
}

export function clearAppCredentialCache(): void {
    appCredentialCache.clear();
    latestAutoCredentialCache = undefined;
}

export function incrementTokenStat(token: string, requestType: string): void {
    const hash = hashToken(token);
    const dateKey = new Date().toISOString().slice(0, 10);
    db.prepare(`
        INSERT INTO qobuz_token_stats (tokenHash, requestType, dateKey, count)
        VALUES (?, ?, ?, 1)
        ON CONFLICT(tokenHash, requestType, dateKey) DO UPDATE SET count = count + 1
    `).run(hash, requestType, dateKey);
}

export function getTokenStats(tokenId: number): { requestType: string; today: number; total: number }[] {
    const row = db.prepare('SELECT tokenHash FROM qobuz_tokens WHERE id = ?').get(tokenId) as any;
    if (!row) return [];
    const today = new Date().toISOString().slice(0, 10);
    const stats = db.prepare(`
        SELECT requestType,
               SUM(count) as total,
               SUM(CASE WHEN dateKey = ? THEN count ELSE 0 END) as today
        FROM qobuz_token_stats WHERE tokenHash = ?
        GROUP BY requestType
    `).all(today, row.tokenHash) as any[];
    return stats.map(s => ({ requestType: s.requestType, today: s.today, total: s.total }));
}

export function getAllTokenStats(): { tokenHash: string; requestType: string; today: number; total: number }[] {
    const today = new Date().toISOString().slice(0, 10);
    return db.prepare(`
        SELECT tokenHash, requestType,
               SUM(count) as total,
               SUM(CASE WHEN dateKey = ? THEN count ELSE 0 END) as today
        FROM qobuz_token_stats
        GROUP BY tokenHash, requestType
    `).all(today) as any[];
}

export interface QobuzRequestEventInput {
    requestType: string;
    qobuzPath?: string;
    appRoute?: string;
    userId?: string;
    userEmail?: string;
    ip?: string;
    country?: string;
    query?: string;
    token?: string;
    tokenHash?: string;
    // 'cached' and 'blocked' never reach Qobuz: the first is served from our cache, the
    // second is stopped by the antibot. They are logged for the admin history but must
    // stay out of every per-token counter.
    status?: 'success' | 'error' | 'cached' | 'blocked';
    httpStatus?: number;
    durationMs?: number;
}

function cleanTelemetryValue(value?: string | null, maxLength = 500): string | null {
    if (!value) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

export function getQobuzTokenHash(token: string): string {
    return hashToken(token);
}

export function recordQobuzRequestEvent(event: QobuzRequestEventInput): void {
    try {
        const tokenHash = event.tokenHash || (event.token ? hashToken(event.token) : null);
        db.prepare(`
            INSERT INTO qobuz_request_events (
                requestType, qobuzPath, appRoute, userId, userEmail, ip, country, query,
                tokenHash, status, httpStatus, durationMs, createdAt
            ) VALUES (
                @requestType, @qobuzPath, @appRoute, @userId, @userEmail, @ip, @country, @query,
                @tokenHash, @status, @httpStatus, @durationMs, @createdAt
            )
        `).run({
            requestType: cleanTelemetryValue(event.requestType, 80) || 'unknown',
            qobuzPath: cleanTelemetryValue(event.qobuzPath, 120),
            appRoute: cleanTelemetryValue(event.appRoute, 180),
            userId: cleanTelemetryValue(event.userId, 120),
            userEmail: cleanTelemetryValue(event.userEmail, 180),
            ip: cleanTelemetryValue(event.ip, 80),
            country: cleanTelemetryValue(event.country, 12),
            query: cleanTelemetryValue(event.query, 500),
            tokenHash,
            status: event.status || 'success',
            httpStatus: event.httpStatus || null,
            durationMs: event.durationMs || null,
            createdAt: new Date().toISOString(),
        });
    } catch (err) {
        console.warn('[QobuzTelemetry] Failed to record request:', err);
    }
}

export function cleanupOldQobuzRequestEvents(maxAgeHours = 48): number {
    const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000).toISOString();
    const blockedCutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const oldChanges = db.prepare('DELETE FROM qobuz_request_events WHERE id IN (SELECT id FROM qobuz_request_events WHERE createdAt < ? LIMIT 10000)').run(cutoff).changes;
    const blockedChanges = db.prepare("DELETE FROM qobuz_request_events WHERE id IN (SELECT id FROM qobuz_request_events WHERE status = 'blocked' AND createdAt < ? LIMIT 10000)").run(blockedCutoff).changes;
    return oldChanges + blockedChanges;
}

export function countQobuzSearchEventsSince(args: {
    since: string;
    userId?: string | null;
    userEmail?: string | null;
    ip?: string | null;
}): { user: number; ip: number } {
    const userId = cleanTelemetryValue(args.userId, 120);
    const userEmail = cleanTelemetryValue(args.userEmail, 180);
    const ip = cleanTelemetryValue(args.ip, 80);

    const user = (userId || userEmail)
        ? db.prepare(`
            SELECT COUNT(*) as total
            FROM qobuz_request_events
            WHERE createdAt >= @since
              AND appRoute = '/v2/search'
              AND requestType = 'searchQobuz'
              AND status IN ('success', 'error')
              AND (
                (@userId IS NOT NULL AND userId = @userId)
                OR (@userEmail IS NOT NULL AND userEmail = @userEmail)
              )
        `).get({ since: args.since, userId, userEmail }) as any
        : { total: 0 };

    const ipTotal = ip
        ? db.prepare(`
            SELECT COUNT(*) as total
            FROM qobuz_request_events
            WHERE createdAt >= @since
              AND appRoute = '/v2/search'
              AND requestType = 'searchQobuz'
              AND status IN ('success', 'error')
              AND ip = @ip
        `).get({ since: args.since, ip }) as any
        : { total: 0 };

    return {
        user: user?.total || 0,
        ip: ipTotal?.total || 0,
    };
}

function getTelemetryTokenHash(tokenId?: number): string | null {
    if (!tokenId || !Number.isFinite(tokenId) || tokenId <= 0) return null;
    const row = db.prepare('SELECT tokenHash FROM qobuz_tokens WHERE id = ?').get(Math.floor(tokenId)) as any;
    return row?.tokenHash || '__missing_token__';
}

function attachTokenPreview<T extends { tokenEncrypted?: string | null; tokenLabel?: string | null }>(row: T): Omit<T, 'tokenEncrypted'> & { tokenPreview: string | null; tokenLabel: string } {
    const { tokenEncrypted, ...rest } = row;
    let tokenPreview: string | null = null;
    if (tokenEncrypted) {
        try {
            tokenPreview = decryptToken(tokenEncrypted).slice(0, 8) + '...';
        } catch {
            tokenPreview = '???';
        }
    }
    return {
        ...rest,
        tokenLabel: row.tokenLabel || '',
        tokenPreview,
    };
}

export function getQobuzTrafficStats(windowSeconds = 3600, tokenId?: number): any {
    const safeWindowSeconds = Math.min(24 * 60 * 60, Math.max(60, Math.floor(windowSeconds || 3600)));
    const since = new Date(Date.now() - safeWindowSeconds * 1000).toISOString();
    const minuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
    const tokenHash = getTelemetryTokenHash(tokenId);
    const params = { since, minuteAgo, tokenHash };

    // `total` counts only requests that actually hit Qobuz. Cache hits and antibot blocks
    // are reported separately so the token load isn't inflated by traffic we absorbed.
    const totals = db.prepare(`
        SELECT
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as total,
            SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT NULLIF(ip, '')) as uniqueIPs,
            COUNT(DISTINCT NULLIF(userEmail, '')) as uniqueUsers,
            COALESCE(AVG(CASE WHEN status IN ('success', 'error') THEN durationMs END), 0) as avgDurationMs
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
    `).get(params) as any;

    const lastMinute = db.prepare(`
        SELECT SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as total
        FROM qobuz_request_events
        WHERE createdAt >= @minuteAgo AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
    `).get(params) as any;

    const topIdentities = db.prepare(`
        SELECT
            CASE WHEN userEmail IS NOT NULL AND userEmail <> '' THEN userEmail ELSE COALESCE(ip, 'unknown') END as identity,
            CASE WHEN userEmail IS NOT NULL AND userEmail <> '' THEN 'email' ELSE 'ip' END as identityType,
            userEmail,
            ip,
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT requestType) as requestTypes,
            MIN(createdAt) as firstSeen,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
        GROUP BY identityType, identity
        ORDER BY count DESC, blocked DESC
        LIMIT 30
    `).all(params);

    const topIPs = db.prepare(`
        SELECT
            ip,
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT COALESCE(userEmail, '')) as users,
            COUNT(DISTINCT requestType) as requestTypes,
            MIN(createdAt) as firstSeen,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash) AND ip IS NOT NULL AND ip <> ''
        GROUP BY ip
        ORDER BY count DESC, blocked DESC
        LIMIT 30
    `).all(params);

    const topUsers = db.prepare(`
        SELECT
            userEmail,
            userId,
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT ip) as ips,
            COUNT(DISTINCT requestType) as requestTypes,
            MIN(createdAt) as firstSeen,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash) AND userEmail IS NOT NULL AND userEmail <> ''
        GROUP BY userEmail, userId
        ORDER BY count DESC, blocked DESC
        LIMIT 30
    `).all(params);

    const byRequestType = db.prepare(`
        SELECT requestType,
               SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
               SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
               SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
               SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
        GROUP BY requestType
        ORDER BY count DESC, blocked DESC
        LIMIT 30
    `).all(params);

    const byRoute = db.prepare(`
        SELECT COALESCE(appRoute, qobuzPath, 'unknown') as route,
               SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
               SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
               SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
               SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
        GROUP BY route
        ORDER BY count DESC, blocked DESC
        LIMIT 30
    `).all(params);

    const topQueries = db.prepare(`
        SELECT query, COUNT(*) as count, COUNT(DISTINCT COALESCE(ip, '')) as ips, COUNT(DISTINCT COALESCE(userEmail, '')) as users
        FROM qobuz_request_events
        WHERE createdAt >= @since AND (@tokenHash IS NULL OR tokenHash = @tokenHash) AND query IS NOT NULL AND query <> ''
        GROUP BY query
        ORDER BY count DESC
        LIMIT 25
    `).all(params);

    const byToken = (db.prepare(`
        SELECT
            t.id as tokenId,
            t.label as tokenLabel,
            t.tokenEncrypted,
            e.tokenHash,
            SUM(CASE WHEN e.status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN e.status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN e.status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT COALESCE(e.userEmail, '')) as users,
            COUNT(DISTINCT COALESCE(e.ip, '')) as ips,
            MAX(e.createdAt) as lastSeen
        FROM qobuz_request_events e
        LEFT JOIN qobuz_tokens t ON t.tokenHash = e.tokenHash
        WHERE e.createdAt >= @since AND (@tokenHash IS NULL OR e.tokenHash = @tokenHash)
        GROUP BY e.tokenHash
        ORDER BY count DESC
        LIMIT 50
    `).all(params) as any[]).map(attachTokenPreview);

    const recent = (db.prepare(`
        SELECT e.id, e.createdAt, e.requestType, e.qobuzPath, e.appRoute, e.userEmail, e.ip, e.country, e.query, e.status, e.httpStatus, e.durationMs,
               t.id as tokenId, t.label as tokenLabel, t.tokenEncrypted
        FROM qobuz_request_events e
        LEFT JOIN qobuz_tokens t ON t.tokenHash = e.tokenHash
        WHERE e.createdAt >= @since AND (@tokenHash IS NULL OR e.tokenHash = @tokenHash)
        ORDER BY e.createdAt DESC
        LIMIT 80
    `).all(params) as any[]).map(attachTokenPreview);

    const perSecond = db.prepare(`
        SELECT strftime('%Y-%m-%dT%H:%M:%S', createdAt) as second,
               SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count
        FROM qobuz_request_events
        WHERE createdAt >= datetime('now', '-60 seconds') AND (@tokenHash IS NULL OR tokenHash = @tokenHash)
        GROUP BY second
        ORDER BY second ASC
    `).all(params);

    return {
        generatedAt: new Date().toISOString(),
        windowSeconds: safeWindowSeconds,
        tokenId: tokenId && tokenId > 0 ? Math.floor(tokenId) : null,
        totals: {
            total: totals?.total || 0,
            success: totals?.success || 0,
            error: totals?.error || 0,
            cached: totals?.cached || 0,
            blocked: totals?.blocked || 0,
            uniqueIPs: totals?.uniqueIPs || 0,
            uniqueUsers: totals?.uniqueUsers || 0,
            avgDurationMs: Math.round(totals?.avgDurationMs || 0),
            lastMinute: lastMinute?.total || 0,
            rpm: lastMinute?.total || 0,
        },
        topIdentities,
        topIPs,
        topUsers,
        byRequestType,
        byRoute,
        byToken,
        topQueries,
        recent,
        perSecond,
    };
}

export function getQobuzIdentityTrafficDetails(args: {
    windowSeconds?: number;
    tokenId?: number;
    identityType: 'email' | 'ip';
    identity: string;
}): any {
    const lifetime = Number(args.windowSeconds) === 0;
    const safeWindowSeconds = lifetime ? 0 : Math.min(24 * 60 * 60, Math.max(60, Math.floor(args.windowSeconds || 3600)));
    const identity = cleanTelemetryValue(args.identity, 180);
    if (!identity) {
        return {
            generatedAt: new Date().toISOString(),
            windowSeconds: safeWindowSeconds,
            totals: { total: 0, success: 0, error: 0, avgDurationMs: 0, firstSeen: null, lastSeen: null },
            byRequestType: [],
            byRoute: [],
            queries: [],
            recent: [],
        };
    }

    const since = lifetime ? null : new Date(Date.now() - safeWindowSeconds * 1000).toISOString();
    const tokenHash = getTelemetryTokenHash(args.tokenId);
    const identityColumn = args.identityType === 'ip' ? 'ip' : 'userEmail';
    const params = { since, tokenHash, identity };
    const where = `(@since IS NULL OR createdAt >= @since) AND (@tokenHash IS NULL OR tokenHash = @tokenHash) AND ${identityColumn} = @identity`;
    const eventWhere = `(@since IS NULL OR e.createdAt >= @since) AND (@tokenHash IS NULL OR e.tokenHash = @tokenHash) AND e.${identityColumn} = @identity`;

    const totals = db.prepare(`
        SELECT
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as total,
            SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COALESCE(AVG(CASE WHEN status IN ('success', 'error') THEN durationMs END), 0) as avgDurationMs,
            MIN(createdAt) as firstSeen,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE ${where}
    `).get(params) as any;

    const byRequestType = db.prepare(`
        SELECT requestType,
               SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
               SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
               SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
               SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
               MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE ${where}
        GROUP BY requestType
        ORDER BY count DESC, blocked DESC
        LIMIT 50
    `).all(params);

    const byRoute = db.prepare(`
        SELECT COALESCE(appRoute, qobuzPath, 'unknown') as route,
               SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
               SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
               SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
               SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
               MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE ${where}
        GROUP BY route
        ORDER BY count DESC, blocked DESC
        LIMIT 50
    `).all(params);

    const queries = db.prepare(`
        SELECT
            COALESCE(query, '') as query,
            requestType,
            COALESCE(appRoute, qobuzPath, 'unknown') as route,
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE ${where}
        GROUP BY COALESCE(query, ''), requestType, route
        ORDER BY count DESC, blocked DESC, lastSeen DESC
        LIMIT 200
    `).all(params);

    const byDay = db.prepare(`
        SELECT
            substr(createdAt, 1, 10) as day,
            SUM(CASE WHEN status IN ('success', 'error') THEN 1 ELSE 0 END) as count,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
            SUM(CASE WHEN status = 'cached' THEN 1 ELSE 0 END) as cached,
            SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked,
            COUNT(DISTINCT requestType) as requestTypes,
            COUNT(DISTINCT COALESCE(query, '')) as queries,
            MIN(createdAt) as firstSeen,
            MAX(createdAt) as lastSeen
        FROM qobuz_request_events
        WHERE ${where}
        GROUP BY day
        ORDER BY day DESC
        LIMIT 90
    `).all(params);

    const recent = (db.prepare(`
        SELECT e.id, e.createdAt, e.requestType, e.qobuzPath, e.appRoute, e.userEmail, e.ip, e.country, e.query, e.status, e.httpStatus, e.durationMs,
               t.id as tokenId, t.label as tokenLabel, t.tokenEncrypted
        FROM qobuz_request_events e
        LEFT JOIN qobuz_tokens t ON t.tokenHash = e.tokenHash
        WHERE ${eventWhere}
        ORDER BY e.createdAt DESC
        LIMIT 200
    `).all(params) as any[]).map(attachTokenPreview);

    return {
        generatedAt: new Date().toISOString(),
        windowSeconds: safeWindowSeconds,
        tokenId: args.tokenId && args.tokenId > 0 ? Math.floor(args.tokenId) : null,
        identityType: args.identityType,
        identity,
        totals: {
            total: totals?.total || 0,
            success: totals?.success || 0,
            error: totals?.error || 0,
            cached: totals?.cached || 0,
            blocked: totals?.blocked || 0,
            avgDurationMs: Math.round(totals?.avgDurationMs || 0),
            firstSeen: totals?.firstSeen || null,
            lastSeen: totals?.lastSeen || null,
        },
        byRequestType,
        byRoute,
        byDay,
        queries,
        recent,
    };
}

export interface DbUser {
    id: string;
    email: string;
    encryptedPassword?: string | null;
    displayName?: string | null;
    avatarUrl?: string | null;
    role: string;
    provider: string;
    emailVerified: number;
    createdAt?: string;
    updatedAt?: string;
    lastSignInAt?: string | null;
}

export function findDbUserByEmail(email: string): DbUser | null {
    const normalized = email.trim().toLowerCase();
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(normalized) as DbUser | undefined;
    return row || null;
}

export function findDbUserById(id: string): DbUser | null {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as DbUser | undefined;
    return row || null;
}

export function createDbUser(user: {
    id: string;
    email: string;
    encryptedPassword?: string | null;
    displayName?: string | null;
    avatarUrl?: string | null;
    role?: string;
    provider?: string;
    emailVerified?: number;
}): DbUser {
    const stmt = db.prepare(`
        INSERT INTO users (
            id, email, encryptedPassword, displayName, avatarUrl, role, provider, emailVerified, createdAt, updatedAt, lastSignInAt
        ) VALUES (
            @id, @email, @encryptedPassword, @displayName, @avatarUrl, @role, @provider, @emailVerified, datetime('now'), datetime('now'), datetime('now')
        )
    `);
    stmt.run({
        id: user.id,
        email: user.email.trim().toLowerCase(),
        encryptedPassword: user.encryptedPassword || null,
        displayName: user.displayName || user.email.split('@')[0],
        avatarUrl: user.avatarUrl || null,
        role: user.role || 'user',
        provider: user.provider || 'email',
        emailVerified: user.emailVerified ?? 1,
    });
    return findDbUserById(user.id)!;
}

export function updateDbUserLastSignIn(id: string): void {
    db.prepare("UPDATE users SET lastSignInAt = datetime('now'), updatedAt = datetime('now') WHERE id = ?").run(id);
}

export function updateDbUserDisplayName(id: string, displayName: string): void {
    db.prepare("UPDATE users SET displayName = ?, updatedAt = datetime('now') WHERE id = ?").run(displayName, id);
}
