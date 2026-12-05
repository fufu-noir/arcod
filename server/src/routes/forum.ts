import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/supabase.js';

export const FORUM_SPACES = ['bugs', 'ideas', 'guides'] as const;
export type ForumSpace = typeof FORUM_SPACES[number];

export const FORUM_KINDS = ['bug', 'help', 'idea', 'guide', 'announcement'] as const;
export type ForumKind = typeof FORUM_KINDS[number];

export const FORUM_STATUSES = [
    'open',
    'investigating',
    'in_progress',
    'fixed',
    'solved',
    'under_review',
    'planned',
    'shipped',
    'closed',
] as const;
export type ForumStatus = typeof FORUM_STATUSES[number];

const STAFF_ONLY_STATUSES = new Set<ForumStatus>([
    'investigating',
    'in_progress',
    'fixed',
    'under_review',
    'planned',
    'shipped',
    'closed',
]);

const PLATFORMS = ['downloader', 'player', 'desktop', 'mobile'] as const;
const DOWNLOAD_MODES = ['local', 'cloud', 'n/a'] as const;

export interface ForumRateLimitResult {
    allowed: boolean;
    error?: string;
    retryAfterSeconds?: number;
}

export interface ForumDependencies {
    db: Database;
    authenticate: (header: string) => Promise<AuthUser | null>;
    isAdmin: (user: AuthUser) => boolean;
    isBlocked: (uid: string, email: string) => { blocked: boolean };
    rateLimit?: (req: FastifyRequest, bucket: string, user?: AuthUser | null) => ForumRateLimitResult;
}

function makeShortId(prefix: 't' | 'r' | 'n'): string {
    return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function slugifyForumTitle(title: string): string {
    const base = title
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64)
        .replace(/-+$/g, '');
    return base || 'discussion';
}

export function extractTopicIdParam(raw: string): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 140) return null;
    if (/^t_[a-z0-9_]{4,32}$/i.test(trimmed)) return trimmed.toLowerCase();
    const match = trimmed.match(/(?:^|-)((?:t_)[a-z0-9_]{4,32})$/i);
    return match ? match[1].toLowerCase() : null;
}

