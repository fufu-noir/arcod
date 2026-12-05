import crypto from 'node:crypto';

/** Missing/null guest tokens must never grant access to account-owned downloads. */
export function matchesDownloadToken(stored: unknown, provided: unknown): boolean {
    if (typeof stored !== 'string' || !stored || typeof provided !== 'string' || !provided) return false;
    const expected = Buffer.from(stored);
    const actual = Buffer.from(provided);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
