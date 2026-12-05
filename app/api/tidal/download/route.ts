/**
 * Tidal audio proxy for local mode — streams audio bytes through our backend
 * to avoid CORS blocks from Tidal's CDN.
 *
 * GET /api/tidal/download?trackId=123&quality=27&country=FR
 */
import { NextRequest } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';

const BACKEND_URL = process.env.INTERNAL_API_URL;

export async function GET(request: NextRequest) {
    const trackId = request.nextUrl.searchParams.get('trackId');
    const quality = request.nextUrl.searchParams.get('quality') || '27';
    const country = request.nextUrl.searchParams.get('country') || '';

    if (!trackId || !/^\d{1,20}$/.test(trackId)) {
        return Response.json({ error: 'Invalid track ID' }, { status: 400 });
    }

    const url = new URL(`${BACKEND_URL}/v2/tidal/download/${encodeURIComponent(trackId)}`);
    url.searchParams.set('quality', quality);
    if (country) url.searchParams.set('country', country);

    const headers = buildBackendHeaders(request, url);
    const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(180_000) });

    if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Download failed' }));
        return Response.json(data, { status: res.status });
    }

    // Stream the audio bytes through to the browser
    return new Response(res.body, {
        status: 200,
        headers: {
            'Content-Type': res.headers.get('Content-Type') || 'audio/flac',
            ...(res.headers.get('Content-Length') ? { 'Content-Length': res.headers.get('Content-Length')! } : {}),
            'Cache-Control': 'no-store',
        },
    });
}
