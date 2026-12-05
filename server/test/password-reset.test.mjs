import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';

const temp = mkdtempSync(join(tmpdir(), 'arcod-reset-'));
process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.DB_PATH = join(temp, 'auth.db');
process.env.AUTH_DB_PATH = process.env.DB_PATH;
process.env.SUPABASE_JWT_SECRET = 'only-a-test-secret-not-used-anywhere-else';
process.env.SUPABASE_URL = 'https://auth.example.test';
process.env.STREAM_SECRET = 'only-a-test-stream-secret';
process.env.API_PROXY_SECRET = 'only-a-test-proxy-secret';
delete process.env.PASSWORD_RESET_ENABLED;

const { default: db } = await import('../dist/db/client.js');
const { authenticateRequest, signLocalUserToken } = await import('../dist/auth/supabase.js');
const { signTicket, verifyTicket } = await import('../dist/lib/stream-ticket.js');
const { authRoutes } = await import('../dist/routes/auth.js');
const { passwordResetRoutes } = await import('../dist/routes/password-reset.js');
const { createPasswordMailer } = await import('../dist/services/password-mail.js');
const { createResetQueue, consumePasswordReset, hasPasswordReset, validResetPassword, takeResetQuota, RESET_MESSAGE, RESET_TTL_MS } = await import('../dist/services/password-reset.js');
const hash = value => createHash('sha256').update(value).digest('hex');
const passwordHash = bcrypt.hashSync('old-password-for-test', 10);
const user = { id: 'listener', email: 'listener@example.test', role: 'user' };
const insertUser = db.prepare('INSERT INTO users (id, email, encryptedPassword, displayName) VALUES (?, ?, ?, ?)');
beforeEach(() => {
    db.exec('DELETE FROM password_reset_limits; DELETE FROM password_resets; DELETE FROM user_auth_versions; DELETE FROM users;');
    insertUser.run(user.id, user.email, passwordHash, 'Kept display name');
    insertUser.run('other', 'other@example.test', passwordHash, 'Other user');
});
after(() => { db.close(); rmSync(temp, { recursive: true, force: true }); });

function seedToken(uid = user.id, expires = Date.now() + RESET_TTL_MS, version = 0) {
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO password_resets VALUES (?, ?, ?, ?)').run(hash(token), uid, version, expires);
    return token;
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, options = {}) {
    const mails = [];
    const logs = [];
    const app = Fastify({ logger: { stream: { write: line => logs.push(line) } } });
    await app.register(passwordResetRoutes, {
        mailer: {
            origin: 'https://arcod.example.test',
            send: async (email, url) => { mails.push({ email, url }); },
        },
        ...options,
    });
    await app.ready();
    t.after(() => app.close());
    const post = (path, payload, ip = '192.0.2.1', headers = {}) => app.inject({
        method: 'POST', url: `/auth/${path}`, payload, remoteAddress: ip, headers,
    });
    return { post, mails, logs, app };
}

test('known/unknown accounts and repeated requests have identical generic responses; no raw tokens at rest', async t => {
    const { post, mails, logs } = await fixture(t);
    const a = await post('forgot-password', { email: '  LISTENER@example.test  ' }, '192.0.2.1', {
        host: 'attacker.test', 'x-forwarded-host': 'attacker.test',
    });
    const b = await post('forgot-password', { email: 'nobody@example.test' });
    const c = await post('forgot-password', { email: user.email });
    assert.equal(a.statusCode, 202);
    assert.equal(b.statusCode, 202);
    assert.equal(c.statusCode, 202);
    assert.equal(a.body, b.body);
    assert.equal(a.body, c.body);
    assert.deepEqual(a.json(), { message: RESET_MESSAGE });
    assert.equal(a.headers['cache-control'], 'no-store');
    await tick();
    assert.equal(mails.length, 1);
    const url = new URL(mails[0].url);
    assert.equal(url.origin, 'https://arcod.example.test');
    assert.equal(url.pathname, '/auth/reset-password');
    assert.equal(url.search, '');
    const token = new URLSearchParams(url.hash.slice(1)).get('token');
    assert.equal(Buffer.from(token, 'base64url').length, 32);
    const stored = db.prepare('SELECT * FROM password_resets').get();
    assert.equal(stored.tokenHash, hash(token));
    assert.ok(stored.expiresAt <= Date.now() + RESET_TTL_MS);
    assert.equal(JSON.stringify(stored).includes(token), false);
    assert.equal(logs.join('').includes(token), false);
    assert.equal(logs.join('').includes(user.email), false);
});

test('unconfigured SMTP fails identically and does not change accounts or mint reset tokens', async t => {
    const { post } = await fixture(t, { mailer: null });
    const a = await post('forgot-password', { email: user.email });
    const b = await post('forgot-password', { email: 'unknown@example.test' });
    assert.equal(a.statusCode, 503);
    assert.equal(a.body, b.body);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM password_resets').get().n, 0);
    assert.equal(db.prepare('SELECT encryptedPassword FROM users WHERE id = ?').get(user.id).encryptedPassword, passwordHash);
});

