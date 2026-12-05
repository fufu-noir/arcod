/**
 * Token pool: /v2/token-pool
 *
 * GET   pool counts, for any signed-in member.
 * POST  a member gives a Qobuz token. It is checked against Qobuz first and only enters the
 *       pool if the account authenticates and can stream. Anything else is rejected and
 *       nothing is stored, so a bad or unreachable check can never put a token in the pool.
 *
 * The token is a credential for the member's own Qobuz account. It is never logged, never
 * echoed back, and never part of an error message.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/supabase.js';
import type { QobuzPoolStats } from '../db/client.js';
import type { TokenVerdict } from '../services/qobuz-api.js';

/** Qobuz user_auth_tokens are URL-safe base64-ish. Rejecting everything else also keeps CR/LF out of the header we send. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_\-.~+/=]{20,512}$/;

/** Each check is an outbound call to Qobuz from the VPS, so only a few may run at once. */
const MAX_CONCURRENT_CHECKS = 3;

export interface RateLimitDecision {
    allowed: boolean;
    error?: string;
    retryAfterSeconds?: number;
}

interface Dependencies {
    authenticate: (header: string) => Promise<AuthUser | null>;
    isBlocked: (uid: string, email: string) => { blocked: boolean };
    rateLimit: (req: FastifyRequest, user: AuthUser) => RateLimitDecision;
    verify: (token: string, route: string) => Promise<{ verdict: TokenVerdict }>;
    hasToken: (token: string) => boolean;
    addDonated: (token: string, userId: string) => { status: 'added'; id: number } | { status: 'duplicate' };
    stats: () => QobuzPoolStats;
    /** Egress route used to check the token, and stored for it once pooled. */
    route: string;
}

const REJECTIONS: Record<Exclude<TokenVerdict, 'valid' | 'unreachable'>, string> = {
    invalid: 'Qobuz rejected this token. It may be wrong, expired or signed out.',
    blocked: 'This Qobuz account is blocked, so the token cannot be used.',
    no_subscription: 'This account has no active streaming subscription. Qobuz would only return 30-second samples.',
};

export async function tokenPoolRoutes(app: FastifyInstance, deps: Dependencies) {
    let checksInFlight = 0;
    const usersChecking = new Set<string>();

    /** Same gate as other member features: signed in, verified email, not blocked. */
    async function requireMember(req: FastifyRequest): Promise<{ user: AuthUser } | { status: number; error: string }> {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return { status: 401, error: 'Please sign in to use the token pool.' };
        if (!user.emailVerified || deps.isBlocked(user.uid, user.email).blocked) {
            return { status: 403, error: 'A verified, unrestricted account is required.' };
        }
        return { user };
    }

    app.get('/v2/token-pool', async (req, reply) => {
        const gate = await requireMember(req);
        if ('error' in gate) return reply.code(gate.status).send({ error: gate.error });
        reply.header('Cache-Control', 'no-store');
        const { total, usable, unavailable } = deps.stats();
        return { total, usable, unavailable };
    });

    app.post('/v2/token-pool', { bodyLimit: 2048 }, async (req, reply) => {
        reply.header('Cache-Control', 'no-store');
        const gate = await requireMember(req);
        if ('error' in gate) return reply.code(gate.status).send({ error: gate.error });
        const { user } = gate;

        const limit = deps.rateLimit(req, user);
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(429).send({ error: limit.error || 'Too many attempts. Please try again later.' });
        }

        const body = req.body as { token?: unknown; consent?: unknown } | null;
        if (!body || body.consent !== true) {
            return reply.code(400).send({ error: 'Please confirm you understand how your token will be used.' });
        }
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!TOKEN_PATTERN.test(token)) {
            return reply.code(400).send({ error: 'That does not look like a Qobuz token.' });
        }

        // Already pooled: answer without spending a call on Qobuz.
        if (deps.hasToken(token)) {
            return reply.code(409).send({ error: 'This token is already in the pool.' });
        }

        // One check per member at a time, and a small global cap on outbound checks.
        if (usersChecking.has(user.uid) || checksInFlight >= MAX_CONCURRENT_CHECKS) {
            reply.header('Retry-After', '10');
            return reply.code(429).send({ error: 'Another check is in progress. Please try again in a few seconds.' });
        }
        usersChecking.add(user.uid);
        checksInFlight++;
        let verdict: TokenVerdict;
        try {
            verdict = (await deps.verify(token, deps.route)).verdict;
        } catch {
            // Anything unexpected counts as "could not check". Never pool on doubt.
            verdict = 'unreachable';
        } finally {
            usersChecking.delete(user.uid);
            checksInFlight--;
        }

        if (verdict === 'unreachable') {
            console.warn('[TokenPool] check could not reach Qobuz; token not added');
            return reply.code(503).send({ error: 'We could not reach Qobuz to check this token. Nothing was added. Please try again.' });
        }
        if (verdict !== 'valid') {
            console.log(`[TokenPool] token from user ${user.uid} rejected: ${verdict}`);
            return reply.code(422).send({ error: REJECTIONS[verdict] });
        }

        const added = deps.addDonated(token, user.uid);
        if (added.status === 'duplicate') {
            return reply.code(409).send({ error: 'This token is already in the pool.' });
        }
        console.log(`[TokenPool] token ${added.id} added by user ${user.uid}`);
        const { total, usable, unavailable } = deps.stats();
        return reply.code(201).send({ success: true, pool: { total, usable, unavailable } });
    });
}
