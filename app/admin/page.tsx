'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
// import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import Link from 'next/link';
import {
    ArrowLeft,
    RefreshCw,
    XCircle,
    Clock,
    User as UserIcon,
    Music,
    Download,
    AlertCircle,
    CheckCircle2,
    Loader2,
    Shield,
    Ban,
    Plus,
    Trash2,
    Server,
    HardDrive,
    Shuffle,
    Save,
    Key,
    Power,
    RotateCcw,
    ArrowUp,
    ArrowDown,
} from 'lucide-react';
import { useAuth } from '@/components/auth-provider';
import { checkIsAdmin } from '@/lib/admin';

import axios from 'axios';

const API_BASE_URL = '/api';

interface BlockedIP {
    ip: string;
    originalIp?: string;
    reason?: string;
    blockedAt: string;
    blockedBy?: string;
    expiresAt?: string;
    permanent?: boolean;
    autoban?: boolean;
}

interface RateLimitedIP {
    ip: string;
    maxDownloadsPerHour: number;
    reason?: string;
    createdAt: string;
    createdBy?: string;
}

interface UserRateLimit {
    identifier: string;
    identifierType: string;
    limitType: string;
    maxPerWindow: number;
    windowHours: number;
    reason?: string;
    createdAt?: string;
}

interface TokenStat {
    requestType: string;
    today: number;
    total: number;
}

interface QobuzToken {
    id: number;
    preview: string;
    label: string;
    enabled: boolean;
    failCount: number;
    queueOrder: number;
    status: 'active' | 'standby' | 'failed' | 'disabled';
    lastCheckAt: string | null;
    lastCheckStatus: string | null;
    lastCheckMessage: string | null;
    lastUsedAt: string | null;
    lastFailAt: string | null;
    createdAt: string;
    egressRoute: 'relay' | 'local';
    stats?: TokenStat[];
}

type JobMode = 'all' | 'cloud' | 'local';
const JOB_MODE_LABELS = { all: 'All', cloud: 'Cloud', local: 'Local' };

function getJobMode(job: { source?: string | null }): 'cloud' | 'local' {
    return job.source === 'qobuz-local' ? 'local' : 'cloud';
}

interface Job {
    id: string;
    source?: string | null;
    type: 'album' | 'track';
    status: 'pending' | 'processing' | 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled';
    progress: number;
    description: string;
    createdAt: string;
    updatedAt: string;
    albumId: string;
    albumTitle?: string;
    artistName?: string | { display: string };
    trackCount?: number;
    trackId?: string | number | null;
    downloadUrl?: string;
    fileName?: string;
    error?: string;
    userId?: string;
    userEmail?: string;
}

interface CachePurgeResult {
    qobuzResponses: number;
    artistImages: number;
    streamUrls: number;
    lyrics: number;
}

function getArtistName(artistName: string | { display: string } | undefined): string | undefined {
    if (!artistName) return undefined;
    if (typeof artistName === 'string') return artistName;
    if (typeof artistName === 'object' && 'display' in artistName) return artistName.display;
    return undefined;
}

function formatDuration(startDate: string): string {
    const start = new Date(startDate).getTime();
    const now = Date.now();
    const diff = now - start;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);

    if (hours > 0) return `${hours}h ${minutes % 60}m`;
    if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
    return `${seconds}s`;
}

