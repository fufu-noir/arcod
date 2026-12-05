import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Registers one GET handler under several paths (Fastify 5 does not accept an array of URLs).
 * Used to expose the web handlers under their /v2/desktop/* aliases.
 */
export function getAliased(
    fastify: FastifyInstance,
    paths: string[],
    handler: (req: FastifyRequest, reply: FastifyReply) => unknown,
): void {
    for (const path of paths) fastify.get(path, handler as any);
}
