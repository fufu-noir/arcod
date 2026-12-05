import { NextRequest } from 'next/server';

/** Same-origin media transport for LAN/localhost development. Tickets remain backend-validated. */
export async function GET(request: NextRequest) {
    if (process.env.NODE_ENV !== 'development') return new Response(null, { status: 404 });
    const ticket = new URL(request.url).searchParams.get('t');
    if (!ticket || ticket.length > 8192) return new Response('Invalid ticket', { status: 400 });
    const backend = process.env.INTERNAL_API_URL;
    if (!backend) return new Response('Backend unavailable', { status: 503 });
    // Fixed upstream: never accept an arbitrary destination from the browser.
    const url = new URL('/v2/stream/play', backend);
    url.searchParams.set('t', ticket);
    const headers = new Headers();
    for (const key of ['range', 'if-range']) {
        const value = request.headers.get(key);
        if (value) headers.set(key, value);
    }
    try {
        const upstream = await fetch(url, {
            headers, signal: request.signal, cache: 'no-store', redirect: 'error',
        });
        const responseHeaders = new Headers({ 'Cache-Control': 'no-store' });
        for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            const value = upstream.headers.get(key);
            if (value) responseHeaders.set(key, value);
        }
        return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    } catch {
        return new Response('Audio upstream unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
}