function cleanText(input: unknown, min: number, max: number, singleLine = false): string | null {
    if (typeof input !== 'string') return null;
    let normalized = input.replace(/\r\n?/g, '\n');
    // Strip non-printable control characters except newline and tab
    normalized = normalized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    if (singleLine) {
        normalized = normalized.replace(/[\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
    }
    const trimmed = normalized.trim();
    if (trimmed.length < min || trimmed.length > max) return null;
    return trimmed;
}

function sanitizeHttpsUrl(url: unknown): string | null {
    if (typeof url !== 'string' || !url.trim()) return null;
    const trimmed = url.trim();
    if (trimmed.length > 500) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:') return null;
        return parsed.toString();
    } catch {
        return null;
    }
}

function deriveSafeHandle(email: string, fallbackName?: string | null): string {
    if (fallbackName && typeof fallbackName === 'string') {
        const cleaned = fallbackName.trim().replace(/@.*$/, '').slice(0, 32).trim();
        if (cleaned.length >= 2) return cleaned;
    }
    const local = (email.split('@')[0] || 'member')
        .replace(/[^a-zA-Z0-9._ -]/g, '')
        .trim()
        .slice(0, 24);
    return local.length >= 2 ? local : 'member';
}

function escapeLikePattern(term: string): string {
    return term.replace(/[\\%_]/g, '\\$&');
}

export async function forumRoutes(app: FastifyInstance, deps: ForumDependencies) {
    const { db } = deps;

    // Ensure a minimal users table exists when running in isolated test DBs
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            encryptedPassword TEXT,
            displayName TEXT,
            avatarUrl TEXT,
            role TEXT DEFAULT 'user',
            provider TEXT DEFAULT 'email',
            emailVerified INTEGER DEFAULT 1,
            createdAt TEXT DEFAULT (datetime('now')),
            updatedAt TEXT DEFAULT (datetime('now')),
            lastSignInAt TEXT
        );

        CREATE TABLE IF NOT EXISTS forum_profiles (
            userId TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            bio TEXT NOT NULL DEFAULT '',
            updatedAt TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS forum_moderators (
            userId TEXT PRIMARY KEY,
            addedBy TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            createdAt TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS forum_topics (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            space TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'open',
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            userId TEXT NOT NULL,
            authorName TEXT NOT NULL,
            authorAvatarUrl TEXT,
            platform TEXT,
            downloadMode TEXT,
            errorCode TEXT,
            environment TEXT,
            pinned INTEGER NOT NULL DEFAULT 0,
            locked INTEGER NOT NULL DEFAULT 0,
            voteCount INTEGER NOT NULL DEFAULT 1,
            replyCount INTEGER NOT NULL DEFAULT 0,
            viewCount INTEGER NOT NULL DEFAULT 0,
            acceptedReplyId TEXT,
            requestKey TEXT,
            createdAt TEXT NOT NULL,
            updatedAt TEXT NOT NULL,
            lastActivityAt TEXT NOT NULL,
            editedAt TEXT,
            UNIQUE(userId, requestKey)
        );

        CREATE INDEX IF NOT EXISTS idx_forum_topics_feed
            ON forum_topics(pinned DESC, lastActivityAt DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_forum_topics_space_feed
            ON forum_topics(space, pinned DESC, lastActivityAt DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_forum_topics_votes
            ON forum_topics(voteCount DESC, lastActivityAt DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_forum_topics_user
            ON forum_topics(userId, createdAt DESC);
        CREATE INDEX IF NOT EXISTS idx_forum_topics_status
            ON forum_topics(status, lastActivityAt DESC);

        CREATE TABLE IF NOT EXISTS forum_replies (
            id TEXT PRIMARY KEY,
            topicId TEXT NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
            parentReplyId TEXT REFERENCES forum_replies(id) ON DELETE SET NULL,
            userId TEXT NOT NULL,
            authorName TEXT NOT NULL,
            authorAvatarUrl TEXT,
            body TEXT NOT NULL,
            voteCount INTEGER NOT NULL DEFAULT 0,
            requestKey TEXT,
            createdAt TEXT NOT NULL,
            updatedAt TEXT NOT NULL,
            editedAt TEXT,
            UNIQUE(userId, requestKey)
        );

        CREATE INDEX IF NOT EXISTS idx_forum_replies_topic
            ON forum_replies(topicId, createdAt ASC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_forum_replies_user
            ON forum_replies(userId, createdAt DESC);

        CREATE TABLE IF NOT EXISTS forum_topic_votes (
            topicId TEXT NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
            userId TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            PRIMARY KEY (topicId, userId)
        );

        CREATE TABLE IF NOT EXISTS forum_reply_votes (
            replyId TEXT NOT NULL REFERENCES forum_replies(id) ON DELETE CASCADE,
            userId TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            PRIMARY KEY (replyId, userId)
        );

        CREATE TABLE IF NOT EXISTS forum_notifications (
            id TEXT PRIMARY KEY,
            userId TEXT NOT NULL,
            actorName TEXT NOT NULL,
            type TEXT NOT NULL,
            topicId TEXT NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
            topicSlug TEXT NOT NULL,
            topicTitle TEXT NOT NULL,
            replyId TEXT,
            detail TEXT,
            readAt TEXT,
            createdAt TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_forum_notifications_user
            ON forum_notifications(userId, readAt, createdAt DESC);
    `);

    // Seed concise, practical starter topics once when the forum is brand new
    const existingCount = (db.prepare('SELECT COUNT(*) AS n FROM forum_topics').get() as { n: number }).n;
    if (existingCount === 0 && process.env.FORUM_SKIP_SEED !== '1') {
        const now = new Date().toISOString();
        const seedInsert = db.prepare(`
            INSERT INTO forum_topics (
                id, slug, space, kind, status, title, body, userId, authorName,
                pinned, locked, voteCount, replyCount, viewCount, createdAt, updatedAt, lastActivityAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
        `);
        const seeds: Array<[string, ForumSpace, ForumKind, ForumStatus, string, string, number, number]> = [
            [
                't_welcome01',
                'guides',
                'announcement',
                'open',
                'Welcome to the arcod community forum',
                [
                    'Welcome to the official **arcod** community space. Everything here uses your existing **arcod** account — no separate registration needed.',
                    '',
                    '### How the spaces work',
                    '- **Bugs & Help** — Report playback, download, or account issues. Include your platform, download mode (`local` or `cloud`), and any error code (`#001`–`#012`) so issues can be reproduced quickly. Mark the reply that helped you as the accepted solution.',
                    '- **Ideas & Feedback** — Propose features or UX improvements for the downloader, `player`, or desktop app, and upvote what matters most to you.',
                    '- **Guides & Announcements** — Release notes, troubleshooting guides, and community tips.',
                    '',
                    '### House rules',
                    '- Search existing topics before opening a duplicate report.',
                    '- Never paste private tokens, passwords, or session cookies in posts.',
                    '- Keep discussions constructive and respectful.',
                ].join('\n'),
                1,
                1,
            ],
            [
                't_localguide',
                'guides',
                'guide',
                'open',
                'Troubleshooting local mode downloads, FFmpeg, and error codes',
                [
                    'Most download issues in **arcod** can be diagnosed directly from the error code shown in the status bar:',
                    '',
                    '- `Code #001` / `Code #002` — Upstream pool saturation or temporary Qobuz outage. Wait a moment and retry.',
                    '- `Code #003` — Rate limit reached. Let the current batch finish before queuing more releases.',
                    '- `Code #009` — The browser\'s WebAssembly FFmpeg engine failed to initialize. Open `https://arcod.xyz` over HTTPS, reload once, and disable extensions that block Web Workers or WebAssembly. Local downloads no longer require `SharedArrayBuffer`.',
                    '- `Code #010` — Local audio processing or ZIP assembly failed. On mobile browsers, very large 24-bit / 192 kHz multi-track ZIPs can hit browser tab memory limits; try individual track downloads or desktop.',
                    '',
                    'If an issue persists, open a thread in **Bugs & Help** with the release title, format (`FLAC`, `ALAC`, `MP3`), browser, and error code.',
                ].join('\n'),
                1,
                0,
            ],
            [
                't_bugtemplate',
                'bugs',
                'guide',
                'open',
                'How to write a bug report that gets fixed fast',
                [
                    'When opening a thread in **Bugs & Help**, filling out the environment fields saves several back-and-forth messages:',
                    '',
                    '1. **Platform** — Downloader (`arcod.xyz`), Player (`player.arcod.xyz`), Desktop, or Mobile.',
                    '2. **Mode & format** — Local or Cloud mode, audio format (`FLAC`, `ALAC`, `MP3`, `OPUS`), and whether ZIP packaging was enabled.',
                    '3. **Exact trigger** — Mention the artist/release or step where it stops, plus any `Error · Code #NNN` message.',
                    '',
                    'Once a reply resolves your problem, click **Mark solution** so the next person hitting the same issue finds the fix immediately.',
                ].join('\n'),
                1,
                1,
            ],
        ];
        const seedTx = db.transaction(() => {
            for (const [id, space, kind, status, title, body, pinned, locked] of seeds) {
                seedInsert.run(
                    id,
                    slugifyForumTitle(title),
                    space,
                    kind,
                    status,
                    title,
                    body,
                    'system:arcod',
                    'arcod',
                    pinned,
                    locked,
                    1,
                    now,
                    now,
                    now,
                );
            }
        });
        seedTx();
    }

    // Prepared statements for fast, parameterized execution
    const stmtIsModerator = db.prepare('SELECT 1 FROM forum_moderators WHERE userId = ?');
    const stmtGetUserRow = db.prepare('SELECT id, displayName, avatarUrl, role FROM users WHERE id = ? OR LOWER(email) = LOWER(?) LIMIT 1');
    const stmtGetForumProfile = db.prepare('SELECT handle, bio FROM forum_profiles WHERE userId = ?');
    const stmtUnreadCount = db.prepare('SELECT COUNT(*) AS n FROM forum_notifications WHERE userId = ? AND readAt IS NULL');

    // View counter dedup window (prevents F5 spam inflating view counts or writing SQLite on every reload)
    const recentViews = new Map<string, number>();
    const VIEW_DEDUP_MS = 10 * 60 * 1000;

    function isModeratorId(userId: string): boolean {
        if (userId === 'system:arcod') return true;
        return !!stmtIsModerator.get(userId);
    }

    function resolveUserRole(userId: string, caller?: AuthUser | null): 'admin' | 'mod' | 'member' {
        if (userId === 'system:arcod') return 'admin';
        if (caller && caller.uid === userId && deps.isAdmin(caller)) return 'admin';
        const dbUser = db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
        if (dbUser?.role === 'admin') return 'admin';
        if (isModeratorId(userId)) return 'mod';
        return 'member';
    }

    function isStaff(user: AuthUser): boolean {
        return deps.isAdmin(user) || isModeratorId(user.uid);
    }

    function resolveAuthorIdentity(user: AuthUser): { handle: string; avatarUrl: string | null; bio: string; role: 'admin' | 'mod' | 'member' } {
        const profile = stmtGetForumProfile.get(user.uid) as { handle: string; bio: string } | undefined;
        const dbUser = stmtGetUserRow.get(user.uid, user.email) as { id: string; displayName?: string | null; avatarUrl?: string | null; role?: string | null } | undefined;
        const handle = profile?.handle || deriveSafeHandle(user.email, dbUser?.displayName);
        const avatarUrl = sanitizeHttpsUrl(dbUser?.avatarUrl);
        const role: 'admin' | 'mod' | 'member' = (deps.isAdmin(user) || dbUser?.role === 'admin')
            ? 'admin'
            : isModeratorId(user.uid)
                ? 'mod'
                : 'member';
        return { handle, avatarUrl, bio: profile?.bio || '', role };
    }

    function resolvePublicAuthor(row: { userId: string; authorName: string; authorAvatarUrl?: string | null }) {
        if (row.userId === 'system:arcod') {
            return {
                id: 'system:arcod',
                name: 'arcod',
                avatarUrl: null,
                role: 'admin' as const,
            };
        }
        const profile = stmtGetForumProfile.get(row.userId) as { handle: string } | undefined;
        const dbUser = db.prepare('SELECT displayName, avatarUrl, role FROM users WHERE id = ?').get(row.userId) as {
            displayName?: string | null;
            avatarUrl?: string | null;
            role?: string | null;
        } | undefined;
        const name = profile?.handle
            || (dbUser?.displayName ? deriveSafeHandle('', dbUser.displayName) : null)
            || row.authorName;
        const avatarUrl = sanitizeHttpsUrl(dbUser?.avatarUrl ?? row.authorAvatarUrl);
        const role: 'admin' | 'mod' | 'member' = dbUser?.role === 'admin'
            ? 'admin'
            : isModeratorId(row.userId)
                ? 'mod'
                : 'member';
        return {
            id: row.userId,
            name,
            avatarUrl,
            role,
        };
    }

    async function getOptionalViewer(req: FastifyRequest): Promise<AuthUser | null> {
        const header = req.headers.authorization || '';
        if (!header) return null;
        return deps.authenticate(header);
    }

    async function requireActiveMember(req: FastifyRequest, reply: FastifyReply): Promise<AuthUser | null> {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) {
            reply.code(401).send({ error: 'Please sign in with your arcod account to participate.' });
            return null;
        }
        if (!user.emailVerified || deps.isBlocked(user.uid, user.email).blocked) {
            reply.code(403).send({ error: 'A verified, unrestricted arcod account is required.' });
            return null;
        }
        return user;
    }

    function enforceRateLimit(req: FastifyRequest, reply: FastifyReply, bucket: string, user?: AuthUser | null): boolean {
        if (!deps.rateLimit) return true;
        const check = deps.rateLimit(req, bucket, user);
        if (!check.allowed) {
            if (check.retryAfterSeconds) reply.header('Retry-After', String(check.retryAfterSeconds));
            reply.code(429).send({ error: check.error || 'Too many requests. Please slow down.' });
            return false;
        }
        return true;
    }

    function serializeTopicSummary(row: any, viewer: AuthUser | null, votedIds: Set<string>) {
        const author = resolvePublicAuthor(row);
        const excerptSource = String(row.body || '')
            .replace(/```[\s\S]*?```/g, ' [code] ')
            .replace(/[#>*_`~-]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const excerpt = excerptSource.length > 180 ? `${excerptSource.slice(0, 177)}...` : excerptSource;
        return {
            id: row.id,
            slug: row.slug,
            canonicalPath: `/t/${row.slug}-${row.id}`,
            space: row.space as ForumSpace,
            kind: row.kind as ForumKind,
            status: row.status as ForumStatus,
            title: row.title,
            excerpt,
            author,
            platform: row.platform || null,
            downloadMode: row.downloadMode || null,
            errorCode: row.errorCode || null,
            environment: row.environment || null,
            pinned: Boolean(row.pinned),
            locked: Boolean(row.locked),
            voteCount: Number(row.voteCount) || 0,
            replyCount: Number(row.replyCount) || 0,
            viewCount: Number(row.viewCount) || 0,
            hasAcceptedSolution: Boolean(row.acceptedReplyId),
            acceptedReplyId: row.acceptedReplyId || null,
            viewerVoted: viewer ? votedIds.has(row.id) : false,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            lastActivityAt: row.lastActivityAt,
            editedAt: row.editedAt || null,
        };
    }

    function createNotification(params: {
        recipientUserId: string;
        actorUserId: string;
        actorName: string;
        type: 'reply' | 'solution' | 'status';
        topicId: string;
        topicSlug: string;
        topicTitle: string;
        replyId?: string | null;
        detail?: string | null;
    }) {
        if (!params.recipientUserId || params.recipientUserId === 'system:arcod') return;
        if (params.recipientUserId === params.actorUserId) return;
        db.prepare(`
            INSERT INTO forum_notifications (
                id, userId, actorName, type, topicId, topicSlug, topicTitle, replyId, detail, createdAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            makeShortId('n'),
            params.recipientUserId,
            params.actorName.slice(0, 40),
            params.type,
            params.topicId,
            params.topicSlug,
            params.topicTitle.slice(0, 140),
            params.replyId || null,
            params.detail ? params.detail.slice(0, 160) : null,
            new Date().toISOString(),
        );
    }

    // ======================== GET /v2/forum/overview ========================
    app.get('/v2/forum/overview', async (req, reply) => {
        const viewer = await getOptionalViewer(req);
        if (!enforceRateLimit(req, reply, 'forum-read', viewer)) return;

        const counts = db.prepare(`
            SELECT
                COUNT(*) AS totalTopics,
                COUNT(*) FILTER (WHERE space = 'bugs') AS bugsTotal,
                COUNT(*) FILTER (WHERE space = 'bugs' AND status IN ('open', 'investigating', 'in_progress') AND acceptedReplyId IS NULL) AS bugsOpen,
                COUNT(*) FILTER (WHERE space = 'bugs' AND (status IN ('fixed', 'solved') OR acceptedReplyId IS NOT NULL)) AS bugsResolved,
                COUNT(*) FILTER (WHERE space = 'ideas') AS ideasTotal,
                COUNT(*) FILTER (WHERE space = 'ideas' AND status = 'shipped') AS ideasShipped,
                COUNT(*) FILTER (WHERE space = 'guides') AS guidesTotal
            FROM forum_topics
        `).get() as Record<string, number>;

        const totalReplies = (db.prepare('SELECT COUNT(*) AS n FROM forum_replies').get() as { n: number }).n;

        let viewerData: {
            authenticated: boolean;
            uid?: string;
            handle?: string;
            bio?: string;
            avatarUrl?: string | null;
            role?: 'admin' | 'mod' | 'member';
            canModerate?: boolean;
            isAdmin?: boolean;
            unreadNotifications?: number;
        } = { authenticated: false };

        if (viewer) {
            const ident = resolveAuthorIdentity(viewer);
            const unread = (stmtUnreadCount.get(viewer.uid) as { n: number }).n;
            viewerData = {
                authenticated: true,
                uid: viewer.uid,
                handle: ident.handle,
                bio: ident.bio,
                avatarUrl: ident.avatarUrl,
                role: ident.role,
                canModerate: ident.role === 'admin' || ident.role === 'mod',
                isAdmin: ident.role === 'admin',
                unreadNotifications: unread,
            };
        }

        reply.header('Cache-Control', 'no-store');
        return {
            stats: {
                totalTopics: counts?.totalTopics ?? 0,
                totalReplies,
                spaces: {
                    bugs: {
                        total: counts?.bugsTotal ?? 0,
                        open: counts?.bugsOpen ?? 0,
                        resolved: counts?.bugsResolved ?? 0,
                    },
                    ideas: {
                        total: counts?.ideasTotal ?? 0,
                        shipped: counts?.ideasShipped ?? 0,
                    },
                    guides: {
                        total: counts?.guidesTotal ?? 0,
                    },
                },
            },
            viewer: viewerData,
        };
    });

    // ======================== GET /v2/forum/similar ========================
    app.get('/v2/forum/similar', async (req, reply) => {
        const viewer = await getOptionalViewer(req);
        if (!enforceRateLimit(req, reply, 'forum-read', viewer)) return;

        const q = req.query as { q?: string; space?: string };
        const rawQuery = typeof q.q === 'string' ? q.q.trim() : '';
        if (rawQuery.length < 3 || rawQuery.length > 120) {
            return { topics: [] };
        }
        const space = q.space && (FORUM_SPACES as readonly string[]).includes(q.space) ? q.space : null;

        const tokens = Array.from(new Set(
            rawQuery
                .toLowerCase()
                .split(/[^a-z0-9#]+/)
                .map(t => t.trim())
                .filter(t => t.length >= 3)
        )).slice(0, 5);

        if (tokens.length === 0) return { topics: [] };

        const conditions = tokens.map(() => "(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(errorCode, '')) LIKE ? ESCAPE '\\')");
        const params: unknown[] = [];
        for (const tok of tokens) {
            const pat = `%${escapeLikePattern(tok)}%`;
            params.push(pat, pat);
        }

        let where = `WHERE (${conditions.join(' OR ')})`;
        if (space) {
            where += ' AND space = ?';
            params.push(space);
        }

        const rows = db.prepare(`
            SELECT id, slug, space, kind, status, title, body, userId, authorName, authorAvatarUrl,
                   platform, downloadMode, errorCode, environment, pinned, locked,
                   voteCount, replyCount, viewCount, acceptedReplyId, createdAt, updatedAt, lastActivityAt, editedAt
            FROM forum_topics
            ${where}
            ORDER BY
                (CASE WHEN acceptedReplyId IS NOT NULL OR status IN ('fixed', 'solved', 'shipped') THEN 1 ELSE 0 END) DESC,
                pinned DESC,
                voteCount DESC,
                lastActivityAt DESC
            LIMIT 5
        `).all(...params) as any[];

        const votedIds = new Set<string>();
        if (viewer && rows.length > 0) {
            const placeholders = rows.map(() => '?').join(',');
            const votes = db.prepare(
                `SELECT topicId FROM forum_topic_votes WHERE userId = ? AND topicId IN (${placeholders})`
            ).all(viewer.uid, ...rows.map(r => r.id)) as Array<{ topicId: string }>;
            for (const v of votes) votedIds.add(v.topicId);
        }

        reply.header('Cache-Control', 'no-store');
        return {
            topics: rows.map(row => serializeTopicSummary(row, viewer, votedIds)),
        };
    });

    // ======================== GET /v2/forum/topics ========================
    app.get('/v2/forum/topics', async (req, reply) => {
        const viewer = await getOptionalViewer(req);
        if (!enforceRateLimit(req, reply, 'forum-read', viewer)) return;

        const q = req.query as {
            space?: string;
            status?: string;
            sort?: string;
            q?: string;
            mine?: string;
            page?: string;
            pageSize?: string;
        };

        const space = q.space || 'all';
        const statusFilter = q.status || 'all';
        const sort = q.sort || 'active';
        const search = typeof q.q === 'string' ? q.q.trim() : '';
        const mine = q.mine === '1' || q.mine === 'true';
        const page = Number(q.page || 1);
        const pageSize = Math.min(30, Math.max(1, Number(q.pageSize || 20)));

        const validStatusFilters = ['all', 'unsolved', 'resolved', ...FORUM_STATUSES];
        const validSorts = ['active', 'newest', 'top', 'unanswered'];

        if (
            (space !== 'all' && !(FORUM_SPACES as readonly string[]).includes(space)) ||
            !validStatusFilters.includes(statusFilter) ||
            !validSorts.includes(sort) ||
            search.length > 120 ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page > 10000 ||
            !Number.isSafeInteger(pageSize)
        ) {
            return reply.code(400).send({ error: 'Invalid discussion filters.' });
        }

        if (mine && !viewer) {
            return reply.code(401).send({ error: 'Please sign in to view your discussions.' });
        }

        const clauses: string[] = [];
        const params: unknown[] = [];

        if (space !== 'all') {
            clauses.push('space = ?');
            params.push(space);
        }

        if (statusFilter === 'unsolved') {
            clauses.push("status IN ('open', 'investigating', 'in_progress', 'under_review') AND acceptedReplyId IS NULL");
        } else if (statusFilter === 'resolved') {
            clauses.push("(status IN ('fixed', 'solved', 'shipped') OR acceptedReplyId IS NOT NULL)");
        } else if (statusFilter !== 'all') {
            clauses.push('status = ?');
            params.push(statusFilter);
        }

        if (mine && viewer) {
            clauses.push('userId = ?');
            params.push(viewer.uid);
        }

        if (search) {
            const pat = `%${escapeLikePattern(search.toLowerCase())}%`;
            clauses.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(body) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(errorCode, '')) LIKE ? ESCAPE '\\')");
            params.push(pat, pat, pat);
        }

        if (sort === 'unanswered') {
            clauses.push('replyCount = 0');
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const orderBy = sort === 'newest'
            ? 'ORDER BY pinned DESC, createdAt DESC, id DESC'
            : sort === 'top'
                ? 'ORDER BY pinned DESC, voteCount DESC, lastActivityAt DESC, id DESC'
                : 'ORDER BY pinned DESC, lastActivityAt DESC, id DESC';

        const total = (db.prepare(`SELECT COUNT(*) AS n FROM forum_topics ${where}`).get(...params) as { n: number }).n;
        const rows = db.prepare(`
            SELECT id, slug, space, kind, status, title, body, userId, authorName, authorAvatarUrl,
                   platform, downloadMode, errorCode, environment, pinned, locked,
                   voteCount, replyCount, viewCount, acceptedReplyId, createdAt, updatedAt, lastActivityAt, editedAt
            FROM forum_topics
            ${where}
            ${orderBy}
            LIMIT ? OFFSET ?
        `).all(...params, pageSize, (page - 1) * pageSize) as any[];

        const votedIds = new Set<string>();
        if (viewer && rows.length > 0) {
            const placeholders = rows.map(() => '?').join(',');
            const votes = db.prepare(
                `SELECT topicId FROM forum_topic_votes WHERE userId = ? AND topicId IN (${placeholders})`
            ).all(viewer.uid, ...rows.map(r => r.id)) as Array<{ topicId: string }>;
            for (const v of votes) votedIds.add(v.topicId);
        }

        reply.header('Cache-Control', 'no-store');
        return {
            topics: rows.map(row => serializeTopicSummary(row, viewer, votedIds)),
            total,
            page,
            pageSize,
        };
    });

    // ======================== POST /v2/forum/topics ========================
    app.post('/v2/forum/topics', { bodyLimit: 32_768 }, async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-topic', user)) return;

        const b = (req.body || {}) as Record<string, unknown>;
        const space = typeof b.space === 'string' && (FORUM_SPACES as readonly string[]).includes(b.space)
            ? (b.space as ForumSpace)
            : null;
        const title = cleanText(b.title, 5, 140, true);
        const body = cleanText(b.body, 12, 12_000, false);
        const requestKey = typeof b.requestKey === 'string' && /^[a-f0-9]{32}$/.test(b.requestKey)
            ? b.requestKey
            : null;

        if (!space || !title || !body || !requestKey) {
            return reply.code(400).send({
                error: 'Please provide a valid space, title (5–140 chars), body (at least 12 chars), and request key.',
            });
        }

        const staff = isStaff(user);
        const defaultKind: ForumKind = space === 'bugs' ? 'bug' : space === 'ideas' ? 'idea' : 'guide';
        const requestedKind = typeof b.kind === 'string' && (FORUM_KINDS as readonly string[]).includes(b.kind)
            ? (b.kind as ForumKind)
            : defaultKind;

        if (requestedKind === 'announcement' && !staff) {
            return reply.code(403).send({ error: 'Only arcod staff can publish official announcements.' });
        }
        if (b.pinned !== undefined && Boolean(b.pinned) && !staff) {
            return reply.code(403).send({ error: 'Only arcod staff can pin topics.' });
        }
        if (b.locked !== undefined && Boolean(b.locked) && !staff) {
            return reply.code(403).send({ error: 'Only arcod staff can lock topics.' });
        }

        const platform = b.platform == null || b.platform === ''
            ? null
            : (typeof b.platform === 'string' && (PLATFORMS as readonly string[]).includes(b.platform) ? b.platform : '__invalid__');
        const downloadMode = b.downloadMode == null || b.downloadMode === ''
            ? null
            : (typeof b.downloadMode === 'string' && (DOWNLOAD_MODES as readonly string[]).includes(b.downloadMode) ? b.downloadMode : '__invalid__');
        const errorCode = b.errorCode == null || b.errorCode === ''
            ? null
            : cleanText(b.errorCode, 1, 24, true);
        const environment = b.environment == null || b.environment === ''
            ? null
            : cleanText(b.environment, 2, 80, true);

        if (platform === '__invalid__' || downloadMode === '__invalid__'
            || (b.errorCode && !errorCode) || (b.environment && !environment)) {
            return reply.code(400).send({ error: 'Invalid environment metadata fields.' });
        }

        const author = resolveAuthorIdentity(user);
        const pinned = staff && b.pinned === true ? 1 : 0;
        const locked = staff && b.locked === true ? 1 : 0;

        const created = db.transaction(() => {
            const existing = db.prepare('SELECT id, slug FROM forum_topics WHERE userId = ? AND requestKey = ?')
                .get(user.uid, requestKey) as { id: string; slug: string } | undefined;
            if (existing) return { id: existing.id, slug: existing.slug, reused: true };

            if (!staff) {
                const recent = db.prepare(
                    "SELECT COUNT(*) AS n FROM forum_topics WHERE userId = ? AND julianday(createdAt) > julianday('now', '-1 hour')"
                ).get(user.uid) as { n: number };
                if (recent.n >= 6) return null;
            }

            const id = makeShortId('t');
            const slug = slugifyForumTitle(title);
            const now = new Date().toISOString();

            db.prepare(`
                INSERT INTO forum_topics (
                    id, slug, space, kind, status, title, body, userId, authorName, authorAvatarUrl,
                    platform, downloadMode, errorCode, environment, pinned, locked,
                    voteCount, replyCount, viewCount, requestKey, createdAt, updatedAt, lastActivityAt
                ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, ?, ?)
            `).run(
                id,
                slug,
                space,
                requestedKind,
                title,
                body,
                user.uid,
                author.handle,
                author.avatarUrl,
                platform,
                downloadMode,
                errorCode,
                environment,
                pinned,
                locked,
                requestKey,
                now,
                now,
                now,
            );

            db.prepare('INSERT INTO forum_topic_votes (topicId, userId, createdAt) VALUES (?, ?, ?)').run(id, user.uid, now);
            return { id, slug, reused: false };
        })();

        if (!created) {
            return reply.code(429).send({ error: 'You can create up to 6 topics per hour. Please wait a bit.' });
        }

        const row = db.prepare('SELECT * FROM forum_topics WHERE id = ?').get(created.id) as any;
        reply.header('Cache-Control', 'no-store');
        return reply.code(created.reused ? 200 : 201).send({
            topic: serializeTopicSummary(row, user, new Set([created.id])),
        });
    });

    // ======================== GET /v2/forum/topics/:id ========================
    app.get('/v2/forum/topics/:id', async (req, reply) => {
        const viewer = await getOptionalViewer(req);
        if (!enforceRateLimit(req, reply, 'forum-read', viewer)) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const row = db.prepare('SELECT * FROM forum_topics WHERE id = ?').get(topicId) as any;
        if (!row) return reply.code(404).send({ error: 'Discussion not found.' });

        // Deduplicated view count bump
        const viewerKey = `${topicId}:${viewer?.uid || req.ip || 'anon'}`;
        const nowMs = Date.now();
        const prevView = recentViews.get(viewerKey) || 0;
        if (nowMs - prevView > VIEW_DEDUP_MS) {
            if (recentViews.size > 20_000) {
                for (const [k, ts] of recentViews) {
                    if (nowMs - ts > VIEW_DEDUP_MS) recentViews.delete(k);
                    if (recentViews.size <= 15_000) break;
                }
            }
            recentViews.set(viewerKey, nowMs);
            db.prepare('UPDATE forum_topics SET viewCount = viewCount + 1 WHERE id = ?').run(topicId);
            row.viewCount = (Number(row.viewCount) || 0) + 1;
        }

        const viewerStaff = viewer ? isStaff(viewer) : false;
        const viewerVotedTopic = viewer
            ? !!db.prepare('SELECT 1 FROM forum_topic_votes WHERE topicId = ? AND userId = ?').get(topicId, viewer.uid)
            : false;

        const replyRows = db.prepare(`
            SELECT * FROM forum_replies
            WHERE topicId = ?
            ORDER BY createdAt ASC, id ASC
        `).all(topicId) as any[];

        const votedReplyIds = new Set<string>();
        if (viewer && replyRows.length > 0) {
            const placeholders = replyRows.map(() => '?').join(',');
            const votes = db.prepare(
                `SELECT replyId FROM forum_reply_votes WHERE userId = ? AND replyId IN (${placeholders})`
            ).all(viewer.uid, ...replyRows.map(r => r.id)) as Array<{ replyId: string }>;
            for (const v of votes) votedReplyIds.add(v.replyId);
        }

        const replyMap = new Map<string, any>();
        for (const r of replyRows) replyMap.set(r.id, r);

        const serializedReplies = replyRows.map(r => {
            const author = resolvePublicAuthor(r);
            const parent = r.parentReplyId ? replyMap.get(r.parentReplyId) : null;
            const parentAuthor = parent ? resolvePublicAuthor(parent) : null;
            const isOwner = !!viewer && viewer.uid === r.userId;
            const unlockedForOwner = isOwner && !row.locked;
            return {
                id: r.id,
                topicId: r.topicId,
                parentReply: parent ? {
                    id: parent.id,
                    authorName: parentAuthor?.name || parent.authorName,
                    excerpt: String(parent.body).replace(/\s+/g, ' ').slice(0, 120),
                } : null,
                author,
                body: r.body,
                voteCount: Number(r.voteCount) || 0,
                viewerVoted: viewer ? votedReplyIds.has(r.id) : false,
                isAcceptedSolution: row.acceptedReplyId === r.id,
                canEdit: viewerStaff || unlockedForOwner,
                canDelete: viewerStaff || unlockedForOwner,
                createdAt: r.createdAt,
                updatedAt: r.updatedAt,
                editedAt: r.editedAt || null,
            };
        });

        const isTopicOwner = !!viewer && viewer.uid === row.userId;
        const unlockedForTopicOwner = isTopicOwner && !row.locked;
        const canMarkSolution = viewerStaff || (unlockedForTopicOwner && (row.space === 'bugs' || row.kind === 'help'));

        const summary = serializeTopicSummary(row, viewer, viewerVotedTopic ? new Set([topicId]) : new Set());

        reply.header('Cache-Control', 'no-store');
        return {
            topic: {
                ...summary,
                body: row.body,
                canEdit: viewerStaff || unlockedForTopicOwner,
                canDelete: viewerStaff || unlockedForTopicOwner,
                canReply: viewer ? (viewerStaff || !row.locked) : false,
                canMarkSolution,
                canModerate: viewerStaff,
            },
            replies: serializedReplies,
        };
    });

    // ======================== PATCH /v2/forum/topics/:id ========================
    app.patch('/v2/forum/topics/:id', { bodyLimit: 32_768 }, async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-topic', user)) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const existing = db.prepare('SELECT * FROM forum_topics WHERE id = ?').get(topicId) as any;
        if (!existing) return reply.code(404).send({ error: 'Discussion not found.' });

        const staff = isStaff(user);
        const isOwner = existing.userId === user.uid;
        if (!staff && !isOwner) {
            return reply.code(403).send({ error: 'You do not have permission to edit this discussion.' });
        }
        if (!staff && existing.locked) {
            return reply.code(403).send({ error: 'This discussion is locked.' });
        }

        const b = (req.body || {}) as Record<string, unknown>;

        // Moderation-only fields check BEFORE applying any change
        if (!staff && (b.pinned !== undefined || b.locked !== undefined || b.space !== undefined || b.kind !== undefined)) {
            return reply.code(403).send({ error: 'Only arcod staff can modify moderation flags.' });
        }

        let nextStatus = existing.status as ForumStatus;
        if (b.status !== undefined) {
            if (typeof b.status !== 'string' || !(FORUM_STATUSES as readonly string[]).includes(b.status)) {
                return reply.code(400).send({ error: 'Invalid status.' });
            }
            const candidate = b.status as ForumStatus;
            if (!staff) {
                const ownerAllowed = (existing.space === 'bugs' || existing.kind === 'help')
                    && (candidate === 'open' || candidate === 'solved')
                    && !STAFF_ONLY_STATUSES.has(existing.status as ForumStatus);
                if (!ownerAllowed) {
                    return reply.code(403).send({ error: 'Only arcod staff can set this status.' });
                }
            }
            nextStatus = candidate;
        }

        const nextTitle = b.title !== undefined ? cleanText(b.title, 5, 140, true) : existing.title;
        const nextBody = b.body !== undefined ? cleanText(b.body, 12, 12_000, false) : existing.body;
        if (!nextTitle || !nextBody) {
            return reply.code(400).send({ error: 'Title (5–140 chars) and body (at least 12 chars) are required.' });
        }

        const nextSpace = b.space !== undefined
            ? ((FORUM_SPACES as readonly string[]).includes(String(b.space)) ? String(b.space) : null)
            : existing.space;
        const nextKind = b.kind !== undefined
            ? ((FORUM_KINDS as readonly string[]).includes(String(b.kind)) ? String(b.kind) : null)
            : existing.kind;
        if (!nextSpace || !nextKind) {
            return reply.code(400).send({ error: 'Invalid space or discussion kind.' });
        }

        const nextPlatform = b.platform === undefined
            ? existing.platform
            : (b.platform === null || b.platform === '' ? null : ((PLATFORMS as readonly string[]).includes(String(b.platform)) ? String(b.platform) : '__invalid__'));
        const nextDownloadMode = b.downloadMode === undefined
            ? existing.downloadMode
            : (b.downloadMode === null || b.downloadMode === '' ? null : ((DOWNLOAD_MODES as readonly string[]).includes(String(b.downloadMode)) ? String(b.downloadMode) : '__invalid__'));
        const nextErrorCode = b.errorCode === undefined
            ? existing.errorCode
            : (b.errorCode === null || b.errorCode === '' ? null : cleanText(b.errorCode, 1, 24, true));
        const nextEnvironment = b.environment === undefined
            ? existing.environment
            : (b.environment === null || b.environment === '' ? null : cleanText(b.environment, 2, 80, true));

        if (nextPlatform === '__invalid__' || nextDownloadMode === '__invalid__'
            || (b.errorCode !== undefined && b.errorCode !== null && b.errorCode !== '' && !nextErrorCode)
            || (b.environment !== undefined && b.environment !== null && b.environment !== '' && !nextEnvironment)) {
            return reply.code(400).send({ error: 'Invalid environment metadata.' });
        }

        const nextPinned = b.pinned !== undefined ? (b.pinned ? 1 : 0) : existing.pinned;
        const nextLocked = b.locked !== undefined ? (b.locked ? 1 : 0) : existing.locked;
        const contentEdited = nextTitle !== existing.title || nextBody !== existing.body;
        const now = new Date().toISOString();
        const nextSlug = slugifyForumTitle(nextTitle);
        const actor = resolveAuthorIdentity(user);

        db.transaction(() => {
            db.prepare(`
                UPDATE forum_topics
                SET slug = ?, space = ?, kind = ?, status = ?, title = ?, body = ?,
                    platform = ?, downloadMode = ?, errorCode = ?, environment = ?,
                    pinned = ?, locked = ?, updatedAt = ?, editedAt = ?
                WHERE id = ?
            `).run(
                nextSlug,
                nextSpace,
                nextKind,
                nextStatus,
                nextTitle,
                nextBody,
                nextPlatform,
                nextDownloadMode,
                nextErrorCode,
                nextEnvironment,
                nextPinned,
                nextLocked,
                now,
                contentEdited ? now : existing.editedAt,
                topicId,
            );

            if (nextStatus !== existing.status && staff) {
                createNotification({
                    recipientUserId: existing.userId,
                    actorUserId: user.uid,
                    actorName: actor.handle,
                    type: 'status',
                    topicId,
                    topicSlug: nextSlug,
                    topicTitle: nextTitle,
                    detail: `Status updated to ${nextStatus.replace(/_/g, ' ')}`,
                });
            }
        })();

        const updated = db.prepare('SELECT * FROM forum_topics WHERE id = ?').get(topicId) as any;
        const voted = !!db.prepare('SELECT 1 FROM forum_topic_votes WHERE topicId = ? AND userId = ?').get(topicId, user.uid);
        reply.header('Cache-Control', 'no-store');
        return {
            topic: {
                ...serializeTopicSummary(updated, user, voted ? new Set([topicId]) : new Set()),
                body: updated.body,
            },
        };
    });

    // ======================== DELETE /v2/forum/topics/:id ========================
    app.delete('/v2/forum/topics/:id', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const existing = db.prepare('SELECT id, userId, locked FROM forum_topics WHERE id = ?').get(topicId) as { id: string; userId: string; locked: number } | undefined;
        if (!existing) return reply.code(404).send({ error: 'Discussion not found.' });

        const staff = isStaff(user);
        if (!staff && existing.userId !== user.uid) {
            return reply.code(403).send({ error: 'You cannot delete someone else’s discussion.' });
        }
        if (!staff && existing.locked) {
            return reply.code(403).send({ error: 'Locked discussions cannot be deleted by their author.' });
        }

        db.prepare('DELETE FROM forum_topics WHERE id = ?').run(topicId);
        reply.header('Cache-Control', 'no-store');
        return { success: true };
    });

    // ======================== POST /v2/forum/topics/:id/vote ========================
    app.post('/v2/forum/topics/:id/vote', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-vote', user)) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const outcome = db.transaction(() => {
            const topic = db.prepare('SELECT id FROM forum_topics WHERE id = ?').get(topicId) as { id: string } | undefined;
            if (!topic) return null;

            const hadVote = db.prepare('DELETE FROM forum_topic_votes WHERE topicId = ? AND userId = ?').run(topicId, user.uid).changes > 0;
            if (!hadVote) {
                db.prepare('INSERT INTO forum_topic_votes (topicId, userId, createdAt) VALUES (?, ?, ?)').run(
                    topicId,
                    user.uid,
                    new Date().toISOString(),
                );
            }
            const countRow = db.prepare('SELECT COUNT(*) AS n FROM forum_topic_votes WHERE topicId = ?').get(topicId) as { n: number };
            db.prepare('UPDATE forum_topics SET voteCount = ? WHERE id = ?').run(countRow.n, topicId);
            return { voted: !hadVote, voteCount: countRow.n };
        })();

        if (!outcome) return reply.code(404).send({ error: 'Discussion not found.' });
        reply.header('Cache-Control', 'no-store');
        return outcome;
    });

    // ======================== POST /v2/forum/topics/:id/replies ========================
    app.post('/v2/forum/topics/:id/replies', { bodyLimit: 16_384 }, async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-reply', user)) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const b = (req.body || {}) as Record<string, unknown>;
        const body = cleanText(b.body, 2, 6_000, false);
        const requestKey = typeof b.requestKey === 'string' && /^[a-f0-9]{32}$/.test(b.requestKey)
            ? b.requestKey
            : null;
        const parentReplyId = b.parentReplyId == null || b.parentReplyId === ''
            ? null
            : (typeof b.parentReplyId === 'string' && /^r_[a-f0-9]{12}$/.test(b.parentReplyId) ? b.parentReplyId : '__invalid__');

        if (!body || !requestKey || parentReplyId === '__invalid__') {
            return reply.code(400).send({ error: 'Please provide a valid reply (2–6000 chars) and request key.' });
        }

        const staff = isStaff(user);
        const author = resolveAuthorIdentity(user);

        const result = db.transaction(() => {
            const topic = db.prepare('SELECT id, slug, title, userId, locked FROM forum_topics WHERE id = ?').get(topicId) as {
                id: string;
                slug: string;
                title: string;
                userId: string;
                locked: number;
            } | undefined;
            if (!topic) return { kind: 'not_found' as const };
            if (topic.locked && !staff) return { kind: 'locked' as const };

            const existing = db.prepare('SELECT * FROM forum_replies WHERE userId = ? AND requestKey = ?')
                .get(user.uid, requestKey) as any;
            if (existing) {
                if (existing.topicId !== topicId) return { kind: 'invalid_parent' as const };
                return { kind: 'reused' as const, row: existing };
            }

            let parentRow: { id: string; userId: string } | undefined;
            if (parentReplyId) {
                parentRow = db.prepare('SELECT id, userId FROM forum_replies WHERE id = ? AND topicId = ?')
                    .get(parentReplyId, topicId) as { id: string; userId: string } | undefined;
                if (!parentRow) return { kind: 'invalid_parent' as const };
            }

            if (!staff) {
                const recent = db.prepare(
                    "SELECT COUNT(*) AS n FROM forum_replies WHERE userId = ? AND julianday(createdAt) > julianday('now', '-1 hour')"
                ).get(user.uid) as { n: number };
                if (recent.n >= 30) return { kind: 'rate_limited' as const };
            }

            const id = makeShortId('r');
            const now = new Date().toISOString();

            db.prepare(`
                INSERT INTO forum_replies (
                    id, topicId, parentReplyId, userId, authorName, authorAvatarUrl, body, voteCount, requestKey, createdAt, updatedAt
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
            `).run(id, topicId, parentReplyId, user.uid, author.handle, author.avatarUrl, body, requestKey, now, now);

            const countRow = db.prepare('SELECT COUNT(*) AS n FROM forum_replies WHERE topicId = ?').get(topicId) as { n: number };
            db.prepare('UPDATE forum_topics SET replyCount = ?, lastActivityAt = ?, updatedAt = ? WHERE id = ?')
                .run(countRow.n, now, now, topicId);

            createNotification({
                recipientUserId: topic.userId,
                actorUserId: user.uid,
                actorName: author.handle,
                type: 'reply',
                topicId: topic.id,
                topicSlug: topic.slug,
                topicTitle: topic.title,
                replyId: id,
                detail: body.replace(/\s+/g, ' ').slice(0, 120),
            });

            if (parentRow && parentRow.userId !== topic.userId) {
                createNotification({
                    recipientUserId: parentRow.userId,
                    actorUserId: user.uid,
                    actorName: author.handle,
                    type: 'reply',
                    topicId: topic.id,
                    topicSlug: topic.slug,
                    topicTitle: topic.title,
                    replyId: id,
                    detail: body.replace(/\s+/g, ' ').slice(0, 120),
                });
            }

            const row = db.prepare('SELECT * FROM forum_replies WHERE id = ?').get(id) as any;
            return { kind: 'created' as const, row };
        })();

        if (result.kind === 'not_found') return reply.code(404).send({ error: 'Discussion not found.' });
        if (result.kind === 'locked') return reply.code(403).send({ error: 'This discussion is locked.' });
        if (result.kind === 'invalid_parent') return reply.code(400).send({ error: 'Invalid reply reference.' });
        if (result.kind === 'rate_limited') return reply.code(429).send({ error: 'You have reached the hourly reply limit. Please wait a bit.' });

        const r = result.row;
        const pubAuthor = resolvePublicAuthor(r);
        reply.header('Cache-Control', 'no-store');
        return reply.code(result.kind === 'reused' ? 200 : 201).send({
            reply: {
                id: r.id,
                topicId: r.topicId,
                parentReply: null,
                author: pubAuthor,
                body: r.body,
                voteCount: Number(r.voteCount) || 0,
                viewerVoted: false,
                isAcceptedSolution: false,
                canEdit: true,
                canDelete: true,
                createdAt: r.createdAt,
                updatedAt: r.updatedAt,
                editedAt: r.editedAt || null,
            },
        });
    });

    // ======================== PATCH /v2/forum/replies/:replyId ========================
    app.patch('/v2/forum/replies/:replyId', { bodyLimit: 16_384 }, async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-reply', user)) return;

        const { replyId } = req.params as { replyId: string };
        if (!/^r_[a-f0-9]{12}$/.test(replyId)) return reply.code(404).send({ error: 'Reply not found.' });

        const b = (req.body || {}) as Record<string, unknown>;
        const body = cleanText(b.body, 2, 6_000, false);
        if (!body) return reply.code(400).send({ error: 'Please provide a valid reply (2–6000 chars).' });

        const row = db.prepare(`
            SELECT r.*, t.locked AS topicLocked
            FROM forum_replies r
            JOIN forum_topics t ON t.id = r.topicId
            WHERE r.id = ?
        `).get(replyId) as any;
        if (!row) return reply.code(404).send({ error: 'Reply not found.' });

        const staff = isStaff(user);
        if (!staff && row.userId !== user.uid) {
            return reply.code(403).send({ error: 'You cannot edit someone else’s reply.' });
        }
        if (!staff && row.topicLocked) {
            return reply.code(403).send({ error: 'This discussion is locked.' });
        }

        const now = new Date().toISOString();
        db.prepare('UPDATE forum_replies SET body = ?, updatedAt = ?, editedAt = ? WHERE id = ?')
            .run(body, now, body !== row.body ? now : row.editedAt, replyId);

        const updated = db.prepare('SELECT * FROM forum_replies WHERE id = ?').get(replyId) as any;
        reply.header('Cache-Control', 'no-store');
        return {
            reply: {
                id: updated.id,
                body: updated.body,
                updatedAt: updated.updatedAt,
                editedAt: updated.editedAt,
            },
        };
    });

    // ======================== DELETE /v2/forum/replies/:replyId ========================
    app.delete('/v2/forum/replies/:replyId', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;

        const { replyId } = req.params as { replyId: string };
        if (!/^r_[a-f0-9]{12}$/.test(replyId)) return reply.code(404).send({ error: 'Reply not found.' });

        const row = db.prepare(`
            SELECT r.id, r.topicId, r.userId, t.locked AS topicLocked, t.acceptedReplyId
            FROM forum_replies r
            JOIN forum_topics t ON t.id = r.topicId
            WHERE r.id = ?
        `).get(replyId) as { id: string; topicId: string; userId: string; topicLocked: number; acceptedReplyId: string | null } | undefined;
        if (!row) return reply.code(404).send({ error: 'Reply not found.' });

        const staff = isStaff(user);
        if (!staff && row.userId !== user.uid) {
            return reply.code(403).send({ error: 'You cannot delete someone else’s reply.' });
        }
        if (!staff && row.topicLocked) {
            return reply.code(403).send({ error: 'This discussion is locked.' });
        }

        db.transaction(() => {
            db.prepare('DELETE FROM forum_replies WHERE id = ?').run(replyId);
            const countRow = db.prepare('SELECT COUNT(*) AS n FROM forum_replies WHERE topicId = ?').get(row.topicId) as { n: number };
            const clearSolution = row.acceptedReplyId === replyId;
            db.prepare(`
                UPDATE forum_topics
                SET replyCount = ?,
                    acceptedReplyId = CASE WHEN ? THEN NULL ELSE acceptedReplyId END,
                    status = CASE WHEN ? AND status = 'solved' THEN 'open' ELSE status END
                WHERE id = ?
            `).run(countRow.n, clearSolution ? 1 : 0, clearSolution ? 1 : 0, row.topicId);
        })();

        reply.header('Cache-Control', 'no-store');
        return { success: true };
    });

    // ======================== POST /v2/forum/replies/:replyId/vote ========================
    app.post('/v2/forum/replies/:replyId/vote', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-vote', user)) return;

        const { replyId } = req.params as { replyId: string };
        if (!/^r_[a-f0-9]{12}$/.test(replyId)) return reply.code(404).send({ error: 'Reply not found.' });

        const outcome = db.transaction(() => {
            const exists = db.prepare('SELECT id FROM forum_replies WHERE id = ?').get(replyId) as { id: string } | undefined;
            if (!exists) return null;

            const hadVote = db.prepare('DELETE FROM forum_reply_votes WHERE replyId = ? AND userId = ?').run(replyId, user.uid).changes > 0;
            if (!hadVote) {
                db.prepare('INSERT INTO forum_reply_votes (replyId, userId, createdAt) VALUES (?, ?, ?)').run(
                    replyId,
                    user.uid,
                    new Date().toISOString(),
                );
            }
            const countRow = db.prepare('SELECT COUNT(*) AS n FROM forum_reply_votes WHERE replyId = ?').get(replyId) as { n: number };
            db.prepare('UPDATE forum_replies SET voteCount = ? WHERE id = ?').run(countRow.n, replyId);
            return { voted: !hadVote, voteCount: countRow.n };
        })();

        if (!outcome) return reply.code(404).send({ error: 'Reply not found.' });
        reply.header('Cache-Control', 'no-store');
        return outcome;
    });

    // ======================== POST /v2/forum/topics/:id/solution ========================
    app.post('/v2/forum/topics/:id/solution', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-topic', user)) return;

        const { id: rawParam } = req.params as { id: string };
        const topicId = extractTopicIdParam(rawParam);
        if (!topicId) return reply.code(404).send({ error: 'Discussion not found.' });

        const b = (req.body || {}) as { replyId?: string | null };
        const replyId = b.replyId === null || b.replyId === '' ? null : (typeof b.replyId === 'string' ? b.replyId : '__invalid__');
        if (replyId === '__invalid__') {
            return reply.code(400).send({ error: 'Invalid reply id.' });
        }

        const topic = db.prepare('SELECT * FROM forum_topics WHERE id = ?').get(topicId) as any;
        if (!topic) return reply.code(404).send({ error: 'Discussion not found.' });

        const staff = isStaff(user);
        const isOwner = topic.userId === user.uid;
        if (!staff && !(isOwner && !topic.locked && (topic.space === 'bugs' || topic.kind === 'help'))) {
            return reply.code(403).send({ error: 'Only the topic author or arcod staff can mark a solution.' });
        }

        const actor = resolveAuthorIdentity(user);

        const result = db.transaction(() => {
            if (replyId === null) {
                const nextStatus = topic.status === 'solved' ? 'open' : topic.status;
                db.prepare('UPDATE forum_topics SET acceptedReplyId = NULL, status = ?, updatedAt = ? WHERE id = ?')
                    .run(nextStatus, new Date().toISOString(), topicId);
                return { acceptedReplyId: null, status: nextStatus };
            }

            const targetReply = db.prepare('SELECT id, userId FROM forum_replies WHERE id = ? AND topicId = ?')
                .get(replyId, topicId) as { id: string; userId: string } | undefined;
            if (!targetReply) return null;

            const nextStatus = topic.status === 'fixed' ? 'fixed' : 'solved';
            db.prepare('UPDATE forum_topics SET acceptedReplyId = ?, status = ?, updatedAt = ? WHERE id = ?')
                .run(replyId, nextStatus, new Date().toISOString(), topicId);

            createNotification({
                recipientUserId: targetReply.userId,
                actorUserId: user.uid,
                actorName: actor.handle,
                type: 'solution',
                topicId: topic.id,
                topicSlug: topic.slug,
                topicTitle: topic.title,
                replyId,
                detail: 'Your reply was marked as the accepted solution',
            });

            return { acceptedReplyId: replyId, status: nextStatus };
        })();

        if (!result) return reply.code(404).send({ error: 'Reply not found in this discussion.' });
        reply.header('Cache-Control', 'no-store');
        return result;
    });

    // ======================== Notifications ========================
    app.get('/v2/forum/notifications', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;

        const items = db.prepare(`
            SELECT id, actorName, type, topicId, topicSlug, topicTitle, replyId, detail, readAt, createdAt
            FROM forum_notifications
            WHERE userId = ?
            ORDER BY createdAt DESC
            LIMIT 30
        `).all(user.uid) as any[];

        const unreadCount = (stmtUnreadCount.get(user.uid) as { n: number }).n;
        reply.header('Cache-Control', 'no-store');
        return {
            unreadCount,
            notifications: items.map(n => ({
                id: n.id,
                actorName: n.actorName,
                type: n.type,
                topicId: n.topicId,
                canonicalPath: `/t/${n.topicSlug}-${n.topicId}`,
                topicTitle: n.topicTitle,
                replyId: n.replyId || null,
                detail: n.detail || null,
                read: Boolean(n.readAt),
                createdAt: n.createdAt,
            })),
        };
    });

    app.post('/v2/forum/notifications/read', async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;

        const b = (req.body || {}) as { id?: string };
        const now = new Date().toISOString();
        if (typeof b.id === 'string' && /^n_[a-f0-9]{12}$/.test(b.id)) {
            db.prepare('UPDATE forum_notifications SET readAt = ? WHERE id = ? AND userId = ? AND readAt IS NULL')
                .run(now, b.id, user.uid);
        } else {
            db.prepare('UPDATE forum_notifications SET readAt = ? WHERE userId = ? AND readAt IS NULL')
                .run(now, user.uid);
        }
        const unreadCount = (stmtUnreadCount.get(user.uid) as { n: number }).n;
        reply.header('Cache-Control', 'no-store');
        return { success: true, unreadCount };
    });

    // ======================== Forum Profile ========================
    app.patch('/v2/forum/profile', { bodyLimit: 4_096 }, async (req, reply) => {
        const user = await requireActiveMember(req, reply);
        if (!user) return;
        if (!enforceRateLimit(req, reply, 'forum-write-topic', user)) return;

        const b = (req.body || {}) as { handle?: unknown; bio?: unknown };
        const handle = cleanText(b.handle, 2, 32, true);
        if (!handle || handle.includes('@') || !/^[a-zA-Z0-9._ -]+$/.test(handle)) {
            return reply.code(400).send({
                error: 'Handle must be 2–32 characters using letters, numbers, spaces, dots, hyphens, or underscores.',
            });
        }
        if (handle.toLowerCase() === 'arcod' && !deps.isAdmin(user)) {
            return reply.code(403).send({ error: 'This handle is reserved.' });
        }
        const bio = b.bio == null || b.bio === '' ? '' : cleanText(b.bio, 1, 160, true);
        if (bio === null) {
            return reply.code(400).send({ error: 'Bio cannot exceed 160 characters.' });
        }

        const now = new Date().toISOString();
        db.transaction(() => {
            db.prepare(`
                INSERT INTO forum_profiles (userId, handle, bio, updatedAt)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(userId) DO UPDATE SET handle = excluded.handle, bio = excluded.bio, updatedAt = excluded.updatedAt
            `).run(user.uid, handle, bio, now);
            db.prepare('UPDATE users SET displayName = ?, updatedAt = ? WHERE id = ?').run(handle, now, user.uid);
            db.prepare('UPDATE forum_topics SET authorName = ? WHERE userId = ?').run(handle, user.uid);
            db.prepare('UPDATE forum_replies SET authorName = ? WHERE userId = ?').run(handle, user.uid);
        })();

        reply.header('Cache-Control', 'no-store');
        return {
            profile: {
                uid: user.uid,
                handle,
                bio,
                role: resolveUserRole(user.uid, user),
            },
        };
    });

    // ======================== Admin-Only Moderator Management ========================
    app.get('/v2/forum/moderators', async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Authentication required.' });
        if (!deps.isAdmin(user)) return reply.code(403).send({ error: 'Admin access required.' });

        const rows = db.prepare(`
            SELECT m.userId, m.note, m.createdAt, u.email, u.displayName, p.handle
            FROM forum_moderators m
            LEFT JOIN users u ON u.id = m.userId
            LEFT JOIN forum_profiles p ON p.userId = m.userId
            ORDER BY m.createdAt DESC
        `).all() as any[];

        reply.header('Cache-Control', 'no-store');
        return {
            moderators: rows.map(r => ({
                userId: r.userId,
                handle: r.handle || r.displayName || (r.email ? r.email.split('@')[0] : r.userId.slice(0, 12)),
                email: r.email || null,
                note: r.note || '',
                createdAt: r.createdAt,
            })),
        };
    });

    app.post('/v2/forum/moderators', { bodyLimit: 4_096 }, async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Authentication required.' });
        if (!deps.isAdmin(user)) return reply.code(403).send({ error: 'Admin access required.' });

        const b = (req.body || {}) as { identifier?: unknown; note?: unknown };
        const identifier = typeof b.identifier === 'string' ? b.identifier.trim() : '';
        const note = b.note == null || b.note === '' ? '' : (cleanText(b.note, 1, 120, true) || '');
        if (!identifier || identifier.length > 180) {
            return reply.code(400).send({ error: 'Provide an arcod account email or user ID.' });
        }

        const targetUser = db.prepare(
            'SELECT id, email, displayName FROM users WHERE id = ? OR LOWER(email) = LOWER(?) LIMIT 1'
        ).get(identifier, identifier) as { id: string; email: string; displayName?: string | null } | undefined;

        const targetId = targetUser?.id || (/^[0-9a-f-]{20,64}$/i.test(identifier) ? identifier : null);
        if (!targetId) {
            return reply.code(404).send({
                error: 'No matching arcod user found in the database yet. Ask them to sign in once or pass their user ID.',
            });
        }

        db.prepare(`
            INSERT INTO forum_moderators (userId, addedBy, note, createdAt)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(userId) DO UPDATE SET note = excluded.note
        `).run(targetId, user.uid, note, new Date().toISOString());

        reply.header('Cache-Control', 'no-store');
        return reply.code(201).send({
            moderator: {
                userId: targetId,
                handle: targetUser?.displayName || (targetUser?.email ? targetUser.email.split('@')[0] : targetId.slice(0, 12)),
                email: targetUser?.email || null,
                note,
            },
        });
    });

    app.delete('/v2/forum/moderators/:userId', async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Authentication required.' });
        if (!deps.isAdmin(user)) return reply.code(403).send({ error: 'Admin access required.' });

        const { userId } = req.params as { userId: string };
        const changes = db.prepare('DELETE FROM forum_moderators WHERE userId = ?').run(userId).changes;
        if (!changes) return reply.code(404).send({ error: 'Moderator not found.' });
        reply.header('Cache-Control', 'no-store');
        return { success: true };
    });
}
