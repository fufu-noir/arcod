/**
 * The client identity each Qobuz account presents.
 *
 * Every account used to send a byte-identical fingerprint — same User-Agent, no
 * Accept-Language, no client hints — which told Qobuz that several "subscribers" in
 * different countries were running one and the same non-browser client. This derives a
 * fixed, coherent identity per account instead: stable across every request that account
 * ever makes, different from the next account's, and consistent with where it exits.
 *
 * The server owns this because it is the only component that knows both the account and
 * its egress region; the relay and the regional proxies just apply what they're handed.
 */

export interface QobuzFingerprint {
    ua: string;
    platform: string;
    brands?: string;
    lang: string;
}

/**
 * Identities are composed, not picked from a short list: drawing from a handful of fixed
 * profiles means a replacement account eventually presents the exact fingerprint of one
 * that was banned days earlier. Engine and OS are paired here so the combination is always
 * one that can actually exist — a Windows User-Agent with a "macOS" platform hint is a
 * stronger tell than sending no hints at all.
 *
 * Versions stay within a plausible recent range and Chromium's minor parts stay 0.0.0,
 * because that is what a real reduced User-Agent looks like; inventing build numbers would
 * make these stand out rather than blend in.
 */
type UaFamily = {
    /** Builds the User-Agent for a chosen version. */
    ua: (v: string) => string;
    platform: string;
    versions: string[];
    /** Client hints exist on Chromium engines only. */
    brands?: (v: string) => string;
};

const CHROME_BRANDS = (v: string) => `"Google Chrome";v="${v}", "Chromium";v="${v}", "Not_A Brand";v="24"`;
const EDGE_BRANDS = (v: string) => `"Microsoft Edge";v="${v}", "Chromium";v="${v}", "Not_A Brand";v="24"`;
const CHROMIUM_VERSIONS = ['126', '127', '128', '129', '130', '131', '132', '133'];
const FIREFOX_VERSIONS = ['128', '129', '130', '131', '132', '133'];
const SAFARI_VERSIONS = ['16.6', '17.0', '17.3', '17.4', '17.5', '17.6', '18.0'];

const UA_FAMILIES: UaFamily[] = [
    {
        ua: v => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
        platform: '"Windows"', versions: CHROMIUM_VERSIONS, brands: CHROME_BRANDS,
    },
    {
        ua: v => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
        platform: '"macOS"', versions: CHROMIUM_VERSIONS, brands: CHROME_BRANDS,
    },
    {
        ua: v => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
        platform: '"Linux"', versions: CHROMIUM_VERSIONS, brands: CHROME_BRANDS,
    },
    {
        ua: v => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36 Edg/${v}.0.0.0`,
        platform: '"Windows"', versions: CHROMIUM_VERSIONS, brands: EDGE_BRANDS,
    },
    {
        ua: v => `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`,
        platform: '"Windows"', versions: FIREFOX_VERSIONS,
    },
    {
        ua: v => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`,
        platform: '"macOS"', versions: FIREFOX_VERSIONS,
    },
    {
        ua: v => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${v} Safari/605.1.15`,
        platform: '"macOS"', versions: SAFARI_VERSIONS,
    },
];

function hash32(value: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
        h ^= value.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b);
    h ^= h >>> 16;
    return h >>> 0;
}

/**
 * Language follows the exit IP, not the browser: a Stockholm address asking for French
 * pages is exactly the kind of mismatch that stands out. Keys match egressRoute values.
 */
const ROUTE_LOCALES: Record<string, string[]> = {
    local: [                                                 // Netcup, Vienna
        'de-AT,de;q=0.9,en-US;q=0.8,en;q=0.7',
        'de-AT,de;q=0.9,en;q=0.8',
        'de,en-US;q=0.9,en;q=0.8',
    ],
    relay: [                                                 // egress relay (German exit)
        'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7',
        'de-DE,de;q=0.9,en;q=0.8',
        'de,de-DE;q=0.9,en;q=0.8',
    ],
};

const DEFAULT_LOCALE = ['en-US,en;q=0.9'];

/**
 * Same account, same identity, every request, for the account's whole life — and a
 * different one for the next account, including a replacement that inherits the same
 * region. Derived from the token itself rather than its row id: ids are sequential, so
 * `id % n` hands a fresh account the exact identity of one banned a few days earlier.
 *
 * `tokenKey` must be stable per account and never the raw token — the account hash is it.
 */
export function fingerprintForToken(tokenKey: string | null, egressRoute: string): QobuzFingerprint {
    const h = hash32(tokenKey || 'unknown');
    const family = UA_FAMILIES[h % UA_FAMILIES.length];
    const version = family.versions[(h >>> 8) % family.versions.length];
    const locales = ROUTE_LOCALES[egressRoute] || DEFAULT_LOCALE;
    return {
        ua: family.ua(version),
        platform: family.platform,
        ...(family.brands ? { brands: family.brands(version) } : {}),
        // Real people in one country don't all carry an identical language list.
        lang: locales[(h >>> 16) % locales.length],
    };
}

/** Headers a real browser of that identity would send, for the direct-from-VPS path. */
export function fingerprintHeaders(fp: QobuzFingerprint): Record<string, string> {
    const headers: Record<string, string> = {
        'User-Agent': fp.ua,
        'Accept-Language': fp.lang,
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://play.qobuz.com',
        Referer: 'https://play.qobuz.com/',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
    };
    if (fp.brands) {
        headers['sec-ch-ua'] = fp.brands;
        headers['sec-ch-ua-mobile'] = '?0';
        headers['sec-ch-ua-platform'] = fp.platform;
    }
    return headers;
}
