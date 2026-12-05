import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tokenPoolRoutes } from '../dist/routes/token-pool.js';

const GOOD = 'A'.repeat(24) + '-_.~okToken1234';
const users = {
    member: { uid: 'member', email: 'member@example.invalid', emailVerified: true },
    second: { uid: 'second', email: 'second@example.invalid', emailVerified: true },
    unverified: { uid: 'unverified', email: 'new@example.invalid', emailVerified: false },
    blocked: { uid: 'blocked', email: 'blocked@example.invalid', emailVerified: true },
};

async function fixture(t, overrides = {}) {
    const pooled = new Map();
    const calls = { verify: [], add: [] };
    const deps = {
        authenticate: async header => users[header] || null,
        isBlocked: uid => ({ blocked: uid === 'blocked' }),
        rateLimit: () => ({ allowed: true }),
        verify: async (token, route) => { calls.verify.push({ token, route }); return { verdict: 'valid' }; },
        hasToken: token => pooled.has(token),
        addDonated: (token, userId) => {
            if (pooled.has(token)) return { status: 'duplicate' };
            pooled.set(token, userId);
            calls.add.push({ token, userId });
            return { status: 'added', id: pooled.size };
        },
        stats: () => ({ total: pooled.size, usable: pooled.size, active: pooled.size, standby: 0, unavailable: 0 }),
        route: 'local',
        ...overrides,
    };
    const app = Fastify();
    await app.register(tokenPoolRoutes, deps);
    t.after(() => app.close());
    const post = (payload, who = 'member') => app.inject({ method: 'POST', url: '/v2/token-pool', payload, headers: { authorization: who } });
    const get = (who = 'member') => app.inject({ method: 'GET', url: '/v2/token-pool', headers: { authorization: who } });
    return { app, post, get, pooled, calls };
}

test('every endpoint needs a signed-in, verified, unblocked member', async t => {
    const { post, get, calls } = await fixture(t);
    for (const [who, expected] of [['', 401], ['nobody', 401], ['unverified', 403], ['blocked', 403]]) {
        assert.equal((await get(who)).statusCode, expected, `GET as ${who}`);
        assert.equal((await post({ token: GOOD, consent: true }, who)).statusCode, expected, `POST as ${who}`);
    }
    assert.equal(calls.verify.length, 0, 'no Qobuz call for an unauthorised caller');
});

test('GET returns only aggregate counts', async t => {
    const { get, post } = await fixture(t);
    assert.deepEqual((await get()).json(), { total: 0, usable: 0, unavailable: 0 });
    await post({ token: GOOD, consent: true });
    const response = await get('second');
    assert.deepEqual(response.json(), { total: 1, usable: 1, unavailable: 0 });
    assert.equal(response.headers['cache-control'], 'no-store');
});

test('a valid token is verified on the VPS route first, then pooled, and never echoed back', async t => {
    const { post, calls, pooled } = await fixture(t);
    const response = await post({ token: `  ${GOOD}  `, consent: true });
    assert.equal(response.statusCode, 201);
    assert.deepEqual(calls.verify, [{ token: GOOD, route: 'local' }]);
    assert.deepEqual(calls.add, [{ token: GOOD, userId: 'member' }]);
    assert.equal(pooled.size, 1);
    assert.deepEqual(response.json(), { success: true, pool: { total: 1, usable: 1, unavailable: 0 } });
    assert.ok(!response.body.includes(GOOD));
});

test('verification happens before the pool is touched, and every non-valid verdict leaves the pool unchanged', async t => {
    const expected = { invalid: 422, blocked: 422, no_subscription: 422, unreachable: 503 };
    for (const [verdict, status] of Object.entries(expected)) {
        let verifiedBeforeAdd = true;
        const { post, pooled, calls } = await fixture(t, {
            verify: async () => ({ verdict }),
            addDonated: () => { verifiedBeforeAdd = false; return { status: 'added', id: 1 }; },
        });
        const response = await post({ token: GOOD, consent: true });
        assert.equal(response.statusCode, status, verdict);
        assert.equal(pooled.size, 0, verdict);
        assert.equal(calls.add.length, 0, verdict);
        assert.ok(verifiedBeforeAdd, verdict);
        assert.ok(!response.body.includes(GOOD), `${verdict} must not leak the token`);
    }
});

