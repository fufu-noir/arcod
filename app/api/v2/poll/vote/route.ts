/**
 * API Route: Poll Vote
 * Proxies to the ARCOD backend poll vote endpoint with authentication
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

        if (!authHeader) {
            return NextResponse.json(
                { error: 'Authentication required' },
                { status: 401 }
            );
        }

        const url = new URL(`${BACKEND_URL}/v2/poll/vote`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const clientIp = getTrustedClientIp(request);
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'Authorization': authHeader,
            'X-Arcod-Proxy': 'web',
            'X-Arcod-Proxy-Timestamp': timestamp,
            'X-Arcod-Proxy-Signature': signBackendRequest('POST', `${url.pathname}${url.search}`, timestamp),
        };

        if (clientIp) {
            headers['X-Forwarded-For'] = clientIp;
            headers['X-Real-IP'] = clientIp;
        }

        const response = await fetch(url.toString(), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || 'Failed to vote' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Poll vote proxy error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
