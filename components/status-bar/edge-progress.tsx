'use client';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';

export default function EdgeProgress({ visible, title, progress }: {
    visible: boolean;
    title: string;
    progress: number;
}) {
    const reducedMotion = useReducedMotion();
    const value = Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0;

    return (
        <AnimatePresence>
            {visible && (
                <motion.div
                    key='download-edge-progress'
                    data-download-edge-progress
                    aria-live='off'
                    initial={{ y: '100%' }}
                    animate={{ y: 0 }}
                    exit={{ y: '100%' }}
                    transition={{ duration: reducedMotion ? 0 : 0.32, ease: [0.22, 1, 0.36, 1] }}
                    className='pointer-events-none fixed inset-x-0 bottom-0 z-[251] bg-gradient-to-t from-black/90 to-transparent pt-7 text-white'
                >
                    <div
                        className='flex min-w-0 items-center gap-3 px-4 text-xs sm:px-6'
                        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)' }}
                    >
                        <span className='min-w-0 truncate font-medium'>{title || 'Downloading…'}</span>
                        <span className='shrink-0 font-medium tabular-nums text-green-400'>{Math.round(value)}%</span>
                    </div>
                    <div
                        role='progressbar'
                        aria-label={title || 'Download progress'}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(value)}
                        className='absolute inset-x-0 bottom-0 h-[3px] overflow-hidden bg-green-500/20'
                    >
                        <motion.div
                            initial={false}
                            animate={{ scaleX: value / 100 }}
                            transition={{ duration: reducedMotion ? 0 : 0.3, ease: 'easeOut' }}
                            className='h-full w-full origin-left bg-green-400'
                        />
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
