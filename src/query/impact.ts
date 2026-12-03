import type { Store } from '../core/store/store.js';
import { loc, truncate } from '../core/format.js';
import { DEFAULT_LIMIT, oneSymbol, symById } from './common.js';
import { directCallers } from './call-graph.js';
import { endpointsOf } from './endpoint.js';

const MAX_LEVELS = 8;
const MAX_VISITED = 500;

interface Reached { id: number; hops: number; via: string | null }
interface Entry { group: string; hops: number; fqn: string; lines: string[] }

function startSet(store: Store, q: { file?: string; symbol?: string }): { label: string; ids: number[] } | string {
  if (q.file) {
    // worktree- or root-relative input (P3 spec §6.5): exact readings first, then a unique suffix of the raw input
    const readings = store.view.toStored(q.file);
    const f = q.file.replace(/\\/g, '/');
    let rows: { id: number; path: string }[] = [];
    for (const r of readings) {
      rows = store.db.prepare('SELECT id, show_path(path) AS path FROM files WHERE path = ?').all(r) as { id: number; path: string }[];
      if (rows.length) break;
    }
    if (!rows.length) rows = store.db.prepare("SELECT id, show_path(path) AS path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY path").all(`%/${f.replace(/[\\%_]/g, (c) => `\\${c}`)}`) as { id: number; path: string }[];
    if (!rows.length) return `No indexed file matches "${q.file}".`;
    if (rows.length > 1) return `Ambiguous file "${q.file}": ${rows.slice(0, 10).map((r) => r.path).join(', ')}`;
    const ids = (store.db.prepare("SELECT id FROM symbols WHERE file_id = ? AND kind IN ('method','constructor') ORDER BY line_start").all(rows[0].id) as { id: number }[]).map((r) => r.id);
    return { label: `${rows[0].path} (${ids.length} methods)`, ids };
  }
  if (q.symbol) {
    const s = oneSymbol(store, q.symbol);
    if (typeof s === 'string') return s;
    if (['method', 'constructor'].includes(s.kind)) return { label: s.fqn, ids: [s.id] };
    const ids = (store.db.prepare("SELECT id FROM symbols WHERE parent_id = ? AND kind IN ('method','constructor') ORDER BY line_start").all(s.id) as { id: number }[]).map((r) => r.id);
    return { label: `${s.fqn} (${ids.length} methods)`, ids };
  }
  return 'Pass file or symbol.';
}

/** Walk callers upward to endpoints, Kafka listeners and main methods, across services (spec §11 impact). */
export function impact(store: Store, q: { file?: string; symbol?: string; limit?: number; offset?: number }): string {
  const start = startSet(store, q);
  if (typeof start === 'string') return start;
  const db = store.db;
  const groupOf = db.prepare(`SELECT COALESCE(m.service_name, m.path, '(no module)') AS g FROM symbols s JOIN files f ON f.id = s.file_id
    LEFT JOIN modules m ON m.id = f.module_id WHERE s.id = ?`);
  const consumes = db.prepare(`SELECT DISTINCT c.broker, c.name FROM channels c JOIN symbols s ON s.id = ? WHERE c.direction = 'consume'
    AND (c.symbol_id = s.id OR c.symbol_id = s.parent_id) ORDER BY c.name`);
  const producers = db.prepare(`SELECT DISTINCT c.symbol_id AS id, COALESCE(m.service_name, m.path) AS svc FROM channels c LEFT JOIN modules m ON m.id = c.module_id
    WHERE c.broker = ? AND c.name = ? AND c.direction = 'produce' AND c.name != '{*}' ORDER BY svc, c.symbol_id`);
  const remoteCallers = db.prepare('SELECT DISTINCT rc.symbol_id AS id, rc.http_method, rc.path_norm FROM remote_calls rc WHERE rc.endpoint_id = ? ORDER BY rc.symbol_id');
  const isMain = db.prepare("SELECT 1 FROM symbols WHERE id = ? AND name = 'main' AND kind = 'method' AND param_types = '[\"String[]\"]'");

  const best = new Map<number, Reached>();
  let frontier: Reached[] = start.ids.map((id) => ({ id, hops: 0, via: null }));
  for (const r of frontier) best.set(r.id, r);
  const entries: Entry[] = [];
  const hopText = (r: Reached) => `(${r.hops} hop${r.hops === 1 ? '' : 's'}${r.via ? `, via ${r.via}` : ''})`;

  for (let level = 0; level <= MAX_LEVELS && frontier.length && best.size < MAX_VISITED; level++) {
    const next: Reached[] = [];
    const visit = (id: number, hops: number, via: string | null) => {
      if (best.has(id) || best.size >= MAX_VISITED) return;
      const r = { id, hops, via };
      best.set(id, r);
      next.push(r);
    };
    for (const r of frontier) {
      const s = symById(store, r.id);
      if (!s) continue;
      const group = (groupOf.get(r.id) as { g: string } | undefined)?.g ?? '?';
      const where = loc(s.path, s.line);
      let isEntry = false;
      for (const e of endpointsOf(store, r.id)) {
        isEntry = true;
        entries.push({ group, hops: r.hops, fqn: s.fqn, lines: [`${e.http_method} ${e.path_norm}  ${s.fqn}  ${where}  ${hopText(r)}`] });
        // continue upstream in the services that call this endpoint
        for (const rc of remoteCallers.all(e.id) as { id: number; http_method: string; path_norm: string }[]) {
          visit(rc.id, r.hops + 1, r.via ?? `HTTP ${rc.http_method} ${rc.path_norm}`);
        }
      }
      for (const c of consumes.all(r.id) as { broker: string; name: string }[]) {
        isEntry = true;
        const lines = [`${c.broker} consume ${c.name}  ${s.fqn}  ${where}  ${hopText(r)}`];
        for (const p of producers.all(c.broker, c.name) as { id: number; svc: string | null }[]) {
          lines.push(`  triggered by ${c.broker} ${c.name} ← ${c.name.includes('{*}') ? '~' : ''}${p.svc ?? '?'} ${symById(store, p.id)?.fqn ?? '?'}`);
        }
        entries.push({ group, hops: r.hops, fqn: s.fqn, lines });
      }
      if (isMain.get(r.id)) {
        isEntry = true;
        entries.push({ group, hops: r.hops, fqn: s.fqn, lines: [`main  ${s.fqn}  ${where}  ${hopText(r)}`] });
      }
      if (isEntry) {
        continue;
      }
      if (level === MAX_LEVELS) continue;
      for (const c of directCallers(store, r.id)) visit(c.id, r.hops + 1, r.via);
    }
    frontier = next;
  }

  if (entries.length === 0) return `No endpoint, listener or main method reaches ${start.label.replace(/ \(\d+ methods\)$/, '')} (checked ${best.size - start.ids.length} callers).`;

  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const l = groups.get(e.group) ?? [];
    l.push(e);
    groups.set(e.group, l);
  }
  const ordered = [...groups.entries()].map(([g, es]) => {
    es.sort((a, b) => a.hops - b.hops || (a.fqn < b.fqn ? -1 : a.fqn > b.fqn ? 1 : 0));
    return { g, es, min: es[0].hops };
  }).sort((a, b) => a.min - b.min || (a.g < b.g ? -1 : 1));
  const lines: string[] = [];
  for (const { g, es } of ordered) {
    lines.push(g);
    for (const e of es) for (const l of e.lines) lines.push(`  ${l}`);
  }
  return [`Impact of ${start.label}`, ...truncate(lines, q.limit ?? DEFAULT_LIMIT, q.offset ?? 0)].join('\n');
}