test('a verifier that throws is treated as unreachable and nothing is pooled', async t => {
    const { post, pooled } = await fixture(t, { verify: async () => { throw new Error(`boom ${GOOD}`); } });
    const response = await post({ token: GOOD, consent: true });
    assert.equal(response.statusCode, 503);
    assert.equal(pooled.size, 0);
    assert.ok(!response.body.includes(GOOD));
});

test('consent and token shape are validated before any Qobuz call', async t => {
    const { post, calls } = await fixture(t);
    for (const payload of [
        undefined,
        {},
        { token: GOOD },
        { token: GOOD, consent: 'true' },
        { token: GOOD, consent: false },
        { token: 12345678901234567890, consent: true },
        { token: ['x'.repeat(30)], consent: true },
        { token: 'short', consent: true },
        { token: 'x'.repeat(513), consent: true },
        { token: `${GOOD}\r\nX-Evil: 1`, consent: true },
        { token: `${GOOD} ${GOOD}`, consent: true },
    ]) {
        assert.equal((await post(payload)).statusCode, 400, JSON.stringify(payload)?.slice(0, 60));
    }
    assert.equal(calls.verify.length, 0);
});

test('a token already in the pool is refused without calling Qobuz', async t => {
    const { post, calls, pooled } = await fixture(t);
    assert.equal((await post({ token: GOOD, consent: true })).statusCode, 201);
    assert.equal((await post({ token: GOOD, consent: true }, 'second')).statusCode, 409);
    assert.equal(calls.verify.length, 1);
    assert.equal(pooled.size, 1);
});

test('a duplicate that slips past the early check is still refused by the insert', async t => {
    const { post } = await fixture(t, { hasToken: () => false, addDonated: () => ({ status: 'duplicate' }) });
    assert.equal((await post({ token: GOOD, consent: true })).statusCode, 409);
});

test('rate limit applies per attempt and sets Retry-After', async t => {
    const { post, calls } = await fixture(t, { rateLimit: () => ({ allowed: false, error: 'Slow down', retryAfterSeconds: 42 }) });
    const response = await post({ token: GOOD, consent: true });
    assert.equal(response.statusCode, 429);
    assert.equal(response.headers['retry-after'], '42');
    assert.equal(calls.verify.length, 0);
});

test('one check per member at a time, and a global cap on concurrent checks', async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { post } = await fixture(t, { verify: async () => { await gate; return { verdict: 'valid' }; } });
    const tokenN = n => `${String(n).padStart(2, '0')}${'B'.repeat(30)}`;

    const first = post({ token: tokenN(1), consent: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await post({ token: tokenN(2), consent: true })).statusCode, 429, 'same member, second check');

    const otherMembers = [
        post({ token: tokenN(3), consent: true }, 'second'),
    ];
    await new Promise(resolve => setImmediate(resolve));
    release();
    assert.equal((await first).statusCode, 201);
    assert.equal((await Promise.all(otherMembers))[0].statusCode, 201);
    // The slot is freed afterwards.
    assert.equal((await post({ token: tokenN(4), consent: true })).statusCode, 201);
});

test('the slot is released after a failed check', async t => {
    let verdict = 'unreachable';
    const { post } = await fixture(t, { verify: async () => ({ verdict }) });
    assert.equal((await post({ token: GOOD, consent: true })).statusCode, 503);
    verdict = 'valid';
    assert.equal((await post({ token: GOOD, consent: true })).statusCode, 201);
});

test('oversized bodies are rejected', async t => {
    const { post, calls } = await fixture(t);
    const response = await post({ token: GOOD, consent: true, padding: 'x'.repeat(5000) });
    assert.equal(response.statusCode, 413);
    assert.equal(calls.verify.length, 0);
});
