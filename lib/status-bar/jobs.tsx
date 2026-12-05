import { StatusBarProps, QueueProps } from '@/components/status-bar/status-bar';
import { LucideIcon } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';

interface JobEntry {
    ready: () => Promise<void>;
    UUID: string;
    title: string;
    icon: LucideIcon;
    addedAt: number;
    key?: string;
    details?: Pick<QueueProps, 'coverUrl' | 'subtitle'>;
}

const preparations = new Set<() => void>();
export function registerQueuePreparation(cancel: () => void) {
    preparations.add(cancel);
    return () => { preparations.delete(cancel); };
}

export function downloadQueueDetails(item: any): Pick<QueueProps, 'coverUrl' | 'subtitle'> {
    const album = item.album || item;
    const name = (item.performer || album.artist)?.name;
    return { coverUrl: album.image?.small || album.image?.large, subtitle: typeof name === 'string' ? name : name?.display };
}

export function downloadJobKey(mode: string, item: { id: string | number; album?: unknown }, settings: import('../settings-provider').SettingsProps, country?: string) {
    const { outputQuality, outputCodec, bitrate, applyMetadata, fixMD5, embedLyrics, lyricsMode, downloadBooklet, attachCover, albumArtSize, albumArtQuality, trackName, zipName } = settings;
    return JSON.stringify([mode, item.album ? 'track' : 'album', String(item.id), country || '', { outputQuality, outputCodec, bitrate, applyMetadata, fixMD5, embedLyrics, lyricsMode, downloadBooklet, attachCover, albumArtSize, albumArtQuality, trackName, zipName }]);
}
let jobs: JobEntry[] = [];
let isProcessing = false;
let currentJobUUID: string | null = null;

export function loadStatusBarValue(setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>): Promise<StatusBarProps> {
    return new Promise((resolve) => {
        setStatusBar((prev) => (resolve(prev), prev));
    });
}

export function getCurrentJobUUID(): string | null {
    return currentJobUUID;
}

export function getQueueLength(): number {
    return jobs.length;
}

export function isQueueProcessing(): boolean {
    return isProcessing;
}

async function processQueue(setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>) {
    if (isProcessing || jobs.length === 0) return;

    isProcessing = true;

    try {
        while (jobs.length > 0) {
            const currentJob = jobs[0];
            currentJobUUID = currentJob.UUID;

            // Update UI for the starting job
            setStatusBar((prev) => ({
                ...prev,
                processing: true,
                outcome: undefined,
                operationId: Symbol(currentJob.UUID),
                onCancel: undefined,
                title: currentJob.title,
                coverUrl: currentJob.details?.coverUrl,
                subtitle: currentJob.details?.subtitle,
                description: '',
                server: undefined,
                progress: 0,
                open: prev.openPreference,
                queue: prev.queue?.filter(q => q.UUID !== currentJob.UUID) || []
            }));

            try {
                // Execute the job in isolation
                await currentJob.ready();
                window.dispatchEvent(new CustomEvent('job-completed', { detail: { uuid: currentJob.UUID } }));
            } catch (error) {
                const cancelled = error instanceof DOMException && error.name === 'AbortError';
                setStatusBar(prev => ({ ...prev, outcome: cancelled ? 'cancelled' : 'failed' }));
                if (!cancelled) console.error(`Job ${currentJob.UUID} failed:`, error);
                window.dispatchEvent(new CustomEvent(cancelled ? 'job-cancelled' : 'job-failed', { detail: { uuid: currentJob.UUID, error } }));
            }

            // Always remove the job whether it succeeded or failed
            jobs = jobs.filter(job => job.UUID !== currentJob.UUID);
            currentJobUUID = null;
        }
    } finally {
        // Guaranteed reset — protects against any unexpected crash in the loop
        // that would otherwise leave isProcessing=true and deadlock the queue forever
        isProcessing = false;
        currentJobUUID = null;
        setStatusBar((prev) => ({
            ...prev,
            processing: false,
            onCancel: undefined,
            title: '',
            description: '',
            progress: 0,
            open: false
        }));
    }
}

export async function createJob(
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    QueueTitle: string,
    QueueIcon: LucideIcon,
    ready: () => Promise<void>,
    key?: string,
    details?: Pick<QueueProps, 'coverUrl' | 'subtitle'>
) {
    if (key && jobs.some(job => job.key === key)) return false;
    const UUID = uuidv4();
    const newJob: JobEntry = {
        ready,
        UUID,
        title: QueueTitle,
        icon: QueueIcon,
        addedAt: Date.now(),
        key,
        details
    };

    // Use the synchronous module-level flag to avoid any async race condition.
    // (The old loadStatusBarValue approach was async and could cause two concurrent
    // createJob calls to both see isProcessing=false and both start processQueue.)
    if (isProcessing) {
        jobs.push(newJob);
        setStatusBar((prev) => ({
            ...prev,
            queue: [
                ...(prev.queue || []),
                {
                    ...details,
                    title: QueueTitle,
                    UUID: UUID,
                    icon: QueueIcon,
                    remove: () => {
                        if (UUID === currentJobUUID) return;
                        jobs = jobs.filter((item) => item.UUID !== UUID);
                        setStatusBar(p => ({
                            ...p,
                            queue: p.queue?.filter(q => q.UUID !== UUID)
                        }));
                    }
                }
            ]
        }));
    } else {
        // Start immediately
        jobs.push(newJob);
        void processQueue(setStatusBar);
    }
    return true;
}

// Clear all pending jobs (doesn't affect current job)
export function clearQueue(setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>) {
    for (const cancel of preparations) cancel();
    jobs = jobs.filter(job => job.UUID === currentJobUUID);
    setStatusBar((prev) => ({
        ...prev,
        queue: []
    }));
}
