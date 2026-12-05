/**
 * API Route: Rate Limit Status
 * Proxies to the protected backend rate-limit status endpoint.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function GET(request: NextRequest) {
    try {
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
        const clientIp = getTrustedClientIp(request);

        const url = new URL(`${BACKEND_URL}/v2/rate-limit-status`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(authHeader ? { 'Authorization': authHeader } : {}),
            'X-Arcod-Proxy': 'web',
            'X-Arcod-Proxy-Timestamp': timestamp,
            'X-Arcod-Proxy-Signature': signBackendRequest('GET', `${url.pathname}${url.search}`, timestamp),
        };

        if (clientIp) {
            headers['X-Forwarded-For'] = clientIp;
            headers['X-Real-IP'] = clientIp;
        }

        const response = await fetch(url.toString(), {
            method: 'GET',
            headers,
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || 'Failed to get rate limit status' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Rate limit status proxy error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
