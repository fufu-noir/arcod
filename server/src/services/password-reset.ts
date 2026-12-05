import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import db, { findDbUserByEmail } from '../db/client.js';
import { getAuthVersion } from '../auth/session-version.js';
import type { PasswordMailer } from './password-mail.js';

export const RESET_MESSAGE = 'If an account uses this email, you will receive a password reset link. Check your spam folder too.';
export const INVALID_RESET = 'This reset link is invalid or has expired. Request a new one.';
export const RESET_TTL_MS = 30 * 60_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenShape = /^[A-Za-z0-9_-]{43}$/;

export function validResetPassword(value: unknown): value is string {
    return typeof value === 'string' && value.length >= 8 && Buffer.byteLength(value, 'utf8') <= 72;
}

/** Fixed windows are persisted so restarting the service cannot reset quotas. */
export function takeResetQuota(scope: string, identity: string, max: number, windowMs: number, now = Date.now()): boolean {
    return db.transaction(() => {
        db.prepare('DELETE FROM password_reset_limits WHERE expiresAt <= ?').run(now);
        const key = `${scope}:${digest(identity)}`;
        const row = db.prepare('SELECT count FROM password_reset_limits WHERE key = ?').get(key) as { count: number } | undefined;
        if (row && row.count >= max) return false;
        if (!row && (db.prepare('SELECT COUNT(*) AS n FROM password_reset_limits').get() as { n: number }).n >= 10_000) return false;
        db.prepare(`INSERT INTO password_reset_limits (key, count, expiresAt) VALUES (?, 1, ?)
            ON CONFLICT(key) DO UPDATE SET count = count + 1`).run(key, now + windowMs);
        return true;
    }).immediate();
}

export function consumePasswordReset(token: unknown, passwordHash: string, now = Date.now()): boolean {
    if (typeof token !== 'string' || !tokenShape.test(token)) return false;
    return db.transaction(() => {
        const row = db.prepare(`SELECT r.userId FROM password_resets r
            LEFT JOIN user_auth_versions v ON v.userId = r.userId
            WHERE r.tokenHash = ? AND r.expiresAt > ? AND r.authVersion = COALESCE(v.version, 0)`)
            .get(digest(token), now) as { userId: string } | undefined;
        if (!row) return false;
        const updated = db.prepare(`UPDATE users SET encryptedPassword = ?, emailVerified = 1,
            updatedAt = datetime('now') WHERE id = ?`).run(passwordHash, row.userId);
        if (updated.changes !== 1) return false;
        db.prepare(`INSERT INTO user_auth_versions (userId, version) VALUES (?, 1)
            ON CONFLICT(userId) DO UPDATE SET version = version + 1`).run(row.userId);
        db.prepare('DELETE FROM password_resets WHERE userId = ?').run(row.userId);
        return true;
    }).immediate();
}

export function hasPasswordReset(token: unknown, now = Date.now()): token is string {
    if (typeof token !== 'string' || !tokenShape.test(token)) return false;
    return !!db.prepare(`SELECT 1 FROM password_resets r
        LEFT JOIN user_auth_versions v ON v.userId = r.userId
        WHERE r.tokenHash = ? AND r.expiresAt > ? AND r.authVersion = COALESCE(v.version, 0)`)
        .get(digest(token), now);
}

/** All addresses take the same request path; account lookup/SMTP run after response. */
export function createResetQueue(mailer: PasswordMailer, onFailure: () => void) {
    const queue: string[] = [];
    let running: Promise<void> | null = null;
    let closed = false;
    let pending = false;

    async function deliver(email: string) {
        const user = findDbUserByEmail(email);
        if (!user) return;
        const token = randomBytes(32).toString('base64url');
        const tokenHash = digest(token);
        db.prepare('DELETE FROM password_resets WHERE expiresAt <= ?').run(Date.now());
        db.prepare('INSERT INTO password_resets (tokenHash, userId, authVersion, expiresAt) VALUES (?, ?, ?, ?)')
            .run(tokenHash, user.id, getAuthVersion(user.id), Date.now() + RESET_TTL_MS);
        try {
            // Fragments are not sent to the frontend server or reverse-proxy logs.
            await mailer.send(user.email, `${mailer.origin}/auth/reset-password#token=${token}`);
        } catch {
            db.prepare('DELETE FROM password_resets WHERE tokenHash = ?').run(tokenHash);
            onFailure(); // Never log SMTP errors: they can contain recipients/links.
        }
    }

    function start() {
        if (running) return;
        running = (async () => {
            while (queue.length) {
                try { await deliver(queue.shift()!); } catch { onFailure(); }
            }
        })().finally(() => { running = null; });
    }
    return {
        get available() { return !closed && queue.length < 32; },
        enqueue(email: string) {
            if (closed || queue.length >= 32) return false;
            queue.push(email);
            if (!pending) {
                pending = true;
                setImmediate(() => { pending = false; start(); });
            }
            return true;
        },
        async idle() {
            await new Promise<void>(resolve => setImmediate(resolve));
            await running;
        },
        async close() {
            closed = true;
            queue.length = 0;
            await running;
            mailer.close?.();
        },
    };
}

export const hashResetPassword = (password: string) => bcrypt.hash(password, 10);
