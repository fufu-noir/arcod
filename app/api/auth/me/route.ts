import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

export async function GET(request: NextRequest): Promise<Response> {
    return proxyBackendRequest(request, '/auth/me');
}

