'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/components/auth-provider';
import { checkIsAdmin } from '@/lib/admin';

interface Report {
    id: string; userEmail: string; platform: string; category: string; title: string;
    description: string; page: string; status: string; createdAt: string; updatedAt: string;
}
const statuses = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', dismissed: 'Dismissed' };

export default function IssuesPage() {
    const { user, loading: authLoading } = useAuth();
    const [authorized, setAuthorized] = useState<boolean | null>(null);
    const [status, setStatus] = useState('open');
    const [platform, setPlatform] = useState('all');
    const [page, setPage] = useState(1);
    const [reports, setReports] = useState<Report[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState('');
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        let active = true;
        setAuthorized(null);
        checkIsAdmin(user).then(ok => { if (active) setAuthorized(ok); });
        return () => { active = false; };
    }, [user]);
    useEffect(() => {
        if (!authorized || !user) return;
        const controller = new AbortController();
        let fetching = false;
        setLoading(true);
        setReports([]);
        async function load() {
            if (fetching) return;
            fetching = true;
            try {
                const token = await user!.getIdToken();
                const query = new URLSearchParams({ status, platform, page: String(page) });
                const response = await fetch(`/api/admin/issues?${query}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || 'Unable to load reports.');
                if (controller.signal.aborted) return;
                setReports(data.reports); setTotal(data.total); setError('');
                const lastPage = Math.max(1, Math.ceil(data.total / 25));
                if (page > lastPage) setPage(lastPage);
            } catch (e) {
                if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Unable to load reports.');
            } finally { fetching = false; if (!controller.signal.aborted) setLoading(false); }
        }
        void load();
        const timer = setInterval(load, 15000);
        return () => { controller.abort(); clearInterval(timer); };
    }, [user, authorized, status, platform, page, refresh]);
    async function update(id: string, nextStatus: string) {
        if (!user || saving) return;
        setSaving(id); setError('');
        try {
            const token = await user.getIdToken();
            const response = await fetch(`/api/admin/issues/${id}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: nextStatus }) });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Unable to update report.');
            setRefresh(n => n + 1);
        } catch (e) { setError(e instanceof Error ? e.message : 'Unable to update report.'); }
        finally { setSaving(''); }
    }
    const select = 'rounded-lg border border-border bg-background px-3 py-2 text-sm';
    if (authLoading || authorized === null) return <p role="status">Checking access…</p>;
    if (!authorized) return <p>Admin access required.</p>;
    return <section className="w-full max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
            <div><Link href="/admin" className="text-sm text-muted-foreground hover:underline">← Admin</Link><h1 className="mt-2 text-2xl font-bold">Issue reports</h1><p className="text-sm text-muted-foreground">Reports from ARCOD and the player. Updates every 15 seconds.</p></div>
            <button onClick={() => setRefresh(n => n + 1)} disabled={loading} className={select}>Refresh</button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">Status<select value={status} onChange={e => { setStatus(e.target.value); setPage(1); }} className={select}><option value="all">All statuses</option>{Object.entries(statuses).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="flex items-center gap-2 text-sm">App<select value={platform} onChange={e => { setPlatform(e.target.value); setPage(1); }} className={select}><option value="all">Both apps</option><option value="site">ARCOD</option><option value="player">Player</option></select></label>
            <span className="text-sm text-muted-foreground">{total} matching reports</span>
        </div>
        {error && <p role="alert" className="text-red-500">{error}</p>}
        {loading ? <p role="status">Loading reports…</p> : !reports.length && !error ? <p className="rounded-xl border border-dashed border-border p-8 text-center text-muted-foreground">No reports match these filters.</p> : null}
        {reports.map(report => <article key={report.id} className="space-y-3 rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="mb-1 text-xs text-muted-foreground">{report.platform === 'player' ? 'Player' : 'ARCOD'} · {report.category} · {new Date(report.createdAt).toLocaleString()}</div><h2 className="break-words text-lg font-semibold">{report.title}</h2></div>
                <label className="text-sm"><span className="sr-only">Status for {report.title}</span><select aria-label={`Status for ${report.title}`} value={report.status} disabled={!!saving} onChange={e => update(report.id,e.target.value)} className={select}>{Object.entries(statuses).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            </div>
            <p className="whitespace-pre-wrap break-words text-sm">{report.description}</p>
            <div className="break-all text-xs text-muted-foreground">{report.userEmail} · {report.page} · #{report.id.slice(0,8)}</div>
        </article>)}
        <div className="flex items-center justify-between"><button className={select} disabled={loading || page <= 1} onClick={() => setPage(n => n-1)}>Previous</button><span className="text-sm">Page {page} / {Math.max(1,Math.ceil(total/25))}</span><button className={select} disabled={loading || page*25 >= total} onClick={() => setPage(n => n+1)}>Next</button></div>
    </section>;
}
