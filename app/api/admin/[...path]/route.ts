import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

async function proxyAdmin(request: NextRequest, params: Promise<{ path: string[] }>) {
    const { path } = await params;
    return proxyBackendRequest(request, `/admin/${path.map(encodeURIComponent).join('/')}`, path[0] === 'issues' ? process.env.ISSUES_BACKEND_URL : undefined);
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
    return proxyAdmin(request, context.params);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
    return proxyAdmin(request, context.params);
}

export async function DELETE(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
    return proxyAdmin(request, context.params);
}
