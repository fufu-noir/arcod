'use client';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'framer-motion';
import { useOverlayTarget } from '@/lib/status-bar/use-overlay-presence';
import { useStatusBar } from '@/lib/status-bar/context';
import StatusBar from './status-bar';
import EdgeProgress from './edge-progress';

const StatusBarContainer = () => {
    const [mounted, setMounted] = useState(false);
    const container = useRef<HTMLDivElement>(null);
    const position = useRef({ x: 0, y: 0 });
    const { overlay, settingsPresent } = useOverlayTarget();
    const reducedMotion = useReducedMotion();
    const { statusBar } = useStatusBar();

    useEffect(() => setMounted(true), []);

    useLayoutEffect(() => {
        const shell = container.current?.querySelector<HTMLElement>('[data-island-shell]');
        if (!shell) return;
        const reserveSpace = () => {
            const gap = window.innerWidth >= 640 ? 32 : 16;
            const value = `${Math.ceil(shell.offsetHeight + gap + 16)}px`;
            const root = document.documentElement;
            if (root.style.getPropertyValue('--download-island-clearance') !== value) {
                root.style.setProperty('--download-island-clearance', value);
                window.dispatchEvent(new Event('island-clearance-change'));
            }
        };
        reserveSpace();
        const observer = new ResizeObserver(reserveSpace);
        observer.observe(shell);
        window.addEventListener('resize', reserveSpace);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', reserveSpace);
            document.documentElement.style.removeProperty('--download-island-clearance');
        };
    }, [mounted]);

    useLayoutEffect(() => {
        const element = container.current;
        if (!element) return;
        let frame = 0;
        const target = () => {
            // Move the whole island below the viewport, retaining its current UI state.
            if (settingsPresent) return { x: 0, y: element.offsetHeight + 8 };
            if (!overlay?.isConnected) return { x: 0, y: 0 };
            const rect = overlay.getBoundingClientRect();
            const shell = element.querySelector<HTMLElement>('[data-island-shell]');
            const halfWidth = (shell?.offsetWidth ?? 188) / 2;
            const gap = window.innerWidth >= 640 ? 32 : 16;
            const center = Math.max(halfWidth + gap, Math.min(window.innerWidth - halfWidth - gap, rect.left + rect.width / 2));
            return { x: center - window.innerWidth / 2, y: Math.min(window.innerHeight, rect.top) - window.innerHeight };
        };
        const first = target();
        const slidingIn = !settingsPresent && overlay?.classList.contains('release-details-sheet')
            && overlay.getAnimations().some(animation => animation.playState === 'running' && (animation as CSSAnimation).animationName === 'release-sheet-in');
        const offset = reducedMotion || slidingIn ? { x: 0, y: 0 } : {
            x: position.current.x - first.x,
            y: position.current.y - first.y
        };
        const start = performance.now();
        const follow = (now: number) => {
            const anchor = target();
            const remaining = reducedMotion ? 0 : Math.pow(1 - Math.min(1, (now - start) / 360), 3);
            position.current = { x: anchor.x + offset.x * remaining, y: anchor.y + offset.y * remaining };
            // Read the popup's real, animated edge and write in the same frame: no trailing spring.
            element.style.transform = `translate3d(${position.current.x}px, ${position.current.y}px, 0)`;
            if (overlay?.isConnected || remaining > 0) frame = requestAnimationFrame(follow);
        };
        follow(start);
        return () => cancelAnimationFrame(frame);
    }, [overlay, mounted, reducedMotion, settingsPresent]);

    useLayoutEffect(() => {
        if (!overlay || settingsPresent) return;
        // The island is a second interactive surface of the modal. Radix's
        // focusout trap must allow this destination while keeping the page trapped.
        const allowIslandFocus = (event: FocusEvent) => {
            if (event.relatedTarget instanceof Node && container.current?.contains(event.relatedTarget)) {
                event.stopImmediatePropagation();
            }
        };
        document.addEventListener('focusout', allowIslandFocus, true);
        return () => document.removeEventListener('focusout', allowIslandFocus, true);
    }, [overlay, settingsPresent]);

    if (!mounted) return null;
    return createPortal(
        <>
        <div ref={container} data-download-island data-docked={!!overlay && !settingsPresent}
            inert={settingsPresent} aria-hidden={settingsPresent || undefined}
            className='fixed bottom-0 left-0 right-0 z-[250] pointer-events-none flex justify-center p-4 sm:p-8'>
            <div className='pointer-events-auto'
                onPointerDown={event => { if (overlay) { event.stopPropagation(); } }}
                onFocus={event => { if (overlay) event.stopPropagation(); }}
                onClick={event => { if (overlay) event.stopPropagation(); }}>
                <StatusBar />
                <span role='status' aria-live='polite' aria-atomic='true' className='sr-only'>
                    {statusBar.processing ? `Downloading: ${statusBar.title}` : statusBar.queue?.length ? `${statusBar.queue.length} downloads queued` : 'No active download'}
                </span>
                {statusBar.processing && <span role='progressbar' aria-live='off' aria-label={statusBar.title || 'Download progress'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.min(100, Math.round(statusBar.progress)))} className='sr-only' />}
            </div>
        </div>
        <EdgeProgress visible={settingsPresent && statusBar.processing} title={statusBar.title} progress={statusBar.progress} />
        </>, document.body
    );
};

export default StatusBarContainer;
