import { NextRequest, NextResponse } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const BACKEND_URL = process.env.INTERNAL_API_URL || '';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const url = new URL(`${BACKEND_URL}/auth/signup-policy`);
        const response = await fetch(url.toString(), {
            method: 'POST',
            headers: {
                ...buildBackendHeaders(request, url, 'POST'),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });

        const data = await response.json();
        return NextResponse.json(data, { status: response.status });
    } catch (error: any) {
        console.error('Signup policy proxy error:', error);
        return NextResponse.json(
            { error: error.message || 'Internal server error' },
            { status: 500 }
        );
    }
}
