import db from '../db/client.js';

export function getAuthVersion(userId: string): number {
    return (db.prepare('SELECT version FROM user_auth_versions WHERE userId = ?')
        .get(userId) as { version: number } | undefined)?.version ?? 0;
}

export function isCurrentAuthVersion(userId: string, claim: unknown): boolean {
    const version = claim === undefined ? 0 : claim;
    return Number.isSafeInteger(version) && version === getAuthVersion(userId);
}
