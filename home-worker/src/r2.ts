import {
    S3Client,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { jobSignal } from './job-cancellation.js';
import { config } from './config.js';
import fs from 'fs';
import path from 'path';

const r2Client = new S3Client({
    region: 'auto',
    endpoint: config.r2.endpoint,
    credentials: {
        accessKeyId: config.r2.accessKeyId,
        secretAccessKey: config.r2.secretAccessKey,
    },
});

const BUCKET = config.r2.bucket;

export function getUploadQueueLength(): number {
    return 0;
}

export function buildPublicUrl(key: string): string {
    const baseUrl = config.r2.publicUrl.replace(/\/+$/, '');
    const encodedKey = key.split('/').map(segment => encodeURIComponent(segment)).join('/');
    return `${baseUrl}/${encodedKey}`;
}

export type UploadProgressCallback = (uploadedBytes: number, totalBytes: number) => void;

function buildContentDisposition(fileName: string): string {
    const ascii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    try {
        const encoded = encodeURIComponent(fileName);
        return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
    } catch {
        return `attachment; filename="${ascii}"`;
    }
}

export async function uploadToR2(
    filePath: string,
    key: string,
    contentType: string,
    onProgress?: UploadProgressCallback,
): Promise<string> {
    jobSignal()?.throwIfAborted();
    const fileSize = fs.statSync(filePath).size;
    const fileName = path.basename(filePath);
    const MULTIPART_THRESHOLD = 64 * 1024 * 1024; // 64 MB

    if (fileSize < MULTIPART_THRESHOLD) {
        const body = fs.readFileSync(filePath);
        await r2Client.send(new PutObjectCommand({
            Bucket: BUCKET,
            Key: key,
            Body: body,
            ContentType: contentType,
            ContentDisposition: buildContentDisposition(fileName),
        }), { abortSignal: jobSignal() });
        onProgress?.(fileSize, fileSize);
    } else {
        const upload = new Upload({
            client: r2Client,
            params: {
                Bucket: BUCKET,
                Key: key,
                Body: fs.createReadStream(filePath),
                ContentType: contentType,
                ContentDisposition: buildContentDisposition(fileName),
            },
            partSize: 16 * 1024 * 1024,
            queueSize: 4,
        });

        if (onProgress) {
            upload.on('httpUploadProgress', (progress) => {
                if (progress.loaded != null) {
                    onProgress(progress.loaded, progress.total || fileSize);
                }
            });
        }

        await upload.done();
        onProgress?.(fileSize, fileSize);
    }

    return buildPublicUrl(key);
}
