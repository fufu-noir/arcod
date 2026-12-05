import { NextRequest } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const schema = z.object({
    q: z.string().min(1).max(200),
    limit: z.coerce.number().int().min(1).max(50).default(10),
    offset: z.coerce.number().int().min(0).max(1000).default(0),
});

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    try {
        const params = schema.parse(Object.fromEntries(new URL(request.url).searchParams.entries()));
        const url = new URL(`${BACKEND_URL}/v2/player/search`);
        url.searchParams.set('q', params.q);
        url.searchParams.set('limit', String(params.limit));
        url.searchParams.set('offset', String(params.offset));
        const res = await fetch(url.toString(), { headers: buildBackendHeaders(request, url) });
        const data = await res.json();
        return new Response(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        console.error('Player search proxy error:', error);
        return new Response(JSON.stringify({ success: false, error: error?.message || 'Search error' }), { status: 400 });
    }
}
