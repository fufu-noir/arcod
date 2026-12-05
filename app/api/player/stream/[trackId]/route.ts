import { NextRequest } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest, { params }: { params: Promise<{ trackId: string }> }) {
    const { trackId } = await params;
    if (!/^\d{1,20}$/.test(trackId)) return Response.json({ error: 'Invalid track ID' }, { status: 400 });
    const incoming = new URL(request.url);
    const url = new URL(`${BACKEND_URL}/v2/player/stream/${encodeURIComponent(trackId)}`);
    for (const [key, value] of incoming.searchParams.entries()) url.searchParams.set(key, value);
    const res = await fetch(url.toString(), { headers: buildBackendHeaders(request, url) });
    const data = await res.json();
    if (process.env.NODE_ENV === 'development' && res.ok && typeof data.url === 'string') {
        const stream = new URL(data.url);
        const ticket = stream.searchParams.get('t');
        if (stream.pathname === '/v2/stream/play' && ticket) {
            data.url = `/api/player/audio?${new URLSearchParams({ t: ticket })}`;
        }
    }
    return Response.json(data, { status: res.status, headers: { 'Cache-Control': 'no-store' } });
}
