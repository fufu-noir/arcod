'use client';
import React, { createContext, ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { LocalPolicy, DEFAULT_LOCAL_POLICY, refreshLocalPolicy } from './local-mode-policy';
import { useAuth } from '@/components/auth-provider';
import { useSettings } from './settings-provider';

export type DownloadMode = 'cloud' | 'local';

interface DownloadModeContextType {
    mode: DownloadMode;
    localPolicy: LocalPolicy;
}

const DownloadModeContext = createContext<DownloadModeContextType | undefined>(undefined);

export const DownloadModeProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { settings } = useSettings();
    const { user, isGuest } = useAuth();
    const [localPolicy, setLocalPolicy] = useState(DEFAULT_LOCAL_POLICY);
    const pathname = usePathname();
    const noticeRef = useRef<HTMLDivElement>(null);
    const showNotice = localPolicy.enabled && !pathname?.startsWith('/admin');
    useLayoutEffect(() => {
        const root = document.documentElement;
        const notice = noticeRef.current;
        const measure = () => root.style.setProperty('--arcod-cloud-notice-offset', notice ? `${notice.getBoundingClientRect().bottom}px` : '0px');
        measure();
        const observer = new ResizeObserver(measure);
        if (notice) observer.observe(notice);
        return () => { observer.disconnect(); root.style.removeProperty('--arcod-cloud-notice-offset'); };
    }, [showNotice, localPolicy.message]);
    useEffect(() => {
        const update = (event: Event) => setLocalPolicy((event as CustomEvent<LocalPolicy>).detail);
        const refresh = () => { void refreshLocalPolicy().catch(() => {}); };
        window.addEventListener('arcod-local-mode-policy', update);
        window.addEventListener('focus', refresh);
        refresh();
        const timer = setInterval(refresh, 15000);
        return () => { clearInterval(timer); window.removeEventListener('arcod-local-mode-policy', update); window.removeEventListener('focus', refresh); };
    }, []);
    const mode: DownloadMode = localPolicy.enabled ? 'local' : process.env.NEXT_PUBLIC_CLOUD_DOWNLOADS_DISABLED === 'true' ? 'local' : settings.downloadMode === 'local' && user && !isGuest ? 'local' : 'cloud';

    return (
        <DownloadModeContext.Provider value={{ mode, localPolicy }}>
            {showNotice && <div ref={noticeRef} data-cloud-notice role="status" className="fixed top-3 left-1/2 z-[60] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 rounded-xl border border-primary/25 bg-background/95 px-4 py-3 text-center text-sm shadow-lg backdrop-blur-md"><span className="font-semibold text-primary">Local mode</span><span className="ml-2 text-foreground">{localPolicy.message}</span></div>}
            {children}
        </DownloadModeContext.Provider>
    );
};

export const useDownloadMode = () => {
    const context = useContext(DownloadModeContext);
    if (!context) {
        throw new Error('useDownloadMode must be used within a DownloadModeProvider');
    }
    return context;
};
