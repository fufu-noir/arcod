/**
 * API Route: Poll Results
 * Proxies to the ARCOD backend poll results endpoint
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function GET(request: NextRequest) {
    try {
        const { searchParams } = new URL(request.url);
        const pollId = searchParams.get('pollId');

        if (!pollId) {
            return NextResponse.json(
                { error: 'pollId is required' },
                { status: 400 }
            );
        }

        // Forward auth header if present (to check user's existing vote)
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');

        const url = new URL(`${BACKEND_URL}/v2/poll/results`);
        url.searchParams.set('pollId', pollId);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const clientIp = getTrustedClientIp(request);
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'X-Arcod-Proxy': 'web',
            'X-Arcod-Proxy-Timestamp': timestamp,
            'X-Arcod-Proxy-Signature': signBackendRequest('GET', `${url.pathname}${url.search}`, timestamp),
        };
        if (authHeader) {
            headers['Authorization'] = authHeader;
        }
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
                { error: data.error || 'Failed to get results' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Poll results proxy error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
