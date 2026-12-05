import { NextRequest } from 'next/server';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

async function readJson(response: Response) {
    try {
        return await response.json();
    } catch {
        return null;
    }
}

export async function GET(request: NextRequest) {
    const [maintenanceResponse, rateLimitResponse] = await Promise.all([
        proxyBackendRequest(request, '/admin/maintenance', undefined, 5000),
        proxyBackendRequest(request, '/v2/rate-limit-status', undefined, 5000),
    ]);
    const [maintenance, rateLimit] = await Promise.all([
        readJson(maintenanceResponse),
        readJson(rateLimitResponse),
    ]);

    return Response.json(
        {
            maintenance: maintenanceResponse.ok ? maintenance : null,
            cloudPolicy: { enabled: false, message: '' },
            localPolicy: maintenanceResponse.ok ? maintenance?.localPolicy : null,
            rateLimit: rateLimitResponse.ok ? rateLimit : null,
        },
        { headers: { 'Cache-Control': 'private, no-store' } }
    );
}
