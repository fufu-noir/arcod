import { NextRequest } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const searchParamsSchema = z.object({
    q: z.string().min(1, 'Query is required').max(200),
    limit: z.coerce.number().int().min(1).max(20).default(5)
});

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());

    try {
        const { q, limit } = searchParamsSchema.parse(params);

        const url = new URL(`${BACKEND_URL}/v2/search`);
        url.searchParams.set('q', q);
        url.searchParams.set('limit', String(limit));

        const headers = buildBackendHeaders(request, url);

        const res = await fetch(url.toString(), { headers });
        const data = await res.json();
        return new Response(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        return new Response(
            JSON.stringify({ success: false, error: error?.message || 'Search error' }),
            { status: 400 }
        );
    }
}
