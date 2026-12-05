/**
 * Stream tickets — short-lived, HMAC-signed handoff tokens for secure streaming.
 *
 * The ticket carries everything the byte-proxy needs (track, quality, user, expiry)
 * so the actual Qobuz CDN URL is never exposed to the client and the play URL
 * cannot be forged or replayed after it expires.
 *
 * Format: "v1." + base64url(iv + authTag + aesGcm(payloadJson))
 */
import crypto from 'crypto';
import { config } from '../config.js';
import { getAuthVersion, isCurrentAuthVersion } from '../auth/session-version.js';
import { findDbUserById, findDbUserByEmail } from '../db/client.js';

export interface StreamTicket {
    trackId: string;
    quality: number;
    uid: string;
    country?: string;
    email?: string;
    ip?: string;
    exp: number; // unix seconds
    authVersion?: number;
}

function b64url(buf: Buffer): string {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Buffer {
    return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function encryptionKey(): Buffer {
    return crypto.createHash('sha256').update(config.stream.secret).digest();
}

export function signTicket(data: Omit<StreamTicket, 'exp'> & { exp?: number }): string {
    const exp = data.exp ?? Math.floor(Date.now() / 1000) + config.stream.ticketTtlSec;
    const user = findDbUserById(data.uid) || (data.email ? findDbUserByEmail(data.email) : undefined);
    const payload: StreamTicket = {
        trackId: data.trackId,
        quality: data.quality,
        uid: data.uid,
        country: data.country,
        email: data.email,
        ip: data.ip,
        exp,
        authVersion: getAuthVersion(user?.id || data.uid),
    };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1.${b64url(Buffer.concat([iv, tag, ciphertext]))}`;
}

export type TicketResult =
    | { ok: true; ticket: StreamTicket }
    | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'revoked' };

export function verifyTicket(token: string): TicketResult {
    if (!token || typeof token !== 'string' || !token.includes('.')) {
        return { ok: false, reason: 'malformed' };
    }

    const [version, encrypted] = token.split('.', 2);
    if (version !== 'v1' || !encrypted) return { ok: false, reason: 'malformed' };

    let payload: StreamTicket;
    try {
        const packed = b64urlDecode(encrypted);
        if (packed.length <= 28) return { ok: false, reason: 'malformed' };
        const iv = packed.subarray(0, 12);
        const tag = packed.subarray(12, 28);
        const ciphertext = packed.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        payload = JSON.parse(plaintext);
    } catch {
        return { ok: false, reason: 'bad_signature' };
    }

    if (!payload.trackId || !payload.uid || typeof payload.exp !== 'number') {
        return { ok: false, reason: 'malformed' };
    }

    if (Math.floor(Date.now() / 1000) > payload.exp) {
        return { ok: false, reason: 'expired' };
    }

    const user = findDbUserById(payload.uid) || (payload.email ? findDbUserByEmail(payload.email) : undefined);
    if (!isCurrentAuthVersion(user?.id || payload.uid, payload.authVersion)) {
        return { ok: false, reason: 'revoked' };
    }
    return { ok: true, ticket: payload };
}
