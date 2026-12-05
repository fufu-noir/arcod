async function recoveryRequest(path: string, body: Record<string, string>): Promise<void> {
    let response: Response;
    try {
        response = await fetch(`/api/auth/${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
            signal: AbortSignal.timeout(15_000),
        });
    } catch {
        throw new Error('Unable to reach Arcod. Please try again.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Password recovery is unavailable. Please try again later.');
}

export const requestPasswordReset = (email: string) => recoveryRequest('forgot-password', { email });
export const resetPassword = (token: string, password: string) => recoveryRequest('reset-password', { token, password });
