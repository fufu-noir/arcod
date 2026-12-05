import { NextRequest, NextResponse } from 'next/server';
import { buildBackendHeaders } from '@/lib/server/backend-headers';
import { getBackendUrl } from '@/lib/server/backend-url';

export async function GET(request: NextRequest): Promise<Response> {
    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const error = searchParams.get('error');
    const state = searchParams.get('state');

    const origin = request.headers.get('x-forwarded-host')
        ? `${request.headers.get('x-forwarded-proto') || 'https'}://${request.headers.get('x-forwarded-host')}`
        : request.nextUrl.origin;

    let returnTo: string | null = null;
    if (state) {
        try {
            const decoded = decodeURIComponent(state);
            if (decoded.startsWith('{')) {
                const parsed = JSON.parse(decoded);
                if (typeof parsed.return_to === 'string') returnTo = parsed.return_to;
            } else {
                const sp = new URLSearchParams(state);
                returnTo = sp.get('return_to');
            }
        } catch {
            // Ignore malformed state
        }
    }

    const isAllowedReturn = (urlStr: string): boolean => {
        if (urlStr.startsWith('arcod-player://')) return true;
        try {
            const u = new URL(urlStr);
            const h = u.hostname.toLowerCase();
            return h === 'arcod.xyz' || h.endsWith('.arcod.xyz') || h === 'localhost' || h === '127.0.0.1';
        } catch {
            return false;
        }
    };

    const targetReturn = (returnTo && isAllowedReturn(returnTo)) ? returnTo : null;

    if (error || !code) {
        if (targetReturn) {
            const errUrl = targetReturn.startsWith('arcod-player://')
                ? `${targetReturn}?error=${encodeURIComponent(error || 'missing_code')}`
                : `${targetReturn.replace(/\/+$/, '')}/?error=${encodeURIComponent(error || 'missing_code')}`;
            return NextResponse.redirect(errUrl);
        }
        return NextResponse.redirect(`${origin}/?error=${encodeURIComponent(error || 'missing_code')}`);
    }

    const backendBaseUrl = getBackendUrl();
    if (!backendBaseUrl) {
        return NextResponse.redirect(`${origin}/?error=backend_unavailable`);
    }

    try {
        const redirectUri = `${origin}/api/auth/callback/google`;
        const targetUrl = new URL('/auth/google', backendBaseUrl);

        const backendHeaders = buildBackendHeaders(request, targetUrl, 'POST');
        backendHeaders['Content-Type'] = 'application/json';

        const backendResponse = await fetch(targetUrl.toString(), {
            method: 'POST',
            headers: backendHeaders,
            body: JSON.stringify({
                code,
                redirectUri,
            }),
            signal: AbortSignal.timeout(10000),
        });

        if (!backendResponse.ok) {
            const errData = await backendResponse.json().catch(() => ({}));
            console.error('Google auth callback backend error:', backendResponse.status, errData);
            if (targetReturn) {
                const errUrl = targetReturn.startsWith('arcod-player://')
                    ? `${targetReturn}?error=${encodeURIComponent(errData.error || 'google_auth_failed')}`
                    : `${targetReturn.replace(/\/+$/, '')}/?error=${encodeURIComponent(errData.error || 'google_auth_failed')}`;
                return NextResponse.redirect(errUrl);
            }
            return NextResponse.redirect(`${origin}/?error=${encodeURIComponent(errData.error || 'google_auth_failed')}`);
        }

        const data = await backendResponse.json();
        const token = data.token;

        if (!token) {
            return NextResponse.redirect(`${origin}/?error=invalid_session`);
        }

        if (targetReturn) {
            if (targetReturn.startsWith('arcod-player://')) {
                return NextResponse.redirect(`${targetReturn}#access_token=${encodeURIComponent(token)}&refresh_token=${encodeURIComponent(token)}`);
            }
            return NextResponse.redirect(`${targetReturn.replace(/\/+$/, '')}/#access_token=${encodeURIComponent(token)}&refresh_token=${encodeURIComponent(token)}`);
        }

        return NextResponse.redirect(`${origin}/auth/callback#access_token=${encodeURIComponent(token)}&refresh_token=${encodeURIComponent(token)}`);
    } catch (err: any) {
        console.error('Google auth callback exception:', err);
        return NextResponse.redirect(`${origin}/?error=internal_error`);
    }
}

