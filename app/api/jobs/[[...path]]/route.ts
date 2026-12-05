import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

async function proxyJobs(request: NextRequest, params: Promise<{ path?: string[] }>) {
    const { path = [] } = await params;
    const suffix = path.length > 0 ? `/${path.map(encodeURIComponent).join('/')}` : '';
    return proxyBackendRequest(request, `/jobs${suffix}`);
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
    return proxyJobs(request, context.params);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
    return proxyJobs(request, context.params);
}
