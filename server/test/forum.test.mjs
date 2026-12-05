import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { forumRoutes } from '../dist/routes/forum.js';

function reqKey(n) {
    return n.toString(16).padStart(32, '0');
}

async function createForumFixture(t, { skipSeed = true } = {}) {
    const prevSkip = process.env.FORUM_SKIP_SEED;
    process.env.FORUM_SKIP_SEED = skipSeed ? '1' : '0';

    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const app = Fastify();

    const users = {
        alice: { uid: 'u-alice-0001', email: 'alice.private@example.invalid', emailVerified: true },
        bob: { uid: 'u-bob-0002', email: 'bob.secret@example.invalid', emailVerified: true },
        helper: { uid: 'u-helper-0003', email: 'helper.contributor@example.invalid', emailVerified: true },
        unverified: { uid: 'u-unverified', email: 'unverified@example.invalid', emailVerified: false },
        blocked: { uid: 'u-blocked', email: 'blocked@example.invalid', emailVerified: true },
        admin: { uid: 'u-fufu-admin', email: 'fufu.owner@example.invalid', emailVerified: true, groups: ['Admins'] },
    };

    await app.register(forumRoutes, {
        db,
        authenticate: async (header) => {
            const key = header.replace(/^Bearer\s+/i, '').trim();
            return users[key] || null;
        },
        isAdmin: (u) => Array.isArray(u.groups) && u.groups.includes('Admins'),
        isBlocked: (uid) => ({ blocked: uid === 'u-blocked' }),
    });

    // Seed matching rows in users table to verify live displayName / avatar / moderator resolution
    const insertUser = db.prepare(`
        INSERT INTO users (id, email, displayName, avatarUrl, role, emailVerified)
        VALUES (?, ?, ?, ?, ?, 1)
    `);
    insertUser.run(users.alice.uid, users.alice.email, 'AliceW', 'https://cdn.arcod.xyz/a.png', 'user');
    insertUser.run(users.bob.uid, users.bob.email, null, 'javascript:alert(1)', 'user');
    insertUser.run(users.helper.uid, users.helper.email, 'HelperDev', null, 'user');
    insertUser.run(users.admin.uid, users.admin.email, 'fufu', null, 'admin');

    t.after(async () => {
        if (prevSkip === undefined) delete process.env.FORUM_SKIP_SEED;
        else process.env.FORUM_SKIP_SEED = prevSkip;
        await app.close();
        db.close();
    });

    const call = (method, url, payload, who = '') =>
        app.inject({
            method,
            url,
            payload,
            headers: who ? { authorization: `Bearer ${who}` } : {},
        });

    return { db, call, users };
}

test('seeds lowercase arcod starter discussions on empty database', async (t) => {
    const { call } = await createForumFixture(t, { skipSeed: false });
    const res = await call('GET', '/v2/forum/topics');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 3);
    assert.ok(body.topics.some(topic => topic.title.includes('arcod')));
    for (const topic of body.topics) {
        assert.equal(topic.author.name, 'arcod');
        assert.equal(topic.author.role, 'admin');
        assert.ok(!topic.title.includes('ARCOD'));
    }
});

test('enforces authentication, email verification, blocklist, and blocks privilege escalation', async (t) => {
    const { call } = await createForumFixture(t);
    const validTopic = {
        space: 'bugs',
        title: 'Crossfade cuts early on ALAC tracks',
        body: 'When playing two consecutive ALAC tracks on player, transition cuts 1s early.',
        platform: 'player',
        downloadMode: 'n/a',
        errorCode: '#010',
        environment: 'Firefox 132 / Linux',
        requestKey: reqKey(1),
    };

    for (const [who, expected] of [['', 401], ['unverified', 403], ['blocked', 403]]) {
        const res = await call('POST', '/v2/forum/topics', validTopic, who);
        assert.equal(res.statusCode, expected, `expected ${expected} for ${who || 'anon'}`);
    }

    // Regular member cannot publish official announcements, pin, or lock
    assert.equal(
        (await call('POST', '/v2/forum/topics', { ...validTopic, space: 'guides', kind: 'announcement', requestKey: reqKey(2) }, 'alice')).statusCode,
        403,
    );
    assert.equal(
        (await call('POST', '/v2/forum/topics', { ...validTopic, pinned: true, requestKey: reqKey(3) }, 'alice')).statusCode,
        403,
    );
    assert.equal(
        (await call('POST', '/v2/forum/topics', { ...validTopic, locked: true, requestKey: reqKey(4) }, 'alice')).statusCode,
        403,
    );

    // Regular member cannot claim reserved "arcod" handle or include "@" in handle
    assert.equal((await call('PATCH', '/v2/forum/profile', { handle: 'arcod' }, 'alice')).statusCode, 403);
    assert.equal((await call('PATCH', '/v2/forum/profile', { handle: 'alice@evil.com' }, 'alice')).statusCode, 400);
});

