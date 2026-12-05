import { lockPageScroll } from '@/lib/page-scroll-lock';
import { DiscographyContentFilter } from '@/lib/discography-filter';
import axios from 'axios';
import Image from 'next/image';
import React, { useEffect, useState, useCallback, useRef, useId, memo } from 'react';
import ReleaseCard from './release-card';
import { ArtistDownloadMenu } from './artist-download-menu';
import { ArrowLeftIcon, Disc3Icon, DiscAlbumIcon, Loader2Icon, LucideIcon, RadioTowerIcon, SearchIcon, UsersIcon } from 'lucide-react';
import { downloadArtistDiscographyUnified } from '@/lib/unified-download-job';
import { useDownloadMode } from '@/lib/download-mode-provider';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { getCatalogRequestHeaders, parseArtistAlbumData, parseArtistData, QobuzArtist, QobuzArtistResults } from '@/lib/qobuz-dl';
import { errorCode } from '@/lib/error-codes';

import { useFFmpeg } from '@/lib/ffmpeg-provider';
import { useSettings } from '@/lib/settings-provider';
import { useStatusBar } from '@/lib/status-bar/context';
import { useTheme } from 'next-themes';
import { useToast } from '@/hooks/use-toast';
import { useCountry } from '@/lib/country-provider';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';

export type CategoryType = {
    label: string;
    value: 'album' | 'epSingle' | 'live' | 'compilation';
    icon: LucideIcon;
};

export const artistReleaseCategories: CategoryType[] = [
    {
        label: 'Albums',
        value: 'album',
        icon: DiscAlbumIcon
    },
    {
        label: 'EPs & Singles',
        value: 'epSingle',
        icon: Disc3Icon
    },
    {
        label: 'Live Albums',
        value: 'live',
        icon: RadioTowerIcon
    },
    {
        label: 'Compilations',
        value: 'compilation',
        icon: DiscAlbumIcon
    }
];

