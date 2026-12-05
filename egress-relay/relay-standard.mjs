import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PORT = Number(process.env.RELAY_PORT || 8080);
const HOST = process.env.RELAY_HOST || undefined;
const SECRET = process.env.PROXY_SECRET || '';
const TLS_CERT_DIR = process.env.TLS_CERT_DIR || '';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean));
const API_ORIGIN = 'https://www.qobuz.com/api.json/0.2';
const PATHS = new Set(['/album/get', '/artist/getReleasesList', '/artist/page', '/catalog/search', '/playlist/get', '/track/get', '/track/getFileUrl', '/user/get']);
const FETCH_HOSTS = /(^|\.)(qobuz\.com|akamaized\.net|akamaihd\.net)$/i;
const agent = new https.Agent({ keepAlive: true, maxSockets: 64 });
if (!/^[a-f0-9]{64}$/i.test(SECRET)) throw new Error('PROXY_SECRET must contain 32 hex-encoded bytes');

function json(res, status, data) {
    if (res.headersSent || res.destroyed) return res.destroy();
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
}

function decrypt(encrypted) {
    if (typeof encrypted !== 'string' || encrypted.length > 16384) throw new Error('Invalid credentials');
    const buf = Buffer.from(encrypted, 'base64');
    if (buf.length < 29) throw new Error('Invalid credentials');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(SECRET, 'hex'), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid credentials');
    return data;
}

function authenticate(req, res) {
    let auth;
    try { auth = decrypt(req.headers['x-encrypted-auth']); }
    catch { json(res, 401, { error: 'Invalid credentials' }); return null; }
    const ts = Number(auth._ts);
    if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 120) {
        json(res, 401, { error: 'Expired credentials' }); return null;
    }
    return auth;
}

function mediaTarget(raw) {
    const target = new URL(raw);
    if (target.protocol !== 'https:' || !FETCH_HOSTS.test(target.hostname) || target.username || target.password || (target.port && target.port !== '443')) throw new Error('Host not allowed');
    return target;
}

function openUpstream(target, headers, method = 'GET', signal) {
    return new Promise((resolve, reject) => {
        const request = https.request(target, { headers, method, agent, signal, timeout: 25000 }, resolve);
        request.on('timeout', () => request.destroy(new Error('Upstream timeout')));
        request.on('error', reject);
        request.end();
    });
}

async function catalog(req, res, url) {
    const path = url.searchParams.get('path');
    if (!PATHS.has(path)) return json(res, 403, { error: 'Path not allowed' });
    const auth = authenticate(req, res);
    if (!auth) return;
    const target = new URL(API_ORIGIN + path);
    for (const [key, value] of url.searchParams) if (key !== 'path') target.searchParams.append(key, value);
    const headers = { 'User-Agent': 'ARCOD-Relay/1.0', Accept: 'application/json', 'Accept-Encoding': 'identity' };
    for (const key of ['X-User-Auth-Token', 'X-App-Country']) {
        if (typeof auth[key] === 'string') headers[key] = auth[key];
    }
    if (auth.app_id) headers['X-App-Id'] = String(auth.app_id);
    const controller = new AbortController();
    const stop = () => controller.abort();
    const deadline = setTimeout(stop, 12000);
    res.once('close', stop);
    let upstream;
    const chunks = [];
    let size = 0;
    try {
        if (res.destroyed) return;
        upstream = await openUpstream(target, headers, 'GET', controller.signal);
        for await (const chunk of upstream) {
            size += chunk.length;
            if (size > 10 * 1024 * 1024) throw new Error('Upstream response too large');
            chunks.push(chunk);
        }
    } finally {
        clearTimeout(deadline);
        res.off('close', stop);
        upstream?.destroy();
    }
    if (res.destroyed) return;
    const status = upstream.statusCode || 502;
    console.log(`[relay] ${path} -> ${status}`);
    const output = { 'Content-Type': upstream.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' };
    if (upstream.headers['content-encoding']) output['Content-Encoding'] = upstream.headers['content-encoding'];
    res.writeHead(status, output);
    res.end(Buffer.concat(chunks));
}

async function media(req, res, auth) {
    let target;
    try { target = mediaTarget(auth.url); }
    catch { return json(res, 403, { error: 'Host not allowed' }); }
    const headers = { 'User-Agent': 'ARCOD-Relay/1.0', Accept: '*/*', 'Accept-Encoding': 'identity' };
    if (req.headers.range) headers.Range = req.headers.range;
    const controller = new AbortController();
    const stop = () => controller.abort();
    const deadline = setTimeout(stop, 25000);
    res.once('close', stop);
    let upstream;
    try {
        if (res.destroyed) return;
        upstream = await openUpstream(target, headers, req.method === 'HEAD' ? 'HEAD' : 'GET', controller.signal);
    } catch (error) {
        res.off('close', stop);
        throw error;
    } finally { clearTimeout(deadline); }
    if (res.destroyed) { upstream.destroy(); return; }
    const output = { 'Cache-Control': 'private, no-store' };
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-encoding']) {
        if (upstream.headers[name]) output[name] = upstream.headers[name];
    }
    upstream.on('error', () => res.destroy());
    upstream.on('aborted', () => res.destroy());
    res.once('close', () => upstream.destroy());
    res.writeHead(upstream.statusCode || 502, output);
    upstream.pipe(res);
}

async function route(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/stream') {
        res.setHeader('Vary', 'Origin');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        if (ALLOWED_ORIGINS.has(req.headers.origin)) {
            res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
            res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
        }
        if (req.method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Max-Age': '86400' });
            return res.end();
        }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
    if (url.pathname === '/health') return json(res, 200, { service: 'arcod-egress-relay', transport: 'standard-https', status: 'listening' });
    if (url.pathname === '/restcatalog') return catalog(req, res, url);
    if (url.pathname === '/fetch') {
        const auth = authenticate(req, res);
        if (auth) return media(req, res, auth);
        return;
    }
    if (url.pathname === '/stream') {
        let auth;
        try { auth = decrypt(url.searchParams.get('t')); }
        catch { return json(res, 401, { error: 'Invalid ticket' }); }
        const exp = Number(auth.exp);
        if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return json(res, 410, { error: 'Stream link expired' });
        return media(req, res, auth);
    }
    return json(res, 404, { error: 'Not found' });
}

function dispatch(req, res) {
    route(req, res).catch(error => {
        console.error('[relay] request failed:', error.code || error.name);
        json(res, 502, { error: 'Upstream unavailable' });
    });
}
function tune(server) {
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 70000;
    server.on('error', error => { console.error('[relay] listener failed:', error.code); process.exit(1); });
    return server;
}
const tls = TLS_CERT_DIR ? {
    key: fs.readFileSync(`${TLS_CERT_DIR}/privkey.pem`),
    cert: fs.readFileSync(`${TLS_CERT_DIR}/fullchain.pem`),
} : null;
tune(http.createServer(dispatch)).listen(PORT, HOST, () => console.log(`[relay] http on ${HOST || '*'}:${PORT}`));
if (tls) tune(https.createServer(tls, dispatch)).listen(443, HOST, () => console.log(`[relay] https on ${HOST || '*'}:443`));
