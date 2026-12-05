import type { FastifyInstance } from 'fastify';
import { getClientIP } from '../services/antibot.js';
import { createPasswordMailer, type PasswordMailer } from '../services/password-mail.js';
import {
    createResetQueue, takeResetQuota, validResetPassword, hasPasswordReset,
    hashResetPassword, consumePasswordReset, RESET_MESSAGE, INVALID_RESET,
} from '../services/password-reset.js';

export async function passwordResetRoutes(app: FastifyInstance, options: { mailer?: PasswordMailer | null } = {}) {
    const mailer = options.mailer === undefined ? createPasswordMailer() : options.mailer;
    const queue = mailer ? createResetQueue(mailer, () => app.log.warn('Password reset email delivery failed')) : null;
    app.addHook('onClose', async () => { await queue?.close(); });
    app.addHook('onSend', async (_req, reply, payload) => {
        reply.header('Cache-Control', 'no-store');
        reply.header('Referrer-Policy', 'no-referrer');
        return payload;
    });

    app.post<{ Body: { email?: unknown } }>('/auth/forgot-password', { bodyLimit: 2048 }, async (req, reply) => {
        const ip = getClientIP(req);
        if (!takeResetQuota('forgot-ip-minute', ip, 5, 60_000) ||
            !takeResetQuota('forgot-ip-hour', ip, 20, 3_600_000)) {
            return reply.header('Retry-After', '3600').code(429).send({ error: 'Too many requests. Please try again later.' });
        }
        const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        if (email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) {
            return reply.code(400).send({ error: 'Enter a valid email address.' });
        }
        if (!queue?.available) {
            return reply.code(503).send({ error: 'Password recovery is temporarily unavailable. Please try again later.' });
        }
        // This budget includes nonexistent accounts and repeats; it is not an enumeration signal.
        if (!takeResetQuota('forgot-global', 'all', 100, 3_600_000)) {
            return reply.header('Retry-After', '3600').code(503).send({ error: 'Password recovery is busy. Please try again later.' });
        }
        if (takeResetQuota('forgot-email-minute', email, 1, 60_000) &&
            takeResetQuota('forgot-email-hour', email, 3, 3_600_000)) {
            queue.enqueue(email);
        }
        return reply.code(202).send({ message: RESET_MESSAGE });
    });

    let activeHashes = 0;
    app.post<{ Body: { token?: unknown; password?: unknown } }>('/auth/reset-password', { bodyLimit: 2048 }, async (req, reply) => {
        if (!takeResetQuota('reset-ip', getClientIP(req), 10, 60_000)) {
            return reply.header('Retry-After', '60').code(429).send({ error: 'Too many attempts. Please try again in a minute.' });
        }
        const { token, password } = req.body || {};
        if (!validResetPassword(password)) {
            return reply.code(400).send({ error: 'Use at least 8 characters and no more than 72 UTF-8 bytes for your password.' });
        }
        if (!hasPasswordReset(token)) return reply.code(400).send({ error: INVALID_RESET });
        if (activeHashes >= 4) return reply.code(503).send({ error: 'Password recovery is busy. Please try again later.' });
        activeHashes++;
        try {
            const passwordHash = await hashResetPassword(password);
            // Recheck and consume under a write transaction, after asynchronous hashing.
            if (!consumePasswordReset(token, passwordHash)) return reply.code(400).send({ error: INVALID_RESET });
            return reply.send({ success: true });
        } finally {
            activeHashes--;
        }
    });
}
