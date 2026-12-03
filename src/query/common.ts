import type { Store } from '../core/store/store.js';
import { compactSignature, loc } from '../core/format.js';

export const DEFAULT_LIMIT = 30;

export interface SymRow {
  id: number; kind: string; name: string; fqn: string; signature: string; path: string; line: number;
  doc: string | null; parent_id: number | null; rank: number;
}

const SELECT = `SELECT s.id, s.kind, s.name, s.fqn, s.signature, show_path(f.path) AS path, s.line_start AS line, s.doc, s.parent_id, s.rank
  FROM symbols s JOIN files f ON f.id = s.file_id`;

export function symById(store: Store, id: number): SymRow | undefined {
  return store.db.prepare(`${SELECT} WHERE s.id = ?`).get(id) as SymRow | undefined;
}

/** exact fqn → exact name → fqn suffix / `Type#method` prefix. */
export function resolveSymbolArg(store: Store, symbol: string): SymRow[] {
  const q = symbol.trim();
  const tries: [string, unknown[]][] = [
    [`${SELECT} WHERE s.fqn = ? ORDER BY s.rank DESC`, [q]],
    [`${SELECT} WHERE s.name = ? ORDER BY s.rank DESC, s.fqn`, [q]],
    [`${SELECT} WHERE s.fqn LIKE ? ESCAPE '\\' OR s.fqn LIKE ? ESCAPE '\\' ORDER BY s.rank DESC, s.fqn`, [`%.${esc(q)}`, `%${esc(q)}(%`]],
  ];
  for (const [sql, args] of tries) {
    const rows = store.db.prepare(sql).all(...(args as string[])) as unknown as SymRow[];
    if (rows.length) return rows;
  }
  return [];
}

const esc = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function symLine(s: SymRow): string {
  return `${s.kind} ${s.fqn}  ${loc(s.path, s.line)}  ${compactSignature(s.signature)}`;
}

export const noMatch = (symbol: string): string => `No symbol matches "${symbol}". Try find_symbol.`;

export function ambiguous(rows: SymRow[]): string {
  return [...rows.slice(0, 10).map(symLine), 'Ambiguous: pass a fully-qualified name.'].join('\n');
}

/** Resolve to exactly one symbol, or return the message to show. */
export function oneSymbol(store: Store, symbol: string): SymRow | string {
  const rows = resolveSymbolArg(store, symbol);
  if (rows.length === 0) return noMatch(symbol);
  if (rows.length > 1) return ambiguous(rows);
  return rows[0];
}
