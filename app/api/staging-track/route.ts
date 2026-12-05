import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { proxyBackendRequest } from '@/lib/server/backend-proxy';

const LOG_PATH = path.join(process.cwd(), 'staging-visits.json');

interface Visit {
    email: string;
    uid: string;
    ts: string;
    ip: string;
}

function readVisits(): Visit[] {
    try {
        if (fs.existsSync(LOG_PATH)) {
            return JSON.parse(fs.readFileSync(LOG_PATH, 'utf-8'));
        }
    } catch {}
    return [];
}

function writeVisits(visits: Visit[]) {
    fs.writeFileSync(LOG_PATH, JSON.stringify(visits, null, 2));
}

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const email = String(body.email || 'unknown').slice(0, 100);
        const uid = String(body.uid || 'unknown').slice(0, 100);
        const ts = String(body.ts || new Date().toISOString());
        const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
            || request.headers.get('x-real-ip')
            || 'unknown';

        const visits = readVisits();
        visits.push({ email, uid, ts, ip });
        writeVisits(visits);

        return NextResponse.json({ ok: true });
    } catch {
        return NextResponse.json({ ok: false }, { status: 400 });
    }
}

export async function GET(request: NextRequest) {
    // Admin-only: check Supabase JWT
    const authHeader = request.headers.get('authorization') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Ask the main API so password resets also revoke access to staging analytics.
    try {
        const response = await proxyBackendRequest(request, '/auth/me', undefined, 5000);
        if (!response.ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const payload = await response.json();
        const isAdmin = payload.user?.role === 'admin';
        if (!isAdmin) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
    } catch {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const visits = readVisits();

    // Unique users
    const uniqueUsers = new Map<string, { email: string; lastSeen: string; count: number }>();
    for (const v of visits) {
        const existing = uniqueUsers.get(v.uid);
        if (existing) {
            existing.count++;
            if (v.ts > existing.lastSeen) existing.lastSeen = v.ts;
        } else {
            uniqueUsers.set(v.uid, { email: v.email, lastSeen: v.ts, count: 1 });
        }
    }

    return NextResponse.json({
        totalVisits: visits.length,
        uniqueUsers: uniqueUsers.size,
        users: Array.from(uniqueUsers.entries()).map(([uid, data]) => ({
            uid,
            ...data,
        })).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)),
    });
}
