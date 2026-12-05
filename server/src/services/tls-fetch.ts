/**
 * TLS-impersonating HTTP client — shells out to curl-impersonate-chrome so the
 * TLS handshake (JA3 fingerprint) matches a real Chrome browser. Akamai and
 * similar CDNs fingerprint the TLS layer; Node.js's default handshake is
 * trivially distinguishable from any real browser.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const CURL_BIN = process.env.CURL_IMPERSONATE_BIN || 'curl_chrome116';
const TIMEOUT_S = parseInt(process.env.CURL_TIMEOUT || '12');

let available: boolean | null = null;

export async function isCurlImpersonateAvailable(): Promise<boolean> {
    if (available !== null) return available;
    try {
        await execFileAsync(CURL_BIN, ['--version']);
        available = true;
    } catch {
        available = false;
        console.warn('[TLS] curl-impersonate not found, falling back to native fetch');
    }
    return available;
}

export interface TlsFetchOptions {
    headers?: Record<string, string>;
    timeout?: number;
}

export async function tlsFetch(url: string, opts?: TlsFetchOptions): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    const args = [
        '-s',
        '-i',
        '--max-time', String(opts?.timeout || TIMEOUT_S),
        '--compressed',
    ];

    if (opts?.headers) {
        for (const [key, value] of Object.entries(opts.headers)) {
            args.push('-H', `${key}: ${value}`);
        }
    }

    args.push(url);

    const { stdout } = await execFileAsync(CURL_BIN, args, {
        maxBuffer: 10 * 1024 * 1024,
        timeout: (opts?.timeout || TIMEOUT_S) * 1000 + 2000,
    });

    const headerEnd = stdout.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
        throw new Error('Invalid response from curl-impersonate');
    }

    const rawHeaders = stdout.substring(0, headerEnd);
    const body = stdout.substring(headerEnd + 4);

    const statusMatch = rawHeaders.match(/^HTTP\/[\d.]+ (\d+)/);
    const status = statusMatch ? parseInt(statusMatch[1]) : 0;

    const headers: Record<string, string> = {};
    for (const line of rawHeaders.split('\r\n').slice(1)) {
        const colonIdx = line.indexOf(':');
        if (colonIdx > 0) {
            headers[line.substring(0, colonIdx).toLowerCase().trim()] = line.substring(colonIdx + 1).trim();
        }
    }

    return { status, body, headers };
}

export async function tlsFetchJson(url: string, opts?: TlsFetchOptions): Promise<{ status: number; data: any }> {
    const { status, body } = await tlsFetch(url, opts);
    try {
        return { status, data: JSON.parse(body) };
    } catch {
        throw new Error(`Invalid JSON from Qobuz (HTTP ${status}): ${body.substring(0, 200)}`);
    }
}
