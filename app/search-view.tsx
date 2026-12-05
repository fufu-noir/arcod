'use client';

import axios from 'axios';
import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import ReleaseCard from '@/components/release-card';
import PlaylistCard, { QobuzPlaylist } from '@/components/playlist-card';
import SearchBar from '@/components/search-bar/search-bar';
import { ArrowLeftIcon, ChevronRightIcon, Disc3Icon, DiscAlbumIcon, Loader2Icon, UsersIcon } from 'lucide-react';
import { FilterDataType, filterExplicit, getCatalogRequestHeaders, QobuzAlbum, QobuzArtist, QobuzSearchFilters, QobuzSearchResults, QobuzTrack } from '@/lib/qobuz-dl';
import { cn } from '@/lib/utils';
import { errorCode } from '@/lib/error-codes';
import { motion, useAnimation } from 'framer-motion';
import { useSettings } from '@/lib/settings-provider';
import { useTheme } from 'next-themes';
import CountryPicker from '@/components/country-picker';
import { useCountry } from '@/lib/country-provider';
import ArcodLogo from '@/components/arcod-logo';
import { useSource } from '@/lib/source-provider';
import SourceToggle from '@/components/source-toggle';


import { Button } from '@/components/ui/button';
import { useInView } from 'react-intersection-observer';

type SearchCategory = QobuzSearchFilters;

export const filterData: FilterDataType = [
    {
        label: 'Albums',
        value: 'albums',
        icon: DiscAlbumIcon
    },
    {
        label: 'Tracks',
        value: 'tracks',
        icon: Disc3Icon
    },
    {
        label: 'Artists',
        value: 'artists',
        icon: UsersIcon
    }
];

// Number of items to show initially per category
const INITIAL_ITEMS_COUNT = 6;

