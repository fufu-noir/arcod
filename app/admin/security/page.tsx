'use client';

import { useEffect, useState, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import Link from 'next/link';
import {
    ArrowLeft,
    RefreshCw,
    Shield,
    Ban,
    Loader2,
    Activity,
    Users,
    Zap,
    TrendingUp,
    Globe,
    AlertTriangle,
    Clock,
    Eye,
    Trash2,
    Search,
    Route,
    Timer,
    Wifi,
    Key,
    Copy,
} from 'lucide-react';
import { useAuth } from '@/components/auth-provider';
import { checkIsAdmin } from '@/lib/admin';

import axios from 'axios';

const API_BASE_URL = '/api';

interface QobuzToken {
    id: number;
    preview: string;
    label: string;
    enabled: boolean;
    failCount: number;
    lastUsedAt: string | null;
    lastFailAt: string | null;
    createdAt: string;
    stats?: { requestType: string; today: number; total: number }[];
}

interface QobuzTrafficStats {
    generatedAt: string;
    windowSeconds: number;
    tokenId?: number | null;
    totals: {
        total: number;
        success: number;
        error: number;
        cached: number;
        blocked: number;
        uniqueIPs: number;
        uniqueUsers: number;
        avgDurationMs: number;
        lastMinute: number;
        rpm: number;
    };
    topIdentities: { identity: string; identityType: 'email' | 'ip'; userEmail?: string; ip?: string; count: number; errors: number; cached: number; blocked: number; requestTypes: number; firstSeen: string; lastSeen: string }[];
    topIPs: { ip: string; count: number; errors: number; cached: number; blocked: number; users: number; requestTypes: number; firstSeen: string; lastSeen: string }[];
    topUsers: { userEmail: string; userId: string; count: number; errors: number; cached: number; blocked: number; ips: number; requestTypes: number; firstSeen: string; lastSeen: string }[];
    byRequestType: { requestType: string; count: number; errors: number; cached: number; blocked: number }[];
    byRoute: { route: string; count: number; errors: number; cached: number; blocked: number }[];
    byToken: { tokenId?: number | null; tokenHash?: string | null; tokenLabel: string; tokenPreview: string | null; count: number; errors: number; cached: number; blocked: number; users: number; ips: number; lastSeen: string }[];
    topQueries: { query: string; count: number; ips: number; users: number }[];
    recent: { id: number; createdAt: string; requestType: string; qobuzPath?: string; appRoute?: string; userEmail?: string; ip?: string; country?: string; query?: string; status: string; httpStatus?: number; durationMs?: number; tokenId?: number | null; tokenLabel?: string; tokenPreview?: string | null }[];
    perSecond: { second: string; count: number }[];
}

interface QobuzIdentityDetails {
    generatedAt: string;
    windowSeconds: number;
    tokenId?: number | null;
    identityType: 'email' | 'ip';
    identity: string;
    totals: {
        total: number;
        success: number;
        error: number;
        cached: number;
        blocked: number;
        avgDurationMs: number;
        firstSeen: string | null;
        lastSeen: string | null;
    };
    byRequestType: { requestType: string; count: number; errors: number; cached: number; blocked: number; lastSeen: string }[];
    byRoute: { route: string; count: number; errors: number; cached: number; blocked: number; lastSeen: string }[];
    byDay: { day: string; count: number; errors: number; cached: number; blocked: number; requestTypes: number; queries: number; firstSeen: string; lastSeen: string }[];
    queries: { query: string; requestType: string; route: string; count: number; errors: number; cached: number; blocked: number; lastSeen: string }[];
    recent: { id: number; createdAt: string; requestType: string; qobuzPath?: string; appRoute?: string; userEmail?: string; ip?: string; country?: string; query?: string; status: string; httpStatus?: number; durationMs?: number; tokenId?: number | null; tokenLabel?: string; tokenPreview?: string | null }[];
}

interface SecurityStats {
    stats: {
        hourly: { total: number; guests: number; authenticated: number; uniqueUsers: number; uniqueIPs: number };
        daily: { total: number; guests: number; authenticated: number; uniqueUsers: number; uniqueIPs: number };
    };
    topUsers: {
        hourly: { email: string; count: number; size: number; isGuest: boolean; blocked?: boolean }[];
        daily: { email: string; count: number; size: number; isGuest: boolean; blocked?: boolean }[];
    };
    topIPs: {
        hourly: { ip: string; count: number; size: number }[];
        daily: { ip: string; count: number; size: number }[];
    };
    blocked: {
        total: number;
        autobanned: number;
        items: { ip: string; originalIp?: string; blockType?: string; reason?: string; blockedAt?: string; autoban?: boolean; expiresAt?: string; permanent?: boolean }[];
    };
    blockedUsers: {
        total: number;
        items: { identifier: string; identifierType?: string; reason?: string; blockedAt?: string; blockedBy?: string; expiresAt?: string; permanent?: boolean }[];
    };
    apiAllowlist?: {
        total: number;
        items: { id: number; type: 'ip' | 'origin'; value: string; reason?: string; createdAt?: string; createdBy?: string }[];
    };
    recentDownloads: {
        id: string;
        userEmail: string;
        albumTitle: string;
        artistName: string;
        createdAt: string;
        status: string;
        fileSize: number;
    }[];
    limits: {
        authHourly: number;
        authDaily: number;
        ipHourly: number;
        guestHourly: number;
        concurrent: number;
        autoBanRapid: number;
        autoBanHourly: number;
        autoBanDaily: number;
    };
}

interface UserSecuritySummary {
    success?: boolean;
    email: string;
    blocked: { blocked: boolean; reason?: string; expiresAt?: string; permanent?: boolean };
    ips: { ip: string; downloads: number; tracks: number; lastSeen: string }[];
    qobuzIps: { ip: string; requests: number; lastSeen: string }[];
}

function formatSize(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function getThreatLevel(hourlyTotal: number, autobanned: number): {
    level: string;
    color: string;
    bg: string;
    border: string;
} {
    if (autobanned > 3 || hourlyTotal > 100) {
        return { level: 'CRITICAL', color: 'text-red-400', bg: 'bg-red-500/10', border: 'border-red-500/30' };
    }
    if (autobanned > 0 || hourlyTotal > 50) {
        return { level: 'HIGH', color: 'text-orange-400', bg: 'bg-orange-500/10', border: 'border-orange-500/30' };
    }
    if (hourlyTotal > 20) {
        return { level: 'MODERATE', color: 'text-yellow-400', bg: 'bg-yellow-500/10', border: 'border-yellow-500/30' };
    }
    return { level: 'LOW', color: 'text-green-400', bg: 'bg-green-500/10', border: 'border-green-500/30' };
}

function getUserThreat(count: number, limits: SecurityStats['limits']): string {
    if (count >= limits.autoBanHourly) return 'border-l-4 border-l-red-500 bg-red-500/5';
    if (count >= limits.authHourly) return 'border-l-4 border-l-orange-500 bg-orange-500/5';
    if (count >= limits.authHourly * 0.7) return 'border-l-4 border-l-yellow-500 bg-yellow-500/5';
    return '';
}

function timeAgo(dateStr: string): string {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

function maskEmail(email: string): string {
    if (email.includes('guest_')) {
        const ip = email.split('guest_')[1]?.split('@')[0] || '';
        return `guest:${ip}`;
    }
    return email;
}

function maskApiAllowlistValue(value: string, type: 'ip' | 'origin'): string {
    const raw = String(value || '');
    if (type === 'origin') {
        try {
            const url = new URL(raw);
            return `${url.protocol}//${url.hostname.slice(0, 3)}...${url.hostname.slice(-5)}${url.port ? `:${url.port}` : ''}`;
        } catch {
            return raw.length <= 10 ? raw : `${raw.slice(0, 4)}...${raw.slice(-4)}`;
        }
    }
    if (raw.includes(':')) return raw.length <= 14 ? raw : `${raw.slice(0, 8)}...${raw.slice(-6)}`;
    const parts = raw.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.***.${parts[3]}`;
    return raw.length <= 10 ? raw : `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

function tokenDisplayName(token?: { tokenLabel?: string; tokenPreview?: string | null; label?: string; preview?: string } | null): string {
    if (!token) return 'Unknown token';
    return token.tokenLabel || token.label || token.tokenPreview || token.preview || 'Unknown token';
}

// "cached" and "blocked" never reached Qobuz, so they get their own colours instead of
// being read as a successful or failed API call.
function eventStatusClass(status: string): string {
    if (status === 'error') return 'border-red-500/30 text-red-400';
    if (status === 'cached') return 'border-sky-500/30 text-sky-400';
    if (status === 'blocked') return 'border-amber-500/30 text-amber-400';
    return 'border-green-500/30 text-green-400';
}

function eventStatusLabel(event: { status: string; httpStatus?: number }): string {
    if (event.status === 'cached') return 'cached';
    if (event.status === 'blocked') return 'blocked';
    return `${event.status}${event.httpStatus ? ` ${event.httpStatus}` : ''}`;
}

function StatCard({ label, value, subValue, icon: Icon, color }: {
    label: string;
    value: number | string;
    subValue?: string;
    icon: any;
    color: string;
}) {
    return (
        <Card className="bg-card/60 border-border/50 overflow-hidden">
            <CardContent className="p-4">
                <div className="flex items-start justify-between">
                    <div>
                        <p className="text-xs text-muted-foreground uppercase tracking-wider">{label}</p>
                        <p className={`text-2xl font-bold mt-1 ${color}`}>
                            {value}
                        </p>
                        {subValue && <p className="text-xs text-muted-foreground mt-0.5">{subValue}</p>}
                    </div>
                    <div className={`p-2 rounded-lg ${color.replace('text-', 'bg-').replace('-400', '-500/10')}`}>
                        <Icon className={`h-5 w-5 ${color}`} />
                    </div>
                </div>
            </CardContent>
        </Card>
    );
}

export default function SecurityPage() {
    const { user } = useAuth();
    const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
    const [data, setData] = useState<SecurityStats | null>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [view, setView] = useState<'hourly' | 'daily'>('hourly');
    const [rankingType, setRankingType] = useState<'user' | 'ip'>('user');
    const [showRecent, setShowRecent] = useState(true);
    const [qobuzTraffic, setQobuzTraffic] = useState<QobuzTrafficStats | null>(null);
    const [qobuzWindow, setQobuzWindow] = useState<'3600' | '21600' | '86400'>('3600');
    const [lookupWindow, setLookupWindow] = useState<'3600' | '21600' | '86400' | '0'>('3600');
    const [trafficView, setTrafficView] = useState<'identity' | 'ip' | 'user'>('identity');
    const [qobuzTokens, setQobuzTokens] = useState<QobuzToken[]>([]);
    const [selectedTokenId, setSelectedTokenId] = useState<string>('all');
    const [selectedIdentity, setSelectedIdentity] = useState<{ identityType: 'email' | 'ip'; identity: string; label: string; ip?: string } | null>(null);
    const [identityDetails, setIdentityDetails] = useState<QobuzIdentityDetails | null>(null);
    const [identityLoading, setIdentityLoading] = useState(false);
    const [selectedUserEmail, setSelectedUserEmail] = useState<string | null>(null);
    const [selectedUserSecurity, setSelectedUserSecurity] = useState<UserSecuritySummary | null>(null);
    const [userSecurityLoading, setUserSecurityLoading] = useState(false);
    const [blockingUser, setBlockingUser] = useState<string | null>(null);
    const [blockingIP, setBlockingIP] = useState<string | null>(null);
    const [lookupValue, setLookupValue] = useState('');
    const [ipBlockValue, setIpBlockValue] = useState('');
    const [domainBlockValue, setDomainBlockValue] = useState('');
    const [blockingDomain, setBlockingDomain] = useState<string | null>(null);
    const [copiedIP, setCopiedIP] = useState<string | null>(null);
    const [allowlistType, setAllowlistType] = useState<'ip' | 'origin'>('origin');
    const [allowlistValue, setAllowlistValue] = useState('');
    const [allowlistSaving, setAllowlistSaving] = useState(false);
    const [allowlistRemoving, setAllowlistRemoving] = useState<number | null>(null);
    const [copiedAllowlist, setCopiedAllowlist] = useState<number | null>(null);

    useEffect(() => {
        const check = async () => {
            if (user) {
                const adminStatus = await checkIsAdmin(user);
                setIsAuthorized(adminStatus);
            } else {
                setIsAuthorized(false);
            }
        };
        check();
    }, [user]);

    const fetchData = useCallback(async () => {
        if (!user || !isAuthorized) return;
        try {
            const token = await user.getIdToken();
            const trafficParams: Record<string, string | number> = { windowSeconds: qobuzWindow };
            if (selectedTokenId !== 'all') trafficParams.tokenId = selectedTokenId;

            const [securityRes, trafficRes, tokensRes] = await Promise.all([
                axios.get(`${API_BASE_URL}/admin/security-stats`, {
                    headers: { Authorization: token }
                }),
                axios.get(`${API_BASE_URL}/admin/qobuz-traffic`, {
                    params: trafficParams,
                    headers: { Authorization: token }
                }),
                axios.get(`${API_BASE_URL}/admin/tokens`, {
                    headers: { Authorization: token }
                })
            ]);
            setData(securityRes.data);
            setQobuzTraffic(trafficRes.data);
            setQobuzTokens(tokensRes.data.tokens || []);
        } catch (error) {
            console.error('Failed to fetch security stats:', error);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, [user, isAuthorized, qobuzWindow, selectedTokenId]);

    const fetchIdentityDetails = useCallback(async () => {
        if (!user || !isAuthorized || !selectedIdentity) return;
        setIdentityLoading(true);
        try {
            const token = await user.getIdToken();
            const params: Record<string, string | number> = {
                windowSeconds: lookupWindow,
                identityType: selectedIdentity.identityType,
                identity: selectedIdentity.identity,
            };
            if (selectedTokenId !== 'all') params.tokenId = selectedTokenId;

            const res = await axios.get(`${API_BASE_URL}/admin/qobuz-traffic/identity`, {
                params,
                headers: { Authorization: token },
            });
            setIdentityDetails(res.data);
        } catch (error) {
            console.error('Failed to fetch Qobuz identity details:', error);
        } finally {
            setIdentityLoading(false);
        }
    }, [user, isAuthorized, selectedIdentity, lookupWindow, selectedTokenId]);

    const fetchUserSecurity = useCallback(async (email: string) => {
        if (!user || !isAuthorized || !email || email.includes('guest_')) return;
        setUserSecurityLoading(true);
        try {
            const token = await user.getIdToken();
            const res = await axios.get(`${API_BASE_URL}/admin/users/${encodeURIComponent(email)}/security`, {
                headers: { Authorization: token },
            });
            setSelectedUserSecurity(res.data);
        } catch (error) {
            console.error('Failed to fetch user security:', error);
        } finally {
            setUserSecurityLoading(false);
        }
    }, [user, isAuthorized]);

    useEffect(() => {
        if (isAuthorized) {
            fetchData();
            const interval = setInterval(fetchData, 3000);
            return () => clearInterval(interval);
        }
    }, [isAuthorized, fetchData]);

    useEffect(() => {
        if (selectedIdentity) {
            fetchIdentityDetails();
            const interval = setInterval(fetchIdentityDetails, 3000);
            return () => clearInterval(interval);
        }
        setIdentityDetails(null);
    }, [selectedIdentity, fetchIdentityDetails]);

    useEffect(() => {
        if (selectedIdentity?.identityType === 'email') {
            fetchUserSecurity(selectedIdentity.identity);
            const interval = setInterval(() => fetchUserSecurity(selectedIdentity.identity), 5000);
            return () => clearInterval(interval);
        }
    }, [selectedIdentity, fetchUserSecurity]);

    useEffect(() => {
        if (selectedUserEmail) {
            fetchUserSecurity(selectedUserEmail);
            const interval = setInterval(() => fetchUserSecurity(selectedUserEmail), 5000);
            return () => clearInterval(interval);
        }
        if (!selectedIdentity) setSelectedUserSecurity(null);
    }, [selectedUserEmail, selectedIdentity, fetchUserSecurity]);

    const handleRefresh = () => {
        setRefreshing(true);
        fetchData();
    };

    const handleLookup = () => {
        const value = lookupValue.trim();
        if (!value) return;
        if (value.includes('@')) {
            setSelectedIdentity({ identityType: 'email', identity: value.toLowerCase(), label: maskEmail(value) });
            setSelectedUserEmail(null);
            setSelectedUserSecurity(null);
        } else {
            setSelectedIdentity({ identityType: 'ip', identity: value, label: value, ip: value });
            setSelectedUserEmail(null);
            setSelectedUserSecurity(null);
        }
    };

    const copyIP = async (ip?: string) => {
        if (!ip) return;
        try {
            await navigator.clipboard.writeText(ip);
            setCopiedIP(ip);
            setTimeout(() => setCopiedIP(current => current === ip ? null : current), 1500);
        } catch (error) {
            console.error('Copy IP error:', error);
        }
    };

    const handleUnban = async (ip: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            const originalIp = ip.replace(/_/g, '.');
            await axios.delete(`${API_BASE_URL}/admin/blocked-ips/${encodeURIComponent(originalIp)}`, {
                headers: { Authorization: token }
            });
            fetchData();
        } catch (error) {
            console.error('Unban error:', error);
        }
    };


    const handleBlockIP = async (ip?: string, blockType?: 'ip' | 'range' | 'cidr', reason = 'Qobuz request abuse from live security dashboard') => {
        if (!user || !ip) return;
        setBlockingIP(ip);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/blocked-ips`, {
                ip,
                reason,
                permanent: true,
                blockType,
            }, { headers: { Authorization: token } });
            fetchData();
        } catch (error) {
            console.error('Block IP error:', error);
        } finally {
            setBlockingIP(null);
        }
    };

    const handleBlockIPInput = async () => {
        const value = ipBlockValue.trim();
        if (!value) return;
        await handleBlockIP(value, value.includes('/') ? 'cidr' : value.includes('*') ? 'range' : 'ip', 'Blocked by admin from security dashboard');
        setIpBlockValue('');
    };

    const openUserSecurity = (email?: string) => {
        if (!email || email.includes('guest_')) return;
        setSelectedUserEmail(email);
        setSelectedUserSecurity(null);
    };

    const handleBlockUser = async (email?: string) => {
        if (!user || !email || email.includes('guest_')) return;
        setBlockingUser(email);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/blocked-users`, {
                identifier: email,
                identifierType: 'email',
                reason: 'Blocked by admin from security dashboard',
                permanent: true,
            }, { headers: { Authorization: token } });
            await Promise.all([fetchData(), fetchUserSecurity(email)]);
        } catch (error) {
            console.error('Block user error:', error);
        } finally {
            setBlockingUser(null);
        }
    };

    const handleBlockDomain = async (domainInput?: string) => {
        const raw = (domainInput || domainBlockValue).trim().toLowerCase().replace(/^@+/, '');
        if (!user || !raw) return;
        setBlockingDomain(raw);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/blocked-users`, {
                identifier: raw,
                identifierType: 'domain',
                reason: 'Domain blocked by admin from security dashboard',
                permanent: true,
            }, { headers: { Authorization: token } });
            setDomainBlockValue('');
            fetchData();
        } catch (error) {
            console.error('Block domain error:', error);
        } finally {
            setBlockingDomain(null);
        }
    };

    const handleAddAllowlist = async () => {
        const value = allowlistValue.trim();
        if (!user || !value) return;
        setAllowlistSaving(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/api-allowlist`, {
                type: allowlistType,
                value,
                reason: allowlistType === 'origin' ? 'Trusted dev origin' : 'Trusted dev IP',
            }, { headers: { Authorization: token } });
            setAllowlistValue('');
            fetchData();
        } catch (error) {
            console.error('Add API allowlist error:', error);
        } finally {
            setAllowlistSaving(false);
        }
    };

    const handleRemoveAllowlist = async (id: number) => {
        if (!user) return;
        setAllowlistRemoving(id);
        try {
            const token = await user.getIdToken();
            await axios.delete(`${API_BASE_URL}/admin/api-allowlist/${id}`, {
                headers: { Authorization: token },
            });
            fetchData();
        } catch (error) {
            console.error('Remove API allowlist error:', error);
        } finally {
            setAllowlistRemoving(null);
        }
    };

    const copyAllowlistValue = async (item: { id: number; value: string }) => {
        try {
            await navigator.clipboard.writeText(item.value);
            setCopiedAllowlist(item.id);
            setTimeout(() => setCopiedAllowlist(current => current === item.id ? null : current), 1500);
        } catch (error) {
            console.error('Copy allowlist error:', error);
        }
    };

    const handleUnblockUser = async (email?: string) => {
        if (!user || !email) return;
        setBlockingUser(email);
        try {
            const token = await user.getIdToken();
            await axios.delete(`${API_BASE_URL}/admin/blocked-users/${encodeURIComponent(email)}`, {
                headers: { Authorization: token },
            });
            await Promise.all([fetchData(), fetchUserSecurity(email)]);
        } catch (error) {
            console.error('Unblock user error:', error);
        } finally {
            setBlockingUser(null);
        }
    };

    if (isAuthorized === false) {
        return (
            <div className="w-full max-w-2xl mx-auto py-20">
                <Card className="bg-red-500/10 border-red-500/30">
                    <CardContent className="flex flex-col items-center gap-4 py-12">
                        <Shield className="h-16 w-16 text-red-400" />
                        <h1 className="text-2xl font-bold text-red-400">Access Denied</h1>
                        <Link href="/"><Button variant="outline"><ArrowLeft className="mr-2 h-4 w-4" />Back</Button></Link>
                    </CardContent>
                </Card>
            </div>
        );
    }

    if (isAuthorized === null || loading) {
        return <div className="flex justify-center py-20"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
    }

    if (!data) return null;

    const threat = getThreatLevel(data.stats.hourly.total, data.blocked.autobanned);
    const currentStats = view === 'hourly' ? data.stats.hourly : data.stats.daily;
    const currentUsers = view === 'hourly' ? data.topUsers.hourly : data.topUsers.daily;
    const currentIPs = view === 'hourly' ? data.topIPs.hourly : data.topIPs.daily;
    const blockedUserSet = new Set((data.blockedUsers?.items || []).map(item => String(item.identifier || '').toLowerCase()));
    const blockedDomainSet = new Set((data.blockedUsers?.items || [])
        .filter(item => item.identifierType === 'domain' || (!String(item.identifier || '').includes('@') && !String(item.identifier || '').startsWith('guest_')))
        .map(item => String(item.identifier || '').toLowerCase().replace(/^@+/, '')));
    const isEmailBlocked = (email?: string | null) => {
        const normalized = String(email || '').toLowerCase();
        const domain = normalized.includes('@') ? normalized.split('@').pop() || '' : '';
        return blockedUserSet.has(normalized) || (!!domain && blockedDomainSet.has(domain));
    };

    const rawTopData = rankingType === 'user' ? currentUsers : currentIPs;
    const topData = rawTopData.map((item: any) => ({
        id: item.email || item.ip,
        email: item.email,
        ip: item.ip,
        label: rankingType === 'user' ? maskEmail(item.email) : item.ip,
        count: item.count,
        size: item.size || 0,
        isGuest: item.isGuest || false,
        blocked: !!item.blocked || (rankingType === 'user' && isEmailBlocked(item.email)),
    }));

    const trafficRows = qobuzTraffic
        ? trafficView === 'ip'
            ? qobuzTraffic.topIPs.map(row => ({ id: row.ip, identity: row.ip, identityType: 'ip' as const, label: row.ip, sub: `${row.users} users / ${row.requestTypes} types`, count: row.count, errors: row.errors, ip: row.ip, lastSeen: row.lastSeen, blocked: false }))
            : trafficView === 'user'
                ? qobuzTraffic.topUsers.map(row => ({ id: row.userEmail, identity: row.userEmail, identityType: 'email' as const, label: maskEmail(row.userEmail), sub: `${row.ips} IPs / ${row.requestTypes} types`, count: row.count, errors: row.errors, ip: undefined, lastSeen: row.lastSeen, blocked: isEmailBlocked(row.userEmail) }))
                : qobuzTraffic.topIdentities.map(row => ({ id: row.identity, identity: row.identity, identityType: row.identityType, label: row.identityType === 'email' ? maskEmail(row.identity) : row.identity, sub: row.identityType === 'email' ? row.ip || 'no ip' : row.userEmail || 'anonymous', count: row.count, errors: row.errors, ip: row.ip || (row.identityType === 'ip' ? row.identity : undefined), lastSeen: row.lastSeen, blocked: row.identityType === 'email' && isEmailBlocked(row.identity) }))
        : [];
    const maxTrafficCount = Math.max(1, ...trafficRows.map(row => row.count));
    const selectedToken = selectedTokenId === 'all' ? null : qobuzTokens.find(t => String(t.id) === selectedTokenId);
    const identityDayMax = Math.max(1, ...(identityDetails?.byDay || []).map(row => row.count));
    const configuredTokenRows = qobuzTokens.map(token => {
        const traffic = qobuzTraffic?.byToken.find(row => row.tokenId === token.id);
        return {
            tokenId: token.id,
            tokenLabel: token.label,
            tokenPreview: token.preview,
            count: traffic?.count || 0,
            errors: traffic?.errors || 0,
            users: traffic?.users || 0,
            ips: traffic?.ips || 0,
            lastSeen: traffic?.lastSeen || token.lastUsedAt || token.createdAt,
        };
    });
    const unknownTokenRows = (qobuzTraffic?.byToken || []).filter(token => !token.tokenId);

    return (
        <div className="w-full max-w-7xl mx-auto">
            <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-3">
                    <Link href="/admin"><Button variant="ghost" size="sm"><ArrowLeft className="mr-2 h-4 w-4" />Admin</Button></Link>
                    <h1 className="text-2xl font-bold flex items-center gap-2">
                        <Shield className="h-6 w-6 text-primary" />Security
                    </h1>
                    <Badge className={`${threat.bg} ${threat.color} ${threat.border} border`}>
                        {threat.level}
                    </Badge>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex rounded-lg overflow-hidden border border-border/50">
                        <button
                            onClick={() => setView('hourly')}
                            className={`px-3 py-1.5 text-xs font-medium transition-colors ${view === 'hourly' ? 'bg-primary text-primary-foreground' : 'bg-card/60 text-muted-foreground hover:text-foreground'}`}
                        >1H</button>
                        <button
                            onClick={() => setView('daily')}
                            className={`px-3 py-1.5 text-xs font-medium transition-colors ${view === 'daily' ? 'bg-primary text-primary-foreground' : 'bg-card/60 text-muted-foreground hover:text-foreground'}`}
                        >24H</button>
                    </div>
                    <Button variant="outline" size="sm" onClick={handleRefresh} disabled={refreshing}>
                        <RefreshCw className={`h-4 w-4 mr-2 ${refreshing ? 'animate-spin' : ''}`} />Refresh
                    </Button>
                </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mb-6">
                <StatCard label="Downloads" value={currentStats.total} icon={Activity} color="text-blue-400" subValue={`${currentStats.authenticated} auth / ${currentStats.guests} guest`} />
                <StatCard label="Users" value={currentStats.uniqueUsers} icon={Users} color="text-purple-400" />
                <StatCard label="Auth" value={currentStats.authenticated} icon={Zap} color="text-emerald-400" />
                <StatCard label="Guests" value={currentStats.guests} icon={Globe} color="text-amber-400" />
                <StatCard label="Blocked Users" value={data.blockedUsers?.total || 0} icon={Ban} color="text-red-400" subValue={`${data.blocked.total} IP manual/temp`} />
                <StatCard label="IPs" value={currentStats.uniqueIPs} icon={TrendingUp} color="text-cyan-400" />
            </div>

            <Card className="mb-6 bg-background/80">
                <CardContent className="grid grid-cols-1 gap-3 p-3 lg:grid-cols-4">
                    <div className="flex gap-2">
                        <Input
                            value={lookupValue}
                            onChange={(event) => setLookupValue(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter') handleLookup(); }}
                            placeholder="Lookup email or IP"
                            className="h-9 text-xs"
                        />
                        <Button onClick={handleLookup} size="sm" className="h-9">
                            <Search className="h-3.5 w-3.5" />
                        </Button>
                    </div>
                    <div className="flex gap-2">
                        <Input
                            value={ipBlockValue}
                            onChange={(event) => setIpBlockValue(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter') handleBlockIPInput(); }}
                            placeholder="Block IP or range"
                            className="h-9 text-xs"
                        />
                        <Button onClick={handleBlockIPInput} disabled={!ipBlockValue.trim() || blockingIP === ipBlockValue.trim()} size="sm" variant="destructive" className="h-9">
                            {blockingIP === ipBlockValue.trim() ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                        </Button>
                    </div>
                    <div className="flex gap-2">
                        <Input
                            value={domainBlockValue}
                            onChange={(event) => setDomainBlockValue(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter') handleBlockDomain(); }}
                            placeholder="Block email domain"
                            className="h-9 text-xs"
                        />
                        <Button onClick={() => handleBlockDomain()} disabled={!domainBlockValue.trim() || blockingDomain === domainBlockValue.trim().replace(/^@+/, '').toLowerCase()} size="sm" variant="destructive" className="h-9">
                            {blockingDomain === domainBlockValue.trim().replace(/^@+/, '').toLowerCase() ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                        </Button>
                    </div>
                    <div className="flex gap-2">
                        <Select value={allowlistType} onValueChange={(value) => setAllowlistType(value as 'ip' | 'origin')}>
                            <SelectTrigger className="h-9 w-[92px] text-xs">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="origin">Origin</SelectItem>
                                <SelectItem value="ip">IP</SelectItem>
                            </SelectContent>
                        </Select>
                        <Input
                            value={allowlistValue}
                            onChange={(event) => setAllowlistValue(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter') handleAddAllowlist(); }}
                            placeholder={allowlistType === 'origin' ? 'Allow origin' : 'Allow IP/range'}
                            className="h-9 text-xs"
                        />
                        <Button onClick={handleAddAllowlist} disabled={!allowlistValue.trim() || allowlistSaving} size="sm" variant="outline" className="h-9">
                            {allowlistSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Shield className="h-3.5 w-3.5" />}
                        </Button>
                    </div>
                </CardContent>
            </Card>

            {qobuzTraffic && (
                <div className="space-y-4 mb-6">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex items-center gap-2">
                            <Search className="h-5 w-5 text-cyan-400" />
                            <h2 className="text-lg font-semibold">Qobuz Requests</h2>
                            <Badge variant="outline" className="border-cyan-500/30 text-cyan-400">live</Badge>
                            {selectedToken && (
                                <Badge variant="outline" className="border-amber-500/30 text-amber-400">
                                    {selectedToken.label || selectedToken.preview}
                                </Badge>
                            )}
                        </div>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                            <Select value={selectedTokenId} onValueChange={(value) => setSelectedTokenId(value)}>
                                <SelectTrigger className="h-8 w-[220px] text-xs">
                                    <SelectValue placeholder="Token" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">All tokens</SelectItem>
                                    {qobuzTokens.map(token => (
                                        <SelectItem key={token.id} value={String(token.id)}>
                                            {token.label || token.preview}{token.enabled ? '' : ' (disabled)'}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            <div className="flex rounded-lg overflow-hidden border border-border/50 w-fit">
                                {[
                                    { value: '3600', label: '1H' },
                                    { value: '21600', label: '6H' },
                                    { value: '86400', label: '24H' },
                                ].map(opt => (
                                    <button
                                        key={opt.value}
                                        onClick={() => setQobuzWindow(opt.value as typeof qobuzWindow)}
                                        className={`px-3 py-1.5 text-xs font-medium transition-colors ${qobuzWindow === opt.value ? 'bg-cyan-500/20 text-cyan-300' : 'bg-card/60 text-muted-foreground hover:text-foreground'}`}
                                    >{opt.label}</button>
                                ))}
                            </div>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
                        <StatCard label="Qobuz" value={qobuzTraffic.totals.total} icon={Search} color="text-cyan-400" subValue={`${qobuzTraffic.totals.success} ok / ${qobuzTraffic.totals.error} err`} />
                        <StatCard label="Cached" value={qobuzTraffic.totals.cached} icon={Timer} color="text-sky-400" subValue="no API call" />
                        <StatCard label="Blocked" value={qobuzTraffic.totals.blocked} icon={Shield} color="text-amber-400" subValue="antibot" />
                        <StatCard label="RPM" value={qobuzTraffic.totals.rpm} icon={Wifi} color="text-emerald-400" subValue="last minute" />
                        <StatCard label="Avg" value={`${qobuzTraffic.totals.avgDurationMs}ms`} icon={Timer} color="text-amber-400" />
                        <StatCard label="IPs" value={qobuzTraffic.totals.uniqueIPs} icon={Globe} color="text-blue-400" />
                        <StatCard label="Users" value={qobuzTraffic.totals.uniqueUsers} icon={Users} color="text-purple-400" />
                        <StatCard label="Types" value={qobuzTraffic.byRequestType.length} icon={Route} color="text-pink-400" />
                    </div>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <Key className="h-5 w-5 text-amber-400" />
                                Qobuz Tokens
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                                <button
                                    onClick={() => setSelectedTokenId('all')}
                                    className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${selectedTokenId === 'all' ? 'border-cyan-500/50 bg-cyan-500/10' : 'border-border/50 bg-card/40 hover:bg-card/70'}`}
                                >
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-semibold">All tokens</p>
                                        <p className="text-[11px] text-muted-foreground">{qobuzTokens.length} configured</p>
                                    </div>
                                    <span className="font-mono text-sm font-bold tabular-nums">{qobuzTraffic.totals.total}</span>
                                </button>
                                {configuredTokenRows.map(token => (
                                    <button
                                        key={token.tokenId}
                                        onClick={() => {
                                            setSelectedTokenId(String(token.tokenId));
                                            setTrafficView('user');
                                        }}
                                        className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${selectedTokenId === String(token.tokenId) ? 'border-amber-500/60 bg-amber-500/10' : 'border-border/50 bg-card/40 hover:bg-card/70'}`}
                                    >
                                        <div className="min-w-0">
                                            <p className="truncate text-sm font-semibold">{tokenDisplayName(token)}</p>
                                            <p className="text-[11px] text-muted-foreground">{token.users} users / {token.ips} IPs · {timeAgo(token.lastSeen)}</p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            {token.errors > 0 && <Badge variant="outline" className="border-red-500/30 text-[10px] text-red-400">{token.errors} err</Badge>}
                                            <span className="font-mono text-sm font-bold tabular-nums">{token.count}</span>
                                        </div>
                                    </button>
                                ))}
                                {unknownTokenRows.slice(0, 6).map(token => (
                                    <div
                                        key={token.tokenHash || token.tokenPreview || 'unknown'}
                                        className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-muted/20 px-3 py-2 text-left opacity-80"
                                    >
                                        <div className="min-w-0">
                                            <p className="truncate text-sm font-semibold">Unknown token</p>
                                            <p className="text-[11px] text-muted-foreground">{token.users} users / {token.ips} IPs · {timeAgo(token.lastSeen)}</p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            {token.errors > 0 && <Badge variant="outline" className="border-red-500/30 text-[10px] text-red-400">{token.errors} err</Badge>}
                                            <span className="font-mono text-sm font-bold tabular-nums">{token.count}</span>
                                        </div>
                                    </div>
                                ))}
                                {configuredTokenRows.length === 0 && unknownTokenRows.length === 0 && (
                                    <p className="col-span-full py-4 text-center text-sm text-muted-foreground">No token traffic</p>
                                )}
                            </div>
                        </CardContent>
                    </Card>

                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        <Card className="bg-background/80 lg:col-span-2">
                            <CardHeader className="pb-3">
                                <CardTitle className="text-lg flex items-center justify-between gap-3">
                                    <span className="flex items-center gap-2">
                                        <AlertTriangle className="h-5 w-5 text-amber-400" />
                                        Top Qobuz Consumers
                                    </span>
                                    <div className="flex rounded-lg overflow-hidden border border-border/50">
                                        {[
                                            { value: 'identity', label: 'All' },
                                            { value: 'ip', label: 'IPs' },
                                            { value: 'user', label: 'Users' },
                                        ].map(opt => (
                                            <button
                                                key={opt.value}
                                                onClick={() => setTrafficView(opt.value as typeof trafficView)}
                                                className={`px-3 py-1 text-xs font-medium transition-colors ${trafficView === opt.value ? 'bg-primary/20 text-primary' : 'bg-transparent text-muted-foreground hover:text-foreground'}`}
                                            >{opt.label}</button>
                                        ))}
                                    </div>
                                </CardTitle>
                            </CardHeader>
                            <CardContent>
                                <div className="space-y-1 max-h-[420px] overflow-y-auto pr-1">
                                    {trafficRows.map((row, i) => (
                                        <div
                                            key={`${row.id}-${i}`}
                                            onClick={() => setSelectedIdentity({ identityType: row.identityType, identity: row.identity, label: row.label, ip: row.ip })}
                                            className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 rounded-lg hover:bg-card/70 transition-colors ${row.count >= 60 ? 'border-l-4 border-l-red-500 bg-red-500/5' : row.count >= 30 ? 'border-l-4 border-l-orange-500 bg-orange-500/5' : ''}`}
                                        >
                                            <div className="flex items-center gap-3 min-w-0 flex-1">
                                                <span className="text-xs text-muted-foreground w-5 text-right font-mono">{i + 1}</span>
                                                <div className="min-w-0 flex-1">
                                                    <p className="text-sm font-mono truncate">{row.label}</p>
                                                    <p className="text-[11px] text-muted-foreground truncate">{row.sub} · {timeAgo(row.lastSeen)}</p>
                                                </div>
                                                {row.errors > 0 && <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-red-500/30 text-red-400">{row.errors} err</Badge>}
                                                {row.blocked && <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-red-500/30 text-red-400">blocked</Badge>}
                                            </div>
                                            <div className="flex items-center gap-2 flex-shrink-0">
                                                <div className="w-24 h-1.5 bg-muted rounded-full overflow-hidden">
                                                    <div className="h-full rounded-full bg-cyan-500" style={{ width: `${Math.min(100, (row.count / maxTrafficCount) * 100)}%` }} />
                                                </div>
                                                <span className="text-sm font-bold tabular-nums w-10 text-right">{row.count}</span>
                                                {row.identityType === 'email' && (
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            row.blocked ? handleUnblockUser(row.identity) : handleBlockUser(row.identity);
                                                        }}
                                                        disabled={blockingUser === row.identity}
                                                        className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 w-7 p-0"
                                                    >
                                                        {blockingUser === row.identity ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : row.blocked ? <Trash2 className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
                                                    </Button>
                                                )}
                                                {row.ip && (
                                                    <Button variant="ghost" size="sm" onClick={(event) => { event.stopPropagation(); handleBlockIP(row.ip); }} disabled={blockingIP === row.ip} className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 w-7 p-0">
                                                        {blockingIP === row.ip ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                    {trafficRows.length === 0 && <p className="text-center text-muted-foreground py-8">No Qobuz activity</p>}
                                </div>
                            </CardContent>
                        </Card>

                        <div className="space-y-6">
                            <Card className="bg-background/80">
                                <CardHeader className="pb-3">
                                    <CardTitle className="text-lg flex items-center gap-2">
                                        <Route className="h-5 w-5 text-cyan-400" />
                                        Qobuz Methods
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                        {qobuzTraffic.byRequestType.map(item => (
                                            <div key={item.requestType} className="flex items-center justify-between gap-2 text-sm">
                                                <span className="font-mono truncate text-muted-foreground">{item.requestType}</span>
                                                <span className="font-mono tabular-nums">{item.count}</span>
                                            </div>
                                        ))}
                                    </div>
                                </CardContent>
                            </Card>

                            <Card className="bg-background/80">
                                <CardHeader className="pb-3">
                                    <CardTitle className="text-lg flex items-center gap-2">
                                        <Search className="h-5 w-5 text-purple-400" />
                                        Top Queries
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                        {qobuzTraffic.topQueries.map(item => (
                                            <div key={item.query} className="flex items-center justify-between gap-2 text-sm">
                                                <span className="font-mono truncate text-muted-foreground">{item.query}</span>
                                                <span className="font-mono tabular-nums">{item.count}</span>
                                            </div>
                                        ))}
                                        {qobuzTraffic.topQueries.length === 0 && <p className="text-center text-muted-foreground py-4 text-sm">No queries</p>}
                                    </div>
                                </CardContent>
                            </Card>
                        </div>
                    </div>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <Clock className="h-5 w-5 text-blue-400" />
                                Recent Qobuz Events
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-1 max-h-[260px] overflow-y-auto pr-1">
                                {qobuzTraffic.recent.slice(0, 40).map(event => (
                                    <div key={event.id} className="grid grid-cols-[72px_140px_120px_1fr_110px_80px] gap-3 px-3 py-2 rounded-lg hover:bg-card/60 transition-colors text-sm items-center">
                                        <span className="text-xs text-muted-foreground">{timeAgo(event.createdAt)}</span>
                                        <span className="font-mono truncate">{event.requestType}</span>
                                        <span className="font-mono truncate text-amber-400">{tokenDisplayName(event)}</span>
                                        <span className="font-mono truncate text-muted-foreground">{event.userEmail ? maskEmail(event.userEmail) : event.ip || 'unknown'}{event.query ? ` · ${event.query}` : ''}</span>
                                        <span className="font-mono truncate text-muted-foreground">{event.appRoute || event.qobuzPath || 'unknown'}</span>
                                        <Badge variant="outline" className={`justify-center text-[10px] px-1.5 py-0 ${eventStatusClass(event.status)}`}>
                                            {eventStatusLabel(event)}
                                        </Badge>
                                    </div>
                                ))}
                            </div>
                        </CardContent>
                    </Card>
                </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
                <Card className="bg-background/80 lg:col-span-2">
                    <CardHeader className="pb-3">
                        <CardTitle className="text-lg flex items-center justify-between">
                            <span className="flex items-center gap-2">
                                <Users className="h-5 w-5 text-purple-400" />
                                Top Downloaders ({view === 'hourly' ? '1h' : '24h'})
                            </span>
                            <div className="flex items-center gap-2">
                                <div className="flex rounded-lg overflow-hidden border border-border/50">
                                    <button
                                        onClick={() => setRankingType('user')}
                                        className={`px-3 py-1 text-xs font-medium transition-colors ${rankingType === 'user' ? 'bg-primary/20 text-primary' : 'bg-transparent text-muted-foreground hover:text-foreground'}`}
                                    >Users</button>
                                    <button
                                        onClick={() => setRankingType('ip')}
                                        className={`px-3 py-1 text-xs font-medium transition-colors ${rankingType === 'ip' ? 'bg-primary/20 text-primary' : 'bg-transparent text-muted-foreground hover:text-foreground'}`}
                                    >Guests IPs</button>
                                </div>
                                <span className="text-xs text-muted-foreground font-normal ml-2">{topData.length} items</span>
                            </div>
                        </CardTitle>
                    </CardHeader>
                    <CardContent>
                        <div className="space-y-1 max-h-[420px] overflow-y-auto pr-1">
                            {topData.map((u, i) => (
                                <div
                                    key={u.id}
                                    onClick={() => rankingType === 'user' && !u.isGuest ? openUserSecurity(u.email) : undefined}
                                    className={`flex items-center justify-between px-3 py-2 rounded-lg ${rankingType === 'user' && !u.isGuest ? 'cursor-pointer hover:bg-card/70' : ''} ${getUserThreat(u.count, data.limits)}`}
                                >
                                    <div className="flex items-center gap-3 min-w-0">
                                        <span className="text-xs text-muted-foreground w-5 text-right font-mono">{i + 1}</span>
                                        <div className="min-w-0">
                                            <p className="text-sm font-mono truncate">{u.label}</p>
                                        </div>
                                        {u.isGuest && <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500/30 text-amber-400">guest</Badge>}
                                        {u.blocked && <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-red-500/30 text-red-400">blocked</Badge>}
                                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-blue-500/30 text-blue-400 font-mono">
                                            {formatSize(u.size)}
                                        </Badge>
                                    </div>
                                    <div className="flex items-center gap-2 flex-shrink-0">
                                        <div className="w-24 h-1.5 bg-muted rounded-full overflow-hidden">
                                            <div
                                                className={`h-full rounded-full ${u.count >= data.limits.autoBanHourly ? 'bg-red-500' : u.count >= data.limits.authHourly ? 'bg-orange-500' : 'bg-primary'}`}
                                                style={{ width: `${Math.min(100, (u.count / data.limits.autoBanHourly) * 100)}%` }}
                                            />
                                        </div>
                                        <span className="text-sm font-bold tabular-nums w-8 text-right">{u.count}</span>
                                        {rankingType === 'user' && !u.isGuest && (
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    u.blocked ? handleUnblockUser(u.email) : handleBlockUser(u.email);
                                                }}
                                                disabled={blockingUser === u.email}
                                                className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 w-7 p-0"
                                            >
                                                {blockingUser === u.email ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : u.blocked ? <Trash2 className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            ))}
                            {topData.length === 0 && (
                                <p className="text-center text-muted-foreground py-8">No activity</p>
                            )}
                        </div>
                    </CardContent>
                </Card>

                <div className="space-y-6">
                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <Ban className="h-5 w-5 text-red-400" />
                                Blocked Users ({data.blockedUsers?.total || 0})
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                {(data.blockedUsers?.items || []).map((blockedUser) => (
                                    <div key={blockedUser.identifier} className="flex items-center justify-between px-3 py-2 bg-red-500/5 rounded-lg">
                                        <button
                                            type="button"
                                            onClick={() => openUserSecurity(blockedUser.identifier)}
                                            className="min-w-0 flex-1 text-left"
                                        >
                                            <div className="flex items-center gap-2">
                                                <p className="text-sm font-mono truncate">{blockedUser.identifier}</p>
                                                {blockedUser.permanent !== false ? (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-red-500/30 text-red-400 flex-shrink-0">permanent</Badge>
                                                ) : (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500/30 text-amber-400 flex-shrink-0">temp</Badge>
                                                )}
                                            </div>
                                            {blockedUser.reason && <p className="text-[11px] text-muted-foreground truncate">{blockedUser.reason}</p>}
                                        </button>
                                        <Button variant="ghost" size="sm" onClick={() => handleUnblockUser(blockedUser.identifier)} disabled={blockingUser === blockedUser.identifier} className="text-red-400 hover:text-red-300 hover:bg-red-500/10 flex-shrink-0 h-7 w-7 p-0">
                                            {blockingUser === blockedUser.identifier ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                                        </Button>
                                    </div>
                                ))}
                                {(data.blockedUsers?.items || []).length === 0 && (
                                    <p className="text-center text-muted-foreground py-4 text-sm">No blocked users</p>
                                )}
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <Ban className="h-5 w-5 text-red-400" />
                                Manual IP Blocks ({data.blocked.total})
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                {data.blocked.items.map((ip) => (
                                    <div key={ip.ip} className="flex items-center justify-between px-3 py-2 bg-red-500/5 rounded-lg">
                                        <div className="min-w-0 flex-1">
                                            <div className="flex items-center gap-2">
                                                <p className="text-sm font-mono truncate">{(ip.originalIp || ip.ip).replace(/_/g, '.')}</p>
                                                {ip.permanent ? (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-red-500/30 text-red-400 flex-shrink-0">permanent</Badge>
                                                ) : ip.autoban ? (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500/30 text-amber-400 flex-shrink-0">temp</Badge>
                                                ) : null}
                                                {ip.blockType && ip.blockType !== 'ip' && (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-cyan-500/30 text-cyan-400 flex-shrink-0">{ip.blockType}</Badge>
                                                )}
                                            </div>
                                            {ip.reason && <p className="text-[11px] text-muted-foreground truncate">{ip.reason}</p>}
                                            {ip.expiresAt && !ip.permanent && (
                                                <p className="text-[10px] text-amber-400/70">expires {new Date(ip.expiresAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</p>
                                            )}
                                        </div>
                                        <Button variant="ghost" size="sm" onClick={() => handleUnban(ip.ip)} className="text-red-400 hover:text-red-300 hover:bg-red-500/10 flex-shrink-0 h-7 w-7 p-0">
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    </div>
                                ))}
                                {data.blocked.items.length === 0 && (
                                    <p className="text-center text-muted-foreground py-4 text-sm">No manual IP blocks</p>
                                )}
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <Shield className="h-5 w-5 text-emerald-400" />
                                API Whitelist ({data.apiAllowlist?.total || 0})
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                {(data.apiAllowlist?.items || []).map((item) => (
                                    <div key={item.id} className="flex items-center justify-between gap-2 rounded-lg bg-emerald-500/5 px-3 py-2">
                                        <div className="min-w-0 flex-1">
                                            <div className="flex items-center gap-2">
                                                <Badge variant="outline" className="border-emerald-500/30 px-1.5 py-0 text-[10px] text-emerald-400">{item.type}</Badge>
                                                <p className="truncate font-mono text-sm">{maskApiAllowlistValue(item.value, item.type)}</p>
                                            </div>
                                            <p className="truncate text-[11px] text-muted-foreground">{item.reason || 'Trusted API access'}</p>
                                        </div>
                                        <div className="flex flex-shrink-0 items-center gap-1">
                                            <Button variant="ghost" size="sm" onClick={() => copyAllowlistValue(item)} className="h-7 w-7 p-0 text-emerald-400 hover:bg-emerald-500/10 hover:text-emerald-300">
                                                {copiedAllowlist === item.id ? <span className="text-[10px] font-medium">ok</span> : <Copy className="h-3.5 w-3.5" />}
                                            </Button>
                                            <Button variant="ghost" size="sm" onClick={() => handleRemoveAllowlist(item.id)} disabled={allowlistRemoving === item.id} className="h-7 w-7 p-0 text-red-400 hover:bg-red-500/10 hover:text-red-300">
                                                {allowlistRemoving === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                                {(data.apiAllowlist?.items || []).length === 0 && (
                                    <p className="py-4 text-center text-sm text-muted-foreground">No trusted dev access</p>
                                )}
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-3">
                            <CardTitle className="text-lg flex items-center gap-2">
                                <AlertTriangle className="h-5 w-5 text-amber-400" />
                                Rate Limits
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-2 text-sm">
                                <div className="flex justify-between"><span className="text-muted-foreground">Auth user/hour</span><span className="font-mono">{data.limits.authHourly}</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Auth user/day</span><span className="font-mono">{data.limits.authDaily}</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Auth network/IP</span><span className="font-mono text-emerald-400">off</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Guest IP/hour</span><span className="font-mono">{data.limits.ipHourly}</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Concurrent jobs</span><span className="font-mono">{data.limits.concurrent}</span></div>
                                <div className="h-px bg-border/50 my-1" />
                                <p className="text-xs text-muted-foreground font-medium">Abuse actions</p>
                                <div className="flex justify-between"><span className="text-muted-foreground">Automatic IP ban</span><span className="font-mono text-emerald-400">off</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Rapid abuse</span><span className="font-mono text-amber-400">429 only</span></div>
                                <div className="flex justify-between"><span className="text-muted-foreground">Manual block</span><span className="font-mono text-red-400">email</span></div>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            </div>

            <Card className="bg-background/80">
                <CardHeader className="pb-3 cursor-pointer" onClick={() => setShowRecent(!showRecent)}>
                    <CardTitle className="text-lg flex items-center justify-between">
                        <span className="flex items-center gap-2">
                            <Eye className="h-5 w-5 text-blue-400" />
                            Recent Downloads
                        </span>
                        <Button variant="ghost" size="sm" className="text-muted-foreground">
                            {showRecent ? 'Hide' : 'Show'}
                        </Button>
                    </CardTitle>
                </CardHeader>
                {showRecent && (
                    <div className="overflow-hidden">
                        <CardContent>
                            <div className="space-y-1 max-h-[400px] overflow-y-auto pr-1">
                                {data.recentDownloads.map((dl) => (
                                    <div key={dl.id} className="flex items-center justify-between px-3 py-2 rounded-lg hover:bg-card/60 transition-colors">
                                        <div className="flex items-center gap-3 min-w-0 flex-1">
                                            <Clock className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                                            <span className="text-xs text-muted-foreground w-16 flex-shrink-0">{timeAgo(dl.createdAt)}</span>
                                            <span className="text-sm font-mono truncate text-muted-foreground w-40 flex-shrink-0">{maskEmail(dl.userEmail)}</span>
                                            <span className="text-sm truncate mr-2">{typeof dl.artistName === 'object' && dl.artistName !== null ? (dl.artistName as any).display : dl.artistName} — {dl.albumTitle}</span>
                                            {dl.fileSize > 0 && <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-blue-500/30 text-blue-400 font-mono flex-shrink-0">{formatSize(dl.fileSize)}</Badge>}
                                        </div>
                                        <Badge variant="outline" className={`text-[10px] px-1.5 py-0 flex-shrink-0 ${dl.status === 'completed' ? 'border-green-500/30 text-green-400' : dl.status === 'failed' ? 'border-red-500/30 text-red-400' : 'border-blue-500/30 text-blue-400'}`}>
                                            {dl.status}
                                        </Badge>
                                    </div>
                                ))}
                            </div>
                        </CardContent>
                    </div>
                )}
            </Card>

            <Dialog open={!!selectedIdentity} onOpenChange={(open) => {
                if (!open) {
                    setSelectedIdentity(null);
                    setIdentityDetails(null);
                    if (!selectedUserEmail) setSelectedUserSecurity(null);
                }
            }}>
                <DialogContent className="max-h-[88vh] max-w-6xl overflow-hidden p-0">
                    <DialogHeader className="border-b border-border/60 px-6 py-4">
                        <div className="flex items-start justify-between gap-4 pr-8">
                            <div className="min-w-0">
                                <DialogTitle className="flex items-center gap-2 text-base">
                                    <Key className="h-4 w-4 text-amber-400" />
                                    Qobuz activity
                                </DialogTitle>
                                <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                                    {selectedIdentity?.label}
                                    {selectedToken ? ` · ${selectedToken.label || selectedToken.preview}` : ' · all tokens'}
                                </p>
                            </div>
                            <div className="flex flex-col items-end gap-2">
                                <div className="flex overflow-hidden rounded-lg border border-border/50">
                                    {[
                                        { value: '3600', label: '1H' },
                                        { value: '21600', label: '6H' },
                                        { value: '86400', label: '24H' },
                                        { value: '0', label: 'Lifetime' },
                                    ].map(opt => (
                                        <button
                                            key={opt.value}
                                            onClick={() => setLookupWindow(opt.value as typeof lookupWindow)}
                                            className={`px-2.5 py-1 text-xs font-medium transition-colors ${lookupWindow === opt.value ? 'bg-cyan-500/20 text-cyan-300' : 'bg-card/60 text-muted-foreground hover:text-foreground'}`}
                                        >
                                            {opt.label}
                                        </button>
                                    ))}
                                </div>
                                <Button variant="outline" size="sm" onClick={fetchIdentityDetails} disabled={identityLoading}>
                                    <RefreshCw className={`mr-2 h-3.5 w-3.5 ${identityLoading ? 'animate-spin' : ''}`} />
                                    Refresh
                                </Button>
                            </div>
                        </div>
                    </DialogHeader>

                    <div className="max-h-[calc(88vh-82px)] overflow-y-auto px-6 py-4">
                        {!identityDetails ? (
                            <div className="flex justify-center py-16">
                                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                            </div>
                        ) : (
                            <div className="space-y-4">
                                <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
                                    <StatCard label="Requests" value={identityDetails.totals.total} icon={Search} color="text-cyan-400" subValue={`${identityDetails.totals.success} ok / ${identityDetails.totals.error} err`} />
                                    <StatCard label="Cached" value={identityDetails.totals.cached} icon={Timer} color="text-sky-400" subValue="no API call" />
                                    <StatCard label="Blocked" value={identityDetails.totals.blocked} icon={Shield} color="text-amber-400" subValue="antibot" />
                                    <StatCard label="Avg" value={`${identityDetails.totals.avgDurationMs}ms`} icon={Timer} color="text-amber-400" />
                                    <StatCard label="Methods" value={identityDetails.byRequestType.length} icon={Route} color="text-pink-400" />
                                    <StatCard label="Queries" value={identityDetails.queries.length} icon={Activity} color="text-blue-400" />
                                    <StatCard label="Last" value={identityDetails.totals.lastSeen ? timeAgo(identityDetails.totals.lastSeen) : '-'} icon={Clock} color="text-emerald-400" />
                                </div>

                                <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                                    <Card className="bg-card/50 lg:col-span-2">
                                        <CardHeader className="pb-3">
                                            <CardTitle className="text-sm">Request Contents</CardTitle>
                                        </CardHeader>
                                        <CardContent>
                                            <div className="space-y-1 max-h-[420px] overflow-y-auto pr-1">
                                                {identityDetails.queries.map((item, i) => (
                                                    <div key={`${item.query}-${item.requestType}-${item.route}-${i}`} className="grid grid-cols-[48px_1fr_86px_58px] items-center gap-3 rounded-lg px-3 py-2 hover:bg-background/70">
                                                        <span className="text-xs text-muted-foreground font-mono">#{i + 1}</span>
                                                        <div className="min-w-0">
                                                            <p className="truncate font-mono text-sm">{item.query || '(empty)'}</p>
                                                            <p className="truncate text-[11px] text-muted-foreground">{item.requestType} · {item.route} · {timeAgo(item.lastSeen)}</p>
                                                        </div>
                                                        {item.errors > 0 ? (
                                                            <Badge variant="outline" className="justify-center border-red-500/30 text-[10px] text-red-400">{item.errors} err</Badge>
                                                        ) : (
                                                            <Badge variant="outline" className="justify-center border-green-500/30 text-[10px] text-green-400">ok</Badge>
                                                        )}
                                                        <span className="text-right font-mono text-sm font-bold tabular-nums">{item.count}</span>
                                                    </div>
                                                ))}
                                                {identityDetails.queries.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">No requests</p>}
                                            </div>
                                        </CardContent>
                                    </Card>

                                    <div className="space-y-4">
                                        <Card className="bg-card/50">
                                            <CardHeader className="pb-3">
                                                <CardTitle className="text-sm">By Day</CardTitle>
                                            </CardHeader>
                                            <CardContent>
                                                <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                                                    {(identityDetails.byDay || []).map(day => (
                                                        <div key={day.day} className="grid grid-cols-[92px_1fr_52px_52px] items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-background/70">
                                                            <span className="font-mono text-xs text-muted-foreground">{day.day}</span>
                                                            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                                                                <div className="h-full rounded-full bg-cyan-500" style={{ width: `${Math.min(100, (day.count / identityDayMax) * 100)}%` }} />
                                                            </div>
                                                            <span className="text-right font-mono font-bold tabular-nums">{day.count}</span>
                                                            <span className={`text-right font-mono tabular-nums ${day.errors > 0 ? 'text-red-400' : 'text-muted-foreground'}`}>{day.errors}</span>
                                                        </div>
                                                    ))}
                                                    {(identityDetails.byDay || []).length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">No daily data</p>}
                                                </div>
                                            </CardContent>
                                        </Card>

                                        {selectedIdentity?.identityType === 'email' && (
                                            <Card className="bg-card/50">
                                                <CardHeader className="pb-3">
                                                    <CardTitle className="text-sm flex items-center justify-between gap-2">
                                                        <span>User Security</span>
                                                        {selectedUserSecurity?.blocked.blocked && (
                                                            <Badge variant="outline" className="border-red-500/30 text-[10px] text-red-400">blocked</Badge>
                                                        )}
                                                    </CardTitle>
                                                </CardHeader>
                                                <CardContent>
                                                    {userSecurityLoading && !selectedUserSecurity ? (
                                                        <div className="flex justify-center py-6">
                                                            <Loader2 className="h-5 w-5 animate-spin text-primary" />
                                                        </div>
                                                    ) : (
                                                        <div className="space-y-3 text-sm">
                                                            <div className="flex items-center justify-between gap-2">
                                                                <span className="text-muted-foreground">Known IPs</span>
                                                                <span className="font-mono">{(selectedUserSecurity?.ips.length || 0) + (selectedUserSecurity?.qobuzIps.length || 0)}</span>
                                                            </div>
                                                            <Button
                                                                variant={selectedUserSecurity?.blocked.blocked ? 'outline' : 'destructive'}
                                                                size="sm"
                                                                onClick={() => selectedUserSecurity?.blocked.blocked ? handleUnblockUser(selectedIdentity.identity) : handleBlockUser(selectedIdentity.identity)}
                                                                disabled={blockingUser === selectedIdentity.identity}
                                                                className="w-full"
                                                            >
                                                                {blockingUser === selectedIdentity.identity ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : selectedUserSecurity?.blocked.blocked ? <Trash2 className="mr-2 h-3.5 w-3.5" /> : <Ban className="mr-2 h-3.5 w-3.5" />}
                                                                {selectedUserSecurity?.blocked.blocked ? 'Unblock email' : 'Block email'}
                                                            </Button>
                                                            <Button
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => handleBlockDomain(selectedIdentity.identity.split('@').pop() || '')}
                                                                disabled={blockingDomain === (selectedIdentity.identity.split('@').pop() || '').toLowerCase()}
                                                                className="w-full"
                                                            >
                                                                {blockingDomain === (selectedIdentity.identity.split('@').pop() || '').toLowerCase() ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Ban className="mr-2 h-3.5 w-3.5" />}
                                                                Block domain
                                                            </Button>
                                                            {selectedUserSecurity?.blocked.reason && (
                                                                <p className="text-xs text-muted-foreground">{selectedUserSecurity.blocked.reason}</p>
                                                            )}
                                                            <div className="space-y-1">
                                                                <p className="text-xs font-medium text-muted-foreground">Qobuz IPs 24h</p>
                                                                <div className="max-h-28 space-y-1 overflow-y-auto pr-1">
                                                                    {(selectedUserSecurity?.qobuzIps || []).slice(0, 10).map(ip => (
                                                                        <div key={`qobuz-${ip.ip}`} className="grid grid-cols-[minmax(0,1fr)_42px_24px_24px] items-center gap-1 rounded bg-background/60 px-2 py-1 text-xs">
                                                                            <span className="truncate font-mono" title={ip.ip}>{ip.ip}</span>
                                                                            <span className="font-mono text-muted-foreground">{ip.requests}</span>
                                                                            <Button variant="ghost" size="sm" onClick={() => copyIP(ip.ip)} className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground" title={copiedIP === ip.ip ? 'Copied' : 'Copy IP'}>
                                                                                <Copy className="h-3 w-3" />
                                                                            </Button>
                                                                            <Button variant="ghost" size="sm" onClick={() => handleBlockIP(ip.ip)} disabled={blockingIP === ip.ip} className="h-6 w-6 p-0 text-red-400 hover:bg-red-500/10 hover:text-red-300" title="Block IP">
                                                                                {blockingIP === ip.ip ? <Loader2 className="h-3 w-3 animate-spin" /> : <Ban className="h-3 w-3" />}
                                                                            </Button>
                                                                        </div>
                                                                    ))}
                                                                    {(selectedUserSecurity?.qobuzIps || []).length === 0 && (
                                                                        <p className="py-2 text-center text-xs text-muted-foreground">No Qobuz IPs</p>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    )}
                                                </CardContent>
                                            </Card>
                                        )}

                                        <Card className="bg-card/50">
                                            <CardHeader className="pb-3">
                                                <CardTitle className="text-sm">Methods</CardTitle>
                                            </CardHeader>
                                            <CardContent>
                                                <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                                    {identityDetails.byRequestType.map(item => (
                                                        <div key={item.requestType} className="flex items-center justify-between gap-2 text-sm">
                                                            <span className="truncate font-mono text-muted-foreground">{item.requestType}</span>
                                                            <span className="font-mono font-bold tabular-nums">{item.count}</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </CardContent>
                                        </Card>

                                        <Card className="bg-card/50">
                                            <CardHeader className="pb-3">
                                                <CardTitle className="text-sm">Routes</CardTitle>
                                            </CardHeader>
                                            <CardContent>
                                                <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                                    {identityDetails.byRoute.map(item => (
                                                        <div key={item.route} className="flex items-center justify-between gap-2 text-sm">
                                                            <span className="truncate font-mono text-muted-foreground">{item.route}</span>
                                                            <span className="font-mono font-bold tabular-nums">{item.count}</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </CardContent>
                                        </Card>
                                    </div>
                                </div>

                                <Card className="bg-card/50">
                                    <CardHeader className="pb-3">
                                        <CardTitle className="text-sm">Live Events</CardTitle>
                                    </CardHeader>
                                    <CardContent>
                                        <div className="space-y-1 max-h-[260px] overflow-y-auto pr-1">
                                            {identityDetails.recent.map(event => (
                                                <div key={event.id} className="grid grid-cols-[72px_130px_120px_1fr_92px_70px] items-center gap-3 rounded-lg px-3 py-2 text-sm hover:bg-background/70">
                                                    <span className="text-xs text-muted-foreground">{timeAgo(event.createdAt)}</span>
                                                    <span className="truncate font-mono">{event.requestType}</span>
                                                    <span className="truncate font-mono text-amber-400">{tokenDisplayName(event)}</span>
                                                    <span className="truncate font-mono text-muted-foreground">{event.query || '(empty)'}</span>
                                                    <span className="truncate font-mono text-muted-foreground">{event.durationMs ? `${event.durationMs}ms` : '-'}</span>
                                                    <Badge variant="outline" className={`justify-center text-[10px] ${eventStatusClass(event.status)}`}>
                                                        {eventStatusLabel(event)}
                                                    </Badge>
                                                </div>
                                            ))}
                                        </div>
                                    </CardContent>
                                </Card>
                            </div>
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            <Dialog open={!!selectedUserEmail} onOpenChange={(open) => {
                if (!open) {
                    setSelectedUserEmail(null);
                    if (!selectedIdentity) setSelectedUserSecurity(null);
                }
            }}>
                <DialogContent className="max-h-[88vh] max-w-4xl overflow-hidden p-0">
                    <DialogHeader className="border-b border-border/60 px-6 py-4">
                        <div className="flex items-start justify-between gap-4 pr-8">
                            <div className="min-w-0">
                                <DialogTitle className="flex items-center gap-2 text-base">
                                    <Users className="h-4 w-4 text-purple-400" />
                                    User security
                                </DialogTitle>
                                <p className="mt-1 truncate font-mono text-xs text-muted-foreground">{selectedUserEmail}</p>
                            </div>
                            <Button variant="outline" size="sm" onClick={() => selectedUserEmail && fetchUserSecurity(selectedUserEmail)} disabled={userSecurityLoading}>
                                <RefreshCw className={`mr-2 h-3.5 w-3.5 ${userSecurityLoading ? 'animate-spin' : ''}`} />
                                Refresh
                            </Button>
                        </div>
                    </DialogHeader>

                    <div className="max-h-[calc(88vh-82px)] overflow-y-auto px-6 py-4">
                        {!selectedUserSecurity ? (
                            <div className="flex justify-center py-16">
                                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                            </div>
                        ) : (
                            <div className="space-y-4">
                                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                                    <StatCard label="Download IPs" value={selectedUserSecurity.ips.length} icon={Globe} color="text-blue-400" />
                                    <StatCard label="Qobuz IPs" value={selectedUserSecurity.qobuzIps.length} icon={Search} color="text-cyan-400" />
                                    <StatCard label="Status" value={selectedUserSecurity.blocked.blocked ? 'Blocked' : 'Allowed'} icon={Ban} color={selectedUserSecurity.blocked.blocked ? 'text-red-400' : 'text-emerald-400'} />
                                </div>

                                <Card className="bg-card/50">
                                    <CardHeader className="pb-3">
                                        <CardTitle className="text-sm flex items-center justify-between gap-3">
                                            <span>Account Block</span>
                                            {selectedUserSecurity.blocked.blocked && <Badge variant="outline" className="border-red-500/30 text-red-400">blocked</Badge>}
                                        </CardTitle>
                                    </CardHeader>
                                    <CardContent>
                                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                            <div className="min-w-0">
                                                <p className="truncate font-mono text-sm">{selectedUserSecurity.email}</p>
                                                <p className="text-xs text-muted-foreground">
                                                    {selectedUserSecurity.blocked.reason || (selectedUserSecurity.blocked.blocked ? 'Blocked without reason' : 'No account block')}
                                                </p>
                                            </div>
                                            <div className="flex flex-col gap-2 sm:flex-row">
                                                <Button
                                                    variant={selectedUserSecurity.blocked.blocked ? 'outline' : 'destructive'}
                                                    size="sm"
                                                    onClick={() => selectedUserSecurity.blocked.blocked ? handleUnblockUser(selectedUserSecurity.email) : handleBlockUser(selectedUserSecurity.email)}
                                                    disabled={blockingUser === selectedUserSecurity.email}
                                                >
                                                    {blockingUser === selectedUserSecurity.email ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : selectedUserSecurity.blocked.blocked ? <Trash2 className="mr-2 h-3.5 w-3.5" /> : <Ban className="mr-2 h-3.5 w-3.5" />}
                                                    {selectedUserSecurity.blocked.blocked ? 'Unblock email' : 'Block email'}
                                                </Button>
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    onClick={() => handleBlockDomain(selectedUserSecurity.email.split('@').pop() || '')}
                                                    disabled={blockingDomain === (selectedUserSecurity.email.split('@').pop() || '').toLowerCase()}
                                                >
                                                    {blockingDomain === (selectedUserSecurity.email.split('@').pop() || '').toLowerCase() ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Ban className="mr-2 h-3.5 w-3.5" />}
                                                    Block domain
                                                </Button>
                                            </div>
                                        </div>
                                    </CardContent>
                                </Card>

                                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                                    <Card className="bg-card/50">
                                        <CardHeader className="pb-3">
                                            <CardTitle className="text-sm">Download IPs</CardTitle>
                                        </CardHeader>
                                        <CardContent>
                                            <div className="space-y-1 max-h-72 overflow-y-auto pr-1">
                                                {selectedUserSecurity.ips.map(ip => (
                                                    <div key={`download-${ip.ip}`} className="grid grid-cols-[minmax(0,1fr)_54px_54px_72px_28px_28px] items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-background/70">
                                                        <span className="truncate font-mono" title={ip.ip}>{ip.ip}</span>
                                                        <span className="text-right font-mono tabular-nums">{ip.downloads}</span>
                                                        <span className="text-right font-mono tabular-nums">{ip.tracks}</span>
                                                        <span className="text-right text-xs text-muted-foreground">{timeAgo(ip.lastSeen)}</span>
                                                        <Button variant="ghost" size="sm" onClick={() => copyIP(ip.ip)} className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground" title={copiedIP === ip.ip ? 'Copied' : 'Copy IP'}>
                                                            <Copy className="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button variant="ghost" size="sm" onClick={() => handleBlockIP(ip.ip)} disabled={blockingIP === ip.ip} className="h-7 w-7 p-0 text-red-400 hover:bg-red-500/10 hover:text-red-300" title="Block IP">
                                                            {blockingIP === ip.ip ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                                                        </Button>
                                                    </div>
                                                ))}
                                                {selectedUserSecurity.ips.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">No download IPs</p>}
                                            </div>
                                        </CardContent>
                                    </Card>

                                    <Card className="bg-card/50">
                                        <CardHeader className="pb-3">
                                            <CardTitle className="text-sm">Qobuz IPs 24h</CardTitle>
                                        </CardHeader>
                                        <CardContent>
                                            <div className="space-y-1 max-h-72 overflow-y-auto pr-1">
                                                {selectedUserSecurity.qobuzIps.map(ip => (
                                                    <div key={`qobuz-${ip.ip}`} className="grid grid-cols-[minmax(0,1fr)_62px_72px_28px_28px] items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-background/70">
                                                        <span className="truncate font-mono" title={ip.ip}>{ip.ip}</span>
                                                        <span className="text-right font-mono tabular-nums">{ip.requests}</span>
                                                        <span className="text-right text-xs text-muted-foreground">{timeAgo(ip.lastSeen)}</span>
                                                        <Button variant="ghost" size="sm" onClick={() => copyIP(ip.ip)} className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground" title={copiedIP === ip.ip ? 'Copied' : 'Copy IP'}>
                                                            <Copy className="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button variant="ghost" size="sm" onClick={() => handleBlockIP(ip.ip)} disabled={blockingIP === ip.ip} className="h-7 w-7 p-0 text-red-400 hover:bg-red-500/10 hover:text-red-300" title="Block IP">
                                                            {blockingIP === ip.ip ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                                                        </Button>
                                                    </div>
                                                ))}
                                                {selectedUserSecurity.qobuzIps.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">No Qobuz IPs</p>}
                                            </div>
                                        </CardContent>
                                    </Card>
                                </div>
                            </div>
                        )}
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}
