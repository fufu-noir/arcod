import type { IncomingHttpHeaders } from 'node:http';
import db from '../db/client.js';

/**
 * Arcod Desktop access policy — /v2/desktop/*
 *
 * The desktop client cannot hold the proxy HMAC secret (anyone could extract it from the
 * binary), so /v2/desktop/* is exempt from the proxy-signature guard and authenticates with
 * the user's Supabase JWT only. Because the app itself cannot be proven authentic, this policy
 * gives admins a kill switch and a minimum client version.
 *
 * Stored in routing_config under 'desktopPolicy'. When no row has been saved the defaults come
 * from the environment: the desktop API stays CLOSED unless DESKTOP_API_ENABLED=true.
 */

export const DEFAULT_DESKTOP_MESSAGE = 'Arcod Desktop is temporarily unavailable. Please try again later.';
export const DESKTOP_CLIENT_HEADER = 'x-arcod-client';

export interface DesktopPolicy {
    enabled: boolean;
    /** Minimum allowed client version, "major.minor.patch". */
    minVersion: string;
    message: string;
}

const VERSION_RE = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
// Client header format: "desktop/1.2.3" (an optional "-beta.1" style suffix is tolerated).
const CLIENT_HEADER_RE = /^desktop\/(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-[0-9A-Za-z.]{1,20})?$/;

export function isValidDesktopVersion(value: unknown): value is string {
    return typeof value === 'string' && VERSION_RE.test(value);
}

function envDefaultPolicy(): DesktopPolicy {
    const envMin = process.env.DESKTOP_MIN_VERSION || '';
    return {
        enabled: process.env.DESKTOP_API_ENABLED === 'true',
        minVersion: isValidDesktopVersion(envMin) ? envMin : '0.0.0',
        message: DEFAULT_DESKTOP_MESSAGE,
    };
}

export function getDesktopPolicy(): DesktopPolicy {
    const fallback = envDefaultPolicy();
    const row = db.prepare("SELECT value FROM routing_config WHERE key = 'desktopPolicy'").get() as { value: string } | undefined;
    if (!row) return fallback;
    try {
        const value = JSON.parse(row.value);
        return {
            enabled: value.enabled === true,
            minVersion: isValidDesktopVersion(value.minVersion) ? value.minVersion : fallback.minVersion,
            message: typeof value.message === 'string' && value.message.trim()
                ? value.message.slice(0, 300)
                : DEFAULT_DESKTOP_MESSAGE,
        };
    } catch {
        return fallback;
    }
}

export function setDesktopPolicy(policy: DesktopPolicy): DesktopPolicy {
    db.prepare("INSERT INTO routing_config (key, value) VALUES ('desktopPolicy', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(JSON.stringify(policy));
    return getDesktopPolicy();
}

function parseTriple(match: RegExpExecArray): [number, number, number] {
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isOlderThan(a: [number, number, number], b: [number, number, number]): boolean {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
}

export type DesktopGateResult =
    | { ok: true }
    | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Gate applied to every /v2/desktop/* request except the public policy endpoint.
 * Checks, in order: kill switch, client header, minimum version, presence of a Bearer token.
 * The token itself is verified by the route handlers (authenticateRequest) — requests without a
 * valid JWT are always rejected there because desktop requests are never treated as trusted-proxy.
 */
export function checkDesktopGate(headers: IncomingHttpHeaders): DesktopGateResult {
    const policy = getDesktopPolicy();
    if (!policy.enabled) {
        return { ok: false, status: 503, body: { error: policy.message, code: 'DESKTOP_DISABLED' } };
    }

    const rawClient = headers[DESKTOP_CLIENT_HEADER];
    const client = typeof rawClient === 'string' ? rawClient.trim() : '';
    const clientMatch = CLIENT_HEADER_RE.exec(client);
    if (!clientMatch) {
        return { ok: false, status: 400, body: { error: 'Missing or invalid X-Arcod-Client header.', code: 'DESKTOP_CLIENT_REQUIRED' } };
    }

    const minMatch = VERSION_RE.exec(policy.minVersion);
    if (minMatch && isOlderThan(parseTriple(clientMatch), parseTriple(minMatch))) {
        return {
            ok: false,
            status: 426,
            body: { error: `Please update Arcod Desktop (minimum version ${policy.minVersion}).`, code: 'CLIENT_OUTDATED', minVersion: policy.minVersion },
        };
    }

    const auth = headers.authorization;
    if (typeof auth !== 'string' || !/^Bearer\s+\S+/i.test(auth)) {
        return { ok: false, status: 401, body: { error: 'Authentication required', code: 'AUTH_REQUIRED' } };
    }

    return { ok: true };
}
