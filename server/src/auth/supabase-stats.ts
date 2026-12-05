import { config } from '../config.js';
import db from '../db/client.js';

// The Auth admin endpoint sorts full user records even with per_page=1. This
// informational bot counter does not need the same freshness as authentication.
const COUNT_CACHE_MS = 60 * 60_000;
const FAILURE_COOLDOWN_MS = 15 * 60_000;

let cachedCount = 0;
let nextAttemptAt = 0;
let inFlight: Promise<number> | null = null;

function getLocalSqliteUserCount(): number {
    try {
        const row = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count?: number } | undefined;
        return typeof row?.count === 'number' ? row.count : 0;
    } catch {
        return 0;
    }
}

export function getSupabaseUserCount(): Promise<number> {
    if (inFlight) return inFlight;
    if (Date.now() < nextAttemptAt) return Promise.resolve(cachedCount);
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const base = process.env.SUPABASE_URL || config.supabase?.url;
    if (!key || !base || base.includes('fnlghyzwyoklfqyhqlav.supabase.co')) {
        cachedCount = getLocalSqliteUserCount();
        nextAttemptAt = Date.now() + 60_000;
        return Promise.resolve(cachedCount);
    }

    inFlight = (async () => {
        try {
            const response = await fetch(`${base}/auth/v1/admin/users?page=1&per_page=1`, {
                headers: { apikey: key, Authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(5_000),
            });
            void response.body?.cancel().catch(() => {});
            if (!response.ok) throw new Error('Supabase statistics unavailable');
            const value = response.headers.get('x-total-count');
            const count = value === null ? NaN : Number(value);
            if (Number.isSafeInteger(count) && count >= 0) cachedCount = count;
            nextAttemptAt = Date.now() + COUNT_CACHE_MS;
        } catch {
            nextAttemptAt = Date.now() + FAILURE_COOLDOWN_MS;
        }
        return cachedCount;
    })().finally(() => { inFlight = null; });
    return inFlight;
}