test('delivery errors never disclose SMTP details and delete only the failed token', async t => {
    const previous = seedToken();
    let attempted;
    const { post, logs } = await fixture(t, { mailer: {
        origin: 'https://arcod.example.test',
        send: async (_email, url) => { attempted = url; throw Error(`SMTP secret ${url}`); },
    } });
    assert.equal((await post('forgot-password', { email: user.email })).statusCode, 202);
    await tick();
    assert.equal(hasPasswordReset(previous), true);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM password_resets').get().n, 1);
    assert.match(logs.join(''), /Password reset email delivery failed/);
    assert.equal(logs.join('').includes(attempted), false);
});

test('consuming a reset preserves the account, invalidates siblings/sessions/tickets, and cannot be reused', async t => {
    const oldSession = signLocalUserToken(user);
    const claims = jwt.decode(oldSession);
    delete claims.auth_version;
    const legacySession = jwt.sign(claims, process.env.SUPABASE_JWT_SECRET);
    const migratedSession = jwt.sign({ ...claims, sub: 'old-migrated-subject' }, process.env.SUPABASE_JWT_SECRET);
    const oldTicket = signTicket({ trackId: '123', quality: 5, uid: user.id, email: user.email });
    const unrelatedSession = signLocalUserToken({ id: 'other', email: 'other@example.test' });
    const otherReset = seedToken('other');
    const first = seedToken();
    const sibling = seedToken();
    assert.ok(await authenticateRequest(legacySession));
    assert.ok(await authenticateRequest(migratedSession));
    const { post } = await fixture(t);
    const response = await post('reset-password', { token: first, password: 'new-password-for-test', email: 'other@example.test' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(await authenticateRequest(oldSession), null);
    assert.equal(await authenticateRequest(legacySession), null);
    assert.equal(await authenticateRequest(migratedSession), null);
    assert.equal(verifyTicket(oldTicket).ok, false);
    assert.ok(await authenticateRequest(unrelatedSession));
    assert.equal(hasPasswordReset(first), false);
    assert.equal(hasPasswordReset(sibling), false);
    assert.equal(hasPasswordReset(otherReset), true);
    assert.equal((await post('reset-password', { token: first, password: 'another-password' })).statusCode, 400);
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    assert.equal(updated.displayName, 'Kept display name');
    assert.equal(updated.email, user.email);
    assert.equal(updated.role, 'user');
    assert.ok(bcrypt.compareSync('new-password-for-test', updated.encryptedPassword));
    assert.equal(bcrypt.compareSync('old-password-for-test', updated.encryptedPassword), false);
    assert.equal(db.prepare('SELECT encryptedPassword FROM users WHERE id = ?').get('other').encryptedPassword, passwordHash);
    const current = signLocalUserToken(user);
    assert.equal(jwt.decode(current).auth_version, 1);
    assert.ok(await authenticateRequest(current));
    assert.equal(verifyTicket(signTicket({ trackId: '123', quality: 5, uid: user.id })).ok, true);
});

test('login accepts only the new password after recovery', async t => {
    const app = Fastify();
    await app.register(authRoutes);
    t.after(() => app.close());
    assert.equal(consumePasswordReset(seedToken(), bcrypt.hashSync('fresh-password', 10)), true);
    const login = password => app.inject({ method: 'POST', url: '/auth/login', payload: { email: user.email, password } });
    assert.equal((await login('old-password-for-test')).statusCode, 401);
    const response = await login('fresh-password');
    assert.equal(response.statusCode, 200);
    assert.equal(jwt.decode(response.json().token).auth_version, 1);
});

test('two simultaneous submissions of one token have exactly one winner', async t => {
    const { post } = await fixture(t);
    const token = seedToken();
    const responses = await Promise.all([
        post('reset-password', { token, password: 'winning-password-a' }),
        post('reset-password', { token, password: 'winning-password-b' }),
    ]);
    assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 400]);
    assert.equal(db.prepare('SELECT version FROM user_auth_versions WHERE userId = ?').get(user.id).version, 1);
});

test('missing, malformed, expired, tampered, or stale-version tokens cannot change a password', async t => {
    const { post } = await fixture(t);
    const token = seedToken();
    const bad = [null, 123, [], '', 'x', randomBytes(32).toString('base64url'),
        seedToken(user.id, Date.now()), seedToken(user.id, Date.now() + 5000, 4)];
    for (const value of bad) {
        assert.equal((await post('reset-password', { token: value, password: 'valid-password' })).statusCode, 400);
    }
    assert.equal(hasPasswordReset(token), true);
    assert.equal(db.prepare('SELECT encryptedPassword FROM users WHERE id = ?').get(user.id).encryptedPassword, passwordHash);
});

test('password policy rejects short passwords and bcrypt truncation including Unicode', async t => {
    const { post } = await fixture(t);
    const token = seedToken();
    for (const password of [null, {}, '', '1234567', 'a'.repeat(73), 'é'.repeat(37)]) {
        assert.equal((await post('reset-password', { token, password })).statusCode, 400);
        assert.equal(hasPasswordReset(token), true);
    }
    assert.equal(validResetPassword('a'.repeat(72)), true);
    assert.equal(validResetPassword('é'.repeat(36)), true);
});

