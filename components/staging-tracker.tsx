'use client';
import { useEffect, useRef } from 'react';
import { useAuth } from '@/components/auth-provider';

/**
 * Tracks unique visits on the staging/instable channel.
 * Fires once per session (tab) on mount when a user is authenticated.
 */
export default function StagingTracker() {
    const { user } = useAuth();
    const tracked = useRef(false);

    useEffect(() => {
        if (!user || tracked.current) return;
        if (process.env.NEXT_PUBLIC_CHANNEL !== 'instable') return;
        tracked.current = true;

        fetch('/api/staging-track', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email: user.email || 'unknown',
                uid: user.uid || 'unknown',
                ts: new Date().toISOString(),
            }),
        }).catch(() => {});
    }, [user]);

    return null;
}
