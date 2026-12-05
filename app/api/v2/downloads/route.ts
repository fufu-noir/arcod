import { signLocalCloudRequest } from '@/server/src/lib/local-cloud-access';
/**
 * API Route: Create Download V2
 * Proxies to the ARCOD backend V2 API with authentication
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

function buildSignedHeaders(request: NextRequest, method: string, url: URL, includeJson = true): Record<string, string> {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
    const clientIp = getTrustedClientIp(request);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
        ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
        ...(authHeader ? { 'Authorization': authHeader } : {}),
        'X-Arcod-Proxy': 'web',
        'X-Arcod-Proxy-Timestamp': timestamp,
        'X-Arcod-Proxy-Signature': signBackendRequest(method, `${url.pathname}${url.search}`, timestamp),
    };

    if (clientIp) {
        headers['X-Forwarded-For'] = clientIp;
        headers['X-Real-IP'] = clientIp;
    }

    return headers;
}

export async function GET(request: NextRequest) {
    try {
        const url = new URL(`${BACKEND_URL}/v2/downloads`);
        const headers = buildSignedHeaders(request, 'GET', url);

        const response = await fetch(url.toString(), {
            method: 'GET',
            headers,
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || data.message || 'Failed to list downloads' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('List downloads error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();

        const url = new URL(`${BACKEND_URL}/v2/downloads`);
        const headers = buildSignedHeaders(request, 'POST', url);
        const localSecret = process.env.LOCAL_CLOUD_ACCESS_SECRET || '';
        if (localSecret) {
            const timestamp = String(Math.floor(Date.now() / 1000));
            headers['X-Arcod-Local-Cloud-Time'] = timestamp;
            headers['X-Arcod-Local-Cloud-Signature'] = signLocalCloudRequest(localSecret, 'POST', url.pathname, timestamp, headers.Authorization || '', body);
        }

        const response = await fetch(url.toString(), {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || data.message || 'Failed to create download' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Create download error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}

export async function DELETE(request: NextRequest) {
    try {
        const url = new URL(`${BACKEND_URL}/v2/downloads`);
        const headers = buildSignedHeaders(request, 'DELETE', url, false);

        const response = await fetch(url.toString(), {
            method: 'DELETE',
            headers,
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || data.message || 'Failed to clear library' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Clear library error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
