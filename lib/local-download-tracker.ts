/** UUID v4 using Web Crypto, also available on HTTP LAN development origins. */
export function createLocalDownloadId(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface LocalDownloadTrackerOptions {
    metadata: Record<string, unknown>;
    getToken: () => Promise<string | undefined>;
    transport?: typeof fetch;
    attemptId?: string;
    now?: () => number;
    setTimeout?: typeof setTimeout;
    clearTimeout?: typeof clearTimeout;
    onAbort?: (error: Error) => void;
}

/** Tracks one execution attempt; no queue events or file URLs are sent to the server. */
export function createLocalDownloadTracker(options: LocalDownloadTrackerOptions) {
    const transport = options.transport || fetch;
    const now = options.now || Date.now;
    const schedule = options.setTimeout || setTimeout;
    const unschedule = options.clearTimeout || clearTimeout;
    const attemptId = options.attemptId || createLocalDownloadId();
    const processing = new AbortController();
    const fields = new Set([
        'albumId', 'trackId', 'albumTitle', 'artistName', 'artistId', 'coverUrl',
        'releaseDate', 'tracksCount', 'quality', 'format', 'bitrate', 'embedLyrics',
        'lyricsMode', 'attachCover', 'zipName', 'trackName', 'country',
    ]);
    const metadata = Object.fromEntries(Object.entries(options.metadata)
        .filter(([key, value]) => fields.has(key) && value !== undefined));
    let sequence = 0;
    let started = false;
    let disposed = false;
    let remoteStopped = false;
    let finishing = false;
    let chain: Promise<unknown> = Promise.resolve();
    let terminal: Promise<void> | null = null;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | null = null;
    let pendingProgress: number | null = null;
    let progressQueued = false;
    let highestProgress = 0;
    let lastProgressAt = now();

    function abortProcessing(message: string) {
        if (processing.signal.aborted) return;
        const error = new Error(message);
        error.name = 'AbortError';
        processing.abort(error);
        try { options.onAbort?.(error); } catch { /* cancellation must still complete */ }
    }

    function stopTimers() {
        if (progressTimer !== undefined) unschedule(progressTimer);
        if (heartbeatTimer !== undefined) unschedule(heartbeatTimer);
        progressTimer = undefined;
        heartbeatTimer = undefined;
        pendingProgress = null;
    }

    function stopRemote(message: string): never {
        remoteStopped = true;
        stopTimers();
        abortProcessing(message);
        throw processing.signal.reason;
    }

    function enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = chain.then(operation);
        chain = result.catch(() => {});
        return result;
    }

    async function send(payload: Record<string, unknown>): Promise<boolean> {
        if (disposed || remoteStopped) return false;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (disposed || remoteStopped) return false;
            const controller = new AbortController();
            inFlight = controller;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                const request = async () => {
                    const token = await options.getToken();
                    if (controller.signal.aborted || disposed) throw new Error('Tracking request cancelled');
                    if (!token) return stopRemote('Authentication required for Local downloads');
                    const response = await transport('/api/v2/downloads/local', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: token.startsWith('Bearer ') ? token : `Bearer ${token}` },
                        body: JSON.stringify(payload),
                        signal: controller.signal,
                    });
                    if ([400, 401, 403, 404, 409].includes(response.status)) {
                        return stopRemote('Local download tracking was denied or is no longer active');
                    }
                    if (response.status === 429) {
                        const limit = await response.json().catch(() => null);
                        if (payload.action === 'start' || limit?.code === 'USER_RATE_LIMITED') {
                            return stopRemote('Local download admission was rate limited');
                        }
                        // Event throttling is not a new download admission; do not retry immediately.
                        return false;
                    }
                    if (!response.ok) throw new Error('Tracking service unavailable');
                    const state = await response.json();
                    if (state?.id !== attemptId || typeof state.status !== 'string') throw new Error('Invalid tracking response');
                    const expected = payload.action === 'complete' ? 'completed'
                        : payload.action === 'fail' ? 'failed'
                            : payload.action === 'cancel' ? 'cancelled' : null;
                    if (['completed', 'failed', 'cancelled'].includes(state.status) && state.status !== expected) {
                        return stopRemote('Local download was stopped by the server');
                    }
                    if (expected && state.status !== expected) throw new Error('Terminal update was not accepted');
                    return true;
                };
                const deadline = new Promise<never>((_, reject) => {
                    timeout = schedule(() => {
                        controller.abort();
                        reject(new Error('Tracking request timed out'));
                    }, 3000);
                });
                return await Promise.race([request(), deadline]);
            } catch (error) {
                if (remoteStopped) throw error;
                // Network failure is best effort; the identical attempt/sequence is retried.
            } finally {
                if (timeout !== undefined) unschedule(timeout);
                controller.abort();
                if (inFlight === controller) inFlight = null;
            }
        }
        return false;
    }

    async function ensureStarted(): Promise<boolean> {
        if (started) return true;
        if (disposed || remoteStopped) return false;
        started = await send({ ...metadata, action: 'start', attemptId, sequence: 0 });
        return started;
    }

    async function update(action: string, data: Record<string, unknown> = {}) {
        if (!await ensureStarted()) return;
        if (disposed || remoteStopped) return;
        await send({ action, attemptId, sequence: ++sequence, ...data });
    }

    function heartbeat() {
        if (disposed || finishing || remoteStopped) return;
        heartbeatTimer = schedule(() => {
            heartbeatTimer = undefined;
            void enqueue(async () => {
                if (!disposed && !finishing && !remoteStopped) await update('heartbeat');
            }).catch(() => {}).finally(heartbeat);
        }, 30000);
    }

    function flushProgress() {
        progressTimer = undefined;
        if (disposed || finishing || remoteStopped || pendingProgress === null || progressQueued) return;
        progressQueued = true;
        void enqueue(async () => {
            if (disposed || finishing || remoteStopped || pendingProgress === null) return;
            const progress = pendingProgress;
            pendingProgress = null;
            lastProgressAt = now();
            await update('progress', { progress });
        }).catch(() => {}).finally(() => {
            progressQueued = false;
            if (!disposed && !finishing && !remoteStopped && pendingProgress !== null && progressTimer === undefined) {
                progressTimer = schedule(flushProgress, Math.max(0, 3000 - (now() - lastProgressAt)));
            }
        });
    }

    function finish(action: 'complete' | 'fail' | 'cancel', data: Record<string, unknown> = {}): Promise<void> {
        if (terminal) return terminal;
        finishing = true;
        stopTimers();
        terminal = enqueue(async () => {
            if (disposed || remoteStopped) return;
            await update(action, data);
        });
        return terminal;
    }

    return {
        attemptId,
        signal: processing.signal,
        async start() {
            await enqueue(async () => { await ensureStarted(); });
            if (!finishing && heartbeatTimer === undefined) heartbeat();
            if (processing.signal.aborted) throw processing.signal.reason;
        },
        progress(percent: number, _description?: string) {
            if (disposed || finishing || remoteStopped || !Number.isFinite(percent)) return;
            highestProgress = Math.max(highestProgress, Math.max(0, Math.min(99, Math.floor(percent))));
            pendingProgress = highestProgress;
            if (!progressQueued && progressTimer === undefined) progressTimer = schedule(flushProgress, Math.max(0, 3000 - (now() - lastProgressAt)));
        },
        complete(file: { fileName: string; fileSize?: number }) {
            if (processing.signal.aborted) return Promise.reject(processing.signal.reason);
            return finish('complete', { fileName: file.fileName, fileSize: file.fileSize ?? 0 });
        },
        fail() { return finish('fail'); },
        cancel() {
            // Set terminal first: AbortSignal listeners can synchronously call cancel again.
            const result = finish('cancel');
            abortProcessing('Local download cancelled');
            return result;
        },
        throwIfStopped() {
            if (processing.signal.aborted) throw processing.signal.reason;
        },
        dispose() {
            disposed = true;
            stopTimers();
            inFlight?.abort();
        },
    };
}
