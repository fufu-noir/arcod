import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-security-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tempDir, 'arcod.db');
process.env.STREAM_SECRET = 'stream-test-secret-that-is-long-enough-for-aes';
process.env.R2_PUBLIC_URL = 'https://dl.arcod.test';
process.env.API_PROXY_SECRET = 'proxy-test-secret';

const { signTicket, verifyTicket } = await import('../dist/lib/stream-ticket.js');
const { sanitizeWorkerUpdates } = await import('../dist/routes/workers.js');
const { updateDownload } = await import('../dist/db/client.js');
const { getClientIP, checkCatalogSearchRateLimit } = await import('../dist/services/antibot.js');
const dbModule = await import('../dist/db/client.js');

test('stream tickets round-trip without exposing readable identity data', () => {
    const ticket = signTicket({
        trackId: '123456',
        quality: 27,
        uid: 'user-123',
        email: 'private@example.test',
        ip: '2001:db8::1',
    });

    assert.equal(ticket.includes('private@example.test'), false);
    assert.equal(ticket.includes(Buffer.from('private@example.test').toString('base64url')), false);

    const result = verifyTicket(ticket);
    assert.equal(result.ok, true);
    if (result.ok) {
        assert.equal(result.ticket.trackId, '123456');
        assert.equal(result.ticket.email, 'private@example.test');
    }
});

test('stream tickets reject tampering and expiry', () => {
    const ticket = signTicket({ trackId: '123', quality: 5, uid: 'user-123' });
    const index = Math.floor(ticket.length / 2);
    const replacement = ticket[index] === 'A' ? 'B' : 'A';
    const tampered = `${ticket.slice(0, index)}${replacement}${ticket.slice(index + 1)}`;
    assert.equal(verifyTicket(tampered).ok, false);

    const expired = signTicket({ trackId: '123', quality: 5, uid: 'user-123', exp: Math.floor(Date.now() / 1000) - 2 });
    assert.deepEqual(verifyTicket(expired), { ok: false, reason: 'expired' });
});

test('worker updates reject arbitrary columns and invalid URLs', () => {
    assert.equal(sanitizeWorkerUpdates('job-id', { tokenEncrypted: 'stolen' }), null);
    assert.equal(sanitizeWorkerUpdates('job-id', { downloadUrl: 'https://attacker.test/file' }), null);
    assert.deepEqual(sanitizeWorkerUpdates('job-id', { status: 'completed', progress: 150 }), {
        status: 'completed',
        progress: 100,
    });
    assert.throws(() => updateDownload('missing-job', { tokenEncrypted: 'stolen' }), /Invalid download update (field|column)/);
});

test('client IP trusts forwarding headers only from a signed web proxy', () => {
    const method = 'GET';
    const url = '/v2/search?q=example';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
        .createHmac('sha256', process.env.API_PROXY_SECRET)
        .update(`${method}\n${url}\n${timestamp}`)
        .digest('hex');
    const request = {
        method,
        url,
        headers: {
            'x-real-ip': '198.51.100.42',
            'x-arcod-proxy-timestamp': timestamp,
            'x-arcod-proxy-signature': signature,
        },
        raw: { socket: { remoteAddress: '203.0.113.10' } },
        ip: '203.0.113.10',
    };

    assert.equal(getClientIP(request), '198.51.100.42');
    request.headers['x-arcod-proxy-signature'] = '0'.repeat(64);
    assert.equal(getClientIP(request), '203.0.113.10');
});

test('search rate limit treats anon-player-* as anonymous IP, samples blocked DB writes, and autobans flooders', () => {
    const floodIp = '198.51.100.99';
    dbModule.unblockIP(floodIp);
    const beforeRows = dbModule.default.prepare("SELECT COUNT(*) as n FROM qobuz_request_events WHERE ip = ? AND status = 'blocked'").get(floodIp).n;

    let blockedCount = 0;
    for (let i = 0; i < 65; i++) {
        const res = checkCatalogSearchRateLimit({
            appRoute: '/v2/search',
            userId: `anon-player-${floodIp}`,
            userEmail: '',
            ip: floodIp,
            query: `song query ${i}`,
            clientApp: 'web',
        });
        if (!res.allowed) blockedCount++;
    }

    assert.ok(blockedCount >= 35, 'excess anonymous searches must be rejected with 429');
    const afterRows = dbModule.default.prepare("SELECT COUNT(*) as n FROM qobuz_request_events WHERE ip = ? AND status = 'blocked'").get(floodIp).n;
    assert.equal(afterRows - beforeRows, 1, 'blocked flood must write at most 1 sampled row per minute');
    const ban = dbModule.isIPBlocked(floodIp);
    assert.equal(ban.blocked, true, 'flooding IP must be autobanned');
    assert.equal(ban.autoban, true);
    dbModule.unblockIP(floodIp);
    assert.equal(dbModule.isIPBlocked(floodIp).blocked, false, 'unblockIP must invalidate the in-memory block cache');
});
