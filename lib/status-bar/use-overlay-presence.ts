'use client';

import { useEffect, useState } from 'react';

const overlaySelector = '[role="dialog"], [role="alertdialog"], [data-island-overlay], [data-island-hide]';

/** Keep the island docked until the last menu has finished its exit animation. */
export function useOverlayTarget() {
    const [present, setPresent] = useState<HTMLElement | null>(null);
    const [settingsPresent, setSettingsPresent] = useState(false);
    useEffect(() => {
        const layer = (element: HTMLElement) => {
            let z = 0;
            for (let node: HTMLElement | null = element; node && node !== document.body; node = node.parentElement) {
                z = Math.max(z, parseInt(getComputedStyle(node).zIndex) || 0);
            }
            return z;
        };
        const update = () => {
            const overlays = Array.from(document.querySelectorAll<HTMLElement>(overlaySelector))
                .filter(element => !element.hidden && element.getClientRects().length > 0);
            setSettingsPresent(overlays.some(element => element.hasAttribute('data-settings-panel') || element.hasAttribute('data-island-hide')));
            // Equal layers follow DOM order, so a nested menu wins over its parent.
            setPresent(overlays.reduce<HTMLElement | null>((top, element) => !top || layer(element) >= layer(top) ? element : top, null));
        };
        const containsOverlay = (node: Node) => node instanceof Element
            && (node.matches(overlaySelector) || !!node.querySelector(overlaySelector));
        const observer = new MutationObserver(records => {
            if (records.some(record => record.type === 'attributes'
                ? (record.target as Element).matches(overlaySelector)
                : [...record.addedNodes, ...record.removedNodes].some(containsOverlay))) update();
        });
        observer.observe(document.body, {
            childList: true, subtree: true, attributes: true,
            attributeFilter: ['data-state', 'hidden', 'data-island-overlay', 'data-island-hide']
        });
        update();
        return () => observer.disconnect();
    }, []);
    return { overlay: present, settingsPresent };
}
