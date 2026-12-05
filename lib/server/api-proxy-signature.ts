import crypto from 'node:crypto';

function proxySecret(): string {
    return process.env.API_PROXY_SECRET || '';
}

export function signBackendRequest(method: string, pathAndQuery: string, timestamp: string): string {
    const secret = proxySecret();
    if (!secret) return '';
    return crypto
        .createHmac('sha256', secret)
        .update(`${method.toUpperCase()}\n${pathAndQuery}\n${timestamp}`)
        .digest('hex');
}
