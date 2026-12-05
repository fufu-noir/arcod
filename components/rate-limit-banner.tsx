'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { AlertCircle } from 'lucide-react';
import axios from 'axios';
import { useAuth } from '@/components/auth-provider';

export default function RateLimitBanner() {
    const { user } = useAuth();
    const [status, setStatus] = useState<{ limited: boolean; limitType?: string; current?: number; max?: number; windowHours?: number } | null>(null);
    const pathname = usePathname();

    useEffect(() => {
        let mounted = true;

        const check = async () => {
            try {
                const headers: Record<string, string> = {};
                if (user) {
                    const token = await user.getIdToken();
                    headers.Authorization = token;
                }
                const res = await axios.get('/api/site-status', { headers });
                if (mounted) setStatus(res.data.rateLimit);
            } catch {
                if (mounted) setStatus(null);
            }
        };

        check();
        const interval = setInterval(check, 30000);
        return () => { mounted = false; clearInterval(interval); };
    }, [user]);

    if (!status?.limited || pathname?.startsWith('/admin')) return null;

    return (
        <div className="fixed top-0 left-0 right-0 z-[90] flex justify-center pointer-events-none">
            <div className="mt-2 mx-4 px-4 py-2 bg-red-500/90 backdrop-blur-sm rounded-lg shadow-lg pointer-events-auto flex items-center gap-2 max-w-md">
                <AlertCircle className="h-4 w-4 text-white flex-shrink-0" />
                <span className="text-white text-xs font-medium">
                    Too many downloads — Rate limit {status.current}/{status.max} {status.limitType} in {status.windowHours}h
                </span>
            </div>
        </div>
    );
}
