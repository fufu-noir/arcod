import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
        const clientIp = getTrustedClientIp(request);
        const url = new URL(`${BACKEND_URL}/v2/downloads/local`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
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
        return NextResponse.json(data, { status: response.status });
    } catch (error: any) {
        return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 });
    }
}

