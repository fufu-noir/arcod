import { downloadLyricsOnly } from '@/lib/lyrics-download';
import ArtistDialog from './artist-dialog';
import DownloadAlbumButton from './download-album-button';
import { ReleaseDetailsDialog } from './release-details-dialog';
import Image from 'next/image';
import React, { useState, useRef, useCallback, useEffect, memo } from 'react';
import { AlignJustifyIcon, DownloadIcon, UsersIcon, DiscAlbumIcon, CheckCircle2, FileTextIcon, Loader2Icon } from 'lucide-react';
import { Button } from './ui/button';
import { cn } from '@/lib/utils';
import { createUnifiedDownloadJob, downloadFromLibrary } from '@/lib/unified-download-job';
import { useDownloadMode } from '@/lib/download-mode-provider';
import { errorCode } from '@/lib/error-codes';
import {
    FetchedQobuzAlbum,
    formatArtists,
    formatDuration,
    formatTitle,
    getAlbum,
    getFullAlbumInfo,
    getType,
    QobuzAlbum,
    QobuzArtist,
    QobuzTrack
} from '@/lib/qobuz-dl';
import { filterData } from '@/app/search-view';
import { Skeleton } from './ui/skeleton';
import { useFFmpeg } from '@/lib/ffmpeg-provider';
import { useSettings } from '@/lib/settings-provider';
import { useStatusBar } from '@/lib/status-bar/context';
import { useToast } from '@/hooks/use-toast';
import { useCountry } from '@/lib/country-provider';
import { useLibrary } from '@/lib/library-provider';
import { useAuth } from '@/components/auth-provider';



