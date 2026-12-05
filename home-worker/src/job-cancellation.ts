import { AsyncLocalStorage } from 'node:async_hooks';
import axios from 'axios';
import { getTunnelAgent, userAgent } from './network.js';

const context = new AsyncLocalStorage<AbortController>();
const active = new Map<string, AbortController>();
export const jobSignal = (): AbortSignal | undefined => context.getStore()?.signal;
export function cancelActiveJob(id: string) {
    active.get(id)?.abort(new DOMException('Download cancelled', 'AbortError'));
}
export async function withJobCancellation<T>(id: string, work: () => Promise<T>): Promise<T> {
    const controller = new AbortController();
    active.set(id, controller);
    try { return await context.run(controller, work); }
    finally { if (active.get(id) === controller) active.delete(id); }
}
export function onJobAbort(stop: () => void) {
    const signal = jobSignal();
    if (signal?.aborted) { stop(); return () => {}; }
    signal?.addEventListener('abort', stop, { once: true });
    return () => signal?.removeEventListener('abort', stop);
}

// Dedicated client for media/asset fetches within a job.
// Routed through the SOCKS tunnel so the EC2 IP never hits external CDNs.
export const jobAxios = axios.create();
jobAxios.interceptors.request.use(cfg => {
    const signal = jobSignal();
    signal?.throwIfAborted();
    if (signal) cfg.signal = signal;
    const agent = getTunnelAgent();
    if (agent) { cfg.httpAgent = agent; cfg.httpsAgent = agent; }
    cfg.headers.set('User-Agent', userAgent());
    return cfg;
});
