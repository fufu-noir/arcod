import { NextRequest } from 'next/server';
import z from 'zod';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const schema = z.object({ playlist_id: z.string().min(1).max(120) });
const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());
    try {
        const { playlist_id } = schema.parse(params);
        const url = new URL(`${BACKEND_URL}/v2/playlists/${encodeURIComponent(playlist_id)}`);
        const headers = buildBackendHeaders(request, url);
        const res = await fetch(url.toString(), { headers });
        const data = await res.json();
        return new Response(JSON.stringify(data), { status: res.status });
    } catch (error: any) {
        return new Response(
            JSON.stringify({ success: false, error: error?.message || 'Playlist fetch error' }),
            { status: 400 }
        );
    }
}
