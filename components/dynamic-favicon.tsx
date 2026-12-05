'use client';

import { useEffect } from 'react';
import { useTheme } from 'next-themes';

const THEME_COLORS: Record<string, string> = {
    light: '#1e3a8a',
    dark: '#60a5fa',
    purple: '#a855f7',
    pink: '#f472b6',
    blue: '#38bdf8',
    green: '#4ade80',
    red: '#f87171',
    orange: '#fb923c',
    monochrome: '#ffffff',
    yellow: '#facc15',
    system: '#60a5fa',
};

function buildFaviconSvg(color: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 3000 2553"><path fill="${color}" d="m17 2486.33l1229.15-2465.33 525.92 1.98 1210.39 2463.35h-518.75c-45.22 0-124.14-56.55-149.73-95.26l-226.06-443.39h-902.71l277.76-579.46h334.94l-285.65-590.95-16.84-0.97-782.65 1584.91c-25.1 52.79-109.42 125.12-168.85 125.12z"/><path fill="${color}" d="m2680.3 1506.95l-441.24-889.49 706.73 301.8c34.39 37.9 48.35 89.66 21.76 136.19-98.04 148.79-182.18 308.06-287.25 451.5z"/></svg>`;
}

export default function DynamicFavicon() {
    const { theme, resolvedTheme } = useTheme();

    useEffect(() => {
        const activeTheme = theme || resolvedTheme || 'dark';
        const color = THEME_COLORS[activeTheme] || THEME_COLORS[resolvedTheme || 'dark'] || THEME_COLORS.dark;
        const svg = buildFaviconSvg(color);
        const encoded = `data:image/svg+xml,${encodeURIComponent(svg)}`;

        const selectors = ["link[rel='icon']", "link[rel='shortcut icon']"];
        for (const sel of selectors) {
            const existing = document.querySelector(sel) as HTMLLinkElement;
            if (existing) existing.href = encoded;
        }

        let link = document.querySelector("link[rel='icon']") as HTMLLinkElement;
        if (!link) {
            link = document.createElement('link');
            link.rel = 'icon';
            link.type = 'image/svg+xml';
            document.head.appendChild(link);
        }
        link.href = encoded;

        let apple = document.querySelector("link[rel='apple-touch-icon']") as HTMLLinkElement;
        if (!apple) {
            apple = document.createElement('link');
            apple.rel = 'apple-touch-icon';
            document.head.appendChild(apple);
        }
        apple.href = encoded;
    }, [theme, resolvedTheme]);

    return null;
}
