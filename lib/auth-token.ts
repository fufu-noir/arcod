export interface ParsedLocalJwt {
    token: string;
    payload: Record<string, any>;
}

export function parseValidLocalJwt(candidate: string | null | undefined): ParsedLocalJwt | null {
    if (!candidate || typeof candidate !== 'string') return null;
    let rawToken = candidate.trim();
    if (!rawToken) return null;

    if (rawToken.startsWith('{')) {
        try {
            const parsed = JSON.parse(rawToken);
            rawToken = parsed?.access_token || parsed?.currentSession?.access_token || '';
        } catch {
            return null;
        }
    }

    if (rawToken.startsWith('Bearer ')) {
        rawToken = rawToken.slice(7).trim();
    }

    const parts = rawToken.split('.');
    if (parts.length !== 3) return null;

    try {
        const header = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/')));
        // Local auth tokens use HS256; old Supabase ES256 tokens are no longer valid.
        if (header?.alg && header.alg !== 'HS256') return null;

        const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (!payload?.sub || !payload?.email) return null;

        const expMs = (payload.exp || 0) * 1000;
        if (expMs && expMs <= Date.now()) return null;

        return { token: rawToken, payload };
    } catch {
        return null;
    }
}

export const getFreshAuthToken = async (_forceRefresh = false): Promise<string | undefined> => {
    if (typeof window === 'undefined') return undefined;

    try {
        const localToken = localStorage.getItem('arcod_auth_token');
        const parsedPrimary = parseValidLocalJwt(localToken);
        if (parsedPrimary) {
            return parsedPrimary.token;
        }

        const legacyRaw = localStorage.getItem('sb-fnlghyzwyoklfqyhqlav-auth-token');
        const parsedLegacy = parseValidLocalJwt(legacyRaw);
        if (parsedLegacy) {
            try {
                localStorage.setItem('arcod_auth_token', parsedLegacy.token);
            } catch {
                // Ignore storage write errors
            }
            return parsedLegacy.token;
        }

        if (localToken || legacyRaw) {
            try {
                localStorage.removeItem('arcod_auth_token');
                localStorage.removeItem('sb-fnlghyzwyoklfqyhqlav-auth-token');
            } catch {
                // Ignore storage remove errors
            }
        }
    } catch {
        // Ignore storage read errors
    }

    return undefined;
};
