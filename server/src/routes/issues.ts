import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import type { AuthUser } from '../auth/supabase.js';

const statuses = ['open', 'in_progress', 'resolved', 'dismissed'];
const categories = ['playback', 'download', 'account', 'interface', 'other'];
interface Dependencies {
    db: Database;
    authenticate: (header: string) => Promise<AuthUser | null>;
    isAdmin: (user: AuthUser) => boolean;
    isBlocked: (uid: string, email: string) => { blocked: boolean };
}

export async function issueRoutes(app: FastifyInstance, deps: Dependencies) {
    const { db } = deps;
    db.exec(`CREATE TABLE IF NOT EXISTS issue_reports (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, userEmail TEXT NOT NULL,
        requestKey TEXT NOT NULL, platform TEXT NOT NULL, category TEXT NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, page TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL, updatedBy TEXT,
        UNIQUE(userId, requestKey)
    );
    CREATE INDEX IF NOT EXISTS issues_status_date ON issue_reports(status, createdAt);
    CREATE INDEX IF NOT EXISTS issues_user_date ON issue_reports(userId, createdAt);`);

    app.post('/v2/issues', { bodyLimit: 16_384 }, async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Please sign in to report an issue.' });
        if (!user.emailVerified || deps.isBlocked(user.uid, user.email).blocked)
            return reply.code(403).send({ error: 'A verified, unrestricted account is required.' });
        const b = req.body as Record<string, unknown> | null;
        const validText = (v: unknown, min: number, max: number): v is string =>
            typeof v === 'string' && v.trim().length >= min && v.length <= max;
        if (!b || !validText(b.title, 3, 120) || !validText(b.description, 10, 4000)
            || typeof b.category !== 'string' || !categories.includes(b.category)
            || typeof b.platform !== 'string' || !['site', 'player'].includes(b.platform)
            || typeof b.requestKey !== 'string' || !/^[a-f0-9]{32}$/.test(b.requestKey)
            || typeof b.page !== 'string' || b.page.length > 300 || !/^\/(?!\/)[^?#\s\\]*$/.test(b.page))
            return reply.code(400).send({ error: 'Please provide a valid title, description and category.' });

        const result = db.transaction(() => {
            const existing = db.prepare('SELECT id FROM issue_reports WHERE userId=? AND requestKey=?').get(user.uid, b.requestKey) as { id: string } | undefined;
            if (existing) return { id: existing.id, reused: true };
            const count = db.prepare("SELECT count(*) AS n FROM issue_reports WHERE userId=? AND julianday(createdAt)>julianday('now','-1 hour')").get(user.uid) as { n: number };
            if (count.n >= 5) return null;
            const id = randomUUID(), now = new Date().toISOString();
            db.prepare(`INSERT INTO issue_reports(id,userId,userEmail,requestKey,platform,category,title,description,page,createdAt,updatedAt)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,user.uid,user.email,b.requestKey,b.platform,b.category,
                (b.title as string).trim(),(b.description as string).trim(),b.page,now,now);
            return { id, reused: false };
        })();
        if (!result) return reply.code(429).send({ error: 'You can send up to five reports per hour. Please try again later.' });
        reply.header('Cache-Control', 'no-store');
        return reply.code(result.reused ? 200 : 201).send({ id: result.id });
    });

    app.get('/admin/issues', async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Authentication required.' });
        if (!deps.isAdmin(user)) return reply.code(403).send({ error: 'Admin access required.' });
        const q = req.query as { status?: string; platform?: string; page?: string };
        const status = q.status || 'all', platform = q.platform || 'all', page = Number(q.page || 1);
        if (!['all', ...statuses].includes(status) || !['all', 'site', 'player'].includes(platform)
            || !Number.isSafeInteger(page) || page < 1 || page > 100000)
            return reply.code(400).send({ error: 'Invalid filters.' });
        const where = "WHERE (?='all' OR status=?) AND (?='all' OR platform=?)";
        const params = [status,status,platform,platform];
        const total = (db.prepare(`SELECT count(*) AS n FROM issue_reports ${where}`).get(...params) as { n: number }).n;
        const reports = db.prepare(`SELECT id,userEmail,platform,category,title,description,page,status,createdAt,updatedAt FROM issue_reports ${where} ORDER BY createdAt DESC,id DESC LIMIT 25 OFFSET ?`).all(...params,(page-1)*25);
        reply.header('Cache-Control', 'no-store');
        return { reports, total, page, pageSize: 25 };
    });

    app.post('/admin/issues/:id', async (req, reply) => {
        const user = await deps.authenticate(req.headers.authorization || '');
        if (!user) return reply.code(401).send({ error: 'Authentication required.' });
        if (!deps.isAdmin(user)) return reply.code(403).send({ error: 'Admin access required.' });
        const { status } = (req.body || {}) as { status?: string };
        if (!status || !statuses.includes(status)) return reply.code(400).send({ error: 'Invalid status.' });
        const { id } = req.params as { id: string };
        const result = db.prepare('UPDATE issue_reports SET status=?,updatedAt=?,updatedBy=? WHERE id=?').run(status,new Date().toISOString(),user.uid,id);
        if (!result.changes) return reply.code(404).send({ error: 'Report not found.' });
        return { success: true };
    });
}
