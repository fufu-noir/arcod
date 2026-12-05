/**
 * Tidal stream URL resolver for local mode downloads.
 * Returns the direct audio URL(s) for a Tidal track so the browser can download it.
 *
 * GET /api/tidal/stream?trackId=123&quality=27&country=FR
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

    // Call our backend's Tidal stream endpoint
    const url = new URL(`${BACKEND_URL}/v2/tidal/stream/${encodeURIComponent(trackId)}`);
    url.searchParams.set('quality', quality);
    if (country) url.searchParams.set('country', country);

    const headers = buildBackendHeaders(request, url);
    const res = await fetch(url.toString(), { headers });
    const data = await res.json();
    return Response.json(data, { status: res.status, headers: { 'Cache-Control': 'no-store' } });
}
