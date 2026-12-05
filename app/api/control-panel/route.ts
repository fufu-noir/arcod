import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

export async function GET(request: NextRequest) {
    return proxyBackendRequest(request, '/admin/dashboard');
}
