/**
 * User-facing errors are shown as opaque codes ("Error · Code #NNN") instead of
 * raw messages. Map known error text → a stable code; anything unrecognized → #000.
 *
 * Codes are stable — don't renumber existing ones; append new categories at the end.
 */

const RULES: Array<{ code: number; test: RegExp }> = [
  { code: 1, test: /no healthy qobuz token|no tokens? available|no active token|reset tokens/i },
  { code: 2, test: /temporarily unavailable|qobuz server/i },
  // Must stay ahead of the download rule: the quota messages say "Download limit reached",
  // which would otherwise be filed as a download failure instead of a rate limit.
  { code: 3, test: /too many requests|rate.?limit|retry after|limit reached|limit exceeded|too many downloads|too quickly|please wait/i },
  { code: 4, test: /authentication required|unauthorized|please (log|sign) ?in|session expired|not authenticated/i },
  { code: 5, test: /email verification|verify your email|not verified/i },
  { code: 6, test: /not found|no results|no streamable|could ?n.?t (find|fetch|load)|could not (load|fetch)|check your token/i },
  { code: 7, test: /forbidden|access denied|blocked|not allowed|suspicious|user-agent|browser ident/i },
  { code: 8, test: /maintenance/i },
  { code: 9, test: /ffmpeg|security headers|download engine|sharedarraybuffer|webassembly|refresh the page/i },
  { code: 10, test: /discograph|download|processing|encode|\bzip\b|not ready/i },
  { code: 11, test: /invalid (bitrate|token|id|quality|request|ids)/i },
  { code: 12, test: /failed to fetch|network|timed? ?out|connection/i },
]

/** Resolve any error/message to its stable numeric category (0 = unknown). */
export function errorCodeNumber(input: unknown): number {
  const msg = extractMessage(input)
  if (!msg) return 0
  const rule = RULES.find((r) => r.test.test(msg))
  return rule ? rule.code : 0
}

/** Opaque user-facing label, e.g. "Error · Code #001". */
export function errorCode(input: unknown): string {
  return `Error · Code #${String(errorCodeNumber(input)).padStart(3, '0')}`
}

function extractMessage(input: unknown): string {
  if (input == null) return ''
  if (typeof input === 'string') return input
  const e = input as any
  return (
    e?.response?.data?.error ||
    e?.response?.data?.message ||
    e?.message ||
    (typeof e?.toString === 'function' ? e.toString() : '')
  )
}
