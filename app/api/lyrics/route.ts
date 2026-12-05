import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

export async function GET(request: NextRequest) {
    return proxyBackendRequest(request, '/v2/lyrics');
}

export async function POST(request: NextRequest) {
    return proxyBackendRequest(request, '/v2/lyrics');
}