test('never leaks private email addresses or unsafe avatar schemes in public responses', async (t) => {
    const { call } = await createForumFixture(t);

    const created = await call('POST', '/v2/forum/topics', {
        space: 'bugs',
        title: 'ZIP download stops at 39 percent on large classical release',
        body: 'Downloading a 24-bit 192kHz album in local mode stops during MD5 step.',
        platform: 'downloader',
        downloadMode: 'local',
        errorCode: '#010',
        requestKey: reqKey(10),
    }, 'bob');
    assert.equal(created.statusCode, 201);
    const topicId = created.json().topic.id;

    const replyRes = await call('POST', `/v2/forum/topics/${topicId}/replies`, {
        body: 'Try disabling FLAC MD5 fix or downloading tracks individually on mobile.',
        requestKey: reqKey(11),
    }, 'alice');
    assert.equal(replyRes.statusCode, 201);

    for (const url of [
        '/v2/forum/overview',
        '/v2/forum/topics',
        '/v2/forum/similar?q=classical+010',
        `/v2/forum/topics/${topicId}`,
        `/v2/forum/topics/zip-download-stops-${topicId}`,
    ]) {
        const res = await call('GET', url);
        assert.equal(res.statusCode, 200);
        const raw = res.body;
        assert.ok(!raw.includes('example.invalid'), `leaked email domain on ${url}`);
        assert.ok(!raw.includes('bob.secret@'), `leaked bob email on ${url}`);
        assert.ok(!raw.includes('alice.private@'), `leaked alice email on ${url}`);
        assert.ok(!raw.includes('javascript:'), `leaked unsafe avatar URL on ${url}`);
        assert.ok(!raw.includes('requestKey'), `leaked requestKey on ${url}`);
    }
});

