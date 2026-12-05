import { NextRequest, NextResponse } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const schema = z.object({
    album_id: z.string().min(1, 'ID is required').max(120),
    title: z.string().max(300).optional(),
    artist: z.string().max(300).optional(),
    source: z.enum(['qobuz', 'tidal']).default('qobuz'),
});

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());
    try {
        const { album_id, title, artist, source } = schema.parse(params);
        const url = new URL(`${BACKEND_URL}/v2/albums/${encodeURIComponent(album_id)}`);
        if (title) url.searchParams.set('title', title);
        if (artist) url.searchParams.set('artist', artist);
        url.searchParams.set('source', source);
        const headers = buildBackendHeaders(request, url);
        const res = await fetch(url.toString(), { headers });
        const data = await res.json();
        return new NextResponse(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        return new NextResponse(
            JSON.stringify({ success: false, error: error?.message || 'Error' }),
            { status: 400 }
        );
    }
}
