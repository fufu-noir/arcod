import { NextRequest } from 'next/server';
import { buildBackendHeaders } from './backend-headers';
import { getBackendUrl } from './backend-url';

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function proxyBackendRequest(request: NextRequest, backendPath: string, backendOverride?: string, timeoutMs?: number): Promise<Response> {
    const backendBaseUrl = backendOverride || getBackendUrl();
    if (!backendBaseUrl) {
        return Response.json({ error: 'Backend URL is not configured' }, { status: 500 });
    }

    const incomingUrl = new URL(request.url);
    const target = new URL(backendPath, backendBaseUrl);
    target.search = incomingUrl.search;

    const headers = buildBackendHeaders(request, target, request.method);
    const contentType = request.headers.get('content-type');
    if (contentType) headers['Content-Type'] = contentType;

    const body = METHODS_WITH_BODY.has(request.method) ? await request.text() : undefined;
    let upstream: Response;
    try {
        upstream = await fetch(target.toString(), {
            method: request.method,
            headers,
            body: body || undefined,
            ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        });
    } catch (error: any) {
        if (!(timeoutMs && error?.name === 'TimeoutError')) console.error('Backend proxy fetch failed:', error);
        return Response.json(
            { success: false, error: 'Backend unavailable' },
            { status: 502 }
        );
    }

    const responseHeaders = new Headers();
    const upstreamContentType = upstream.headers.get('content-type');
    const retryAfter = upstream.headers.get('retry-after');
    if (upstreamContentType) responseHeaders.set('content-type', upstreamContentType);
    if (retryAfter) responseHeaders.set('retry-after', retryAfter);

    return new Response(await upstream.text(), {
        status: upstream.status,
        headers: responseHeaders,
    });
}
