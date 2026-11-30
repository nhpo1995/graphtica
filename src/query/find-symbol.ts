import type { Store } from '../core/store/store.js';
import type { SymbolKind } from '../core/types.js';
import { truncate } from '../core/format.js';
import { DEFAULT_LIMIT, symLine, type SymRow } from './common.js';

const COLUMNS = 's.id, s.kind, s.name, s.fqn, s.signature, f.path, s.line_start AS line, s.doc, s.parent_id, s.rank';
const FROM = 'symbols s JOIN files f ON f.id = s.file_id LEFT JOIN modules m ON m.id = f.module_id';

/** Prefix matches (FTS) first, then names containing the query anywhere (e.g. "Service" → UserService). */
export function findSymbol(store: Store, q: { query: string; kind?: SymbolKind; module?: string; service?: string; limit?: number; offset?: number }): string {
  const tokens = q.query.match(/[A-Za-z0-9_$]+/g) ?? [];
  if (tokens.length === 0) return `No symbol matches "${q.query}".`;
  const filters: string[] = [];
  const filterArgs: string[] = [];
  if (q.kind) {
    filters.push('s.kind = ?');
    filterArgs.push(q.kind);
  }
  if (q.module) {
    filters.push('(m.path = ? OR m.name = ?)');
    filterArgs.push(q.module, q.module);
  }
  if (q.service) {
    filters.push('m.service_name = ?');
    filterArgs.push(q.service);
  }
  const extra = filters.length ? ` AND ${filters.join(' AND ')}` : '';

  const prefix = store.db.prepare(`SELECT ${COLUMNS} FROM symbols_fts JOIN ${FROM.replace('symbols s', 'symbols s ON s.id = symbols_fts.rowid')}
      WHERE symbols_fts MATCH ?${extra} ORDER BY s.rank DESC, s.fqn`)
    .all(tokens.map((t) => `"${t}"*`).join(' AND '), ...filterArgs) as unknown as SymRow[];

  const like = tokens.map(() => "s.name LIKE ? ESCAPE '\\'").join(' AND ');
  const contains = store.db.prepare(`SELECT ${COLUMNS} FROM ${FROM} WHERE ${like}${extra} ORDER BY s.rank DESC, s.fqn`)
    .all(...tokens.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`), ...filterArgs) as unknown as SymRow[];

  const seen = new Set(prefix.map((r) => r.id));
  const rows = [...prefix, ...contains.filter((r) => !seen.has(r.id))];
  if (rows.length === 0) return `No symbol matches "${q.query}".`;
  return truncate(rows.map(symLine), q.limit ?? DEFAULT_LIMIT, q.offset ?? 0).join('\n');
}
