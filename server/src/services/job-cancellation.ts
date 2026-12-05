import { AsyncLocalStorage } from 'node:async_hooks';
import axios from 'axios';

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
// Dedicated client: cancellation only applies to audio/asset requests in this job.
export const jobAxios = axios.create();
jobAxios.interceptors.request.use(config => {
    const signal = jobSignal();
    signal?.throwIfAborted();
    if (signal) config.signal = signal;
    return config;
});
