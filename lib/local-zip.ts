import { Zip, ZipPassThrough } from 'fflate';

export async function addFileToZip(output: LocalZipOutput, fileName: string, data: Blob, signal?: AbortSignal) {
    const entry = new ZipPassThrough(fileName);
    output.zip.add(entry);
    const chunkSize = 4 * 1024 * 1024;
    for (let offset = 0; offset < data.size; offset += chunkSize) {
        signal?.throwIfAborted();
        const chunk = new Uint8Array(await data.slice(offset, offset + chunkSize).arrayBuffer());
        entry.push(chunk, offset + chunkSize >= data.size);
        await output.flush();
    }
    if (data.size === 0) entry.push(new Uint8Array(), true);
    await output.flush();
}

export interface LocalZipOutput {
    zip: Zip;
    flush: () => Promise<void>;
    finalize: () => Promise<Blob>;
    cleanup: () => Promise<void>;
}

export async function createLocalZipOutput(): Promise<LocalZipOutput> {
    try {
        const root = await navigator.storage.getDirectory();
        // Do not delete an export while the browser may still be saving it.
        const entries = (root as FileSystemDirectoryHandle & { values(): AsyncIterableIterator<FileSystemHandle> }).values();
        for await (const entry of entries) {
            if (entry.kind !== 'file' || !/^arcod-local-.*\.zip$/.test(entry.name)) continue;
            try {
                const file = await (entry as FileSystemFileHandle).getFile();
                if (Date.now() - file.lastModified > 24 * 60 * 60 * 1000) await root.removeEntry(entry.name);
            } catch { /* another tab may own the file */ }
        }
        const tempName = `arcod-local-${crypto.randomUUID()}.zip`;
        const handle = await root.getFileHandle(tempName, { create: true });
        const writable = await handle.createWritable();
        let writeChain = Promise.resolve();
        let zipError: Error | null = null;
        let closed = false;

        const zip = new Zip((error, chunk) => {
            if (error) {
                zipError = error;
                return;
            }
            const writeBuffer = new Uint8Array(chunk.byteLength);
            writeBuffer.set(chunk);
            writeChain = writeChain.then(() => writable.write(writeBuffer.buffer));
        });

        const flush = async () => {
            await writeChain;
            if (zipError) throw zipError;
        };

        return {
            zip,
            flush,
            finalize: async () => {
                zip.end();
                await flush();
                await writable.close();
                closed = true;
                return handle.getFile();
            },
            cleanup: async () => {
                if (!closed) {
                    try { await writable.abort(); } catch { /* already closed */ }
                }
                try { await root.removeEntry(tempName); } catch { /* already removed */ }
            },
        };
    } catch {
        const chunks: Blob[] = [];
        let zipError: Error | null = null;
        const zip = new Zip((error, chunk) => {
            if (error) {
                zipError = error;
                return;
            }
            chunks.push(new Blob([chunk as BlobPart]));
        });
        const flush = async () => {
            if (zipError) throw zipError;
        };

        return {
            zip,
            flush,
            finalize: async () => {
                zip.end();
                await flush();
                return new Blob(chunks as BlobPart[], { type: 'application/zip' });
            },
            cleanup: async () => {},
        };
    }
}