test('supports idempotent creation, hourly rate limits, voting, accepted solution, moderator workflow, and locked topics', async (t) => {
    const { call } = await createForumFixture(t);

    // 1. Create bug report + verify idempotent retry
    const payload = {
        space: 'bugs',
        title: 'Cover art missing on ALAC local downloads',
        body: 'Downloaded EP in ALAC local mode and embedded cover metadata did not show up.',
        platform: 'downloader',
        downloadMode: 'local',
        requestKey: reqKey(100),
    };
    const first = await call('POST', '/v2/forum/topics', payload, 'alice');
    assert.equal(first.statusCode, 201);
    const topic = first.json().topic;

    const retry = await call('POST', '/v2/forum/topics', payload, 'alice');
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().topic.id, topic.id);

    // 2. Bob cannot edit or delete Alice's topic, nor set staff statuses
    assert.equal((await call('PATCH', `/v2/forum/topics/${topic.id}`, { title: 'Hacked title' }, 'bob')).statusCode, 403);
    assert.equal((await call('DELETE', `/v2/forum/topics/${topic.id}`, undefined, 'bob')).statusCode, 403);
    assert.equal((await call('PATCH', `/v2/forum/topics/${topic.id}`, { status: 'fixed' }, 'alice')).statusCode, 403);

    // 3. Helper replies; Alice marks Helper's reply as accepted solution -> Helper gets notification
    const replyRes = await call('POST', `/v2/forum/topics/${topic.id}/replies`, {
        body: 'Make sure attachCover is enabled in settings and refresh so the latest MP4 atom muxer loads.',
        requestKey: reqKey(101),
    }, 'helper');
    assert.equal(replyRes.statusCode, 201);
    const replyId = replyRes.json().reply.id;

    // Bob cannot mark solution on Alice's topic
    assert.equal((await call('POST', `/v2/forum/topics/${topic.id}/solution`, { replyId }, 'bob')).statusCode, 403);

    const markSol = await call('POST', `/v2/forum/topics/${topic.id}/solution`, { replyId }, 'alice');
    assert.equal(markSol.statusCode, 200);
    assert.equal(markSol.json().status, 'solved');
    assert.equal(markSol.json().acceptedReplyId, replyId);

    const helperNotifs = await call('GET', '/v2/forum/notifications', undefined, 'helper');
    assert.equal(helperNotifs.statusCode, 200);
    assert.equal(helperNotifs.json().unreadCount, 1);
    assert.equal(helperNotifs.json().notifications[0].type, 'solution');

    // 4. Vote toggling stays consistent
    assert.equal(topic.voteCount, 1); // creator's initial vote
    const bobVote1 = await call('POST', `/v2/forum/topics/${topic.id}/vote`, undefined, 'bob');
    assert.deepEqual(bobVote1.json(), { voted: true, voteCount: 2 });
    const bobVote2 = await call('POST', `/v2/forum/topics/${topic.id}/vote`, undefined, 'bob');
    assert.deepEqual(bobVote2.json(), { voted: false, voteCount: 1 });

    // 5. Admin promotes Helper to Forum Moderator; Moderator can triage & lock, but CANNOT manage moderators
    assert.equal((await call('GET', '/v2/forum/moderators', undefined, 'helper')).statusCode, 403);
    const promote = await call('POST', '/v2/forum/moderators', {
        identifier: 'helper.contributor@example.invalid',
        note: 'Community helper',
    }, 'admin');
    assert.equal(promote.statusCode, 201);

    // Moderator still cannot promote others (admin-only!)
    assert.equal((await call('POST', '/v2/forum/moderators', { identifier: 'bob.secret@example.invalid' }, 'helper')).statusCode, 403);

    // Moderator CAN mark status = 'fixed' and lock the thread
    const triage = await call('PATCH', `/v2/forum/topics/${topic.id}`, {
        status: 'fixed',
        locked: true,
        pinned: true,
    }, 'helper');
    assert.equal(triage.statusCode, 200);
    assert.equal(triage.json().topic.status, 'fixed');
    assert.equal(triage.json().topic.locked, true);
    assert.equal(triage.json().topic.pinned, true);

    // Once locked, regular members (even topic owner Alice) cannot reply, edit, or delete
    assert.equal((await call('POST', `/v2/forum/topics/${topic.id}/replies`, { body: 'Another reply', requestKey: reqKey(102) }, 'bob')).statusCode, 403);
    assert.equal((await call('PATCH', `/v2/forum/topics/${topic.id}`, { title: 'Trying to edit locked' }, 'alice')).statusCode, 403);
    assert.equal((await call('DELETE', `/v2/forum/topics/${topic.id}`, undefined, 'alice')).statusCode, 403);

    // Alice received notifications for Helper's reply and status update
    const aliceNotifs = await call('GET', '/v2/forum/notifications', undefined, 'alice');
    assert.equal(aliceNotifs.json().unreadCount, 2);
    await call('POST', '/v2/forum/notifications/read', {}, 'alice');
    assert.equal((await call('GET', '/v2/forum/notifications', undefined, 'alice')).json().unreadCount, 0);

    // 6. Hourly topic rate limit (6 topics/hr for regular member)
    for (let i = 2; i <= 6; i++) {
        const r = await call('POST', '/v2/forum/topics', {
            space: 'ideas',
            title: `Feature idea number ${i} for arcod`,
            body: 'Detailed suggestion body with more than twelve characters.',
            requestKey: reqKey(200 + i),
        }, 'alice');
        assert.equal(r.statusCode, 201);
    }
    const seventh = await call('POST', '/v2/forum/topics', {
        space: 'ideas',
        title: 'Seventh topic within the same hour',
        body: 'This should hit the 6 topics per hour anti-spam cap.',
        requestKey: reqKey(299),
    }, 'alice');
    assert.equal(seventh.statusCode, 429);
});
