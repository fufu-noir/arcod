'use client';
import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';

export type MusicSource = 'qobuz' | 'tidal';

interface SourceContextType {
    source: MusicSource;
    setSource: (source: MusicSource) => void;
    toggleSource: () => void;
    /** Label for the current source */
    sourceLabel: string;
}

const SourceContext = createContext<SourceContextType | undefined>(undefined);

const SOURCE_STORAGE_KEY = 'arcod-source';

export const SourceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [source, setSourceState] = useState<MusicSource>('qobuz');
    const [mounted, setMounted] = useState(false);

    const tidalEnabled = process.env.NEXT_PUBLIC_CHANNEL === 'instable';

    useEffect(() => {
        if (tidalEnabled) {
            const saved = localStorage.getItem(SOURCE_STORAGE_KEY);
            if (saved === 'tidal' || saved === 'qobuz') {
                setSourceState(saved);
            }
        }
        setMounted(true);
    }, []);

    const setSource = useCallback((newSource: MusicSource) => {
        if (!tidalEnabled && newSource === 'tidal') return;
        setSourceState(newSource);
        localStorage.setItem(SOURCE_STORAGE_KEY, newSource);
    }, []);

    const toggleSource = useCallback(() => {
        setSource(source === 'qobuz' ? 'tidal' : 'qobuz');
    }, [source, setSource]);

    const sourceLabel = source === 'tidal' ? 'Tidal' : 'Qobuz';

    return (
        <SourceContext.Provider value={{ source, setSource, toggleSource, sourceLabel }}>
            {children}
        </SourceContext.Provider>
    );
};

export const useSource = () => {
    const context = useContext(SourceContext);
    if (!context) {
        throw new Error('useSource must be used within a SourceProvider');
    }
    return context;
};
