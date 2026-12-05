export function getBackendUrl(): string {
    return process.env.INTERNAL_API_URL || '';
}
