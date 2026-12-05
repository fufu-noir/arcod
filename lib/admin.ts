import { getFreshAuthToken, parseValidLocalJwt } from '@/lib/auth-token';

const adminCache = new Map<string, { isAdmin: boolean; expiresAt: number }>();

/**
 * Check if the current user is an admin.
 * Reads `role` or `app_metadata.role` from the validated local HS256 session JWT.
 * Cached in memory for 10 minutes per user to prevent redundant parsing.
 */
export async function checkIsAdmin(user: { uid: string, email?: string | null } | null): Promise<boolean> {
    if (!user || user.uid === 'guest') return false;

    const cached = adminCache.get(user.uid);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.isAdmin;
    }

    try {
        const token = await getFreshAuthToken();
        if (!token) return false;
        const parsed = parseValidLocalJwt(token);
        if (!parsed) return false;
        const { payload } = parsed;
        const isAdmin = payload.role === 'admin' || payload.app_metadata?.role === 'admin';
        adminCache.set(user.uid, { isAdmin, expiresAt: Date.now() + 10 * 60 * 1000 });
        return isAdmin;
    } catch {
        return false;
    }
}

export function clearAdminCache() {
    adminCache.clear();
}