const ReleaseCard = ({
    result,
    resolvedTheme,
    ref,
    showArtistDialog
}: {
    result: QobuzAlbum | QobuzTrack | QobuzArtist;
    resolvedTheme: string;
    ref?: React.Ref<HTMLDivElement>;
    showArtistDialog?: boolean;
}) => {
    if (typeof showArtistDialog === 'undefined') showArtistDialog = true;

    // ONLY essential hooks for initial render - others loaded on demand
    const { settings } = useSettings();
    const { country } = useCountry();

    // Minimal state for card display
    const [isOpen, setIsOpen] = useState(false);
    const [imageLoaded, setImageLoaded] = useState(false);
    const [openArtistDialog, setOpenArtistDialog] = useState(false);

    // These are only needed when popup is open - defer initialization
    const [fetchedAlbumData, setFetchedAlbumData] = useState<FetchedQobuzAlbum | null>(null);
    const [isDownloading, setIsDownloading] = useState(false);
    const [downloadingLyrics, setDownloadingLyrics] = useState(false);
    const lyricsBusy = useRef(false);
    const [focusCard, setFocusCard] = useState(false);
    const cardImageRef = useRef<HTMLDivElement>(null);
    const detailsTrigger = useRef<HTMLButtonElement>(null);

    const { setStatusBar } = useStatusBar();
    const { ffmpegState } = useFFmpeg();
    const { getLibraryItem } = useLibrary();
    const { mode } = useDownloadMode();
    const { user } = useAuth();
    const resultType = getType(result);

    const libraryLookupHints = resultType === 'artists'
        ? undefined
        : {
            title: 'title' in result ? result.title : '',
            artistName: ('artist' in result && result.artist?.name) || formatArtists(result as QobuzAlbum | QobuzTrack),
            type: resultType === 'tracks' ? 'track' as const : 'album' as const
        };

    const libraryItem = getLibraryItem(result.id, libraryLookupHints);
    const inLibrary = !!libraryItem;

    const openDetails = useCallback(async () => {
        setIsOpen(true);
        await getFullAlbumInfo(fetchedAlbumData, setFetchedAlbumData, result as QobuzAlbum, country);
    }, [fetchedAlbumData, result, country]);

    // Simple close details
    const closeDetails = useCallback(() => {
        setIsOpen(false);
        setIsDownloading(false);
    }, []);

    const { toast } = useToast();

    const album = getAlbum(result) || null;
    const artist = (result as QobuzAlbum).artist ?? (result as QobuzTrack).performer ?? (result as QobuzTrack).composer;
    const release = result as QobuzAlbum | QobuzTrack;
    const releaseYear = album?.released_at ? new Date(album.released_at * 1000).getFullYear() : null;
    const releaseSummary = [album?.genre?.name, releaseYear].filter(Boolean).join(' · ');
    const trackCount = resultType === 'tracks' ? 1 : (result as QobuzAlbum).tracks_count;
    const trackSummary = [
        trackCount ? `${trackCount} ${trackCount === 1 ? 'track' : 'tracks'}` : null,
        release.duration > 0 ? formatDuration(release.duration) : null
    ].filter(Boolean).join(' · ');
    const qualitySummary = [
        release.maximum_bit_depth ? `${release.maximum_bit_depth}-bit` : null,
        release.maximum_sampling_rate ? `${release.maximum_sampling_rate} kHz` : null
    ].filter(Boolean).join(' · ');

    // For artist search results, fetch Deezer image (cached server-side) - only when visible
    const isArtistResult = getType(result) === 'artists';
    const [deezerArtistImage, setDeezerArtistImage] = useState<string | null>(null);
    useEffect(() => {
        if (!isArtistResult || !imageLoaded) return;
        const artistName = formatTitle(result);
        if (!artistName) return;
        let cancelled = false;
        const url = `/api/artist-image?name=${encodeURIComponent(artistName)}`;
        fetch(url)
            .then(r => r.ok ? r.json() : null)
            .then(data => { if (!cancelled && data) setDeezerArtistImage(data.imageUrl || null); })
            .catch(() => { /* ignore */ });
        return () => { cancelled = true; };
    }, [isArtistResult, imageLoaded, result]);

    return (
        <>
            <div
                className='space-y-3'
                title={formatTitle(result)}
                ref={ref || undefined}
                style={{
                    transform: 'translate3d(0,0,0)',
                    backfaceVisibility: 'hidden',
                    WebkitBackfaceVisibility: 'hidden'
                }}
            >
                <div
                    ref={cardImageRef}
                    className='relative w-full aspect-square group select-none rounded-[8px] overflow-hidden card-optimized'
                >
                    {/* Background layer when popup is open */}
                    {isOpen && <div className="absolute inset-0 bg-secondary/50" />}

                    {inLibrary && (
                        <div className='absolute top-2 right-2 z-[6] flex h-6 w-6 items-center justify-center rounded-full bg-black/50' title='In library' role='img' aria-label='In library'>
                            <CheckCircle2 className='h-3.5 w-3.5 text-green-400' />
                        </div>
                    )}

                    <div
                        className={cn(
                            'absolute inset-0 z-[3] opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100',
                            focusCard && 'opacity-100'
                        )}
                    >
                        {resultType !== 'artists' && (
                            <div className='absolute inset-x-0 top-0 bg-[linear-gradient(to_bottom,rgba(0,0,0,0.85)_0%,rgba(0,0,0,0.75)_70%,transparent_100%)] px-3 pb-8 pt-3 text-left'>
                                <div className='space-y-0.5 text-xs font-medium leading-[18px] text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.6)]'>
                                    <p className='truncate pr-6 font-semibold' title={releaseSummary}>{releaseSummary}</p>
                                    <p className='truncate' title={trackSummary}>{trackSummary}</p>
                                    <p className='truncate' title={qualitySummary}>{qualitySummary}</p>
                                </div>
                            </div>
                        )}
                        <div className='flex h-full flex-col justify-end bg-gradient-to-t from-black/65 via-transparent to-transparent p-3'>
                            {getType(result) === 'artists' && (
                                <button type='button' onClick={() => setOpenArtistDialog(true)}
                                    aria-label={`View ${formatTitle(result)}`}
                                    className='absolute inset-0 flex items-end p-3 text-left text-xs text-white/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary'>
                                    {(result as QobuzArtist).albums_count != null ? `${(result as QobuzArtist).albums_count} releases` : 'View artist'}
                                </button>
                            )}
                            {!(getType(result) === 'artists') && (
                                <div className='grid shrink-0 grid-flow-col auto-cols-fr items-center gap-1 [&>button]:max-w-full [&>button]:justify-self-center [&>button:first-child]:justify-self-start [&>button:last-child]:justify-self-end'>
                                    {(result as QobuzTrack).album ? (
                                        <>
                                            <Button
                                                size='icon'
                                                variant='ghost'
                                                disabled={isDownloading}
                                                aria-label={`Download ${formatTitle(result)}`}
                                                className={cn(
                                                    'h-9 w-9 rounded-full bg-white/90 text-black hover:bg-white transition-colors',
                                                    isDownloading && 'opacity-50 cursor-wait'
                                                )}
                                                onClick={async () => {
                                                    setIsDownloading(true);
                                                    if (inLibrary && libraryItem) {
                                                        const authToken = user && !user.isGuest ? await user.getIdToken() : undefined;
                                                        await downloadFromLibrary(libraryItem, toast, authToken);
                                                        setIsDownloading(false);
                                                    } else {
                                                        await createUnifiedDownloadJob(
                                                            result as QobuzTrack,
                                                            setStatusBar,
                                                            ffmpegState,
                                                            settings,
                                                            toast,
                                                            mode,
                                                            fetchedAlbumData,
                                                            setFetchedAlbumData,
                                                            country
                                                        );
                                                        setIsDownloading(false);
                                                    }
                                                }}
                                            >
                                                <DownloadIcon className='w-4 h-4' />
                                            </Button>
                                        </>
                                    ) : (
                                        <>
                                            <DownloadAlbumButton
                                                variant='ghost'
                                                size='icon'
                                                className='h-9 w-9 rounded-full bg-white/90 text-black hover:bg-white transition-colors'
                                                aria-label={`Download ${formatTitle(result)}`}
                                                result={result as QobuzAlbum}
                                                toast={toast}
                                                setStatusBar={setStatusBar}
                                                ffmpegState={ffmpegState}
                                                settings={settings}
                                                fetchedAlbumData={fetchedAlbumData}
                                                setFetchedAlbumData={setFetchedAlbumData}
                                                onOpen={() => setFocusCard(true)}
                                                onClose={() => setFocusCard(false)}
                                            />
                                        </>
                                    )}
                                    {showArtistDialog && artist && (
                                        <Button type='button' size='icon' variant='ghost'
                                            className='h-9 w-9 rounded-full bg-black/75 text-white hover:bg-black/90 hover:text-white transition-colors'
                                            title={`View artist: ${artist.name}`}
                                            aria-label={`Open artist page: ${artist.name}`}
                                            onClick={() => setOpenArtistDialog(true)}>
                                            <UsersIcon className='h-4 w-4' />
                                        </Button>
                                    )}
                                    <Button
                                        type='button'
                                        size='icon'
                                        variant='ghost'
                                        title='Download lyrics only'
                                        aria-label={`Download lyrics for ${formatTitle(result)}`}
                                        aria-busy={downloadingLyrics}
                                        disabled={downloadingLyrics}
                                        className='h-9 w-9 rounded-full bg-black/75 text-white transition-colors hover:bg-black/90 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-wait'
                                        onClick={async event => {
                                            event.stopPropagation();
                                            if (lyricsBusy.current) return;
                                            if (!user || user.isGuest) {
                                                toast({ title: 'Sign in required', description: 'Please sign in to download lyrics.' });
                                                return;
                                            }
                                            lyricsBusy.current = true;
                                            setDownloadingLyrics(true);
                                            try {
                                                const { saved, missing } = await downloadLyricsOnly(result as QobuzAlbum | QobuzTrack, fetchedAlbumData, country);
                                                toast({
                                                    title: saved ? 'Lyrics downloaded' : 'No lyrics available',
                                                    description: saved
                                                        ? `${saved} lyrics file${saved === 1 ? '' : 's'} saved${missing ? ` · ${missing} unavailable` : ''}`
                                                        : 'No lyrics could be retrieved for this release.'
                                                });
                                            } catch (error) {
                                                toast({ title: 'Could not download lyrics', description: errorCode(error), variant: 'destructive' });
                                            } finally {
                                                lyricsBusy.current = false;
                                                setDownloadingLyrics(false);
                                            }
                                        }}
                                    >
                                        {downloadingLyrics ? <Loader2Icon className='h-4 w-4 animate-spin' /> : <FileTextIcon className='h-4 w-4' />}
                                    </Button>
                                    {(result as QobuzTrack).album ? null : (
                                        <Button
                                            size='icon'
                                            variant='ghost'
                                            className='h-9 w-9 rounded-full bg-black/75 text-white hover:bg-black/90 hover:text-white transition-colors'
                                            ref={detailsTrigger}
                                            title='Release details'
                                            aria-label={`View details for ${formatTitle(result)}`}
                                            onClick={openDetails}
                                        >
                                            <AlignJustifyIcon className='w-5 h-5' />
                                        </Button>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                    {/* Card cover */}
                    <div className={cn('absolute left-0 top-0 z-[2] w-full aspect-square')}>
                        {(() => {
                            // For artists: prefer Deezer image (cached, optimized), fallback to Qobuz
                            const isArtist = getType(result) === 'artists';
                            const artistImage = isArtist ? (result as QobuzArtist).image : null;
                            const imageSrc = isArtist
                                ? (deezerArtistImage || artistImage?.mega || artistImage?.extralarge || artistImage?.large || artistImage?.medium || artistImage?.small)
                                : (album || result).image?.small;
                            return imageSrc;
                        })() ? (
                            <Image
                                fill
                                src={(() => {
                                    const isArtist = getType(result) === 'artists';
                                    const artistImage = isArtist ? (result as QobuzArtist).image : null;
                                    return isArtist
                                        ? (deezerArtistImage || artistImage?.mega || artistImage?.extralarge || artistImage?.large || artistImage?.medium || artistImage?.small)!
                                        : (album || result).image?.small;
                                })()}
                                alt={formatTitle(result)}
                                className={cn(
                                    'object-cover w-full h-full text-[0px]',
                                    imageLoaded && 'opacity-100'
                                )}
                                sizes='(min-width: 1536px) calc((100vw - 128px) / 7), (min-width: 1280px) calc((100vw - 96px) / 6), (min-width: 1024px) calc((100vw - 80px) / 5), (min-width: 768px) calc((100vw - 64px) / 4), (min-width: 640px) calc((100vw - 48px) / 3), calc((100vw - 32px) / 2)'
                                onLoad={() => {
                                    setImageLoaded(true);
                                }}
                            />
                        ) : (
                            <div className='flex items-center justify-center bg-secondary w-full h-full'>
                                {filterData.map((filter, index) => {
                                    if (filter.value === getType(result)) {
                                        return <filter.icon key={index} className='w-1/2 h-1/2 opacity-20' />;
                                    }
                                })}
                            </div>
                        )}
                    </div>
                    <Skeleton className='absolute left-0 top-0 z-[1] w-full aspect-square flex items-center justify-center' />
                </div>

                {/* Title and Artist info */}
                <div className='space-y-1.5'>
                    <div className='flex gap-2 items-center'>
                        {(result as QobuzAlbum | QobuzTrack).parental_warning && (
                            <span
                                className='text-[9px] bg-gradient-to-b from-primary to-primary/80 text-primary-foreground px-1.5 py-0.5 rounded-[4px] min-w-[18px] h-[16px] text-center justify-center items-center shrink-0 flex font-extrabold uppercase tracking-wide shadow-sm border border-primary-foreground/10'
                                title='Explicit'
                            >
                                E
                            </span>
                        )}
                        <h1 className='text-sm truncate font-bold group-hover:text-primary transition-colors'>{formatTitle(result)}</h1>
                    </div>
                    {!(getType(result) === 'artists') && (
                        <div
                            className={cn(
                                'text-xs truncate flex gap-x-1 items-center transition-colors',
                                settings.background === 'futuristic'
                                    ? 'text-white/80 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]'
                                    : resolvedTheme === 'light'
                                        ? 'text-black/70'
                                        : 'text-white/70'
                            )}
                            title={formatArtists(result as QobuzAlbum | QobuzTrack)}
                        >
                            <UsersIcon className='size-3.5 shrink-0' />
                            {showArtistDialog ? (
                                <button type='button' onClick={() => setOpenArtistDialog(true)}
                                    className='truncate text-left font-medium hover:underline underline-offset-2 focus-visible:outline-primary'
                                    aria-label={`View artist: ${formatArtists(result as QobuzAlbum | QobuzTrack)}`}>
                                    {formatArtists(result as QobuzAlbum | QobuzTrack)}
                                </button>
                            ) : (
                                <span className='truncate font-medium'>{formatArtists(result as QobuzAlbum | QobuzTrack)}</span>
                            )}
                        </div>
                    )}
                    {(result as QobuzTrack).album?.title ? (
                        <div
                            className={cn(
                                'text-xs truncate flex gap-x-1 items-center transition-colors',
                                settings.background === 'futuristic'
                                    ? 'text-white/80 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]'
                                    : resolvedTheme === 'light'
                                        ? 'text-black/70'
                                        : 'text-white/70'
                            )}
                        >
                            <DiscAlbumIcon className='size-3.5 shrink-0' />
                            <span className='truncate font-medium'>{(result as QobuzTrack).album.title}</span>
                        </div>
                    ) : null}
                </div>
            </div >

            {resultType === 'albums' && (
                <ReleaseDetailsDialog
                    open={isOpen}
                    onClose={closeDetails}
                    onRestoreFocus={() => detailsTrigger.current?.focus()}
                    title={formatTitle(result)}
                    artistName={formatArtists(result as QobuzAlbum)}
                    cover={album?.image?.large || album?.image?.small}
                    summary={releaseSummary}
                    trackSummary={trackSummary}
                    quality={qualitySummary}
                    explicit={!!release.parental_warning}
                    inLibrary={inLibrary}
                    tracks={fetchedAlbumData?.tracks?.items ?? null}
                    isTrackInLibrary={track => !!getLibraryItem(track.id, {
                        title: track.title,
                        artistName: track.performer?.name || fetchedAlbumData?.artist?.name,
                        type: 'track'
                    })}
                    onArtist={showArtistDialog && artist ? () => setOpenArtistDialog(true) : undefined}
                    onError={error => toast({ title: 'Could not download', description: errorCode(error), variant: 'destructive' })}
                    onDownloadTrack={async track => {
                        const item = getLibraryItem(track.id, {
                            title: track.title,
                            artistName: track.performer?.name || fetchedAlbumData?.artist?.name,
                            type: 'track'
                        });
                        if (item) {
                            const authToken = user && !user.isGuest ? await user.getIdToken() : undefined;
                            await downloadFromLibrary(item, toast, authToken);
                        } else {
                            await createUnifiedDownloadJob(
                                { ...track, album }, setStatusBar, ffmpegState, settings, toast, mode,
                                fetchedAlbumData, setFetchedAlbumData, country
                            );
                            toast({ title: 'Added to queue', description: formatTitle(track) });
                        }
                    }}
                    onDownloadAlbum={async format => {
                        if (format === 'zip') {
                            await createUnifiedDownloadJob(result as QobuzAlbum, setStatusBar, ffmpegState, settings, toast, mode, fetchedAlbumData, setFetchedAlbumData, country);
                        } else {
                            const albumData = await getFullAlbumInfo(fetchedAlbumData, setFetchedAlbumData, result as QobuzAlbum, country);
                            if (!albumData?.tracks?.items) throw new Error('Could not load album tracks. Please try again.');
                            for (const track of albumData.tracks.items) {
                                if (track.streamable) await createUnifiedDownloadJob({ ...track, album: albumData }, setStatusBar, ffmpegState, settings, toast, mode, albumData, setFetchedAlbumData, country);
                            }
                        }
                        toast({ title: 'Added to queue', description: formatTitle(result) });
                        closeDetails();
                    }}
                />
            )}

            {getType(result) === 'artists' && <ArtistDialog open={openArtistDialog} setOpen={setOpenArtistDialog} artist={result as QobuzArtist} />}
            {getType(result) !== 'artists' && showArtistDialog && <ArtistDialog open={openArtistDialog} setOpen={setOpenArtistDialog} artist={artist} />}
        </>
    );
};

export default memo(ReleaseCard);
