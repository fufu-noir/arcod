/**
 * Tidal album download proxy — streams a ZIP of tagged FLAC files.
 * GET /api/tidal/download-album?albumId=123&quality=6&country=FR
 */
import { NextRequest } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const albumId = request.nextUrl.searchParams.get('albumId');
    const quality = request.nextUrl.searchParams.get('quality') || '27';
    const country = request.nextUrl.searchParams.get('country') || '';

    if (!albumId) return Response.json({ error: 'Missing albumId' }, { status: 400 });

    const url = new URL(`${BACKEND_URL}/v2/tidal/download-album/${encodeURIComponent(albumId)}`);
    url.searchParams.set('quality', quality);
    if (country) url.searchParams.set('country', country);

    const headers = buildBackendHeaders(request, url);
    const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(600_000) });

    if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Album download failed' }));
        return Response.json(data, { status: res.status });
    }

    return new Response(res.body, {
        status: 200,
        headers: {
            'Content-Type': res.headers.get('Content-Type') || 'application/zip',
            ...(res.headers.get('Content-Disposition') ? { 'Content-Disposition': res.headers.get('Content-Disposition')! } : {}),
            'Transfer-Encoding': 'chunked',
        },
    });
}
