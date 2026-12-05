import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

// The backend does the real work: it authenticates the member, checks the token with Qobuz
// and only then pools it. This route only forwards the request with the signed proxy headers.
// A check calls Qobuz, so allow it more time than the default.
const CHECK_TIMEOUT_MS = 30_000;

export async function GET(request: NextRequest) {
    return proxyBackendRequest(request, '/v2/token-pool', undefined, 10_000);
}

export async function POST(request: NextRequest) {
    return proxyBackendRequest(request, '/v2/token-pool', undefined, CHECK_TIMEOUT_MS);
}
