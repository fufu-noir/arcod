export type DiscographyContentFilter = 'all' | 'explicit' | 'clean';

/** Use catalog flags, never title guesses; unknown flags only belong in All. */
export function matchesDiscographyContent(
    release: { parental_warning?: boolean },
    filter: DiscographyContentFilter
): boolean {
    if (filter === 'all') return true;
    return release.parental_warning === (filter === 'explicit');
}
