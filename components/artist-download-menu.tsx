import { useId, useRef, useState, useLayoutEffect, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion, useIsPresent } from 'framer-motion';
import { DownloadIcon, Loader2Icon, XIcon } from 'lucide-react';
import type { CategoryType } from './artist-dialog';
import type { DiscographyContentFilter } from '@/lib/discography-filter';
import { cn } from '@/lib/utils';

const versions: { value: DiscographyContentFilter; label: string }[] = [
    { value: 'all', label: 'All versions' },
    { value: 'explicit', label: 'Explicit only' },
    { value: 'clean', label: 'Non-explicit' }
];

function ExpandingOptions({ id, width, duration, children }: { id: string; width: number; duration: number; children: ReactNode }) {
    const present = useIsPresent();
    // Measure the final wrapping width, even while the surrounding capsule is still narrow.
    return <motion.div id={id} inert={!present} aria-hidden={!present}
        initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
        transition={{ duration, ease: [0.22, 1, 0.36, 1] }} style={{ width }} className='shrink-0 overflow-hidden'>
        {children}
    </motion.div>;
}

export function ArtistDownloadMenu({ categories, preparing, contentFilter, onFilterChange, onDownload, onCancelPreparation }: {
    categories: CategoryType[];
    preparing: CategoryType['value'] | 'all' | null;
    contentFilter: DiscographyContentFilter;
    onFilterChange: (value: DiscographyContentFilter) => void;
    onDownload: (category: CategoryType['value'] | 'all') => void;
    onCancelPreparation: () => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const container = useRef<HTMLDivElement>(null);
    const [panelWidth, setPanelWidth] = useState(148);
    useLayoutEffect(() => {
        const element = container.current;
        if (!element) return;
        const measure = () => { if (element.clientWidth > 0) setPanelWidth(element.clientWidth); };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const id = useId();
    const reducedMotion = useReducedMotion();
    const transition = { duration: reducedMotion ? 0 : 0.26, ease: [0.22, 1, 0.36, 1] as const };
    const pendingLabel = preparing === 'all' ? 'discography' : categories.find(c => c.value === preparing)?.label.toLowerCase();
    const collapse = () => {
        setExpanded(false);
        trigger.current?.focus();
    };
    const download = (category: CategoryType['value'] | 'all') => {
        if (preparing !== null) return;
        collapse();
        onDownload(category);
    };

    return (
        <div ref={container} className='flex w-full max-w-[560px] justify-center md:justify-start'>
            <motion.div
                initial={false}
                animate={{ width: expanded ? panelWidth : Math.min(148, panelWidth) }}
                transition={transition}
                onKeyDown={event => {
                    if (event.key === 'Escape' && expanded) {
                        event.stopPropagation();
                        collapse();
                    }
                }}
                className='max-w-full'
                aria-busy={preparing !== null}
            >
                <div className={cn(
                    'flex items-start overflow-hidden rounded-[23px] border transition-colors duration-200 motion-reduce:transition-none',
                    expanded ? 'border-foreground/10 bg-foreground/[0.03]' : 'border-transparent'
                )}>
                    <motion.button
                        ref={trigger}
                        type='button'
                        initial={false}
                        animate={{ width: expanded ? 44 : Math.min(146, panelWidth - 2) }}
                        transition={transition}
                        aria-label={preparing ? `Cancel preparing ${pendingLabel}` : expanded ? 'Close download options' : 'Download'}
                        aria-expanded={expanded}
                        aria-controls={`${id}-options`}
                        onClick={() => preparing ? onCancelPreparation() : setExpanded(value => !value)}
                        className='relative h-11 shrink-0 overflow-hidden rounded-full bg-primary text-primary-foreground outline-none transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait'
                    >
                        {preparing
                            ? <Loader2Icon className='absolute left-3.5 top-3.5 h-4 w-4 animate-spin' />
                            : <DownloadIcon className='absolute left-3.5 top-3.5 h-4 w-4' />}
                        <motion.span animate={{ opacity: expanded ? 0 : 1 }} transition={{ duration: reducedMotion ? 0 : 0.12 }} aria-hidden={expanded}
                            className='absolute left-11 top-0 flex h-11 items-center whitespace-nowrap text-sm font-medium'>
                            {preparing ? 'Cancel' : 'Download'}
                        </motion.span>
                    </motion.button>

                    <AnimatePresence initial={false}>
                        {expanded && (
                            <ExpandingOptions key='choices' id={`${id}-options`} width={Math.max(0, panelWidth - 46)} duration={transition.duration}>
                                <div className='flex items-start'>
                                    <div className='flex min-w-0 flex-1 flex-wrap items-center justify-evenly px-1' role='group' aria-label='Download releases'>
                                        <button type='button' disabled={preparing !== null} onClick={() => download('all')}
                                            aria-label='Complete discography' title='Download complete discography'
                                            className='h-11 rounded px-2.5 text-sm text-foreground/75 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50'>
                                            All
                                        </button>
                                        {categories.map(category => (
                                            <button type='button' key={category.value} disabled={preparing !== null} onClick={() => download(category.value)}
                                                aria-label={category.label} title={`Download ${category.label.toLowerCase()}`}
                                                className='h-11 whitespace-nowrap rounded px-2.5 text-sm text-foreground/75 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50'>
                                                {category.value === 'live' ? 'Live' : category.label}
                                            </button>
                                        ))}
                                    </div>
                                    <button type='button' onClick={collapse} aria-label='Collapse download choices'
                                        className='flex h-11 w-8 shrink-0 items-center justify-center text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'>
                                        <XIcon className='h-3.5 w-3.5' />
                                    </button>
                                </div>
                            </ExpandingOptions>
                        )}
                    </AnimatePresence>
                </div>

                <AnimatePresence initial={false}>
                    {expanded && (
                        <ExpandingOptions key='versions' id={`${id}-versions`} width={panelWidth} duration={transition.duration}>
                            <fieldset disabled={preparing !== null} className='min-w-0 px-3 pt-1'>
                                <legend className='sr-only'>Versions to include</legend>
                                <div className='flex flex-wrap items-center justify-center gap-x-5 md:justify-start'>
                                    {versions.map(version => (
                                        <label key={version.value} className='cursor-pointer'>
                                            <input type='radio' name={`${id}-versions`} value={version.value} checked={contentFilter === version.value}
                                                onChange={() => onFilterChange(version.value)} className='peer sr-only' />
                                            <span className='flex min-h-9 items-center text-xs text-muted-foreground/70 decoration-primary decoration-1 underline-offset-4 transition-colors hover:text-foreground peer-checked:text-foreground peer-checked:underline peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-ring peer-disabled:opacity-50'>{version.label}</span>
                                        </label>
                                    ))}
                                </div>
                            </fieldset>
                        </ExpandingOptions>
                    )}
                </AnimatePresence>
            </motion.div>
        </div>
    );
}
