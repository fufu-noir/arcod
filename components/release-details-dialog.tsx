'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CheckCircle2, DownloadIcon, Loader2Icon, X } from 'lucide-react';
import { formatDuration, formatTitle, type QobuzTrack } from '@/lib/qobuz-dl';
import { cn } from '@/lib/utils';

export function ReleaseDetailsDialog({ open, onClose, onRestoreFocus, title, artistName, cover, summary, trackSummary, quality, explicit, inLibrary, tracks, isTrackInLibrary, onArtist, onDownloadTrack, onDownloadAlbum, onError }: {
    open: boolean;
    onClose: () => void;
    onRestoreFocus: () => void;
    title: string;
    artistName: string;
    cover?: string;
    summary: string;
    trackSummary: string;
    quality: string;
    explicit: boolean;
    inLibrary: boolean;
    tracks: QobuzTrack[] | null;
    isTrackInLibrary: (track: QobuzTrack) => boolean;
    onArtist?: () => void;
    onDownloadTrack: (track: QobuzTrack) => Promise<void>;
    onDownloadAlbum: (format: 'zip' | 'files') => Promise<void>;
    onError: (error: unknown) => void;
}) {
    const [format, setFormat] = useState<'zip' | 'files'>('zip');
    const [pending, setPending] = useState<string | number | null>(null);
    const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
    const busy = useRef(false);
    const navigating = useRef(false);
    useLayoutEffect(() => {
        if (!sheet) return;
        if (!open) {
            // Keep the current size during the downward closing animation.
            sheet.style.height = `${sheet.getBoundingClientRect().height}px`;
            return;
        }
        const body = sheet.querySelector<HTMLElement>('[data-release-body]');
        const footer = sheet.querySelector('footer');
        if (!body || !footer) return;
        const measure = () => {
            const style = getComputedStyle(sheet);
            const naturalHeight = body.offsetHeight + footer.offsetHeight
                + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
            // Animate the actual visible height, not the full height of a long tracklist.
            const height = Math.min(naturalHeight, parseFloat(style.maxHeight));
            sheet.style.height = `${height}px`;
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(body);
        observer.observe(footer);
        window.addEventListener('resize', measure);
        window.addEventListener('island-clearance-change', measure);
        window.visualViewport?.addEventListener('resize', measure);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', measure);
            window.removeEventListener('island-clearance-change', measure);
            window.visualViewport?.removeEventListener('resize', measure);
        };
    }, [sheet, open]);
    const download = async (key: string | number, action: () => Promise<void>) => {
        if (busy.current) return;
        busy.current = true;
        setPending(key);
        try { await action(); } catch (error) { onError(error); }
        finally { busy.current = false; setPending(null); }
    };

    return (
        <Dialog.Root open={open} onOpenChange={value => { if (!value) onClose(); }}>
            <Dialog.Portal>
                <Dialog.Overlay className='release-details-backdrop fixed inset-0 z-[200] bg-black/60 backdrop-blur-sm' />
                <Dialog.Content
                    ref={setSheet}
                    onCloseAutoFocus={event => { event.preventDefault(); if (!navigating.current) onRestoreFocus(); navigating.current = false; }}
                    className='release-details-sheet fixed bottom-0 left-1/2 z-[201] flex max-h-[90dvh] w-full max-w-[860px] -translate-x-1/2 flex-col overflow-hidden rounded-t-xl border border-b-0 border-border bg-background text-foreground outline-none'
                >
                    <Dialog.Close aria-label='Close release details' className='absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary sm:right-5 sm:top-5'>
                        <X className='h-4 w-4' />
                    </Dialog.Close>
                    <Dialog.Description className='sr-only'>Release information and tracks. Download individual tracks or the complete release.</Dialog.Description>

                    <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] [scrollbar-width:thin]'>
                        <div data-release-body>
                        <header className='flex items-start gap-4 p-5 pr-12 sm:gap-6 sm:p-8 sm:pr-14'>
                            {cover && <img src={cover} alt={title} className='h-24 w-24 shrink-0 rounded object-cover sm:h-40 sm:w-40' />}
                            <div className='min-w-0 flex-1 self-center'>
                                <Dialog.Title className='break-words text-xl font-semibold leading-tight tracking-tight sm:text-2xl'>{title}</Dialog.Title>
                                {onArtist ? (
                                    <button type='button' onClick={() => { navigating.current = true; onClose(); onArtist(); }} className='mt-2 inline-flex max-w-full text-left text-sm text-muted-foreground transition-colors hover:text-foreground hover:underline underline-offset-4 focus-visible:outline-primary'>
                                        <span className='truncate'>{artistName}</span>
                                    </button>
                                ) : <p className='mt-2 text-sm text-muted-foreground'>{artistName}</p>}
                                <div className='mt-3 space-y-1 text-xs leading-relaxed text-muted-foreground sm:mt-4 sm:text-sm'>
                                    <p>{summary}</p>
                                    <p>{trackSummary}</p>
                                    <p>{quality}</p>
                                </div>
                                {(inLibrary || explicit) && <div className='mt-3 flex flex-wrap items-center gap-3 text-xs text-muted-foreground'>
                                    {inLibrary && <span className='inline-flex items-center gap-1.5'><CheckCircle2 className='h-3.5 w-3.5 text-emerald-500' />In library</span>}
                                    {explicit && <span>Explicit</span>}
                                </div>}
                            </div>
                        </header>

                        <section aria-label='Tracklist' className='px-3 pb-4 sm:px-6 sm:pb-6'>
                            <div className='mx-2 mb-2 flex items-center justify-between border-t border-border pb-2 pt-5 text-xs text-muted-foreground'>
                                <h3 className='font-medium'>Tracklist</h3>
                                <span>Duration</span>
                            </div>
                            {tracks === null ? (
                                <div role='status' className='flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground'><Loader2Icon className='h-4 w-4 animate-spin' />Loading tracks…</div>
                            ) : tracks.length === 0 ? (
                                <p className='py-12 text-center text-sm text-muted-foreground'>No tracks available.</p>
                            ) : tracks.map((track, index) => (
                                <button key={track.id} type='button' disabled={!track.streamable || pending !== null}
                                    onClick={() => download(track.id, () => onDownloadTrack(track))}
                                    aria-label={`Download ${formatTitle(track)}`}
                                    className='group/track flex min-h-12 w-full items-center gap-3 rounded px-2 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:cursor-default disabled:opacity-40 sm:gap-4'>
                                    <span className='relative flex h-6 w-6 shrink-0 items-center justify-center text-xs tabular-nums text-muted-foreground'>
                                        {pending === track.id ? <Loader2Icon className='h-4 w-4 animate-spin' /> : <>
                                            <span className='group-hover/track:opacity-0 group-focus-visible/track:opacity-0'>{index + 1}</span>
                                            <DownloadIcon className='absolute h-4 w-4 opacity-0 group-hover/track:opacity-100 group-focus-visible/track:opacity-100' />
                                        </>}
                                    </span>
                                    <span className='min-w-0 flex-1 break-words text-sm font-medium'>{formatTitle(track)}</span>
                                    {track.parental_warning && <span className='text-[10px] text-muted-foreground' title='Explicit'>E</span>}
                                    {isTrackInLibrary(track) && <CheckCircle2 aria-label='In library' className='h-3.5 w-3.5 shrink-0 text-emerald-500' />}
                                    <span className='shrink-0 text-xs tabular-nums text-muted-foreground'>{formatDuration(track.duration)}</span>
                                </button>
                            ))}
                        </section>
                        </div>
                    </div>

                    <footer className='flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-background px-5 pt-4 pb-[max(16px,env(safe-area-inset-bottom))] sm:px-8'>
                        <fieldset disabled={pending !== null} className='relative isolate grid h-10 grid-cols-2 rounded-md bg-primary/15'>
                            <legend className='sr-only'>Download format</legend>
                            <span aria-hidden='true' className={cn('pointer-events-none absolute inset-y-0 left-0 w-1/2 rounded-md bg-primary transition-transform duration-300 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none', format === 'files' && 'translate-x-full')} />
                            {(['zip', 'files'] as const).map(value => (
                                <button key={value} type='button' aria-label={value === 'zip' ? 'ZIP archive' : 'Files'} aria-pressed={format === value} onClick={() => setFormat(value)}
                                    className={cn('relative z-10 flex h-10 items-center justify-center rounded-md px-4 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-default disabled:opacity-50', format === value ? 'text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}>
                                    {value === 'zip' ? 'ZIP' : 'Files'}
                                </button>
                            ))}
                        </fieldset>
                        <button type='button' disabled={pending !== null || !tracks?.some(track => track.streamable)} onClick={() => download('album', () => onDownloadAlbum(format))}
                            className='flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50'>
                            {pending === 'album' ? <Loader2Icon className='h-4 w-4 animate-spin' /> : <DownloadIcon className='h-4 w-4' />}
                            {pending === 'album' ? 'Preparing…' : 'Download album'}
                        </button>
                    </footer>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
