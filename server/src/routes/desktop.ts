/**
 * Desktop routes — /v2/desktop/policy
 *
 * Public, unauthenticated, read-only. Lets Arcod Desktop learn — before the user signs in —
 * whether the desktop API is open, the minimum client version, and whether Tidal is available.
 * The catalog / stream / lyrics routes themselves live next to their web equivalents under the
 * /v2/desktop/* prefix and are protected by the gate in the global onRequest hook (index.ts).
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getDesktopPolicy } from '../lib/desktop-policy.js';
import { isTidalEnabled } from '../services/tidal-api.js';

export async function desktopRoutes(fastify: FastifyInstance) {
    fastify.get('/v2/desktop/policy', async (_req: FastifyRequest, reply: FastifyReply) => {
        const policy = getDesktopPolicy();
        return reply.header('Cache-Control', 'no-store').send({
            success: true,
            enabled: policy.enabled,
            minVersion: policy.minVersion,
            message: policy.enabled ? '' : policy.message,
            tidal: isTidalEnabled(),
        });
    });
}
