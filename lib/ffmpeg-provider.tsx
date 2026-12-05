'use client';
import React, { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { createFFmpeg, FFmpegType } from './ffmpeg-functions';

const FFmpegContext = createContext<
    | {
          ffmpegState: FFmpegType;
          setFFmpeg: React.Dispatch<React.SetStateAction<FFmpegType>>;
      }
    | undefined
>(undefined);

export const FFmpegProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [ffmpegState, setFFmpeg] = useState(() => (typeof window !== 'undefined' ? createFFmpeg() : null));

    useEffect(() => {
        if (ffmpegState) return;

        let cancelled = false;
        let attempts = 0;
        const interval = window.setInterval(() => {
            if (cancelled) return;
            const ffmpeg = createFFmpeg();
            attempts += 1;
            if (ffmpeg) {
                setFFmpeg(ffmpeg);
                window.clearInterval(interval);
            } else if (attempts >= 100) {
                window.clearInterval(interval);
            }
        }, 150);

        return () => {
            cancelled = true;
            window.clearInterval(interval);
        };
    }, [ffmpegState]);

    return <FFmpegContext.Provider value={{ ffmpegState, setFFmpeg }}>{children}</FFmpegContext.Provider>;
};

export const useFFmpeg = () => {
    const context = useContext(FFmpegContext);

    if (!context) {
        throw new Error('useFFmpeg must be used within a FFmpegProvider');
    }

    return context;
};