const ArtistDialog = ({ open, setOpen, artist }: { open: boolean; setOpen: (open: boolean) => void; artist: QobuzArtist }) => {
    const [artistResults, setArtistResults] = useState<QobuzArtistResults | null>(null);
    const [activeCategory, setActiveCategory] = useState<CategoryType['value']>('album');
    const categoryIndicatorId = useId();
    const reducedMotion = useReducedMotion();
    const [contentFilter, setContentFilter] = useState<DiscographyContentFilter>('all');
    const [preparingDownload, setPreparingDownload] = useState<CategoryType['value'] | 'all' | null>(null);
    const preparingDownloadRef = useRef(false);
    const preparationController = useRef<AbortController | null>(null);
    useEffect(() => () => preparationController.current?.abort(), []);
    const [searchQuery, setSearchQuery] = useState<string>('');
    const { country } = useCountry();
    const { toast } = useToast();

    const { settings } = useSettings();

    const getArtistData = useCallback(async () => {
        if (artistResults) return;
        try {
            const response = await axios.get(`/api/get-artist`, { params: { artist_id: artist.id }, headers: await getCatalogRequestHeaders(country) });
            const parsed = parseArtistData(response.data.data);
            // /artist/page returns a curated limited set — reset all categories to empty
            // so getReleasesList loads the full catalog via lazy loading
            if (parsed?.artist) {
                parsed.artist.releases = {
                    album:       { items: [], has_more: true },
                    epSingle:    { items: [], has_more: true },
                    live:        { items: [], has_more: true },
                    compilation: { items: [], has_more: true },
                };
            }
            setArtistResults(parsed);
        } catch {
            toast({ title: 'Error', description: errorCode('Could not fetch artist data, check your token') });
        }
    }, [artistResults, artist.id, country, toast]);

    const fetchMore = useCallback(async (searchField: 'album' | 'epSingle' | 'live' | 'compilation', artistResults: QobuzArtistResults) => {
        const currentItems = artistResults?.artist?.releases?.[searchField]?.items || [];
        try {
            const response = await axios.get(`/api/get-releases`, {
                params: {
                    artist_id: artist.id,
                    offset: currentItems.length,
                    limit: 20,
                    release_type: searchField
                },
                headers: await getCatalogRequestHeaders(country)
            });
            const newItems = (response.data.data?.items || []).map((release: any) => {
                try { return parseArtistAlbumData(release); } catch { return release; }
            });
            const has_more = newItems.length > 0 && (response.data.data?.has_more ?? newItems.length >= 20);
            setArtistResults({
                ...artistResults!,
                artist: {
                    ...artistResults!.artist,
                    releases: {
                        ...(artistResults?.artist?.releases || {}),
                        [searchField]: {
                            ...(artistResults?.artist?.releases?.[searchField] || {}),
                            items: [...currentItems, ...newItems],
                            has_more
                        }
                    }
                }
            });
        } catch {
            // On error, stop loading more to prevent infinite retry loop
            setArtistResults({
                ...artistResults!,
                artist: {
                    ...artistResults!.artist,
                    releases: {
                        ...(artistResults?.artist?.releases || {}),
                        [searchField]: {
                            ...(artistResults?.artist?.releases?.[searchField] || {}),
                            has_more: false
                        }
                    }
                }
            });
        }
    }, [artist.id, country]);

    useEffect(() => {
        if (open) getArtistData();
    }, [open, getArtistData]);

    useEffect(() => {
        // Closed card instances must never unlock another artist's page.
        if (!open) return;
        return lockPageScroll();
    }, [open]);

    const { setStatusBar } = useStatusBar();
    const { ffmpegState } = useFFmpeg();
    const { mode } = useDownloadMode();

    const downloadCategory = async (category: CategoryType['value'] | 'all') => {
        if (!artistResults || preparingDownloadRef.current) return;
        preparingDownloadRef.current = true;
        const controller = new AbortController();
        preparationController.current = controller;
        setPreparingDownload(category);
        try {
            await downloadArtistDiscographyUnified(
                artistResults, setArtistResults, fetchMore, category,
                setStatusBar, settings, toast, ffmpegState, mode, country, contentFilter, controller.signal
            );
        } catch (error) {
            if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) toast({ title: 'Error', description: errorCode(error) });
        } finally {
            preparingDownloadRef.current = false;
            setPreparingDownload(null);
        }
    };

    const qobuzImage = artist.image?.large || artist.image?.small ||
        (artistResults?.artist.images.portrait ?
            'https://static.qobuz.com/images/artists/covers/medium/' + artistResults.artist.images.portrait.hash + '.' + artistResults.artist.images.portrait.format
            : null);

    const [deezerArtistImage, setDeezerArtistImage] = useState<string | null>(null);
    useEffect(() => {
        if (!open || !artist?.name) return;
        let cancelled = false;
        const url = `/api/artist-image?name=${encodeURIComponent(artist.name)}`;
        fetch(url)
            .then(r => r.ok ? r.json() : null)
            .then(data => { if (!cancelled && data) setDeezerArtistImage(data.imageUrl || null); })
            .catch(() => { /* ignore */ });
        return () => { cancelled = true; };
    }, [open, artist?.name]);

    const artistImage = deezerArtistImage || qobuzImage;

    if (!open) return null;

    return typeof document !== 'undefined' ? createPortal(
        <AnimatePresence>
            {open && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className='fixed inset-0 z-[15] overflow-hidden bg-background'
                >
                    {/* Background blur image */}
                    {artistImage && (
                        <div
                            className='absolute inset-0 opacity-20 blur-3xl scale-110'
                            style={{
                                backgroundImage: `url(${artistImage})`,
                                backgroundSize: 'cover',
                                backgroundPosition: 'center',
                            }}
                        />
                    )}

                    {/* Scrollable content */}
                    <div className='relative z-10 h-full overflow-x-hidden overflow-y-auto overscroll-contain'>
                        <div className='w-full mx-auto max-w-[1600px] px-4 md:px-6 pt-20 md:pt-24'>

                            {/* Header */}
                            <div className='py-4 flex items-center'>
                                <button
                                    onClick={() => setOpen(false)}
                                    className='flex items-center gap-2 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-xl px-4 py-2 transition-colors'
                                >
                                    <ArrowLeftIcon className='w-4 h-4' />
                                    Back
                                </button>
                            </div>

                            {/* Artist Hero Section */}
                            <motion.div
                                initial={{ opacity: 0, y: 20 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ delay: 0.1 }}
                                className='flex flex-col md:flex-row items-center md:items-start gap-6 md:gap-8 py-8 md:py-12'
                            >
                                {/* Artist Image */}
                                <div className='relative w-48 h-48 md:w-64 md:h-64 rounded-full overflow-hidden shadow-2xl border-4 border-primary/20 shrink-0'>
                                    {artistImage ? (
                                        <Image
                                            fill
                                            src={artistImage}
                                            alt={artist.name}
                                            className='object-cover'
                                        />
                                    ) : (
                                        <div className='w-full h-full bg-secondary flex items-center justify-center'>
                                            <UsersIcon className='w-1/2 h-1/2 opacity-20' />
                                        </div>
                                    )}
                                </div>

                                {/* Artist Info */}
                                <div className='min-w-0 w-full flex-1 text-center md:pt-12 md:text-left'>
                                    <p className='text-sm font-medium text-primary mb-2'>ARTIST</p>
                                    <h1 className='text-4xl md:text-6xl font-black mb-4 tracking-tight'>{artist.name}</h1>


                                    {artistResults && (
                                        <ArtistDownloadMenu
                                            categories={artistReleaseCategories}
                                            preparing={preparingDownload}
                                            onCancelPreparation={() => preparationController.current?.abort()}
                                            contentFilter={contentFilter}
                                            onFilterChange={setContentFilter}
                                            onDownload={category => void downloadCategory(category)}
                                        />
                                    )}
                                </div>
                            </motion.div>

                            {/* Category Tabs + Search */}
                            <motion.div
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                transition={{ delay: 0.2 }}
                                className='flex flex-col sm:flex-row gap-4 pb-4 mb-6 border-b border-border/50'
                            >
                                {/* Category buttons */}
                                <motion.div layoutScroll className='relative isolate flex gap-2 overflow-x-auto flex-1' role='group' aria-label='Release categories'>
                                    {artistReleaseCategories.map((category) => {
                                        const rel = artistResults?.artist?.releases?.[category.value];
                                        // Hide tab only when confirmed empty: loaded at least once and no items
                                        const confirmedEmpty = artistResults && rel && !rel.has_more && rel.items.length === 0;

                                        if (confirmedEmpty) return null;

                                        return (
                                            <button
                                                key={category.value}
                                                type='button'
                                                aria-pressed={activeCategory === category.value}
                                                onClick={() => setActiveCategory(category.value)}
                                                className={cn(
                                                    'relative flex shrink-0 items-center gap-2 px-4 py-2 rounded-full font-medium text-sm whitespace-nowrap transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary',
                                                    activeCategory === category.value
                                                        ? 'text-primary-foreground'
                                                        : 'bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground'
                                                )}
                                            >
                                                {activeCategory === category.value && (
                                                    <motion.span
                                                        layoutId={categoryIndicatorId}
                                                        aria-hidden='true'
                                                        className='pointer-events-none absolute inset-0 z-0 rounded-full bg-primary'
                                                        transition={{ duration: reducedMotion ? 0 : 0.3, ease: [0.22, 1, 0.36, 1] }}
                                                    />
                                                )}
                                                <category.icon className='relative z-10 w-4 h-4' />
                                                <span className='relative z-10'>{category.label}</span>
                                            </button>
                                        );
                                    })}
                                </motion.div>

                                {/* Search input */}
                                <div className='relative'>
                                    <SearchIcon className='absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground' />
                                    <input
                                        type='text'
                                        placeholder='Search releases...'
                                        value={searchQuery}
                                        onChange={(e) => setSearchQuery(e.target.value)}
                                        className='w-full sm:w-64 h-10 pl-10 pr-4 rounded-full bg-muted/50 border border-border/50 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all'
                                    />
                                </div>
                            </motion.div>

                            {/* Releases Grid */}
                            <motion.div
                                initial={{ opacity: 0, y: 20 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{ delay: 0.3 }}
                                className='pb-20'
                            >
                                {!artistResults ? (
                                    <div className='flex flex-col items-center justify-center py-20 gap-4'>
                                        <Loader2Icon className='w-8 h-8 animate-spin text-primary' />
                                        <p className='text-muted-foreground'>Loading artist data...</p>
                                    </div>
                                ) : (
                                    <ArtistReleaseGrid
                                        artistResults={artistResults}
                                        category={artistReleaseCategories.find(c => c.value === activeCategory)!}
                                        fetchMore={fetchMore}
                                        searchQuery={searchQuery}
                                    />
                                )}
                            </motion.div>
                        </div>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>,
        document.body
    ) : null;
};

const ArtistReleaseGrid = memo(({
    artistResults,
    category,
    fetchMore,
    searchQuery
}: {
    artistResults: QobuzArtistResults;
    category: CategoryType;
    fetchMore: (searchField: 'album' | 'epSingle' | 'live' | 'compilation', artistResults: QobuzArtistResults) => Promise<void>;
    searchQuery: string;
}) => {
    const { resolvedTheme } = useTheme();
    const [loading, setLoading] = useState(false);
    const loadingRef = React.useRef(false);
    const { settings } = useSettings();
    const loadMoreRef = React.useRef<HTMLDivElement>(null);

    const allReleases = artistResults?.artist?.releases?.[category.value]?.items || [];
    const hasMore = artistResults?.artist?.releases?.[category.value]?.has_more || false;

    // Filter releases based on search query
    const filteredReleases = React.useMemo(() => {
        if (!searchQuery.trim()) return allReleases;
        const query = searchQuery.toLowerCase();
        return allReleases.filter(release => release.title?.toLowerCase().includes(query));
    }, [allReleases, searchQuery]);

    // Initial load when items are empty but has_more (fresh category)
    // Also load more when searching and there's more data
    useEffect(() => {
        const isEmpty = allReleases.length === 0 && hasMore && !searchQuery.trim();
        const isSearchFetch = searchQuery.trim() && hasMore;
        if ((isEmpty || isSearchFetch) && !loadingRef.current) {
            loadingRef.current = true;
            setLoading(true);
            fetchMore(category.value, artistResults).finally(() => {
                loadingRef.current = false;
                setLoading(false);
            });
        }
    }, [searchQuery, hasMore, allReleases.length, fetchMore, category.value, artistResults]);

    // Intersection observer for loading more from API
    useEffect(() => {
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries[0].isIntersecting && !searchQuery.trim() && hasMore && !loadingRef.current) {
                    loadingRef.current = true;
                    setLoading(true);
                    fetchMore(category.value, artistResults).finally(() => {
                        loadingRef.current = false;
                        setLoading(false);
                    });
                }
            },
            { rootMargin: '400px' }
        );

        if (loadMoreRef.current) {
            observer.observe(loadMoreRef.current);
        }

        return () => observer.disconnect();
    }, [hasMore, searchQuery, fetchMore, category.value, artistResults]);

    const isSearching = searchQuery.trim() && hasMore;

    if (filteredReleases.length === 0 && !isSearching && !hasMore && !loading) {
        return (
            <div className={cn(
                'flex items-center justify-center py-20 text-lg font-medium',
                settings.background === 'futuristic' ? 'text-white/70' : 'text-muted-foreground'
            )}>
                {searchQuery.trim()
                    ? `No ${category.label.toLowerCase()} matching "${searchQuery}"`
                    : `No ${category.label.toLowerCase()} found for this artist.`}
            </div>
        );
    }

    return (
        <>
            <div className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7 gap-4 md:gap-6'>
                {filteredReleases.map((release, index) => (
                    <ReleaseCard
                        key={`${release.id}-${index}`}
                        result={release}
                        resolvedTheme={String(resolvedTheme)}
                        showArtistDialog={false}
                    />
                ))}
            </div>

            {/* Load more trigger */}
            <div ref={loadMoreRef} className='h-8' />

            {/* Loading indicator */}
            {loading && (
                <div className='flex justify-center items-center py-6'>
                    <div className='flex items-center gap-2 text-muted-foreground'>
                        <Loader2Icon className='w-5 h-5 animate-spin' />
                        <span>{isSearching ? `Searching... (${allReleases.length} loaded)` : 'Loading more...'}</span>
                    </div>
                </div>
            )}

            {/* End message */}
            {!hasMore && filteredReleases.length > 0 && (
                <div className={cn(
                    'flex items-center justify-center py-6 text-sm font-medium',
                    settings.background === 'futuristic' ? 'text-white/70' : 'text-muted-foreground'
                )}>
                    {searchQuery.trim() ? `${filteredReleases.length} results found` : `All ${category.label.toLowerCase()} loaded.`}
                </div>
            )}
        </>
    );
});

ArtistReleaseGrid.displayName = 'ArtistReleaseGrid';

export default ArtistDialog;
