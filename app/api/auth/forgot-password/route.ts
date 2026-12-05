import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

export async function POST(request: NextRequest): Promise<Response> {
    const response = await proxyBackendRequest(request, '/auth/forgot-password', undefined, 10_000);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
}
