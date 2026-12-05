"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowLeft, Loader2 } from "lucide-react";
import ArcodLogo from "@/components/arcod-logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/components/auth-provider";
import { requestPasswordReset, resetPassword } from "@/lib/password-recovery";

export default function PasswordRecovery({ mode }: { mode: "request" | "reset" }) {
    const { logout } = useAuth();
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const [token, setToken] = useState<string | null>(null);
    const [ready, setReady] = useState(mode === "request");
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState(false);
    const [error, setError] = useState("");
    const [cooldown, setCooldown] = useState(0);
    const initialized = useRef(false);
    const submitting = useRef(false);

    useEffect(() => {
        if (mode !== "reset") return;
        const readLink = () => {
            // Strict Mode can rerun the effect after we have already removed the fragment.
            if (initialized.current && !window.location.hash) return;
            initialized.current = true;
            const value = new URLSearchParams(window.location.hash.slice(1)).get("token");
            // Keep the secret only in this component's memory, not history/storage/query strings.
            window.history.replaceState(window.history.state, "", window.location.pathname);
            setToken(value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null);
            setPassword("");
            setConfirmation("");
            setError("");
            setDone(false);
            setReady(true);
        };
        readLink();
        // Reopening an email link in the same tab can be a same-document navigation.
        window.addEventListener("hashchange", readLink);
        return () => window.removeEventListener("hashchange", readLink);
    }, [mode]);

    useEffect(() => {
        if (!cooldown) return;
        const timer = setTimeout(() => setCooldown(value => value - 1), 1000);
        return () => clearTimeout(timer);
    }, [cooldown]);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (submitting.current || (mode === "request" && cooldown > 0)) return;
        setError("");
        if (mode === "reset") {
            if (!token) return;
            if (password !== confirmation) { setError("Passwords do not match."); return; }
            if (password.length < 8 || new TextEncoder().encode(password).length > 72) {
                setError("Use at least 8 characters and no more than 72 UTF-8 bytes.");
                return;
            }
        }
        submitting.current = true;
        setBusy(true);
        try {
            if (mode === "request") {
                await requestPasswordReset(email.trim());
                setCooldown(60);
            } else {
                await resetPassword(token!, password);
                setToken(null);
                setPassword("");
                setConfirmation("");
                await logout();
            }
            setDone(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
        } finally {
            submitting.current = false;
            setBusy(false);
        }
    }

    return (
        <div className="flex min-h-[60vh] flex-col items-center justify-center gap-8 px-4 py-8">
            <ArcodLogo size={140} />
            <section className="w-full max-w-md space-y-6 rounded-2xl border border-border/50 bg-card/80 p-8 shadow-2xl backdrop-blur-xl" aria-busy={busy}>
                <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
                    <ArrowLeft className="h-4 w-4" /> Back to sign in
                </Link>
                {!ready ? <p role="status">Opening your reset link…</p> : done ? (
                    <div className="space-y-4" role="status">
                        <h1 className="text-xl font-semibold">{mode === "request" ? "Check your inbox" : "Password updated"}</h1>
                        <p className="text-sm text-muted-foreground">
                            {mode === "request"
                                ? "If an account uses this email, you will receive a password reset link. Check your spam folder too."
                                : "Your password has been changed and your previous sessions have been signed out. Your library is still here."}
                        </p>
                        {mode === "request" ? <>
                            <p className="text-sm text-muted-foreground">The link is valid for 30 minutes.</p>
                            <Button variant="outline" className="w-full" disabled={cooldown > 0} onClick={() => { setDone(false); setError(""); }}>
                                {cooldown > 0 ? `Try again in ${cooldown}s` : "Try another email or resend"}
                            </Button>
                        </> : <Button asChild className="w-full"><Link href="/">Sign in</Link></Button>}
                    </div>
                ) : mode === "reset" && !token ? (
                    <div className="space-y-4">
                        <h1 className="text-xl font-semibold">Reset link missing</h1>
                        <p className="text-sm text-muted-foreground">Open the full link from your email, or request a new one.</p>
                        <Button asChild className="w-full"><Link href="/auth/forgot-password">Request a new link</Link></Button>
                    </div>
                ) : (
                    <form onSubmit={submit} className="space-y-4">
                        <h1 className="text-xl font-semibold">{mode === "request" ? "Forgot your password?" : "Choose a new password"}</h1>
                        <p className="text-sm text-muted-foreground">
                            {mode === "request" ? "Enter your account email. We’ll send you a link to reset your password." : "Use a password you don’t use elsewhere."}
                        </p>
                        {mode === "request" ? (
                            <div className="space-y-2">
                                <Label htmlFor="recovery-email">Email</Label>
                                <Input id="recovery-email" type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required maxLength={254} disabled={busy} autoFocus />
                            </div>
                        ) : <>
                            <div className="space-y-2">
                                <Label htmlFor="recovery-password">New password</Label>
                                <Input id="recovery-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} minLength={8} maxLength={72} required disabled={busy} autoFocus aria-describedby="password-hint" />
                                <p id="password-hint" className="text-xs text-muted-foreground">At least 8 characters. Accents and emoji may count toward the 72-byte limit more than once.</p>
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="recovery-confirm">Confirm password</Label>
                                <Input id="recovery-confirm" type="password" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} required disabled={busy} />
                            </div>
                        </>}
                        {error && <p role="alert" className="rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
                        <Button type="submit" size="lg" className="w-full gap-2" disabled={busy || (mode === "request" && cooldown > 0)}>
                            {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                            {mode === "request" ? "Send reset link" : "Update password"}
                        </Button>
                        {mode === "reset" && <Link href="/auth/forgot-password" className="block text-center text-sm text-muted-foreground hover:underline">Need a new link?</Link>}
                    </form>
                )}
            </section>
        </div>
    );
}
