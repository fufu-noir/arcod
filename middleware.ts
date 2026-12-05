import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Google OAuth only accepts https://arcod.xyz/api/auth/callback/google, and the
// sign-in flow derives its redirect URI from the page origin, so visitors on a
// non-canonical host hit `redirect_uri_mismatch`. Keep everyone on arcod.xyz.
const CANONICAL_HOST = 'arcod.xyz';
const NON_CANONICAL_HOSTS = new Set(['www.arcod.xyz']);

function requestHostname(request: NextRequest): string {
    const raw = request.headers.get('x-forwarded-host') || request.headers.get('host') || request.nextUrl.host;
    return raw.split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
}

export function middleware(request: NextRequest) {
    if (NON_CANONICAL_HOSTS.has(requestHostname(request))) {
        // Copy the parsed URL rather than re-parsing the path, so a path such as
        // `//other.example` cannot turn this into an open redirect.
        const target = new URL(request.nextUrl.href);
        target.protocol = 'https:';
        target.hostname = CANONICAL_HOST;
        target.port = '';
        return NextResponse.redirect(target, 308);
    }

    const response = NextResponse.next();
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    response.headers.set('X-Frame-Options', 'SAMEORIGIN');
    response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    response.headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
    response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (['/auth/forgot-password', '/auth/reset-password'].includes(request.nextUrl.pathname)) {
        response.headers.set('Referrer-Policy', 'no-referrer');
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    }

    if (process.env.NODE_ENV === 'production') {
        response.headers.set('Content-Security-Policy', [
            "default-src 'self'",
            "base-uri 'self'",
            "object-src 'none'",
            "frame-ancestors 'self'",
            "form-action 'self'",
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://cdn.jsdelivr.net",
            "style-src 'self' 'unsafe-inline'",
            "font-src 'self' data:",
            "img-src 'self' data: blob: https:",
            "media-src 'self' blob: https://api.arcod.xyz https://*.qobuz.com https://*.akamaized.net https://relay.arcod.xyz",
            "connect-src 'self' blob: https://api.arcod.xyz https://cdn.jsdelivr.net https://*.supabase.co wss://*.supabase.co https://*.qobuz.com https://*.akamaized.net https://relay.arcod.xyz",
            "worker-src 'self' blob:",
            'upgrade-insecure-requests',
        ].join('; '));
    }

    return response;
}

// Configure which paths the middleware runs on
export const config = {
    matcher: [
        // Match all paths except static files and API routes
        '/((?!_next/static|_next/image|favicon.ico|api).*)',
    ],
};
