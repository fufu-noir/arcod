import fs from 'fs';
import path from 'path';
import { config, SERVICE_LABEL } from './config.js';
import { claimJobs, sendHeartbeat, releaseJobs } from './api-client.js';
import { processJob } from './processor.js';
import { hasSufficientSpace } from './processor.js';
import { startCredentialSync } from './upstream-api.js';

const WORK_DIR = process.env.WORK_DIR || '/dev/shm/pipeline-tmp';

const activeJobIds = new Set<string>();
let shuttingDown = false;

async function pollLoop(): Promise<void> {
    while (!shuttingDown) {
        try {
            const available = config.claimCount - activeJobIds.size;
            if (available > 0) {
                if (!hasSufficientSpace()) {
                    if (activeJobIds.size === 0) console.warn(`[${SERVICE_LABEL}] Low disk space — skipping claims`);
                } else {
                    const jobs = await claimJobs(available);
                    if (jobs.length > 0) {
                        for (const job of jobs) {
                            activeJobIds.add(job.id);
                            processJob(job)
                                .catch(err => console.error(`[${SERVICE_LABEL}] Task error:`, err.message))
                                .finally(() => activeJobIds.delete(job.id));
                        }
                    }
                }
            }
        } catch (err: any) {
            console.error(`[${SERVICE_LABEL}] Poll:`, err.message);
        }

        await sleep(config.pollIntervalMs);
    }
}

async function heartbeatLoop(): Promise<void> {
    while (!shuttingDown) {
        await sleep(1000);
        if (activeJobIds.size > 0) {
            try {
                await sendHeartbeat([...activeJobIds]);
            } catch {
                // transient; suppress
            }
        }
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise(r => setTimeout(r, ms));
}

async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${SERVICE_LABEL}] Shutting down...`);

    if (activeJobIds.size > 0) {
        try {
            await releaseJobs([...activeJobIds]);
        } catch {}
    }

    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main(): Promise<void> {
    process.title = SERVICE_LABEL;
    console.log(`[${SERVICE_LABEL}] Starting (id=${config.workerId}, concurrency=${config.claimCount})`);

    if (!config.server.apiKey) throw new Error('API key is required');
    if (!config.server.url) throw new Error('Server URL is required');
    if (!config.upstream.appId) throw new Error('Upstream app ID is required');
    if (!config.upstream.secret) throw new Error('Upstream secret is required');

    startCredentialSync();

    // Clean leftover files from previous runs
    if (fs.existsSync(WORK_DIR)) {
        const dirs = fs.readdirSync(WORK_DIR);
        if (dirs.length > 0) {
            for (const d of dirs) fs.rmSync(path.join(WORK_DIR, d), { recursive: true, force: true });
        }
    }

    pollLoop();
    heartbeatLoop();

    // Sweep orphaned dirs every 5 minutes
    setInterval(() => {
        try {
            if (!fs.existsSync(WORK_DIR)) return;
            for (const d of fs.readdirSync(WORK_DIR)) {
                if (!activeJobIds.has(d)) {
                    fs.rmSync(path.join(WORK_DIR, d), { recursive: true, force: true });
                }
            }
        } catch {}
    }, 5 * 60 * 1000);

    console.log(`[${SERVICE_LABEL}] Ready`);
}

main().catch(err => {
    console.error(`[${SERVICE_LABEL}] Fatal:`, err);
    process.exit(1);
});