test('email shape, body limits, IP throttling and spoofed forwarding headers are enforced', async t => {
    const { post } = await fixture(t);
    for (const email of [null, [], 'not-email', 'x@example.test\\r\\nBcc:x@evil.test']) {
        assert.equal((await post('forgot-password', { email }, '192.0.2.2')).statusCode, 400);
    }
    assert.equal((await post('forgot-password', { email: 'a'.repeat(2100) }, '192.0.2.3')).statusCode, 413);
    for (let i = 0; i < 5; i++) {
        assert.equal((await post('forgot-password', { email: `user${i}@example.test` }, '192.0.2.4')).statusCode, 202);
    }
    const blocked = await post('forgot-password', { email: user.email }, '192.0.2.4', { 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.1' });
    assert.equal(blocked.statusCode, 429);
    assert.ok(blocked.headers['retry-after']);
});

test('email/global quotas are persistent, expire, and cap mail floods across source IPs', async t => {
    const { post, mails } = await fixture(t);
    for (let i = 1; i <= 10; i++) await post('forgot-password', { email: user.email }, `192.0.2.${i}`);
    await tick();
    assert.equal(mails.length, 1);
    for (let i = 11; i <= 100; i++) assert.equal((await post('forgot-password', { email: 'missing@example.test' }, `192.0.2.${i}`)).statusCode, 202);
    assert.equal((await post('forgot-password', { email: 'another@example.test' }, '192.0.2.101')).statusCode, 503);
    assert.equal(takeResetQuota('test', 'identity', 1, 1000, 100), true);
    assert.equal(takeResetQuota('test', 'identity', 1, 1000, 1099), false);
    assert.equal(takeResetQuota('test', 'identity', 1, 1000, 1100), true);
});

test('mail queue is bounded during SMTP stalls and retains no work on close', async () => {
    let resolve;
    const pending = new Promise(r => { resolve = r; });
    const queue = createResetQueue({ origin: 'https://arcod.example.test', send: async () => pending }, () => {});
    queue.enqueue(user.email);
    await tick();
    for (let i = 0; i < 32; i++) assert.equal(queue.enqueue(user.email), true);
    assert.equal(queue.available, false);
    assert.equal(queue.enqueue(user.email), false);
    const closing = queue.close();
    resolve();
    await closing;
    assert.equal(queue.available, false);
    assert.equal(queue.enqueue(user.email), false);
});

test('mail configuration is opt-in, HTTPS only, and cannot disable TLS verification', () => {
    assert.equal(createPasswordMailer({}), null);
    const env = {
        PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_ORIGIN: 'https://arcod.example.test',
        SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test', SMTP_FROM: 'no-reply@example.test',
    };
    for (const origin of ['http://arcod.example.test', 'https://evil@arcod.example.test', 'https://arcod.example.test/path', 'https://arcod.example.test/?redirect=evil']) {
        assert.equal(createPasswordMailer({ ...env, PASSWORD_RESET_ORIGIN: origin }), null);
    }
    assert.equal(createPasswordMailer({ ...env, SMTP_PORT: '25' }), null);
    assert.equal(createPasswordMailer({ ...env, SMTP_FROM: 'x@x.test\nBcc:evil@evil.test' }), null);
    const mailer = createPasswordMailer(env);
    assert.equal(mailer.origin, 'https://arcod.example.test');
    mailer.close();
});

test('SMTP uses bounded, verified TLS and sends only a plain-text, fixed-origin reset message', async () => {
    const original = nodemailer.createTransport;
    const captured = {};
    nodemailer.createTransport = options => {
        captured.options = options;
        return { sendMail: async message => { captured.message = message; return { accepted: [message.to.address] }; }, close() {} };
    };
    try {
        const mailer = createPasswordMailer({
            PASSWORD_RESET_ENABLED: 'true', PASSWORD_RESET_ORIGIN: 'https://arcod.example.test',
            SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', SMTP_USER: 'test', SMTP_PASS: 'fixture',
            SMTP_FROM: 'no-reply@example.test',
        });
        const link = `${mailer.origin}/auth/reset-password#token=${'a'.repeat(43)}`;
        await mailer.send(user.email, link);
        assert.equal(captured.options.secure, true);
        assert.equal(captured.options.requireTLS, true);
        assert.equal(captured.options.tls.rejectUnauthorized, true);
        assert.equal(captured.options.tls.minVersion, 'TLSv1.2');
        assert.equal(captured.options.disableFileAccess, true);
        assert.equal(captured.options.disableUrlAccess, true);
        assert.ok(captured.options.socketTimeout > 0 && captured.options.socketTimeout <= 15_000);
        assert.equal(captured.options.logger, false);
        assert.equal(captured.options.debug, false);
        assert.equal(captured.message.to.address, user.email);
        assert.ok(captured.message.text.includes(link));
        assert.match(captured.message.text, /expires in 30 minutes/);
        assert.equal(captured.message.html, undefined);
    } finally {
        nodemailer.createTransport = original;
    }
});
