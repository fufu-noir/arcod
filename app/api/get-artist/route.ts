import { NextRequest } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const schema = z.object({ artist_id: z.string().min(1).max(120), source: z.enum(['qobuz', 'tidal']).default('qobuz') });
const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());
    try {
        const { artist_id, source } = schema.parse(params);
        const url = new URL(`${BACKEND_URL}/v2/artists/${encodeURIComponent(artist_id)}`);
        url.searchParams.set('source', source);
        const headers = buildBackendHeaders(request, url);
        const res = await fetch(url.toString(), { headers });
        const data = await res.json();
        return new Response(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        return new Response(JSON.stringify({ success: false, error: error?.message || 'Error' }), { status: 400 });
    }
}
