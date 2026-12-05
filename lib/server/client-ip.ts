import { isIP } from 'node:net';
import { NextRequest } from 'next/server';

const CLOUDFLARE_CIDRS = [
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
];

function normalizeIpToken(value?: string | null): string | null {
    if (!value) return null;

    const trimmed = value.trim().replace(/^"|"$/g, '');
    if (!trimmed) return null;

    if (isIP(trimmed)) return trimmed;

    const bracketMatch = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/);
    if (bracketMatch && isIP(bracketMatch[1])) {
        return bracketMatch[1];
    }

    const ipv4WithPortMatch = trimmed.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
    if (ipv4WithPortMatch && isIP(ipv4WithPortMatch[1])) {
        return ipv4WithPortMatch[1];
    }

    return null;
}

function ipv4ToBigInt(ip: string): bigint | null {
    const parts = ip.split('.').map(part => Number(part));
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    return parts.reduce((acc, part) => (acc << BigInt(8)) + BigInt(part), BigInt(0));
}

function ipv6ToBigInt(ip: string): bigint | null {
    const value = ip.split('%')[0].toLowerCase();
    const [leftRaw, rightRaw = ''] = value.split('::');
    if (value.split('::').length > 2) return null;

    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (!value.includes('::') && missing !== 0)) return null;

    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;

    let result = BigInt(0);
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        result = (result << BigInt(16)) + BigInt(parseInt(group, 16));
    }
    return result;
}

function ipToBigInt(ip: string): { value: bigint; bits: 32 | 128; version: 4 | 6 } | null {
    const version = isIP(ip);
    if (version === 4) {
        const value = ipv4ToBigInt(ip);
        return value == null ? null : { value, bits: 32, version: 4 };
    }
    if (version === 6) {
        const value = ipv6ToBigInt(ip);
        return value == null ? null : { value, bits: 128, version: 6 };
    }
    return null;
}

function cidrContains(ip: string, cidr: string): boolean {
    const [rangeIp, prefixRaw] = cidr.split('/');
    const ipParsed = ipToBigInt(ip);
    const rangeParsed = ipToBigInt(rangeIp);
    const prefix = Number(prefixRaw);
    if (!ipParsed || !rangeParsed || ipParsed.version !== rangeParsed.version) return false;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > ipParsed.bits) return false;
    const shift = BigInt(ipParsed.bits - prefix);
    return (ipParsed.value >> shift) === (rangeParsed.value >> shift);
}

function isCloudflareProxy(ip?: string | null): boolean {
    return !!ip && CLOUDFLARE_CIDRS.some(cidr => cidrContains(ip, cidr));
}

function parseForwardedFor(headerValue?: string | null): string[] {
    if (!headerValue) return [];

    return headerValue
        .split(',')
        .map(part => normalizeIpToken(part))
        .filter((value): value is string => Boolean(value));
}

export function getTrustedClientIp(request: NextRequest): string | null {
    const realIp = normalizeIpToken(request.headers.get('x-real-ip'));
    const cfIp = normalizeIpToken(request.headers.get('cf-connecting-ip'));
    const trueClientIp = normalizeIpToken(request.headers.get('true-client-ip'));

    if (isCloudflareProxy(realIp)) {
        if (cfIp) return cfIp;
        if (trueClientIp) return trueClientIp;
    }

    if (realIp) return realIp;

    const forwardedIps = parseForwardedFor(request.headers.get('x-forwarded-for'));
    if (forwardedIps.length > 0) {
        // Convention: the first entry is the original client; subsequent entries are proxies.
        return forwardedIps[0];
    }

    return null;
}