const SearchView = () => {
    const { resolvedTheme } = useTheme();
    const [results, setResults] = useState<QobuzSearchResults | null>(null);
    const [playlist, setPlaylist] = useState<QobuzPlaylist | null>(null);
    const [expandedCategory, setExpandedCategory] = useState<SearchCategory | null>(null);
    const [query, setQuery] = useState<string>('');
    const [loading, setLoading] = useState<boolean>(false);
    const [searching, setSearching] = useState<boolean>(false);
    const [searchError, setSearchError] = useState<string>('');
    const searchGeneration = useRef(0);
    const { settings } = useSettings();
    const { country } = useCountry();
    const { source } = useSource();
    const loadingMoreRef = useRef(false);
    const searchRequest = useRef<AbortController | null>(null);
    const pageRequest = useRef<AbortController | null>(null);
    const nextOffsets = useRef<Partial<Record<SearchCategory, number>>>({});
    const [pageErrors, setPageErrors] = useState<Partial<Record<SearchCategory, { message: string; retryAt: number }>>>({});
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!Object.values(pageErrors).some(error => error && error.retryAt > Date.now())) return;
        const timer = setInterval(() => {
            const time = Date.now();
            setNow(time);
            if (!Object.values(pageErrors).some(error => error && error.retryAt > time)) clearInterval(timer);
        }, 1000);
        return () => clearInterval(timer);
    }, [pageErrors]);
    useEffect(() => () => { searchRequest.current?.abort(); pageRequest.current?.abort(); }, []);
    const lastFetchMoreKeyRef = useRef<string | null>(null);


    const getSearchEndpoint = useCallback(() => {
        return '/api/get-music';
    }, []);

    // Build headers including the source
    const getHeaders = useCallback(async () => {
        const headers = await getCatalogRequestHeaders(country);
        if (source === 'tidal') headers['X-Arcod-Source'] = 'tidal';
        return headers;
    }, [country, source]);

    // Infinite scroll trigger
    const [scrollTriggerRef, isInView] = useInView({
        threshold: 0,
        rootMargin: '200px'
    });

    useEffect(() => {
        console.log(`%cARCOD`, 'font-size: 25px; font-weight: bold; color: #3b82f6;');
        if (process.env.NEXT_PUBLIC_DISCORD) {
            console.log(`Discord: ${process.env.NEXT_PUBLIC_DISCORD}`);
        }
        if (process.env.NEXT_PUBLIC_GITHUB) {
            console.log(`GitHub: ${process.env.NEXT_PUBLIC_GITHUB}`);
        }
    }, []);

    const cardRef = useRef<HTMLDivElement | null>(null);

    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    const logoAnimationControls = useAnimation();
    useEffect(() => {
        if (mounted)
            setTimeout(
                () =>
                    logoAnimationControls.start({
                        opacity: 1,
                        y: 0,
                        transition: { duration: 0.5, type: 'spring' }
                    }),
                100
            );
    }, [logoAnimationControls, mounted]);

    const parseQobuzUrl = (input: string): { type: 'album' | 'track' | 'artist' | 'playlist'; id: string } | null => {
        const trimmed = input.trim();
        if (!/^https?:\/\//i.test(trimmed)) return null;
        try {
            const u = new URL(trimmed);
            // Qobuz URLs
            if (/qobuz\.com|play\.qobuz\.com|open\.qobuz\.com/i.test(u.hostname)) {
                const segments = u.pathname.split('/').filter(Boolean);
                const typeMap: Record<string, 'album' | 'track' | 'artist' | 'playlist'> = {
                    album: 'album',
                    track: 'track',
                    interpreter: 'artist',
                    artist: 'artist',
                    playlists: 'playlist',
                    playlist: 'playlist',
                };
                for (let i = 0; i < segments.length; i++) {
                    const type = typeMap[segments[i].toLowerCase()];
                    if (!type) continue;
                    for (let j = segments.length - 1; j > i; j--) {
                        const candidate = segments[j];
                        if (/^[a-z0-9_-]{3,}$/i.test(candidate)) {
                            return { type, id: candidate };
                        }
                    }
                }
            }
            // Tidal URLs: tidal.com, listen.tidal.com
            if (/tidal\.com|listen\.tidal\.com/i.test(u.hostname)) {
                const segments = u.pathname.split('/').filter(Boolean);
                const typeMap: Record<string, 'album' | 'track' | 'artist' | 'playlist'> = {
                    album: 'album',
                    track: 'track',
                    artist: 'artist',
                    playlist: 'playlist',
                    browse: 'album',
                };
                for (let i = 0; i < segments.length; i++) {
                    const type = typeMap[segments[i].toLowerCase()];
                    if (!type) continue;
                    const nextSeg = segments[i + 1];
                    if (nextSeg && /^[a-z0-9-]+$/i.test(nextSeg)) {
                        return { type, id: nextSeg };
                    }
                }
            }
        } catch { /* ignore */ }
        return null;
    };

    const handleUrlSearch = useCallback(async (parsed: { type: 'album' | 'track' | 'artist' | 'playlist'; id: string }) => {
        setPlaylist(null);
        try {
            const headers = await getHeaders();
            if (parsed.type === 'album') {
                const res = await axios.get(`/api/get-album?album_id=${parsed.id}&source=${source}`, { headers });
                const album = res.data?.data;
                if (!album) throw new Error('Album not found');
                setResults({
                    albums: { total: 1, offset: 0, limit: 1, items: [album] },
                    tracks: { total: 0, offset: 0, limit: 0, items: [] },
                    artists: { total: 0, offset: 0, limit: 0, items: [] },
                } as any);
                return;
            }
            if (parsed.type === 'artist') {
                const res = await axios.get(`/api/get-artist?artist_id=${parsed.id}&source=${source}`, { headers });
                const d = res.data?.data?.artist || res.data?.data;
                if (!d) throw new Error('Artist not found');
                // name can be { display: "..." } or a plain string
                const artistName = typeof d.name === 'object' ? (d.name?.display || d.name?.name || '') : (d.name || '');
                const portraitHash = d.images?.portrait?.hash;
                const portraitFmt = d.images?.portrait?.format || 'jpg';
                const builtUrl = portraitHash
                    ? `https://static.qobuz.com/images/artists/covers/medium/${portraitHash}.${portraitFmt}`
                    : null;
                const img = d.image?.large || d.image?.medium || d.image?.small || builtUrl;
                let albums_count = d.albums_count;
                if (albums_count == null) {
                    try {
                        const types = ['album', 'epSingle', 'live', 'compilation'];
                        const releaseHeaders = await getHeaders();
                        const counts = await Promise.all(types.map(t =>
                            axios.get(`/api/get-releases?artist_id=${parsed.id}&release_type=${t}&limit=1&offset=0&source=${source}`, { headers: releaseHeaders })
                                .then(r => r.data?.data?.has_more ? 99 : (r.data?.data?.items?.length ?? 0))
                                .catch(() => 0)
                        ));
                        albums_count = counts.reduce((a, b) => a + b, 0) || null;
                    } catch { /* ignore */ }
                }
                const artist = {
                    id: d.id,
                    name: artistName,
                    slug: d.slug,
                    albums_count,
                    picture: img,
                    image: d.image || (img ? { small: img, medium: img, large: img, extralarge: img, mega: img } : null),
                };
                setResults({
                    albums: { total: 0, offset: 0, limit: 0, items: [] },
                    tracks: { total: 0, offset: 0, limit: 0, items: [] },
                    artists: { total: 1, offset: 0, limit: 1, items: [artist] },
                } as any);
                return;
            }
            if (parsed.type === 'track') {
                const res = await axios.get(`/api/get-track?track_id=${parsed.id}&source=${source}`, { headers });
                const track = res.data?.data;
                if (!track) throw new Error('Track not found');
                setResults({
                    albums: { total: 0, offset: 0, limit: 0, items: [] },
                    tracks: { total: 1, offset: 0, limit: 1, items: [track] },
                    artists: { total: 0, offset: 0, limit: 0, items: [] },
                } as any);
                return;
            }
            if (parsed.type === 'playlist') {
                const res = await axios.get(`/api/get-playlist?playlist_id=${parsed.id}&source=${source}`, { headers });
                const pl = res.data?.data as QobuzPlaylist;
                if (!pl) throw new Error('Playlist not found');
                setPlaylist(pl);
                setResults(null);
                setQuery(pl.name || `Playlist ${parsed.id}`);
                return;
            }
        } catch (error: any) {
            setSearchError(errorCode(error));
        }
    }, [getHeaders, source]);

    const onSearch = useCallback(async (query: string) => {
        const generation = ++searchGeneration.current;
        searchRequest.current?.abort();
        pageRequest.current?.abort();
        pageRequest.current = null;
        const controller = new AbortController();
        searchRequest.current = controller;
        loadingMoreRef.current = false;
        nextOffsets.current = {};
        setLoading(false);
        setPageErrors({});
        setQuery(query);
        setSearchError('');
        setExpandedCategory(null);
        setPlaylist(null);
        lastFetchMoreKeyRef.current = null;

        const parsedUrl = parseQobuzUrl(query);
        if (parsedUrl) {
            await handleUrlSearch(parsedUrl);
            setSearching(false);
            setLoading(false);
            return;
        }

        try {
            const headers = await getHeaders();
            controller.signal.throwIfAborted();
            const response = await axios.get(getSearchEndpoint(), { params: { q: query, offset: 0, source }, headers, signal: controller.signal, timeout: 25000 });
            if (generation !== searchGeneration.current) return;

            if (response.status === 200) {
                setLoading(false);

                let newResults = { ...response.data.data };
                filterData.map((filter) => {
                    if (!newResults[filter.value])
                        newResults = {
                            ...newResults,
                            [filter.value]: {
                                total: undefined,
                                offset: undefined,
                                limit: undefined,
                                items: []
                            }
                        };
                });
                setResults(newResults);
            }
        } catch (error: any) {
            if (generation !== searchGeneration.current || controller.signal.aborted) return;
            setSearchError(errorCode(error));
        }
        setSearching(false);
    }, [country, getSearchEndpoint, handleUrlSearch]);

    // Keep failed pages blocked until an explicit retry; visibility must never
    // turn a failed request into a tight retry loop.
    const fetchMoreForCategory = useCallback(async (category: SearchCategory, retry = false) => {
        if (loadingMoreRef.current || !results || !query) return;
        const failure = pageErrors[category];
        if (failure && (!retry || Date.now() < failure.retryAt)) return;
        const offset = nextOffsets.current[category] ?? results[category]?.items?.length ?? 0;
        const total = results[category]?.total || 0;
        if (offset >= total) return;
        const fetchKey = `${country || ''}:${query}:${category}:${offset}`;
        if (!retry && lastFetchMoreKeyRef.current === fetchKey) return;
        const generation = searchGeneration.current;
        const controller = new AbortController();
        pageRequest.current = controller;
        loadingMoreRef.current = true;
        lastFetchMoreKeyRef.current = fetchKey;
        setPageErrors(previous => ({ ...previous, [category]: undefined }));
        setLoading(true);
        try {
            const filter = filterData.find(fd => fd.value === category);
            const headers = await getHeaders();
            controller.signal.throwIfAborted();
            const response = await axios.get(filter?.searchRoute ? '/api/' + filter.searchRoute : getSearchEndpoint(), {
                params: { q: query, offset, source }, headers, signal: controller.signal, timeout: 25000
            });
            if (generation !== searchGeneration.current) return;
            const section = response.data.data?.[category];
            if (!section || !Array.isArray(section.items)) throw new Error('Invalid search response');
            const incoming = section.items;
            const existingIds = new Set(results[category]?.items.map(item => String(item.id)));
            const unique = incoming.filter((item: { id: string | number }) => {
                const id = String(item.id);
                if (existingIds.has(id)) return false;
                existingIds.add(id);
                return true;
            });
            if (incoming.length && !unique.length) throw new Error('Search pagination did not advance');
            nextOffsets.current[category] = offset + incoming.length;
            setResults(previous => previous ? {
                ...previous,
                [category]: {
                    ...previous[category], ...section,
                    items: [...(previous[category]?.items || []), ...unique],
                    ...(!incoming.length ? { total: offset } : {})
                }
            } : previous);
        } catch (error) {
            if (controller.signal.aborted || generation !== searchGeneration.current) return;
            const rateLimited = axios.isAxiosError(error) && error.response?.status === 429;
            const rawRetry = axios.isAxiosError(error) ? error.response?.headers['retry-after'] ?? error.response?.data?.retryAfterSeconds : undefined;
            const seconds = Number(rawRetry);
            const retryAt = rateLimited
                ? Math.max(Date.now() + 1000, Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : Date.parse(String(rawRetry)) || Date.now() + 60000)
                : 0;
            setNow(Date.now());
            setPageErrors(previous => ({ ...previous, [category]: { message: errorCode(error), retryAt } }));
        } finally {
            if (pageRequest.current === controller) {
                pageRequest.current = null;
                loadingMoreRef.current = false;
                setLoading(false);
            }
        }
    }, [results, query, country, getSearchEndpoint, pageErrors]);

    useEffect(() => {
        if (isInView && expandedCategory && results && !loading && !pageErrors[expandedCategory]) {
            void fetchMoreForCategory(expandedCategory);
        }
    }, [isInView, expandedCategory, results, loading, pageErrors, fetchMoreForCategory]);


    useEffect(() => {
        if (country && query) onSearch(query);
    }, [country, source]);

    const filteredResults = React.useMemo(() => {
        if (!results) return null;
        return filterExplicit(results, settings.explicitContent);
    }, [results, settings.explicitContent]);

    // Get category info helper
    const getCategoryInfo = (category: SearchCategory) => {
        const filter = filterData.find(f => f.value === category);
        return {
            icon: filter?.icon || DiscAlbumIcon,
            label: filter?.label || 'Items'
        };
    };



    // Render a category section (compact view)
    const renderCategorySection = (category: SearchCategory, Icon: React.ElementType, label: string) => {
        if (!filteredResults || !filteredResults[category] || !filteredResults[category]?.items?.length) {
            return null;
        }

        const items = filteredResults[category]?.items || [];
        const total = results![category]?.total || 0;
        const displayItems = items.slice(0, INITIAL_ITEMS_COUNT);
        const hasMore = total > INITIAL_ITEMS_COUNT;

        return (
            <div
                key={category}
                className='mb-10 animate-in fade-in slide-in-from-bottom-4 duration-300'
            >
                {/* Category Header */}
                <div className='flex items-center justify-between mb-4 px-4 md:px-6'>
                    <div className='flex items-center gap-3'>
                        <div className='p-2 rounded-lg bg-primary/10'>
                            <Icon className='w-5 h-5 text-primary' />
                        </div>
                        <h2 className='text-xl font-bold'>{label}</h2>
                    </div>
                    {hasMore && (
                        <Button
                            variant='ghost'
                            size='sm'
                            onClick={() => {
                                setExpandedCategory(category);
                                // Fetch more if needed
                                if (items.length <= INITIAL_ITEMS_COUNT && items.length < total) {
                                    fetchMoreForCategory(category);
                                }
                            }}
                            className='flex items-center gap-1 text-primary hover:text-primary/80 hover:bg-primary/10'
                        >
                            See more
                            <ChevronRightIcon className='w-4 h-4' />
                        </Button>
                    )}
                </div>

                {/* Category Grid */}
                <div className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 md:gap-6 w-full px-4 md:px-6 overflow-visible'>
                    {displayItems.map((result: QobuzAlbum | QobuzTrack | QobuzArtist, index: number) => {
                        if (!result) return null;
                        return (
                            <div
                                key={`${result.id}-${category}`}
                                className='animate-in fade-in duration-200'
                            >
                                <ReleaseCard
                                    result={result as QobuzAlbum | QobuzTrack | QobuzArtist}
                                    resolvedTheme={String(resolvedTheme)}
                                    ref={index === 0 && category === 'albums' ? cardRef : null}
                                />
                            </div>
                        );
                    })}
                </div>
            </div>
        );
    };

    // Render expanded full-page view for a category
    const renderExpandedView = () => {
        if (!expandedCategory || !filteredResults) return null;

        const { icon: Icon, label } = getCategoryInfo(expandedCategory);
        const items = filteredResults[expandedCategory]?.items || [];
        const total = results![expandedCategory]?.total || 0;
        const hasMore = (nextOffsets.current[expandedCategory] ?? results![expandedCategory]?.items.length ?? 0) < total;
        const pageError = pageErrors[expandedCategory];
        const retrySeconds = pageError ? Math.max(0, Math.ceil((pageError.retryAt - now) / 1000)) : 0;

        return (
            <div
                className='fixed inset-0 z-[5] animate-in fade-in duration-200 pointer-events-none'
                style={{ willChange: 'opacity' }}
            >
                <div
                    className='w-full h-full mx-auto max-w-[1600px] pt-24 md:pt-28 pb-20 pointer-events-auto overflow-y-auto'
                    style={{ WebkitOverflowScrolling: 'touch' }}
                >
                    {/* Header with back button - scrolls with content */}
                    <div className='flex items-center gap-4 mb-8 px-4 md:px-6 animate-in slide-in-from-left-4 duration-300'>
                        <button
                            type="button"
                            onClick={() => setExpandedCategory(null)}
                            className='flex items-center gap-2 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-xl px-4 py-2 cursor-pointer'
                        >
                            <ArrowLeftIcon className='w-4 h-4' />
                            Back
                        </button>
                        <div className='flex items-center gap-3'>
                            <div className='p-2.5 rounded-lg bg-primary/10'>
                                <Icon className='w-6 h-6 text-primary' />
                            </div>
                            <h2 className='text-2xl font-bold'>{label}</h2>
                        </div>
                    </div>

                    {/* Full Grid */}
                    <div className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7 gap-4 md:gap-6 w-full px-4 md:px-6 overflow-visible'>
                        {items.map((result: QobuzAlbum | QobuzTrack | QobuzArtist, index: number) => {
                            if (!result) return null;
                            return (
                                <div
                                    key={`${result.id}-${expandedCategory}-expanded`}
                                    className='animate-in fade-in duration-150'
                                >
                                    <ReleaseCard
                                        result={result as QobuzAlbum | QobuzTrack | QobuzArtist}
                                        resolvedTheme={String(resolvedTheme)}
                                        ref={index === 0 ? cardRef : null}
                                    />
                                </div>
                            );
                        })}
                    </div>

                    {/* Infinite scroll trigger & loading indicator */}
                    {hasMore && (
                        <div
                            ref={scrollTriggerRef}
                            className='flex justify-center items-center py-8'
                        >
                            {pageError ? (
                                <div className='flex flex-col items-center gap-3 text-sm text-muted-foreground' role='status'>
                                    <span>Could not load more {expandedCategory}. {pageError.message}</span>
                                    <Button variant='outline' disabled={retrySeconds > 0} onClick={() => void fetchMoreForCategory(expandedCategory, true)}>
                                        {retrySeconds > 0 ? `Retry in ${retrySeconds}s` : 'Try again'}
                                    </Button>
                                </div>
                            ) : loading ? (
                                <div className='flex items-center gap-2 text-muted-foreground' role='status'>
                                    <Loader2Icon className='w-5 h-5 animate-spin' />
                                    <span>Loading more...</span>
                                </div>
                            ) : (
                                <Button variant='ghost' onClick={() => void fetchMoreForCategory(expandedCategory)}>Load more</Button>
                            )}
                        </div>
                    )}

                    {/* End message */}
                    {!hasMore && items.length > 0 && (
                        <div
                            className={cn(
                                'w-full h-[60px] text-base flex items-center justify-center font-medium pt-8 transition-colors animate-in fade-in duration-300',
                                settings.background === 'futuristic' ? 'text-white/70' : 'text-muted-foreground'
                            )}
                        >
                            No more {expandedCategory} to show.
                        </div>
                    )}
                </div>
            </div>
        );
    };

    return (
        <>
            {/* Main content */}
            <div
                className={cn(
                    'space-y-6 w-full transition-all duration-200',
                    expandedCategory && 'opacity-0 scale-95 pointer-events-none'
                )}
            >
                <motion.div
                    className='relative flex flex-col select-none cursor-pointer w-fit mx-auto'
                    onClick={() => {
                        logoAnimationControls.start({
                            scale: [1, 1.05, 1],
                            transition: { duration: 0.3, ease: 'easeInOut' }
                        });
                        setQuery('');
                        setResults(null);
                        setPlaylist(null);
                        setExpandedCategory(null);
                    }}
                    initial={{ opacity: 0, y: -20 }}
                    animate={logoAnimationControls}
                    transition={{ duration: 0.5 }}
                >
                    <ArcodLogo size={140} />
                    <span aria-label='Version 3' className='absolute left-full top-1/2 ml-3 -translate-y-1/2 rounded-md border border-foreground/10 bg-foreground/5 px-1.5 py-0.5 text-[10px] font-medium leading-none tracking-wide text-muted-foreground'>v3</span>
                    {process.env.NEXT_PUBLIC_CHANNEL === 'instable' && (
                        <span className='absolute left-full top-1/2 ml-12 -translate-y-1/2 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none tracking-wide text-amber-400'>instable</span>
                    )}
                </motion.div>
                <div className='flex flex-col items-center justify-center w-full'>
                    <SearchBar onSearch={onSearch} searching={searching} setSearching={setSearching} query={query} />

                    {/* Source toggle + Country picker row */}
                    <div className='w-full max-w-[800px] flex justify-center items-center gap-3 mt-3 px-4 sm:px-0'>
                        <SourceToggle />
                        <CountryPicker className='sm:hidden' />
                    </div>

                    {searchError && (
                        <motion.p
                            initial={{ opacity: 0, y: -10 }}
                            animate={{ opacity: 1, y: 0 }}
                            className='text-destructive w-full text-center font-semibold mt-4 p-3 rounded-lg bg-destructive/10 border border-destructive/20'
                        >
                            {typeof searchError === 'object' ? JSON.stringify(searchError) : searchError}
                        </motion.p>
                    )}


                </div>
            </div>

            {/* Playlist card view */}
            {playlist && !expandedCategory && (
                <div className='my-8 w-full mx-auto max-w-[1600px] pb-20'>
                    <div className='mb-10 animate-in fade-in slide-in-from-bottom-4 duration-300'>
                        <div className='flex items-center justify-between mb-4 px-4 md:px-6'>
                            <div className='flex items-center gap-3'>
                                <div className='p-2 rounded-lg bg-primary/10'>
                                    <DiscAlbumIcon className='w-5 h-5 text-primary' />
                                </div>
                                <h2 className='text-xl font-bold'>Playlist</h2>
                            </div>
                        </div>
                        <div className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 md:gap-6 w-full px-4 md:px-6 overflow-visible'>
                            <div className='animate-in fade-in zoom-in-95 duration-200'>
                                <PlaylistCard playlist={playlist} resolvedTheme={String(resolvedTheme)} />
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Results - compact view */}
            <div className='w-full'>
                {filteredResults && !expandedCategory && (
                    <div className='my-8 w-full mx-auto max-w-[1600px] pb-20'>
                        {/* Albums Section */}
                        {renderCategorySection('albums', DiscAlbumIcon, 'Albums')}

                        {/* Tracks Section */}
                        {renderCategorySection('tracks', Disc3Icon, 'Tracks')}

                        {/* Artists Section */}
                        {renderCategorySection('artists', UsersIcon, 'Artists')}

                        {/* No results message */}
                        {(filteredResults.albums?.items?.length || 0) === 0 &&
                            (filteredResults.tracks?.items?.length || 0) === 0 &&
                            (filteredResults.artists?.items?.length || 0) === 0 && (
                                <div
                                    className={cn(
                                        'w-full h-[200px] text-lg flex items-center justify-center font-medium transition-colors',
                                        settings.background === 'futuristic' ? 'text-white/70' : 'text-muted-foreground'
                                    )}
                                >
                                    No results found for &quot;{query}&quot;
                                </div>
                            )}
                    </div>
                )}
            </div>

            {/* Expanded Category View (overlay) - using portal to escape z-index issues */}
            {typeof document !== 'undefined' && expandedCategory && createPortal(
                renderExpandedView(),
                document.body
            )}
        </>
    );
};

export default SearchView;
