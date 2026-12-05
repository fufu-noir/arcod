'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, ChevronRight, Eye, EyeOff, Loader2 } from 'lucide-react';
import { useAuth } from '@/components/auth-provider';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';

interface PoolCounts {
    total: number;
    usable: number;
    unavailable: number;
}

type Result = { kind: 'success' | 'error'; message: string } | null;

const MIN_TOKEN_LENGTH = 20;
/** Past this many tokens the gauge is drawn in proportion instead of one tick per token. */
const MAX_TICKS = 40;
/** Where the token lives in Qobuz's web player, in the order you click through. */
const TOKEN_PATH = ['Application', 'Local Storage', 'https://play.qobuz.com', 'localuser'];

/** One tick per token: lit when it works, dim when it does not. */
function PoolGauge({ pool }: { pool: PoolCounts }) {
    const ticks = Math.min(pool.total, MAX_TICKS);
    if (ticks === 0) return null;
    let working = Math.round((pool.usable / pool.total) * ticks);
    if (pool.usable > 0) working = Math.max(1, working);
    if (pool.unavailable > 0) working = Math.min(working, ticks - 1);
    return (
        <div aria-hidden='true' className='mt-6 flex h-4 gap-[3px]'>
            {Array.from({ length: ticks }, (_, i) => (
                <span key={i} className={`min-w-0 max-w-3 flex-1 rounded-[2px] ${i < working ? 'bg-primary' : 'bg-muted-foreground/25'}`} />
            ))}
        </div>
    );
}

/** dt comes first in the markup for screen readers; flex-col-reverse puts the number above its label. */
function Stat({ label, value, loading, hero }: { label: string; value?: number; loading: boolean; hero?: boolean }) {
    return (
        <div className='flex flex-col-reverse'>
            <dt className='mt-2 text-sm text-muted-foreground'>{label}</dt>
            <dd className={`font-semibold leading-none tabular-nums ${hero ? 'text-6xl' : 'text-2xl'}`}>
                {loading ? <Skeleton className={hero ? 'h-[3.75rem] w-24' : 'h-6 w-10'} /> : (value ?? '–')}
            </dd>
        </div>
    );
}

