/**
 * API Route: Generate Signed Download URL
 * Proxies to the ARCOD backend V2 API — POST /v2/downloads/{jobId}/url
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ jobId: string }> }
) {
    try {
        const { jobId } = await params;

        // Forward auth header
        const authHeader = request.headers.get('Authorization') || '';
        const downloadToken = request.headers.get('X-Download-Token') || request.headers.get('x-download-token') || '';
        const clientIp = getTrustedClientIp(request);

        const url = new URL(`${BACKEND_URL}/v2/downloads/${jobId}/url`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'Authorization': authHeader,
            ...(downloadToken ? { 'X-Download-Token': downloadToken } : {}),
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
            body: '{}',
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                data,
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Generate signed URL proxy error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
