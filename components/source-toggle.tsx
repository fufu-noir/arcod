'use client';

import React from 'react';
import { useSource, type MusicSource } from '@/lib/source-provider';
import { cn } from '@/lib/utils';

/**
 * A pill-style toggle to switch between Qobuz and Tidal.
 * Sits next to the search bar on the homepage.
 */
export default function SourceToggle() {
    const { source, setSource } = useSource();

    if (process.env.NEXT_PUBLIC_CHANNEL !== 'instable') return null;

    return (
        <div className="flex items-center gap-0 rounded-full border border-border/50 bg-card/60 backdrop-blur-sm p-0.5 shadow-sm" role="radiogroup" aria-label="Music source">
            <SourceButton
                value="qobuz"
                label="Qobuz"
                active={source === 'qobuz'}
                onClick={() => setSource('qobuz')}
                color="text-blue-400"
            />
            <SourceButton
                value="tidal"
                label="Tidal"
                active={source === 'tidal'}
                onClick={() => setSource('tidal')}
                color="text-teal-400"
            />
        </div>
    );
}

function SourceButton({
    value,
    label,
    active,
    onClick,
    color,
}: {
    value: MusicSource;
    label: string;
    active: boolean;
    onClick: () => void;
    color: string;
}) {
    return (
        <button
            type="button"
            role="radio"
            aria-checked={active}
            onClick={onClick}
            className={cn(
                'relative px-3 py-1 text-xs font-semibold rounded-full transition-all duration-200 select-none',
                active
                    ? `bg-foreground/10 ${color} shadow-sm`
                    : 'text-muted-foreground hover:text-foreground/80'
            )}
        >
            {label}
        </button>
    );
}
