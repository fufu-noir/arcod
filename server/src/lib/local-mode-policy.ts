import db from '../db/client.js';

export const DEFAULT_LOCAL_MESSAGE = 'Cloud downloads are temporarily unavailable. Please use Local mode and sign in to download.';
export function getLocalPolicy(): { enabled: boolean; message: string } {
    const row = db.prepare("SELECT value FROM routing_config WHERE key = 'localPolicy'").get() as { value: string } | undefined;
    if (row) {
        try {
            const value = JSON.parse(row.value);
            return { enabled: value.enabled === true, message: typeof value.message === 'string' ? value.message.slice(0, 300) : DEFAULT_LOCAL_MESSAGE };
        } catch { /* default when no valid policy has been saved */ }
    }
    return { enabled: false, message: DEFAULT_LOCAL_MESSAGE };
}
export function setLocalPolicy(policy: { enabled: boolean; message: string }) {
    db.prepare("INSERT INTO routing_config (key, value) VALUES ('localPolicy', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(policy));
    return getLocalPolicy();
}
