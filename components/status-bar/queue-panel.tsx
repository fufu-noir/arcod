'use client';

import { useMemo, useRef } from 'react';
import Image from 'next/image';
import { useVirtualizer } from '@tanstack/react-virtual';
import { DiscAlbumIcon, SearchIcon, XIcon } from 'lucide-react';
import type { StatusBarProps } from './status-bar';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

function Cover({ url }: { url?: string }) {
    return <div className='relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-foreground/5'>
        <DiscAlbumIcon className='size-4 text-muted-foreground' />
        {url && <Image src={url} alt='' fill sizes='40px' unoptimized className='object-cover' onError={event => { event.currentTarget.style.display = 'none'; }} />}
    </div>;
}

export default function QueuePanel({ status, search, onSearch, onClear, onCancel }: {
    status: StatusBarProps;
    search: string;
    onSearch: (value: string) => void;
    onClear: () => void;
    onCancel: () => void;
}) {
    const viewport = useRef<HTMLDivElement>(null);
    const items = useMemo(() => (status.queue || []).map((item, index) => ({ ...item, position: index + 1 }))
        .filter(item => `${item.title} ${item.subtitle || ''}`.toLowerCase().includes(search.trim().toLowerCase())), [status.queue, search]);
    const rows = useVirtualizer({
        count: items.length,
        getScrollElement: () => viewport.current,
        estimateSize: () => 60,
        getItemKey: index => items[index].UUID,
        overscan: 4
    });
    const percentage = Math.max(0, Math.min(100, Math.round(status.progress || 0)));

    return <div className='flex h-full min-h-0 flex-col' onClick={event => event.stopPropagation()}>
        {status.processing && <div className='shrink-0 border-b border-foreground/10 pb-3'>
            <div className='mb-2 flex items-center justify-between text-[11px] font-medium'>
                <span className='text-muted-foreground'>Downloading</span>
                <span className='tabular-nums text-green-400'>{percentage}%</span>
            </div>
            <div className='flex items-center gap-3'>
                <Cover url={status.coverUrl} />
                <div className='min-w-0 flex-1'>
                    <p className='truncate text-sm font-medium' title={status.title}>{status.title}</p>
                    <p className='mt-0.5 truncate text-xs text-muted-foreground'>{status.description || 'Preparing download…'}</p>
                </div>
                <Button size='icon' variant='ghost' aria-label='Cancel download' disabled={!status.onCancel} onClick={onCancel} className='size-8 shrink-0 rounded-full text-muted-foreground hover:text-destructive'>
                    <XIcon className='size-4' />
                </Button>
            </div>
            <div className='mt-3 h-0.5 overflow-hidden rounded-full bg-foreground/10'>
                <div className='h-full origin-left bg-green-400 transition-transform duration-300 motion-reduce:transition-none' style={{ transform: `scaleX(${percentage / 100})` }} />
            </div>
        </div>}
        <div className='flex shrink-0 items-center justify-between pt-3 pb-2 text-xs'>
            <span className='font-medium'>Up next <span className='ml-1 tabular-nums text-muted-foreground'>{status.queue?.length || 0}</span></span>
            {!!status.queue?.length && <button type='button' onClick={onClear} className='rounded px-1 py-1 text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-1' aria-label='Clear pending downloads'>Clear queue</button>}
        </div>
        <div className='relative mb-1 shrink-0'>
            <SearchIcon className='pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground' />
            <Input aria-label='Search queue' placeholder='Find a release…' value={search} onChange={event => onSearch(event.target.value)} className='h-9 rounded-lg border-foreground/10 bg-transparent pl-8 text-xs shadow-none focus-visible:ring-1' />
        </div>
        <div ref={viewport} data-queue-viewport className='min-h-0 flex-1 overflow-y-auto overscroll-contain' role='list' aria-label='Pending downloads'>
            {items.length ? <div className='relative w-full' style={{ height: rows.getTotalSize() }}>
                {rows.getVirtualItems().map(row => {
                    const item = items[row.index];
                    return <div key={item.UUID} role='listitem' aria-posinset={row.index + 1} aria-setsize={items.length} className='absolute left-0 top-0 flex w-full items-center gap-3 border-b border-foreground/5 py-2' style={{ height: row.size, transform: `translateY(${row.start}px)` }}>
                        <span className='w-5 shrink-0 text-center text-[11px] tabular-nums text-muted-foreground'>{item.position}</span>
                        <Cover url={item.coverUrl} />
                        <div className='min-w-0 flex-1'>
                            <p className='truncate text-xs font-medium' title={item.title}>{item.title}</p>
                            {item.subtitle && <p className='mt-0.5 truncate text-[11px] text-muted-foreground'>{item.subtitle}</p>}
                        </div>
                        <Button variant='ghost' size='icon' className='size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground' aria-label={`Remove ${item.title} from queue`} disabled={!item.remove} onClick={() => item.remove?.()}><XIcon className='size-3.5' /></Button>
                    </div>;
                })}
            </div> : <p className='py-5 text-center text-xs text-muted-foreground'>{search.trim() ? 'No releases match your search' : 'No pending downloads'}</p>}
        </div>
    </div>;
}
