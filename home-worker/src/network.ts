/**
 * Centralized network configuration.
 *
 * All outbound HTTP from this process looks like ordinary browser traffic:
 *   - Audio/image fetches go through a SOCKS5 tunnel when configured, so the
 *     EC2 IP never appears in CDN access logs.
 *   - Every request carries a realistic, rotating browser User-Agent.
 *   - DNS resolution for tunnelled requests happens on the proxy side.
 */
import { SocksProxyAgent } from 'socks-proxy-agent';
import { config } from './config.js';

// Rotate through common browser UAs so a single static string doesn't
// become a fingerprint. Picked from recent stable Chrome/Firefox/Safari.
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
];
let uaIndex = 0;

export function userAgent(): string {
    return USER_AGENTS[uaIndex++ % USER_AGENTS.length];
}

// SOCKS5 agent — tunnels TCP through the configured SSH relay so audio/image
// downloads never originate from the EC2 address. Falls back to direct when
// no tunnel is configured (local dev).
let socksAgent: SocksProxyAgent | null = null;

export function getTunnelAgent(): SocksProxyAgent | null {
    if (socksAgent) return socksAgent;
    const host = config.ssh.host;
    const port = config.ssh.socksPort;
    if (!host || !port) return null;
    socksAgent = new SocksProxyAgent(`socks5h://127.0.0.1:${port}`, {
        timeout: 30_000,
    });
    return socksAgent;
}

/**
 * Headers + agent suitable for fetching media/assets through the tunnel.
 * Pass these into axios requests that hit external CDNs or APIs.
 */
export function tunnelledRequestConfig(extra?: Record<string, string>) {
    const agent = getTunnelAgent();
    return {
        headers: { 'User-Agent': userAgent(), ...extra },
        ...(agent ? { httpAgent: agent, httpsAgent: agent } : {}),
    };
}
