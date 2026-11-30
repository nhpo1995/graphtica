/** Path / URL helpers shared by framework plugins and the linker (spec §7.5). */

export const ANY_SEGMENT = '{*}';

/** Replace `{...}` (nested braces allowed, e.g. `{id:\d{3}}`) with `{*}`. */
function replaceBraces(s: string): string {
  let out = '';
  let depth = 0;
  for (const ch of s) {
    if (ch === '{') {
      if (depth === 0) out += ANY_SEGMENT;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/** `{id}`, `{id:\d+}`, `:id`, `<int:id>` → `{*}`; leading '/', no trailing '/', '//' collapsed, query/fragment dropped. */
export function normalizePath(p: string): string {
  const noQuery = p.replace(/[?#].*$/, '');
  const segs = replaceBraces(noQuery).split('/').filter((s) => s !== '').map((s) => {
    if (s.startsWith(':')) return ANY_SEGMENT;
    return s.replace(/<[^<>]*>/g, ANY_SEGMENT);
  });
  return '/' + segs.join('/');
}

export function joinPaths(...parts: (string | null | undefined)[]): string {
  return normalizePath(parts.filter((p): p is string => typeof p === 'string' && p !== '').join('/'));
}

export interface ParsedUrl { scheme: string | null; host: string | null; port: number | null; path: string }

/** Parses without the URL class so `{*}` placeholders survive. Unknown host (`{*}`) → host null. */
export function parseUrl(url: string): ParsedUrl {
  const m = url.match(/^([a-zA-Z][\w+.-]*):\/\/([^/?#]*)(.*)$/);
  if (!m) {
    // relative or unknown base: drop a leading unknown segment
    const rest = url.startsWith(ANY_SEGMENT) ? url.slice(ANY_SEGMENT.length) : url;
    return { scheme: null, host: null, port: null, path: normalizeRaw(rest) };
  }
  const [, scheme, authority, rest] = m;
  const hostPort = authority.replace(/^[^@]*@/, '');
  const hp = hostPort.match(/^(.*?)(?::(\d+))?$/)!;
  const host = hp[1] === '' || hp[1].includes('{') ? null : hp[1].toLowerCase();
  return { scheme: scheme.toLowerCase(), host, port: hp[2] ? Number(hp[2]) : null, path: normalizeRaw(rest) };
}

/** Keep the raw (un-normalized) path text, only ensure leading '/' and drop query/fragment. */
function normalizeRaw(p: string): string {
  const noQuery = p.replace(/[?#].*$/, '');
  return noQuery.startsWith('/') ? noQuery : '/' + noQuery;
}