function formatTime(dateString: string): string {
    return new Date(dateString).toLocaleTimeString('fr-FR', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
}

function getStatusColor(status: Job['status']): string {
    switch (status) {
        case 'pending': case 'queued': return 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30';
        case 'processing': case 'downloading': return 'bg-blue-500/20 text-blue-400 border-blue-500/30';
        case 'completed': return 'bg-green-500/20 text-green-400 border-green-500/30';
        case 'failed': case 'cancelled': return 'bg-red-500/20 text-red-400 border-red-500/30';
        default: return 'bg-gray-500/20 text-gray-400 border-gray-500/30';
    }
}

function getStatusIcon(status: Job['status']) {
    switch (status) {
        case 'pending': case 'queued': return <Clock className="h-3.5 w-3.5" />;
        case 'processing': case 'downloading': return <Loader2 className="h-3.5 w-3.5 animate-spin" />;
        case 'completed': return <CheckCircle2 className="h-3.5 w-3.5" />;
        case 'failed': case 'cancelled': return <AlertCircle className="h-3.5 w-3.5" />;
        default: return null;
    }
}

function getTokenStatusClass(status: QobuzToken['status']): string {
    switch (status) {
        case 'active': return 'bg-green-500/20 text-green-400 border-green-500/30';
        case 'standby': return 'bg-blue-500/20 text-blue-400 border-blue-500/30';
        case 'failed': return 'bg-red-500/20 text-red-400 border-red-500/30';
        case 'disabled': return 'bg-muted/40 text-muted-foreground border-border/50';
        default: return 'bg-muted/40 text-muted-foreground border-border/50';
    }
}

function JobCard({ job, onCancel }: { job: Job; onCancel: (id: string) => void }) {
    const [cancelling, setCancelling] = useState(false);
    const isActive = ['pending', 'processing', 'queued', 'downloading'].includes(job.status);

    const handleCancel = async () => {
        setCancelling(true);
        await onCancel(job.id);
        setCancelling(false);
    };

    return (
        <div>
            <Card className="bg-card/60 backdrop-blur-sm border-border/50 overflow-hidden">
                <div className="flex flex-col sm:flex-row">
                    {isActive && (
                        <div className="absolute left-0 top-0 h-1 bg-primary/30 w-full">
                            <div
                                className="h-full bg-primary transition-all duration-500"
                                style={{ width: `${job.progress}%` }}
                            />
                        </div>
                    )}

                    <CardContent className="flex-1 p-4 pt-5">
                        <div className="flex flex-col gap-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 mb-1">
                                        <Music className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                                        <h3 className="font-semibold text-foreground truncate">{job.albumTitle || job.albumId}</h3>
                                    </div>
                                    <p className="text-sm text-muted-foreground truncate pl-6">{getArtistName(job.artistName)}</p>
                                </div>
                                <Badge variant="outline" className="text-muted-foreground" data-job-mode={getJobMode(job)}>{JOB_MODE_LABELS[getJobMode(job)]}</Badge>
                                <Badge variant="outline" className={`flex items-center gap-1.5 ${getStatusColor(job.status)}`}>
                                    {getStatusIcon(job.status)}
                                    {job.status}
                                </Badge>
                            </div>
                            <p className="text-sm text-muted-foreground">{job.description}</p>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                                <div className="flex items-center gap-1.5 text-muted-foreground"><Clock className="h-3.5 w-3.5" /><span>{formatTime(job.createdAt)}</span></div>
                                <div className="flex items-center gap-1.5 text-muted-foreground"><RefreshCw className="h-3.5 w-3.5" /><span>{formatDuration(job.createdAt)}</span></div>
                                <div className="flex items-center gap-1.5 text-muted-foreground"><Download className="h-3.5 w-3.5" /><span>{job.type}</span></div>
                                {job.userEmail && <div className="flex items-center gap-1.5 text-muted-foreground"><UserIcon className="h-3.5 w-3.5" /><span>{job.userEmail}</span></div>}
                            </div>
                        </div>
                    </CardContent>
                    {isActive && (
                        <div className="flex sm:flex-col items-center justify-center p-4 border-t sm:border-t-0 sm:border-l border-border/30">
                            <Button variant="ghost" size="sm" onClick={handleCancel} disabled={cancelling} className="text-red-400 hover:text-red-300 hover:bg-red-500/10">
                                {cancelling ? <Loader2 className="h-4 w-4 animate-spin" /> : <XCircle className="h-4 w-4" />}
                                <span className="ml-2">Cancel</span>
                            </Button>
                        </div>
                    )}
                </div>
            </Card>
        </div>
    );
}

export default function AdminPage() {
    const { user, logout } = useAuth();
    const fetchInFlight = useRef(false);
    const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
    const [jobs, setJobs] = useState<Job[]>([]);
    const [jobMode, setJobMode] = useState<JobMode>('all');
    // const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [blockedIPs, setBlockedIPs] = useState<BlockedIP[]>([]);
    const [newIP, setNewIP] = useState('');
    const [newReason, setNewReason] = useState('');
    const [addingIP, setAddingIP] = useState(false);

    const [rateLimitedIPs, setRateLimitedIPs] = useState<RateLimitedIP[]>([]);
    const [newRateLimitIP, setNewRateLimitIP] = useState('');
    const [newRateLimitMax, setNewRateLimitMax] = useState('10');
    const [newRateLimitReason, setNewRateLimitReason] = useState('');
    const [addingRateLimitIP, setAddingRateLimitIP] = useState(false);
    // Qobuz tokens
    const [qobuzTokens, setQobuzTokens] = useState<QobuzToken[]>([]);
    const [newToken, setNewToken] = useState('');
    const [newTokenLabel, setNewTokenLabel] = useState('');
    const [addingToken, setAddingToken] = useState(false);
    const [checkingTokenId, setCheckingTokenId] = useState<number | null>(null);
    const [reactivatingTokens, setReactivatingTokens] = useState(false);
    const [reorderingTokenId, setReorderingTokenId] = useState<number | null>(null);

    // User rate limits
    const [userRateLimits, setUserRateLimits] = useState<UserRateLimit[]>([]);
    const [newURL_identifier, setNewURL_identifier] = useState('');
    const [newURL_identifierType, setNewURL_identifierType] = useState<'email' | 'ip'>('email');
    const [newURL_limitType, setNewURL_limitType] = useState<'jobs' | 'tracks'>('jobs');
    const [newURL_max, setNewURL_max] = useState('50');
    const [newURL_window, setNewURL_window] = useState('1');
    const [newURL_reason, setNewURL_reason] = useState('');
    const [addingUserRateLimit, setAddingUserRateLimit] = useState(false);

    const [bulkCancelling, setBulkCancelling] = useState<string | null>(null);
    const [localPolicy, setLocalPolicy] = useState({ enabled: false, message: '' });
    const [localMessageDraft, setLocalMessageDraft] = useState<string | null>(null);
    const [savingLocalPolicy, setSavingLocalPolicy] = useState(false);
    const [localPolicyError, setLocalPolicyError] = useState('');
    const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);
    const [maintenanceMsg, setMaintenanceMsg] = useState('');
    const [togglingMaintenance, setTogglingMaintenance] = useState(false);
    const [cacheDialogOpen, setCacheDialogOpen] = useState(false);
    const [purgingCache, setPurgingCache] = useState(false);
    const [cachePurgeResult, setCachePurgeResult] = useState<{ deleted: CachePurgeResult; totalDeleted: number; purgedAt: string } | null>(null);
    const [cachePurgeError, setCachePurgeError] = useState('');

    // Staging/instable stats
    const [stagingStats, setStagingStats] = useState<{ totalVisits: number; uniqueUsers: number; users: { uid: string; email: string; lastSeen: string; count: number }[] } | null>(null);

    // Routing config
    const [routingMode, setRoutingMode] = useState<'vps_only' | 'worker_only' | 'hybrid'>('hybrid');
    const [vpsMaxConcurrent, setVpsMaxConcurrent] = useState('3');
    const [vpsMaxTracks, setVpsMaxTracks] = useState('3');
    const [workerMaxClaim, setWorkerMaxClaim] = useState('20');
    const [savingRouting, setSavingRouting] = useState(false);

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

    const fetchData = useCallback(async (showRefresh = false) => {
        if (!user || !isAuthorized || fetchInFlight.current) return;
        fetchInFlight.current = true;
        if (showRefresh) setRefreshing(true);

        try {
            const token = await user.getIdToken();
            const { data } = await axios.get(`${API_BASE_URL}/control-panel`, {
                headers: { Authorization: token },
            });

            setJobs(data.jobs || []);
            setBlockedIPs(data.blockedIPs || []);
            setRateLimitedIPs(data.rateLimitedIPs || []);
            if (data.localPolicy) setLocalPolicy(data.localPolicy);
            setMaintenanceEnabled(!!data.maintenance?.enabled);
            setMaintenanceMsg(data.maintenance?.message || '');
            setUserRateLimits(data.userRateLimits || []);
            setQobuzTokens(data.tokens || []);
            if (data.routing) {
                const r = data.routing;
                setRoutingMode(['vps_only', 'worker_only', 'hybrid'].includes(r.mode) ? r.mode : 'hybrid');
                setVpsMaxConcurrent(String(r.vpsMaxConcurrent));
                setVpsMaxTracks(String(r.vpsMaxTracks));
                setWorkerMaxClaim(String(r.workerMaxClaim));
            }

            // Fetch staging stats from instable
            try {
                const stagingRes = await axios.get('https://instable.arcod.xyz/api/staging-track', {
                    headers: { Authorization: token },
                });
                setStagingStats(stagingRes.data);
            } catch { /* staging might be down */ }
        } catch (error: any) {
            if (axios.isAxiosError(error) && error.response?.status === 401) {
                setIsAuthorized(false);
                void logout();
                return;
            }
            console.error('Admin dashboard fetch failed:', error);
        } finally {
            fetchInFlight.current = false;
            if (showRefresh) setRefreshing(false);
        }
    }, [user, isAuthorized]);

    useEffect(() => {
        if (isAuthorized) {
            fetchData();
            fetchEgressRoutes();
            const interval = setInterval(() => fetchData(), 5000);
            return () => clearInterval(interval);
        }
    }, [isAuthorized, fetchData]);

    const handleBulkCancel = async (statuses: string[], label: string) => {
        if (!user) return;
        if (!window.confirm(`Cancel all ${JOB_MODE_LABELS[jobMode]} jobs with status: ${statuses.join(', ')}? This applies to all matching server jobs, not only loaded jobs.`)) return;
        setBulkCancelling(label);
        try {
            const token = await user.getIdToken();
            const res = await axios.post(`${API_BASE_URL}/admin/jobs/cancel-bulk`, { statuses, mode: jobMode }, { headers: { Authorization: token } });
            console.log(`Cancelled ${res.data.cancelled} jobs`);
            fetchData();
        } catch (error) {
            console.error('Bulk cancel error:', error);
        } finally {
            setBulkCancelling(null);
        }
    };

    const handleCancel = async (jobId: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/jobs/${jobId}/cancel`, {}, { headers: { Authorization: token } });
            fetchData();
        } catch (error) {
            console.error('Cancel error:', error);
        }
    };

    const handleAddBlockedIP = async () => {
        if (!user || !newIP.trim()) return;
        setAddingIP(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/blocked-ips`, {
                ip: newIP.trim(),
                reason: newReason.trim()
            }, { headers: { Authorization: token } });
            setNewIP(''); setNewReason('');
            fetchData();
        } catch (error) { console.error(error); } finally { setAddingIP(false); }
    };

    const handleRemoveBlockedIP = async (ip: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            // The backend helps us by normalizing, but let's send the original IP format
            const originalIp = ip.replace(/_/g, '.');
            await axios.delete(`${API_BASE_URL}/admin/blocked-ips/${originalIp}`, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleAddRateLimitedIP = async () => {
        if (!user || !newRateLimitIP.trim()) return;
        setAddingRateLimitIP(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/rate-limits`, {
                ip: newRateLimitIP.trim(),
                maxDownloadsPerHour: parseInt(newRateLimitMax),
                reason: newRateLimitReason.trim()
            }, { headers: { Authorization: token } });
            setNewRateLimitIP(''); setNewRateLimitReason('');
            fetchData();
        } catch (error) { console.error(error); } finally { setAddingRateLimitIP(false); }
    };

    const handleRemoveRateLimitedIP = async (ip: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            const originalIp = ip.replace(/_/g, '.');
            await axios.delete(`${API_BASE_URL}/admin/rate-limits/${originalIp}`, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleAddUserRateLimit = async () => {
        if (!user || !newURL_identifier.trim()) return;
        setAddingUserRateLimit(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/user-rate-limits`, {
                identifier: newURL_identifier.trim(),
                identifierType: newURL_identifierType,
                limitType: newURL_limitType,
                maxPerWindow: parseInt(newURL_max) || 50,
                windowHours: parseInt(newURL_window) || 1,
                reason: newURL_reason.trim(),
            }, { headers: { Authorization: token } });
            setNewURL_identifier(''); setNewURL_reason('');
            fetchData();
        } catch (error) { console.error(error); }
        finally { setAddingUserRateLimit(false); }
    };

    const handleRemoveUserRateLimit = async (identifier: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.delete(`${API_BASE_URL}/admin/user-rate-limits/${encodeURIComponent(identifier)}`, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleAddToken = async () => {
        if (!user || !newToken.trim()) return;
        setAddingToken(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens`, {
                token: newToken.trim(),
                label: newTokenLabel.trim(),
            }, { headers: { Authorization: token } });
            setNewToken(''); setNewTokenLabel('');
            fetchData();
        } catch (error) { console.error(error); }
        finally { setAddingToken(false); }
    };

    const handleRemoveToken = async (id: number) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.delete(`${API_BASE_URL}/admin/tokens/${id}`, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleToggleToken = async (id: number, enabled: boolean) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/${id}/toggle`, { enabled }, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleResetTokenFails = async (id: number) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/${id}/reset`, {}, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const [egressRoutes, setEgressRoutes] = useState<string[]>(['local']);

    const fetchEgressRoutes = async () => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            const { data } = await axios.get(`${API_BASE_URL}/admin/egress-routes`, { headers: { Authorization: token } });
            if (data.routes) setEgressRoutes(data.routes);
        } catch { /* keep defaults */ }
    };

    const handleSetEgress = async (id: number, route: string) => {
        if (!user) return;
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/${id}/egress`, { route }, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
    };

    const handleCheckToken = async (id: number) => {
        if (!user) return;
        setCheckingTokenId(id);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/${id}/check`, {}, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
        finally { setCheckingTokenId(null); }
    };

    const handleReactivateTokens = async () => {
        if (!user) return;
        setReactivatingTokens(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/reactivate`, {}, { headers: { Authorization: token } });
            fetchData();
        } catch (error) { console.error(error); }
        finally { setReactivatingTokens(false); }
    };

    const handleMoveToken = async (id: number, direction: 'up' | 'down') => {
        if (!user) return;
        const index = qobuzTokens.findIndex(t => t.id === id);
        const targetIndex = direction === 'up' ? index - 1 : index + 1;
        if (index < 0 || targetIndex < 0 || targetIndex >= qobuzTokens.length) return;

        const nextTokens = [...qobuzTokens];
        const [moved] = nextTokens.splice(index, 1);
        nextTokens.splice(targetIndex, 0, moved);
        setQobuzTokens(nextTokens);
        setReorderingTokenId(id);

        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/tokens/reorder`, {
                ids: nextTokens.map(t => t.id),
            }, { headers: { Authorization: token } });
            fetchData();
        } catch (error) {
            console.error(error);
            fetchData();
        } finally {
            setReorderingTokenId(null);
        }
    };

    const handleSaveRouting = async () => {
        if (!user) return;
        setSavingRouting(true);
        try {
            const token = await user.getIdToken();
            await axios.post(`${API_BASE_URL}/admin/routing`, {
                mode: routingMode,
                vpsMaxConcurrent: parseInt(vpsMaxConcurrent) || 3,
                vpsMaxTracks: parseInt(vpsMaxTracks) || 3,
                workerMaxClaim: parseInt(workerMaxClaim) || 20,
            }, { headers: { Authorization: token } });
        } catch (error) { console.error('Save routing error:', error); }
        finally { setSavingRouting(false); }
    };

    const saveLocalPolicy = async (enabled: boolean) => {
        if (!user || savingLocalPolicy) return;
        setSavingLocalPolicy(true);
        setLocalPolicyError('');
        try {
            const token = await user.getIdToken();
            const { data } = await axios.post(`${API_BASE_URL}/admin/local-mode-policy`, {
                enabled, message: localMessageDraft ?? localPolicy.message,
            }, { headers: { Authorization: token } });
            setLocalPolicy(data);
            setLocalMessageDraft(null);
        } catch (error: any) {
            setLocalPolicyError(error.response?.data?.error || 'Could not save Local mode. Please try again.');
        } finally { setSavingLocalPolicy(false); }
    };

    const handleToggleMaintenance = async () => {
        if (!user) return;
        setTogglingMaintenance(true);
        try {
            const token = await user.getIdToken();
            const newState = !maintenanceEnabled;
            await axios.post(`${API_BASE_URL}/admin/maintenance`, {
                enabled: newState,
                message: maintenanceMsg || undefined,
            }, { headers: { Authorization: token } });
            setMaintenanceEnabled(newState);
        } catch (error) { console.error(error); }
        finally { setTogglingMaintenance(false); }
    };

    const handlePurgeCache = async () => {
        if (!user) return;
        setPurgingCache(true);
        setCachePurgeError('');
        try {
            const token = await user.getIdToken();
            const { data } = await axios.post(`${API_BASE_URL}/admin/cache/purge`, {}, {
                headers: { Authorization: token },
            });
            setCachePurgeResult({
                deleted: data.deleted,
                totalDeleted: data.totalDeleted,
                purgedAt: data.purgedAt,
            });
            setCacheDialogOpen(false);
        } catch (error) {
            console.error('Cache purge error:', error);
            setCachePurgeError(axios.isAxiosError(error) && error.response?.status === 403
                ? 'Administrator access is required.'
                : 'Cache purge failed.');
        } finally {
            setPurgingCache(false);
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

    if (isAuthorized === null) {
        return <div className="flex justify-center py-20"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
    }

    const allActiveJobs = jobs.filter(j => ['pending', 'processing', 'queued', 'downloading'].includes(j.status));
    const jobCounts = { all: allActiveJobs.length, cloud: allActiveJobs.filter(j => getJobMode(j) === 'cloud').length, local: allActiveJobs.filter(j => getJobMode(j) === 'local').length };
    const filteredJobs = jobs.filter(j => jobMode === 'all' || getJobMode(j) === jobMode);
    const activeJobs = filteredJobs.filter(j => ['pending', 'processing', 'queued', 'downloading'].includes(j.status));
    const completedJobs = filteredJobs.filter(j => j.status === 'completed');
    const failedJobs = filteredJobs.filter(j => ['failed', 'cancelled'].includes(j.status));

    return (
        <div className="w-full max-w-7xl mx-auto relative z-10">
            <div className="fixed inset-0 bg-background z-[-1]" />
            <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-4">
                    <Link href="/"><Button variant="ghost" size="sm"><ArrowLeft className="mr-2 h-4 w-4" />Back</Button></Link>
                    <h1 className="text-2xl font-bold flex items-center gap-2"><Shield className="h-6 w-6 text-primary" />Admin Panel</h1>
                    <Link href="/admin/issues"><Badge variant="outline" className="cursor-pointer">Issue reports</Badge></Link>
                    <Link href="/admin/security"><Badge variant="outline" className="cursor-pointer hover:bg-primary/10 transition-colors border-primary/30 text-primary">Security Dashboard</Badge></Link>
                </div>
                <Button variant="outline" size="sm" onClick={() => fetchData(true)} disabled={refreshing}><RefreshCw className={`h-4 w-4 mr-2 ${refreshing ? 'animate-spin' : ''}`} />Refresh</Button>
            </div>

            <Card className={`mb-4 ${localPolicy.enabled ? 'border-primary/40 bg-primary/5' : 'border-border/50 bg-card/60'}`}>
                <CardContent className="space-y-3 p-4">
                    <div className="flex items-center justify-between gap-4">
                        <div>
                            <p className="text-sm font-semibold">Force Local mode</p>
                            <p className="text-xs text-muted-foreground">Use Local for new downloads. Cloud downloads are temporarily disabled.</p>
                        </div>
                        <Button size="sm" variant={localPolicy.enabled ? 'default' : 'outline'} disabled={savingLocalPolicy}
                            onClick={() => saveLocalPolicy(!localPolicy.enabled)}>
                            {savingLocalPolicy ? 'Saving…' : localPolicy.enabled ? 'Disable' : 'Enable'}
                        </Button>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row">
                        <Input aria-label="Local mode message" maxLength={300} value={localMessageDraft ?? localPolicy.message}
                            disabled={savingLocalPolicy} placeholder="Message shown to users"
                            onChange={event => setLocalMessageDraft(event.target.value)} />
                        <Button size="sm" variant="outline" disabled={savingLocalPolicy || localMessageDraft === null}
                            onClick={() => saveLocalPolicy(localPolicy.enabled)}>Save message</Button>
                    </div>
                    {localPolicyError && <p role="alert" className="text-xs text-destructive">{localPolicyError}</p>}
                </CardContent>
            </Card>

            {/* Maintenance Mode Toggle */}
            <Card className={`mb-4 border-2 ${maintenanceEnabled ? 'bg-yellow-500/10 border-yellow-500/40' : 'bg-card/60 border-border/50'}`}>
                <CardContent className="flex flex-col sm:flex-row items-center justify-between gap-3 p-3">
                    <div className="flex items-center gap-3">
                        <AlertCircle className={`h-5 w-5 ${maintenanceEnabled ? 'text-yellow-400' : 'text-muted-foreground'}`} />
                        <div>
                            <p className="font-semibold text-sm">{maintenanceEnabled ? 'Maintenance ACTIVE' : 'Maintenance Mode'}</p>
                            <p className="text-[11px] text-muted-foreground">{maintenanceEnabled ? 'Site is blocked for users' : 'Enable to block new downloads'}</p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 w-full sm:w-auto">
                        <Input placeholder="Message (optional)" value={maintenanceMsg} onChange={(e) => setMaintenanceMsg(e.target.value)} className="text-xs h-8 flex-1 sm:w-56" />
                        <Button onClick={handleToggleMaintenance} disabled={togglingMaintenance} size="sm" variant={maintenanceEnabled ? 'destructive' : 'default'} className={`whitespace-nowrap ${!maintenanceEnabled ? 'bg-yellow-500 hover:bg-yellow-600 text-black' : ''}`}>
                            {togglingMaintenance ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
                            {maintenanceEnabled ? 'Disable' : 'Enable'}
                        </Button>
                    </div>
                </CardContent>
            </Card>

            {/* Derived API cache controls */}
            <Card className="mb-4 bg-card/60 border-border/50">
                <CardContent className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3">
                    <div className="flex items-start gap-3 min-w-0">
                        <HardDrive className="h-5 w-5 mt-0.5 text-cyan-400 flex-shrink-0" />
                        <div className="min-w-0">
                            <p className="font-semibold text-sm">API Response Cache</p>
                            <p className="text-[11px] text-muted-foreground">
                                Qobuz metadata, artist images, stream URLs and lyrics
                            </p>
                            {cachePurgeResult && (
                                <p className="text-[11px] text-green-400 mt-1">
                                    Cleared {cachePurgeResult.totalDeleted} entries at {formatTime(cachePurgeResult.purgedAt)}
                                </p>
                            )}
                            {cachePurgeError && <p className="text-[11px] text-red-400 mt-1">{cachePurgeError}</p>}
                        </div>
                    </div>
                    <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => { setCachePurgeError(''); setCacheDialogOpen(true); }}
                        disabled={purgingCache}
                        className="w-full sm:w-auto"
                    >
                        {purgingCache ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                        Clear cache
                    </Button>
                </CardContent>
            </Card>

            <Dialog open={cacheDialogOpen} onOpenChange={(open) => { if (!purgingCache) setCacheDialogOpen(open); }}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>Clear all API response cache?</DialogTitle>
                        <DialogDescription>
                            Cached Qobuz results, artist image lookups, stream URLs and lyrics will be removed. They will regenerate automatically as users browse. Accounts, jobs, rate limits and stored downloads are not affected.
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter className="gap-2 sm:gap-0">
                        <Button type="button" variant="outline" onClick={() => setCacheDialogOpen(false)} disabled={purgingCache}>
                            Cancel
                        </Button>
                        <Button type="button" variant="destructive" onClick={handlePurgeCache} disabled={purgingCache}>
                            {purgingCache ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                            Clear cache
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Routing Config — compact */}
            <Card className="mb-4 bg-card/60 border-border/50">
                <CardContent className="p-3 space-y-3">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            <Shuffle className="h-4 w-4 text-primary" />
                            <span className="text-sm font-bold">Download Routing</span>
                        </div>
                        <Button onClick={handleSaveRouting} disabled={savingRouting} size="sm" variant="outline" className="h-7 text-xs gap-1.5">
                            {savingRouting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                            Save
                        </Button>
                    </div>
                    <div className="flex gap-2">
                        {([
                            { value: 'vps_only', label: 'VPS Only', icon: Server },
                            { value: 'worker_only', label: 'Worker Only', icon: HardDrive },
                            { value: 'hybrid', label: 'Hybrid', icon: Shuffle },
                        ] as const).map(opt => (
                            <button
                                key={opt.value}
                                onClick={() => setRoutingMode(opt.value)}
                                className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-lg border transition-all text-xs font-semibold ${
                                    routingMode === opt.value
                                        ? 'border-primary bg-primary/10 text-primary'
                                        : 'border-border/50 text-muted-foreground hover:border-primary/30'
                                }`}
                            >
                                <opt.icon className="h-3.5 w-3.5" />
                                {opt.label}
                            </button>
                        ))}
                    </div>
                    <div className="flex gap-2">
                        <div className="flex-1 flex items-center gap-2">
                            <label className="text-[11px] text-muted-foreground whitespace-nowrap">VPS concurrent</label>
                            <Input type="number" value={vpsMaxConcurrent} onChange={(e) => setVpsMaxConcurrent(e.target.value)} className="h-7 text-xs w-16" />
                        </div>
                        <div className="flex-1 flex items-center gap-2">
                            <label className="text-[11px] text-muted-foreground whitespace-nowrap">VPS max tracks</label>
                            <Input type="number" value={vpsMaxTracks} onChange={(e) => setVpsMaxTracks(e.target.value)} className="h-7 text-xs w-16" />
                        </div>
                        <div className="flex-1 flex items-center gap-2">
                            <label className="text-[11px] text-muted-foreground whitespace-nowrap">Worker claim</label>
                            <Input type="number" value={workerMaxClaim} onChange={(e) => setWorkerMaxClaim(e.target.value)} className="h-7 text-xs w-16" />
                        </div>
                    </div>
                </CardContent>
            </Card>

            {/* Qobuz Tokens */}
            <Card className="mb-4 bg-card/60 border-border/50">
                <CardContent className="p-3 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                            <Key className="h-4 w-4 text-amber-400" />
                            <span className="text-sm font-bold">Qobuz Token Queue ({qobuzTokens.length})</span>
                        </div>
                        <Button onClick={handleReactivateTokens} disabled={reactivatingTokens || qobuzTokens.length === 0} size="sm" variant="outline" className="h-7 text-xs gap-1.5">
                            {reactivatingTokens ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
                            Reactivate
                        </Button>
                    </div>
                    <div className="flex gap-2">
                        <Input placeholder="Token" type="password" value={newToken} onChange={(e) => setNewToken(e.target.value)} className="h-8 text-xs flex-1" />
                        <Input placeholder="Label" value={newTokenLabel} onChange={(e) => setNewTokenLabel(e.target.value)} className="h-8 text-xs w-28" />
                        <Button onClick={handleAddToken} disabled={addingToken || !newToken} size="sm" className="bg-amber-500 h-8"><Plus className="h-3.5 w-3.5" /></Button>
                    </div>
                    <div className="space-y-1.5 max-h-64 overflow-y-auto">
                        {qobuzTokens.map((t, index) => (
                            <div key={t.id} className={`p-2 rounded border ${t.status === 'active' ? 'bg-green-500/10 border-green-500/25' : t.status === 'failed' ? 'bg-red-500/10 border-red-500/25' : t.enabled ? 'bg-amber-500/10 border-amber-500/20' : 'bg-muted/30 border-border/40 opacity-70'}`}>
                                <div className="flex justify-between items-center">
                                    <div className="flex flex-col min-w-0">
                                        <div className="flex items-center gap-2">
                                            <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-border/50">#{index + 1}</Badge>
                                            <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${getTokenStatusClass(t.status)}`}>{t.status}</Badge>
                                            <span className="text-xs font-mono font-bold">{t.preview}</span>
                                            {t.label && <span className="text-[10px] text-muted-foreground">{t.label}</span>}
                                            {t.failCount > 0 && <Badge variant="outline" className="text-[9px] px-1 py-0 border-red-500/30 text-red-400">{t.failCount} fails</Badge>}
                                            <select
                                                value={t.egressRoute || 'local'}
                                                onChange={(e) => handleSetEgress(t.id, e.target.value)}
                                                className="text-[9px] px-1 py-0 rounded border cursor-pointer bg-zinc-900 border-zinc-600/40 text-zinc-300 hover:border-zinc-500/60"
                                                title="Egress route — which IP exits to Qobuz"
                                            >
                                                {egressRoutes.map(r => (
                                                    <option key={r} value={r}>{r === 'local' ? '🏠 local (VPS)' : r === 'relay' ? '☁️ relay' : `🌐 ${r}`}</option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] opacity-70">
                                            <span>{t.lastUsedAt ? `Used: ${new Date(t.lastUsedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}` : 'Never used'}</span>
                                            <span>{t.lastCheckAt ? `Check: ${new Date(t.lastCheckAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} (${t.lastCheckStatus || 'unknown'})` : 'Not checked'}</span>
                                        </div>
                                        {t.lastCheckMessage && (
                                            <span className={`text-[10px] truncate max-w-[520px] ${t.lastCheckStatus === 'failed' ? 'text-red-300' : 'text-muted-foreground'}`}>
                                                {t.lastCheckMessage}
                                            </span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1">
                                        <Button variant="ghost" size="sm" onClick={() => handleMoveToken(t.id, 'up')} disabled={index === 0 || reorderingTokenId !== null} className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground" title="Move up">
                                            {reorderingTokenId === t.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
                                        </Button>
                                        <Button variant="ghost" size="sm" onClick={() => handleMoveToken(t.id, 'down')} disabled={index === qobuzTokens.length - 1 || reorderingTokenId !== null} className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground" title="Move down">
                                            {reorderingTokenId === t.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowDown className="h-3.5 w-3.5" />}
                                        </Button>
                                        <Button variant="ghost" size="sm" onClick={() => handleCheckToken(t.id)} disabled={checkingTokenId !== null} className="h-7 w-7 p-0 text-cyan-400 hover:text-cyan-300" title="Check token now">
                                            {checkingTokenId === t.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                                        </Button>
                                        {t.failCount > 0 && (
                                            <Button variant="ghost" size="sm" onClick={() => handleResetTokenFails(t.id)} className="h-7 w-7 p-0 text-blue-400 hover:text-blue-300" title="Reset fails">
                                                <RotateCcw className="h-3 w-3" />
                                            </Button>
                                        )}
                                        <Button variant="ghost" size="sm" onClick={() => handleToggleToken(t.id, !t.enabled)} className={`h-7 w-7 p-0 ${t.enabled ? 'text-green-400 hover:text-red-400' : 'text-muted-foreground hover:text-green-400'}`} title={t.enabled ? 'Disable' : 'Enable'}>
                                            <Power className="h-3.5 w-3.5" />
                                        </Button>
                                        <Button variant="ghost" size="sm" onClick={() => handleRemoveToken(t.id)} className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 w-7 p-0">
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    </div>
                                </div>
                                {t.stats && t.stats.length > 0 && (
                                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1.5 pl-1">
                                        {t.stats.map(s => (
                                            <span key={s.requestType} className="text-[10px] text-muted-foreground">
                                                <span className="font-medium text-foreground/70">{s.requestType}</span>{' '}
                                                <span className="text-amber-400">{s.today}</span>
                                                <span className="opacity-50">/{s.total}</span>
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                        {qobuzTokens.length === 0 && <p className="text-center text-muted-foreground py-3 text-xs">No tokens configured</p>}
                    </div>
                </CardContent>
            </Card>

            <div className="flex flex-wrap items-center gap-2 mb-4" role="group" aria-label="Filter jobs by mode">
                {(['all', 'cloud', 'local'] as const).map(mode => (
                    <Button key={mode} size="sm" variant={jobMode === mode ? 'secondary' : 'outline'} aria-pressed={jobMode === mode} onClick={() => setJobMode(mode)}>{JOB_MODE_LABELS[mode]} ({jobCounts[mode]})</Button>
                ))}
                <span className="text-xs text-muted-foreground">Loaded jobs</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
                <Card className="bg-card/60 border-border/50"><CardContent className="p-3 text-center"><div className="text-2xl font-bold text-blue-400">{activeJobs.length}</div><div className="text-[11px] text-muted-foreground">Active</div></CardContent></Card>
                <Card className="bg-card/60 border-border/50"><CardContent className="p-3 text-center"><div className="text-2xl font-bold text-green-400">{completedJobs.length}</div><div className="text-[11px] text-muted-foreground">Completed</div></CardContent></Card>
                <Card className="bg-card/60 border-border/50"><CardContent className="p-3 text-center"><div className="text-2xl font-bold text-red-400">{failedJobs.length}</div><div className="text-[11px] text-muted-foreground">Failed</div></CardContent></Card>
                <Card className="bg-card/60 border-border/50"><CardContent className="p-3 text-center"><div className="text-2xl font-bold text-foreground">{filteredJobs.length}</div><div className="text-[11px] text-muted-foreground">Total</div></CardContent></Card>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* JOBS SECTION */}
                <div className="space-y-4">
                    <Card className="bg-background/80">
                        <CardHeader className="pb-2 p-4">
                            <div className="flex items-center justify-between">
                                <CardTitle className="text-sm font-bold">Active Jobs ({activeJobs.length})</CardTitle>
                                {activeJobs.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                        {(['pending', 'queued'] as const).some(s => activeJobs.some(j => j.status === s)) && (
                                            <Button size="sm" variant="outline" className="text-yellow-400 border-yellow-500/30 hover:bg-yellow-500/10 text-xs h-6 px-2" disabled={bulkCancelling !== null} onClick={() => handleBulkCancel(['pending', 'queued'], 'queue')}>
                                                {bulkCancelling === 'queue' ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <XCircle className="h-3 w-3 mr-1" />}Queue · {JOB_MODE_LABELS[jobMode]}
                                            </Button>
                                        )}
                                        {activeJobs.some(j => j.status === 'downloading') && (
                                            <Button size="sm" variant="outline" className="text-blue-400 border-blue-500/30 hover:bg-blue-500/10 text-xs h-6 px-2" disabled={bulkCancelling !== null} onClick={() => handleBulkCancel(['downloading'], 'downloading')}>
                                                {bulkCancelling === 'downloading' ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <XCircle className="h-3 w-3 mr-1" />}DL · {JOB_MODE_LABELS[jobMode]}
                                            </Button>
                                        )}
                                        <Button size="sm" variant="destructive" className="text-xs h-6 px-2" disabled={bulkCancelling !== null} onClick={() => handleBulkCancel(['pending', 'queued', 'downloading', 'processing'], 'all')}>
                                            {bulkCancelling === 'all' ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <XCircle className="h-3 w-3 mr-1" />}Cancel All · {JOB_MODE_LABELS[jobMode]}
                                        </Button>
                                    </div>
                                )}
                            </div>
                        </CardHeader>
                        <CardContent className="space-y-2 p-4 pt-0">
                            {activeJobs.length === 0 ? <p className="text-center text-muted-foreground py-6 text-sm">No active jobs · {JOB_MODE_LABELS[jobMode]}</p> :
                                <>{activeJobs.map(job => <JobCard key={job.id} job={job} onCancel={handleCancel} />)}</>}
                        </CardContent>
                    </Card>
                </div>

                {/* IPs SECTION */}
                <div className="space-y-4">
                    <Card className="bg-background/80">
                        <CardHeader className="pb-2 p-4"><CardTitle className="text-sm font-bold flex items-center gap-2"><Ban className="h-4 w-4 text-red-400" />Blocked IPs ({blockedIPs.length})</CardTitle></CardHeader>
                        <CardContent className="space-y-3 p-4 pt-0">
                            <div className="flex gap-2">
                                <Input placeholder="IP address" value={newIP} onChange={(e) => setNewIP(e.target.value)} className="h-8 text-xs" />
                                <Button onClick={handleAddBlockedIP} disabled={addingIP || !newIP} size="sm" className="bg-red-500 h-8"><Plus className="h-3.5 w-3.5" /></Button>
                            </div>
                            <div className="space-y-1.5 max-h-48 overflow-y-auto">
                                {blockedIPs.map(ip => (
                                    <div key={ip.ip} className="flex justify-between p-2 bg-red-500/10 rounded items-center">
                                        <div className="flex flex-col">
                                            <div className="flex items-center gap-2">
                                                <span className="text-xs font-mono">{ip.originalIp || ip.ip.replace(/_/g, '.')}</span>
                                                {ip.permanent ? (
                                                    <Badge variant="outline" className="text-[9px] px-1 py-0 border-red-500/30 text-red-400">perm</Badge>
                                                ) : ip.autoban ? (
                                                    <Badge variant="outline" className="text-[9px] px-1 py-0 border-amber-500/30 text-amber-400">temp</Badge>
                                                ) : null}
                                            </div>
                                            {ip.reason && <p className="text-[10px] text-muted-foreground truncate max-w-[180px]">{ip.reason}</p>}
                                        </div>
                                        <Button variant="ghost" size="sm" onClick={() => handleRemoveBlockedIP(ip.ip)} className="text-red-400 hover:text-red-300 hover:bg-red-500/10 h-7 w-7 p-0">
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="bg-background/80">
                        <CardHeader className="pb-2 p-4"><CardTitle className="text-sm font-bold flex items-center gap-2"><RefreshCw className="h-4 w-4 text-blue-400" />Rate Limits ({rateLimitedIPs.length})</CardTitle></CardHeader>
                        <CardContent className="space-y-3 p-4 pt-0">
                            <div className="flex gap-2">
                                <Input placeholder="IP" value={newRateLimitIP} onChange={(e) => setNewRateLimitIP(e.target.value)} className="h-8 text-xs" />
                                <Input placeholder="Max/h" type="number" className="w-16 h-8 text-xs" value={newRateLimitMax} onChange={(e) => setNewRateLimitMax(e.target.value)} />
                                <Button onClick={handleAddRateLimitedIP} disabled={addingRateLimitIP || !newRateLimitIP} size="sm" className="bg-blue-500 h-8"><Plus className="h-3.5 w-3.5" /></Button>
                            </div>
                            <div className="space-y-1.5 max-h-48 overflow-y-auto">
                                {rateLimitedIPs.map(ip => (
                                    <div key={ip.ip} className="flex justify-between p-2 bg-blue-500/10 rounded items-center">
                                        <div className="flex flex-col">
                                            <span className="text-xs font-mono font-bold">{ip.ip.replace(/_/g, '.')}</span>
                                            <span className="text-[10px] opacity-70">{ip.maxDownloadsPerHour} dl/h{ip.reason ? ` — ${ip.reason}` : ''}</span>
                                        </div>
                                        <Button variant="ghost" size="sm" onClick={() => handleRemoveRateLimitedIP(ip.ip)} className="h-7 w-7 p-0"><Trash2 className="h-3.5 w-3.5" /></Button>
                                    </div>
                                ))}
                            </div>
                        </CardContent>
                    </Card>

                    {/* User Rate Limits — per email/IP with jobs or tracks */}
                    <Card className="bg-background/80">
                        <CardHeader className="pb-2 p-4"><CardTitle className="text-sm font-bold flex items-center gap-2"><Shield className="h-4 w-4 text-purple-400" />User Rate Limits ({userRateLimits.length})</CardTitle></CardHeader>
                        <CardContent className="space-y-3 p-4 pt-0">
                            <div className="space-y-2">
                                <div className="flex gap-2">
                                    <Input placeholder="Email or IP" value={newURL_identifier} onChange={(e) => setNewURL_identifier(e.target.value)} className="h-8 text-xs flex-1" />
                                    <select value={newURL_identifierType} onChange={(e) => setNewURL_identifierType(e.target.value as 'email' | 'ip')} className="h-8 text-xs bg-background border border-border/50 rounded px-2">
                                        <option value="email">Email</option>
                                        <option value="ip">IP</option>
                                    </select>
                                </div>
                                <div className="flex gap-2">
                                    <select value={newURL_limitType} onChange={(e) => setNewURL_limitType(e.target.value as 'jobs' | 'tracks')} className="h-8 text-xs bg-background border border-border/50 rounded px-2">
                                        <option value="jobs">Jobs</option>
                                        <option value="tracks">Tracks</option>
                                    </select>
                                    <Input placeholder="Max" type="number" className="w-16 h-8 text-xs" value={newURL_max} onChange={(e) => setNewURL_max(e.target.value)} />
                                    <Input placeholder="Window (h)" type="number" className="w-20 h-8 text-xs" value={newURL_window} onChange={(e) => setNewURL_window(e.target.value)} />
                                    <Button onClick={handleAddUserRateLimit} disabled={addingUserRateLimit || !newURL_identifier} size="sm" className="bg-purple-500 h-8"><Plus className="h-3.5 w-3.5" /></Button>
                                </div>
                                <Input placeholder="Reason (optional)" value={newURL_reason} onChange={(e) => setNewURL_reason(e.target.value)} className="h-7 text-xs" />
                            </div>
                            <div className="space-y-1.5 max-h-56 overflow-y-auto">
                                {userRateLimits.map(limit => (
                                    <div key={limit.identifier} className="flex justify-between p-2 bg-purple-500/10 rounded items-center">
                                        <div className="flex flex-col">
                                            <div className="flex items-center gap-1.5">
                                                <span className="text-xs font-mono font-bold">{limit.identifier}</span>
                                                <Badge variant="outline" className="text-[9px] px-1 py-0 border-purple-500/30 text-purple-400">{limit.identifierType}</Badge>
                                            </div>
                                            <span className="text-[10px] opacity-70">
                                                {limit.maxPerWindow} {limit.limitType}/{limit.windowHours}h
                                                {limit.reason ? ` — ${limit.reason}` : ''}
                                            </span>
                                        </div>
                                        <Button variant="ghost" size="sm" onClick={() => handleRemoveUserRateLimit(limit.identifier)} className="text-purple-400 hover:text-purple-300 hover:bg-purple-500/10 h-7 w-7 p-0">
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        </CardContent>
                    </Card>
                </div>
            </div>

            {/* Staging / Instable stats */}
            {stagingStats && (
                <Card className="mt-4 border-amber-500/30 bg-amber-500/5">
                    <CardHeader className="pb-2">
                        <CardTitle className="text-sm flex items-center gap-2">
                            <Badge className="bg-amber-500/20 text-amber-400 border-amber-500/30">instable</Badge>
                            Staging Visitors
                            <span className="text-muted-foreground font-normal">— {stagingStats.uniqueUsers} unique, {stagingStats.totalVisits} total visits</span>
                        </CardTitle>
                    </CardHeader>
                    <CardContent>
                        <div className="space-y-1.5 max-h-64 overflow-y-auto">
                            {stagingStats.users.length === 0 && <p className="text-xs text-muted-foreground">No visitors yet.</p>}
                            {stagingStats.users.map((u) => (
                                <div key={u.uid} className="flex justify-between items-center p-2 bg-amber-500/10 rounded">
                                    <div className="flex flex-col">
                                        <span className="text-xs font-mono font-bold">{u.email}</span>
                                        <span className="text-[10px] opacity-70">{u.count} visit{u.count > 1 ? 's' : ''}</span>
                                    </div>
                                    <span className="text-[10px] text-muted-foreground">{new Date(u.lastSeen).toLocaleString()}</span>
                                </div>
                            ))}
                        </div>
                    </CardContent>
                </Card>
            )}
        </div>
    );
}
