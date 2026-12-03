import type { Store } from '../core/store/store.js';
import { loc } from '../core/format.js';

const SECTION = 10;

interface Scope { title: string; where: string; args: (string | number)[] }

function scopeOf(store: Store, q: { module?: string; path?: string }): Scope | string {
  if (q.module) {
    type Row = { id: number; path: string; name: string; service_name: string | null; port: number | null };
    const rows = store.db.prepare('SELECT id, path, name, service_name, port FROM modules WHERE path = ? OR name = ? OR service_name = ? ORDER BY path')
      .all(q.module, q.module, q.module) as unknown as Row[];
    // an exact path wins; several modules sharing a name or service name are listed, never picked (A1)
    const exact = rows.filter((r) => r.path === q.module);
    const pick = exact.length === 1 ? exact : rows;
    if (pick.length > 1) {
      return [`Several modules match "${q.module}"; pass path (module=<path>) to choose:`,
        ...pick.map((r) => `  ${r.path === '' ? '(root)' : r.path}  ${r.name}${r.service_name ? `  service ${r.service_name}` : ''}`)].join('\n');
    }
    const m = pick[0];
    if (!m) return `No module matches "${q.module}".`;
    const svc = m.service_name ? `, service ${m.service_name} :${m.port ?? '?'}` : '';
    return { title: `Module ${m.name}  (${m.path === '' ? '(root)' : m.path}/${svc})`, where: 'f.module_id = ?', args: [m.id] };
  }
  if (q.path) {
    // the first reading of the input (worktree- or root-relative) that holds indexed files (P3 spec §6.5)
    const count = (p: string) => (store.db.prepare("SELECT COUNT(*) AS c FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\'")
      .get(p, `${p.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`) as { c: number }).c;
    const p = store.view.toStored(q.path).find((c) => count(c) > 0);
    if (p === undefined) return `No indexed file under "${q.path}".`;
    const esc = p.replace(/[\\%_]/g, (c) => `\\${c}`);
    const n = count(p);
    return { title: `Directory ${store.view.show(p)}/  (${n} files)`, where: "(f.path = ? OR f.path LIKE ? ESCAPE '\\')", args: [p, `${esc}/%`] };
  }
  return 'Pass module (path, name or service) or path (a directory).';
}

export function moduleOverview(store: Store, q: { module?: string; path?: string; limit?: number }): string {
  const sc = scopeOf(store, q);
  if (typeof sc === 'string') return sc;
  const max = Math.min(q.limit ?? SECTION, SECTION * 5);
  const db = store.db;
  const out: string[] = [sc.title];
  const section = (title: string, lines: string[]) => {
    if (!lines.length) return;
    out.push(title, ...lines.slice(0, max).map((l) => `  ${l}`));
    if (lines.length > max) out.push(`  … ${lines.length - max} more`);
  };

  const types = db.prepare(`SELECT s.id, s.kind, s.fqn, show_path(f.path) AS path, s.line_start AS line,
      s.rank + COALESCE((SELECT SUM(m.rank) FROM symbols m WHERE m.parent_id = s.id), 0) AS score
    FROM symbols s JOIN files f ON f.id = s.file_id
    WHERE ${sc.where} AND s.kind IN ('class','interface','enum','record','annotation') ORDER BY score DESC, s.fqn`).all(...sc.args) as any[];
  const incoming = db.prepare(`SELECT COUNT(*) AS c FROM refs r JOIN symbols t ON t.id = r.target_id JOIN symbols s ON s.id = r.src_id
    WHERE (t.id = ? OR t.parent_id = ?) AND r.kind NOT IN ('import','overrides') AND s.id != ? AND COALESCE(s.parent_id, -1) != ?`);
  section('Key types', types.map((t) => {
    const c = (incoming.get(t.id, t.id, t.id, t.id) as { c: number }).c;
    return `${t.kind} ${t.fqn}  ${loc(t.path, t.line)}${c ? `  ← ${c}` : ''}`;
  }));

  section('Endpoints', (db.prepare(`SELECT e.http_method, e.path_norm, s.fqn, f.path, s.line_start AS line FROM endpoints e
    JOIN symbols s ON s.id = e.symbol_id JOIN files f ON f.id = s.file_id WHERE ${sc.where} ORDER BY e.path_norm, e.http_method`).all(...sc.args) as any[])
    .map((e) => `${e.http_method} ${e.path_norm}  ${e.fqn}  ${loc(e.path, e.line)}`));

  section('Entities', (db.prepare(`SELECT s.fqn, e.table_name, show_path(f.path) AS path, s.line_start AS line FROM entities e
    JOIN symbols s ON s.id = e.symbol_id JOIN files f ON f.id = s.file_id WHERE ${sc.where} ORDER BY s.fqn`).all(...sc.args) as any[])
    .map((e) => `${e.fqn}  ${e.table_name}  ${loc(e.path, e.line)}`));

  section('Remote calls', (db.prepare(`SELECT rc.http_method, rc.target_service, rc.path_norm, rc.line, rc.confidence, s.fqn, f.path,
      (SELECT es.fqn FROM endpoints e JOIN symbols es ON es.id = e.symbol_id WHERE e.id = rc.endpoint_id) AS handler
    FROM remote_calls rc JOIN symbols s ON s.id = rc.symbol_id JOIN files f ON f.id = s.file_id WHERE ${sc.where} ORDER BY f.path, rc.line`).all(...sc.args) as any[])
    .map((r) => `${r.http_method} ${r.target_service ?? '?'} ${r.path_norm ?? '?'}  ${r.fqn}  ${loc(r.path, r.line)}${r.handler ? `  ⇒ ${r.confidence < 1 ? '~' : ''}${r.handler}` : ''}`));

  section('Channels', (db.prepare(`SELECT c.broker, c.direction, c.name, c.line, s.fqn, show_path(f.path) AS path FROM channels c
    JOIN symbols s ON s.id = c.symbol_id JOIN files f ON f.id = s.file_id WHERE ${sc.where} ORDER BY c.direction, c.name, s.fqn`).all(...sc.args) as any[])
    .map((c) => `${c.broker} ${c.direction} ${c.name}  ${c.fqn}  ${loc(c.path, c.line)}`));

  return out.join('\n');
}