export default function GiveTokenPage() {
    const { user, loading: authLoading, isGuest } = useAuth();
    const reduceMotion = useReducedMotion();
    const isMember = !!user && !isGuest;

    const [pool, setPool] = useState<PoolCounts | null>(null);
    const [poolLoading, setPoolLoading] = useState(true);
    const [poolError, setPoolError] = useState(false);

    const [token, setToken] = useState('');
    const [showToken, setShowToken] = useState(false);
    const [consent, setConsent] = useState(false);
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<Result>(null);

    const loadPool = useCallback(async () => {
        if (!user || isGuest) return;
        try {
            const authToken = await user.getIdToken();
            const response = await fetch('/api/token-pool', { headers: { Authorization: `Bearer ${authToken}` }, cache: 'no-store' });
            if (!response.ok) throw new Error(String(response.status));
            setPool(await response.json());
            setPoolError(false);
        } catch {
            setPoolError(true);
        } finally {
            setPoolLoading(false);
        }
    }, [user, isGuest]);

    useEffect(() => {
        if (authLoading) return;
        if (!isMember) { setPoolLoading(false); return; }
        void loadPool();
    }, [authLoading, isMember, loadPool]);

    const trimmed = token.trim();
    const canSubmit = isMember && !busy && consent && trimmed.length >= MIN_TOKEN_LENGTH;

    async function submit(event: React.FormEvent) {
        event.preventDefault();
        if (!canSubmit || !user) return;
        setBusy(true);
        setResult(null);
        try {
            const authToken = await user.getIdToken();
            const response = await fetch('/api/token-pool', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
                body: JSON.stringify({ token: trimmed, consent: true }),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setResult({ kind: 'error', message: data?.error || 'Something went wrong. Nothing was added.' });
                return;
            }
            // The token is a credential: drop it from memory as soon as it has been accepted.
            setToken('');
            setShowToken(false);
            setConsent(false);
            if (data?.pool) { setPool(data.pool); setPoolError(false); } else { void loadPool(); }
            setResult({ kind: 'success', message: 'Checked and added to the pool. Thank you for giving it.' });
        } catch {
            setResult({ kind: 'error', message: 'Could not reach the server. Nothing was added. Please try again.' });
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className='mx-auto w-full max-w-xl'>
            <Link href='/'>
                <Button variant='ghost' className='mb-4'>
                    <ArrowLeft className='mr-2 h-4 w-4' />
                    Back to Home
                </Button>
            </Link>

            <motion.div
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25, ease: 'easeOut' }}
                className='rounded-2xl border border-border/50 bg-card/80 p-6 shadow-2xl backdrop-blur-xl sm:p-8'
            >
                <header>
                    <h1 className='text-2xl font-semibold leading-tight tracking-tight sm:text-3xl'>Give a Qobuz token</h1>
                    <p className='mt-3 text-sm text-muted-foreground'>
                        Add your Qobuz token to the shared pool. It is checked with Qobuz before anything is saved.
                    </p>
                </header>

                <section aria-labelledby='pool-heading' className='mt-8 border-t border-border/50 pt-6'>
                    <h2 id='pool-heading' className='text-[10px] font-bold uppercase tracking-[0.14em] text-primary'>The pool right now</h2>
                    {isMember ? (
                        <>
                            <dl className='mt-4 flex flex-wrap items-end gap-x-10 gap-y-4'>
                                <Stat label='Working' value={pool?.usable} loading={poolLoading} hero />
                                <Stat label='In the pool' value={pool?.total} loading={poolLoading} />
                                <Stat label='Unavailable' value={pool?.unavailable} loading={poolLoading} />
                            </dl>
                            {pool && <PoolGauge pool={pool} />}
                            {poolError && (
                                <p className='mt-3 text-xs text-muted-foreground'>
                                    Could not load the pool numbers.{' '}
                                    <button type='button' onClick={() => { setPoolLoading(true); void loadPool(); }} className='underline underline-offset-2 hover:text-foreground'>
                                        Try again
                                    </button>
                                </p>
                            )}
                        </>
                    ) : (
                        <p className='mt-3 text-sm text-muted-foreground'>Sign in to see the pool.</p>
                    )}
                </section>

                {authLoading ? (
                    <div className='mt-8 flex justify-center border-t border-border/50 pt-8' role='status' aria-label='Loading'>
                        <Loader2 className='h-6 w-6 animate-spin motion-reduce:animate-none' />
                    </div>
                ) : !isMember ? (
                    <section className='mt-8 border-t border-border/50 pt-6'>
                        <p className='text-sm text-foreground'>You need an account to give a token.</p>
                        <p className='mt-1 text-sm text-muted-foreground'>
                            {isGuest ? 'Guests cannot give tokens. Sign in with a member account to continue.' : 'Sign in with a verified member account to continue.'}
                        </p>
                        <Link href='/'>
                            <Button className='mt-4'>Go to sign in</Button>
                        </Link>
                    </section>
                ) : (
                    <form onSubmit={submit} className='mt-8 space-y-6 border-t border-border/50 pt-6' noValidate>
                        <div>
                            <p className='text-sm text-muted-foreground'>
                                Sign in to play.qobuz.com, open your browser developer tools (F12) and go to:
                            </p>
                            <ol aria-label='Where to find the token' className='mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-2 font-mono text-xs'>
                                {TOKEN_PATH.map((step, i) => (
                                    <li key={step} className='flex items-center gap-1.5'>
                                        <code className='rounded-[4px] bg-muted px-1.5 py-0.5 text-foreground'>{step}</code>
                                        {i < TOKEN_PATH.length - 1 && <ChevronRight className='h-3 w-3 text-muted-foreground' aria-hidden='true' />}
                                    </li>
                                ))}
                            </ol>
                            <p className='mt-3 text-sm text-muted-foreground'>
                                In its value, copy the <code className='rounded-[4px] bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground'>token</code> field.
                            </p>
                        </div>

                        <div className='space-y-2'>
                            <Label htmlFor='qobuz-token'>Qobuz token</Label>
                            <div className='relative'>
                                <Input
                                    id='qobuz-token'
                                    name='qobuz-token'
                                    type={showToken ? 'text' : 'password'}
                                    value={token}
                                    onChange={(e) => setToken(e.target.value)}
                                    placeholder='Paste your Qobuz token'
                                    autoComplete='off'
                                    autoCapitalize='none'
                                    autoCorrect='off'
                                    spellCheck={false}
                                    maxLength={512}
                                    disabled={busy}
                                    aria-describedby='token-hint'
                                    className='h-11 pr-11 font-mono'
                                />
                                <button
                                    type='button'
                                    onClick={() => setShowToken((v) => !v)}
                                    aria-label={showToken ? 'Hide token' : 'Show token'}
                                    aria-pressed={showToken}
                                    className='absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
                                >
                                    {showToken ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
                                </button>
                            </div>
                            <p id='token-hint' className='text-xs text-muted-foreground'>
                                Treat it like a password. Signing out of Qobuz on your account makes it stop working.
                            </p>
                        </div>

                        <div className='flex items-start gap-3'>
                            <Checkbox
                                id='token-consent'
                                checked={consent}
                                onCheckedChange={(checked) => setConsent(checked === true)}
                                disabled={busy}
                                className='mt-0.5'
                            />
                            <Label htmlFor='token-consent' className='cursor-pointer text-sm font-normal leading-snug text-muted-foreground'>
                                I understand this token gives access to my Qobuz account, and I am allowing it to be used by the pool.
                            </Label>
                        </div>

                        <div aria-live='polite' className='empty:hidden'>
                            {result && (
                                <p
                                    role={result.kind === 'error' ? 'alert' : 'status'}
                                    className={`border-l-2 py-0.5 pl-3 text-sm ${result.kind === 'error' ? 'border-destructive text-destructive' : 'border-primary text-foreground'}`}
                                >
                                    <span>{result.message}</span>
                                </p>
                            )}
                        </div>

                        <Button type='submit' size='lg' className='w-full gap-2 sm:w-auto' disabled={!canSubmit}>
                            {busy ? (
                                <>
                                    <Loader2 className='h-4 w-4 animate-spin motion-reduce:animate-none' />
                                    Checking with Qobuz…
                                </>
                            ) : (
                                'Check and add to the pool'
                            )}
                        </Button>
                    </form>
                )}
            </motion.div>
        </div>
    );
}
