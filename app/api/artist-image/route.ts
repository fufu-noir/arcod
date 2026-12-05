import { NextRequest, NextResponse } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function GET(request: NextRequest) {
    try {
        const name = new URL(request.url).searchParams.get('name') || '';
        const url = new URL(`${BACKEND_URL}/artist-image`);
        url.searchParams.set('name', name);

        const response = await fetch(url.toString(), {
            method: 'GET',
            headers: buildBackendHeaders(request, url, 'GET'),
        });

        const data = await response.json();
        return NextResponse.json(data, { status: response.status });
    } catch (error: any) {
        console.error('Artist image proxy error:', error);
        return NextResponse.json(
            { error: 'Internal server error', imageUrl: null },
            { status: 500 }
        );
    }
}
