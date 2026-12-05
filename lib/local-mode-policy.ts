'use client';

export type LocalPolicy = { enabled: boolean; message: string };
export const DEFAULT_LOCAL_POLICY: LocalPolicy = { enabled: false, message: '' };
let current = DEFAULT_LOCAL_POLICY;
let pending: Promise<LocalPolicy> | null = null;
export function refreshLocalPolicy(): Promise<LocalPolicy> {
    if (pending) return pending;
    pending = (async () => {
        const response = await fetch('/api/site-status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('Could not check download availability. Please try again.');
        const data = await response.json();
        if (!data.localPolicy || typeof data.localPolicy.enabled !== 'boolean') throw new Error('Could not check download availability. Please try again.');
        current = { enabled: data.localPolicy.enabled, message: String(data.localPolicy.message || '') };
        window.dispatchEvent(new CustomEvent('arcod-local-mode-policy', { detail: current }));
        return current;
    })().finally(() => { pending = null; });
    return pending;
}

export async function resolveDownloadMode(mode: 'local' | 'cloud'): Promise<'local' | 'cloud'> {
    const policy = await refreshLocalPolicy();
    return policy.enabled ? 'local' : mode;
}
