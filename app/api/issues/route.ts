import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

export async function POST(request: NextRequest) {
    return proxyBackendRequest(request, '/v2/issues', process.env.ISSUES_BACKEND_URL);
}
