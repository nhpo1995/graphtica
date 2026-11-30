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
  const noQuery = stripQuery(p);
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
  const sep = url.indexOf('://');
  const scheme = sep > 0 ? url.slice(0, sep) : '';
  if (!/^[a-zA-Z][\w+.-]*$/.test(scheme)) {
    // relative or unknown base: drop a leading unknown segment
    const rest = url.startsWith(ANY_SEGMENT) ? url.slice(ANY_SEGMENT.length) : url;
    return { scheme: null, host: null, port: null, path: normalizeRaw(rest) };
  }
  const afterScheme = url.slice(sep + 3);
  const authEnd = firstIndexOf(afterScheme, '/?#');
  const authority = afterScheme.slice(0, authEnd);
  const rest = afterScheme.slice(authEnd);
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const colon = hostPort.lastIndexOf(':');
  const portText = colon < 0 ? '' : hostPort.slice(colon + 1);
  const hasPort = portText !== '' && /^\d+$/.test(portText);
  const hostText = hasPort ? hostPort.slice(0, colon) : hostPort;
  const host = hostText === '' || hostText.includes('{') ? null : hostText.toLowerCase();
  return { scheme: scheme.toLowerCase(), host, port: hasPort ? Number(portText) : null, path: normalizeRaw(rest) };
}

/** index of the first char of `chars` in s, or s.length */
function firstIndexOf(s: string, chars: string): number {
  for (let i = 0; i < s.length; i++) if (chars.includes(s[i])) return i;
  return s.length;
}

/** drop query string and fragment */
function stripQuery(p: string): string {
  return p.slice(0, firstIndexOf(p, '?#'));
}

/** Keep the raw (un-normalized) path text, only ensure leading '/' and drop query/fragment. */
function normalizeRaw(p: string): string {
  const noQuery = stripQuery(p);
  return noQuery.startsWith('/') ? noQuery : '/' + noQuery;
}
