import { NextRequest, NextResponse } from 'next/server';
import z from 'zod';
import { getBackendUrl } from '@/lib/server/backend-url';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const searchParamsSchema = z.object({
    q: z.string().min(1, 'Query is required').max(200),
    offset: z.coerce.number().int().max(1000).min(0).default(0),
    source: z.enum(['qobuz', 'tidal']).default('qobuz'),
});

const BACKEND_URL = getBackendUrl();

export async function GET(request: NextRequest) {
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());

    try {
        const { q, offset, source } = searchParamsSchema.parse(params);

        const url = new URL(`${BACKEND_URL}/v2/search`);
        url.searchParams.set('q', q);
        url.searchParams.set('limit', '50');
        url.searchParams.set('offset', String(offset));
        url.searchParams.set('source', source);

        const headers = buildBackendHeaders(request, url);

        const res = await fetch(url.toString(), { headers, signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]) });
        const data = await res.json();
        return NextResponse.json(data, { status: res.status, headers: res.headers.has('retry-after') ? { 'Retry-After': res.headers.get('retry-after')! } : undefined });
    } catch (error: any) {
        return new NextResponse(
            JSON.stringify({ success: false, error: error?.message || 'Search error' }),
            { status: error instanceof z.ZodError ? 400 : error?.name === 'TimeoutError' ? 504 : 502 }
        );
    }
}
