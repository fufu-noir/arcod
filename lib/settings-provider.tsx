'use client';
import React, { createContext, useContext, useEffect, useState } from 'react';

export interface SettingsProps {
    background: 'particles' | 'solid' | 'futuristic';
    downloadMode: 'cloud' | 'local';
    embedLyrics: boolean;
    lyricsMode: 'embedded' | 'sidecar';
    downloadBooklet: boolean;
    attachCover: boolean;
    zipName: string;
    trackName: string;
    outputCodec: 'FLAC' | 'WAV' | 'ALAC' | 'MP3' | 'AAC' | 'OPUS';
    outputQuality: '27' | '7' | '6' | '5';
    bitrate: number | undefined;
    applyMetadata: boolean;
    fixMD5: boolean;
    explicitContent: boolean;
    albumArtSize: number;
    albumArtQuality: number;
    /**
     * Opening splash animation. Read twice: by React for the settings toggle, and by an
     * inline script in the document head that hides the splash before the first paint —
     * see SPLASH_GATE_SCRIPT in app/layout.tsx.
     */
    splashScreen: boolean;
}

/** localStorage key holding the whole settings blob. */
export const SETTINGS_STORAGE_KEY = 'arcod-settings';

export const nameVariables = ['artists', 'name', 'album', 'year', 'track', 'disc', 'genre', 'version'];

const defaultSettings: SettingsProps = {
    background: 'futuristic',
    downloadMode: 'cloud',
    embedLyrics: true,
    lyricsMode: 'embedded',
    downloadBooklet: false,
    attachCover: false,
    zipName: '{artists} - {name}',
    trackName: '{track} - {name}',
    outputCodec: 'FLAC',
    outputQuality: '27',
    bitrate: 320,
    applyMetadata: true,
    fixMD5: true,
    explicitContent: true,
    albumArtSize: 1200,
    albumArtQuality: 0.8,
    splashScreen: true
};

// Guest users are locked to MP3 320kbps — no other codec available
export const guestDefaultSettings: SettingsProps = {
    ...defaultSettings,
    outputCodec: 'MP3',
    outputQuality: '5',
    bitrate: 320,
};

interface SettingsContextType {
    settings: SettingsProps;
    setSettings: React.Dispatch<React.SetStateAction<SettingsProps>>;
    resetSettings: () => void;
}

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

export const SettingsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [settings, setSettings] = useState<SettingsProps>(defaultSettings);
    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        const saved = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                setSettings({ ...defaultSettings, ...parsed });
            } catch (e) {
                console.error('Failed to parse settings', e);
            }
        }
        setMounted(true);
    }, []);

    useEffect(() => {
        if (mounted) {
            localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
        }
    }, [settings, mounted]);

    const resetSettings = () => {
        setSettings(defaultSettings);
    };

    return (
        <SettingsContext.Provider value={{ settings, setSettings, resetSettings }}>
            {children}
        </SettingsContext.Provider>
    );
};

export const useSettings = () => {
    const context = useContext(SettingsContext);
    if (!context) {
        throw new Error('useSettings must be used within a SettingsProvider');
    }
    return context;
};
