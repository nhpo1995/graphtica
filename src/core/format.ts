/** Deterministic string order by UTF-16 code unit (locale-independent, unlike localeCompare). */
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function loc(path: string, line: number): string {
  return `${path}:${line}`;
}

/** Slice lines by offset/limit and append a "… N more" hint when truncated. */
export function truncate(lines: string[], limit: number, offset = 0): string[] {
  const page = lines.slice(offset, offset + limit);
  const rest = lines.length - offset - page.length;
  if (rest > 0) page.push(`… ${rest} more (use limit/offset)`);
  return page;
}

export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/** Drop Java modifier keywords from a signature for compact display. */
export function compactSignature(sig: string): string {
  return sig
    .replace(/@[\w.]+(\([^)]*\))?\s*/g, '')
    .replace(/\b(public|private|protected|static|final|abstract|synchronized|native|transient|volatile|default|strictfp|sealed|non-sealed)\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** `a/b///` → `a/b`. A loop, not `/\/+$/`: that regex backtracks quadratically on long runs of slashes. */
export function trimTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end--;
  return p.slice(0, end);
}
