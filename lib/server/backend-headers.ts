import { NextRequest } from 'next/server';
import { getTrustedClientIp } from './client-ip';
import { signBackendRequest } from './api-proxy-signature';

export function buildBackendHeaders(request: NextRequest | Request, backendUrl?: URL | string, method = 'GET'): Record<string, string> {
    const headers: Record<string, string> = {};
    const country = request.headers.get('Token-Country');
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

    if (country) headers['token-country'] = country;
    if (authHeader) headers.Authorization = authHeader;
    if (request instanceof NextRequest) {
        const clientIp = getTrustedClientIp(request);
        if (clientIp) {
            headers['X-Forwarded-For'] = clientIp;
            headers['X-Real-IP'] = clientIp;
        }
    }

    const target = backendUrl ? new URL(String(backendUrl)) : null;
    if (target) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = signBackendRequest(method, `${target.pathname}${target.search}`, timestamp);
        if (signature) {
            headers['X-Arcod-Proxy'] = 'web';
            headers['X-Arcod-Proxy-Timestamp'] = timestamp;
            headers['X-Arcod-Proxy-Signature'] = signature;
        }
    }

    return headers;
}
