import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import http from 'node:http';
import https from 'node:https';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arcod-token-pool-'));
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.LAMBDA_PROXY_URL = 'https://relay.example.test/restcatalog';
process.env.PROXY_SECRET = '12'.repeat(32);
process.env.TOKEN_ENCRYPTION_KEY = '34'.repeat(32);
process.env.QOBUZ_APP_ID = 'test-app';
process.env.QOBUZ_SECRET = 'test-secret';
delete process.env.LOCAL_EGRESS_TOKEN_IDS;
mock.method(http, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(https, 'request', () => { throw new Error('Unexpected network request'); });
mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });

const dbModule = await import('../dist/db/client.js');
const db = dbModule.default;

const tokenA = 'pool-test-token-aaaaaaaaaaaa';
const tokenB = 'pool-test-token-bbbbbbbbbbbb';
const route = id => db.prepare('SELECT egressRoute, label, status FROM qobuz_tokens WHERE id=?').get(id);

beforeEach(() => { db.exec('DELETE FROM qobuz_tokens; DELETE FROM qobuz_token_donations;'); });
after(() => { mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('admin-added and donated tokens both default to the VPS', () => {
    const admin = dbModule.addQobuzToken(tokenA, 'admin');
    assert.equal(route(admin.id).egressRoute, 'local');

    const donated = dbModule.addDonatedQobuzToken(tokenB, 'user-1');
    assert.equal(donated.status, 'added');
    assert.equal(route(donated.id).egressRoute, 'local');
    assert.equal(route(donated.id).label, 'community');
    assert.equal(dbModule.DONATED_TOKEN_EGRESS_ROUTE, 'local');
});

test('a donation records its donor by hash only, and the token is stored encrypted', () => {
    const donated = dbModule.addDonatedQobuzToken(tokenA, 'user-1');
    const rows = db.prepare('SELECT userId, tokenHash FROM qobuz_token_donations').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, 'user-1');
    assert.equal(rows[0].tokenHash, dbModule.getQobuzTokenHash(tokenA));
    const stored = db.prepare('SELECT tokenEncrypted FROM qobuz_tokens WHERE id=?').get(donated.id).tokenEncrypted;
    assert.ok(!stored.includes(tokenA));
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM qobuz_token_donations').all()).includes(tokenA));
});

test('a duplicate donation adds neither a token nor a donor row', () => {
    assert.equal(dbModule.addDonatedQobuzToken(tokenA, 'user-1').status, 'added');
    assert.deepEqual(dbModule.addDonatedQobuzToken(tokenA, 'user-2'), { status: 'duplicate' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qobuz_tokens').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qobuz_token_donations').get().n, 1);
    assert.equal(dbModule.hasQobuzToken(tokenA), true);
    assert.equal(dbModule.hasQobuzToken(tokenB), false);
});

test('a failed donor insert rolls the token back out of the pool', () => {
    db.exec('ALTER TABLE qobuz_token_donations RENAME TO qobuz_token_donations_bak');
    try {
        assert.throws(() => dbModule.addDonatedQobuzToken(tokenA, 'user-1'));
        assert.equal(dbModule.hasQobuzToken(tokenA), false);
    } finally {
        db.exec('ALTER TABLE qobuz_token_donations_bak RENAME TO qobuz_token_donations');
    }
});

test('pool stats count usable tokens and leave failed or disabled ones out', () => {
    assert.deepEqual(dbModule.getQobuzPoolStats(), { total: 0, usable: 0, active: 0, standby: 0, unavailable: 0 });
    const a = dbModule.addDonatedQobuzToken(tokenA, 'user-1');
    const b = dbModule.addDonatedQobuzToken(tokenB, 'user-2');
    assert.equal(dbModule.getQobuzPoolStats().total, 2);
    assert.equal(dbModule.getQobuzPoolStats().usable, 2);

    dbModule.updateQobuzTokenCheck(tokenA, 'failed', 'revoked');
    let stats = dbModule.getQobuzPoolStats();
    assert.equal(stats.total, 2);
    assert.equal(stats.usable, 1);
    assert.equal(stats.unavailable, 1);

    dbModule.toggleQobuzToken(b.id, false);
    stats = dbModule.getQobuzPoolStats();
    assert.equal(stats.usable, 0);
    assert.equal(stats.unavailable, 2);
    assert.equal(stats.usable, dbModule.getActiveQobuzTokens().length, 'same definition of usable as the rotation');
    assert.ok(a.id !== b.id);
});
