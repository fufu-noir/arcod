import crypto from 'node:crypto';

function message(method: string, path: string, timestamp: string, authorization: string, body: unknown): string {
    return JSON.stringify([method, path, timestamp, authorization, body]);
}

export function signLocalCloudRequest(secret: string, method: string, path: string, timestamp: string, authorization: string, body: unknown): string {
    if (secret.length < 32) return '';
    return crypto.createHmac('sha256', secret).update(message(method, path, timestamp, authorization, body)).digest('hex');
}

export function hasLocalCloudAccess(req: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: unknown }, secret = process.env.LOCAL_CLOUD_ACCESS_SECRET || '', now = Date.now()): boolean {
    const timestamp = req.headers['x-arcod-local-cloud-time'];
    const signature = req.headers['x-arcod-local-cloud-signature'];
    const authorization = req.headers.authorization;
    if (req.method !== 'POST' || req.url !== '/v2/downloads' || secret.length < 32) return false;
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 60) return false;
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) || typeof authorization !== 'string' || !authorization) return false;
    const expected = signLocalCloudRequest(secret, req.method, req.url, timestamp, authorization, req.body);
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
}
