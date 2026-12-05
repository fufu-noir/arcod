import crypto from 'crypto';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';

function getHeader(req: FastifyRequest, name: string): string {
    const value = req.headers[name.toLowerCase()];
    return typeof value === 'string' ? value : '';
}

function sign(method: string, pathAndQuery: string, timestamp: string): string {
    return crypto
        .createHmac('sha256', config.security.proxySecret)
        .update(`${method.toUpperCase()}\n${pathAndQuery}\n${timestamp}`)
        .digest('hex');
}

export function hasValidProxySignature(req: FastifyRequest): boolean {
    if (!config.security.proxySecret) return config.nodeEnv !== 'production';

    const timestamp = getHeader(req, 'x-arcod-proxy-timestamp');
    const signature = getHeader(req, 'x-arcod-proxy-signature');
    if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;

    const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (ageSeconds > config.security.proxyMaxSkewSeconds) return false;

    const expected = sign(req.method, req.url, timestamp);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

