/**
 * API Route: Get Download Status V2
 * Proxies to the ARCOD backend V2 API
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTrustedClientIp } from '@/lib/server/client-ip';
import { signBackendRequest } from '@/lib/server/api-proxy-signature';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ jobId: string }> }
) {
    try {
        const { jobId } = await params;
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
        const downloadToken = request.headers.get('X-Download-Token') || request.headers.get('x-download-token') || '';
        const clientIp = getTrustedClientIp(request);

        const url = new URL(`${BACKEND_URL}/v2/downloads/${jobId}`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(authHeader ? { 'Authorization': authHeader } : {}),
            ...(downloadToken ? { 'X-Download-Token': downloadToken } : {}),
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
            headers
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || 'Failed to get download status' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Get download error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}

export async function DELETE(
    request: NextRequest,
    { params }: { params: Promise<{ jobId: string }> }
) {
    try {
        const { jobId } = await params;
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization') || '';
        const clientIp = getTrustedClientIp(request);

        const url = new URL(`${BACKEND_URL}/v2/downloads/${jobId}`);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers: Record<string, string> = {
            ...(authHeader ? { 'Authorization': authHeader } : {}),
            'X-Arcod-Proxy': 'web',
            'X-Arcod-Proxy-Timestamp': timestamp,
            'X-Arcod-Proxy-Signature': signBackendRequest('DELETE', `${url.pathname}${url.search}`, timestamp),
        };

        if (clientIp) {
            headers['X-Forwarded-For'] = clientIp;
            headers['X-Real-IP'] = clientIp;
        }

        const response = await fetch(url.toString(), {
            method: 'DELETE',
            headers
        });

        const data = await response.json();

        if (!response.ok) {
            return NextResponse.json(
                { error: data.error || 'Failed to delete download' },
                { status: response.status }
            );
        }

        return NextResponse.json(data);

    } catch (error: any) {
        console.error('Delete download error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
