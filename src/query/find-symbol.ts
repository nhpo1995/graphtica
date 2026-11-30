import type { Store } from '../core/store/store.js';
import type { SymbolKind } from '../core/types.js';
import { truncate } from '../core/format.js';
import { DEFAULT_LIMIT, symLine, type SymRow } from './common.js';

export function findSymbol(store: Store, q: { query: string; kind?: SymbolKind; module?: string; limit?: number; offset?: number }): string {
  const tokens = q.query.match(/[A-Za-z0-9_$]+/g) ?? [];
  if (tokens.length === 0) return `No symbol matches "${q.query}".`;
  const match = tokens.map((t) => `"${t}"*`).join(' AND ');
  const where = ['symbols_fts MATCH ?'];
  const args: (string | number)[] = [match];
  if (q.kind) {
    where.push('s.kind = ?');
    args.push(q.kind);
  }
  if (q.module) {
    where.push('(m.path = ? OR m.name = ?)');
    args.push(q.module, q.module);
  }
  const rows = store.db.prepare(`SELECT s.id, s.kind, s.name, s.fqn, s.signature, f.path, s.line_start AS line, s.doc, s.parent_id, s.rank
      FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.rowid JOIN files f ON f.id = s.file_id LEFT JOIN modules m ON m.id = f.module_id
      WHERE ${where.join(' AND ')} ORDER BY s.rank DESC, s.fqn`).all(...args) as unknown as SymRow[];
  if (rows.length === 0) return `No symbol matches "${q.query}".`;
  return truncate(rows.map(symLine), q.limit ?? DEFAULT_LIMIT, q.offset ?? 0).join('\n');
}
