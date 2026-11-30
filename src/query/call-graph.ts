import type { Store } from '../core/store/store.js';
import { loc, truncate } from '../core/format.js';
import { DEFAULT_LIMIT, oneSymbol, symById } from './common.js';

const MAX_DEPTH = 3;

interface Edge { id: number; confidence: number; via: string | null }

function directCallers(store: Store, id: number): Edge[] {
  const out: Edge[] = [];
  const call = store.db.prepare("SELECT src_id AS id, MAX(confidence) AS c FROM refs WHERE kind = 'call' AND target_id = ? GROUP BY src_id ORDER BY src_id");
  for (const r of call.all(id) as { id: number; c: number }[]) out.push({ id: r.id, confidence: r.c, via: null });
  const overridden = store.db.prepare("SELECT target_id AS id FROM refs WHERE kind = 'overrides' AND src_id = ? AND target_id IS NOT NULL").all(id) as { id: number }[];
  for (const o of overridden) {
    const viaFqn = symById(store, o.id)?.fqn ?? null;
    for (const r of call.all(o.id) as { id: number; c: number }[]) {
      if (!out.some((e) => e.id === r.id)) out.push({ id: r.id, confidence: r.c, via: viaFqn });
    }
  }
  return out;
}

function directCallees(store: Store, id: number): Edge[] {
  return (store.db.prepare("SELECT target_id AS id, MAX(confidence) AS c FROM refs WHERE kind = 'call' AND src_id = ? AND target_id IS NOT NULL GROUP BY target_id ORDER BY MIN(line)")
    .all(id) as { id: number; c: number }[]).map((r) => ({ id: r.id, confidence: r.c, via: null }));
}

function tree(store: Store, rootId: number, depth: number, next: (id: number) => Edge[]): string[] {
  const lines: string[] = [];
  const seen = new Set<number>([rootId]);
  const walk = (id: number, level: number) => {
    if (level > depth) return;
    for (const e of next(id)) {
      const s = symById(store, e.id);
      if (!s) continue;
      lines.push(`${'  '.repeat(level - 1)}${e.confidence < 1 ? '~' : ''}${s.fqn}  ${loc(s.path, s.line)}${e.via ? ` (via ${e.via})` : ''}`);
      if (!seen.has(e.id)) {
        seen.add(e.id);
        walk(e.id, level + 1);
      }
    }
  };
  walk(rootId, 1);
  return lines;
}

function run(store: Store, q: { symbol: string; depth?: number; limit?: number }, dir: 'callers' | 'callees'): string {
  const s = oneSymbol(store, q.symbol);
  if (typeof s === 'string') return s;
  const depth = Math.min(Math.max(q.depth ?? 1, 1), MAX_DEPTH);
  const lines = tree(store, s.id, depth, (id) => (dir === 'callers' ? directCallers(store, id) : directCallees(store, id)));
  if (lines.length === 0) return `No ${dir} found for ${s.fqn}.`;
  return truncate(lines, q.limit ?? DEFAULT_LIMIT).join('\n');
}

export function callers(store: Store, q: { symbol: string; depth?: number; limit?: number }): string {
  return run(store, q, 'callers');
}

export function callees(store: Store, q: { symbol: string; depth?: number; limit?: number }): string {
  return run(store, q, 'callees');
}

export { directCallers, directCallees };
