import { NextRequest } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const schema = z.object({
    album_id: z.string().min(1).max(120),
    title: z.string().optional(),
    artist: z.string().optional(),
});

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    try {
        const params = schema.parse(Object.fromEntries(new URL(request.url).searchParams.entries()));
        const url = new URL(`${BACKEND_URL}/v2/player/albums/${encodeURIComponent(params.album_id)}`);
        if (params.title) url.searchParams.set('title', params.title);
        if (params.artist) url.searchParams.set('artist', params.artist);
        const res = await fetch(url.toString(), { headers: buildBackendHeaders(request, url) });
        const data = await res.json();
        return new Response(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        return new Response(JSON.stringify({ success: false, error: error?.message || 'Album error' }), { status: 400 });
    }
}
