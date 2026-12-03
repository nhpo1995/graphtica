import type { Store } from '../core/store/store.js';
import { loc, truncate } from '../core/format.js';
import { normalizePath } from '../core/paths.js';
import { DEFAULT_LIMIT, resolveSymbolArg, symById } from './common.js';
import { directCallees } from './call-graph.js';

const MAX_DEPTH = 4;
const MAX_LIST = 10;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'ANY']);

export interface EndpointRow { id: number; symbol_id: number; http_method: string; path: string; path_norm: string; service: string | null }

const EP_SELECT = `SELECT e.id, e.symbol_id, e.http_method, e.path, e.path_norm, COALESCE(m.service_name, m.path) AS service
  FROM endpoints e LEFT JOIN modules m ON m.id = e.module_id`;

/** Endpoints handled by a symbol (shared with impact / module_overview). */
export function endpointsOf(store: Store, symbolId: number): EndpointRow[] {
  return store.db.prepare(`${EP_SELECT} WHERE e.symbol_id = ? ORDER BY e.path_norm, e.http_method`).all(symbolId) as unknown as EndpointRow[];
}

export function endpointHeader(store: Store, e: EndpointRow): string {
  const h = symById(store, e.symbol_id);
  return `${e.http_method} ${e.path_norm}  ${e.service ?? '?'}  ${h?.fqn ?? '?'}${h ? `  ${loc(h.path, h.line)}` : ''}`;
}

function findEndpoints(store: Store, query: string): EndpointRow[] {
  const q = query.trim();
  const sp = q.search(/\s/);
  const head = sp < 0 ? '' : q.slice(0, sp).toUpperCase();
  const method = HTTP_METHODS.has(head) ? head : null;
  const rest = method ? q.slice(sp).trim() : q;
  const methodOk = (e: EndpointRow) => method === null || e.http_method === method || e.http_method === 'ANY';
  const order = ' ORDER BY e.path_norm, e.http_method, e.id';
  if (rest.startsWith('/')) {
    const exact = (store.db.prepare(`${EP_SELECT} WHERE e.path_norm = ?${order}`).all(normalizePath(rest)) as unknown as EndpointRow[]).filter(methodOk);
    if (exact.length) return exact;
    const like = `%${rest.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return (store.db.prepare(`${EP_SELECT} WHERE e.path_norm LIKE ? ESCAPE '\\' OR e.path LIKE ? ESCAPE '\\'${order}`).all(like, like) as unknown as EndpointRow[]).filter(methodOk);
  }
  const out: EndpointRow[] = [];
  for (const s of resolveSymbolArg(store, rest)) out.push(...endpointsOf(store, s.id).filter(methodOk));
  return out;
}

/** Tree renderer shared by the endpoint tool: callees with impl expansion, repo leaves, remote hops, kafka. */
class ChainPrinter {
  private readonly lines: string[] = [];
  private readonly seen = new Set<number>();
  private readonly overriders;
  private readonly parentKind;
  private readonly kindOf;
  private readonly repoCalls;
  private readonly remotes;
  private readonly produces;
  private readonly consumers;

  constructor(private readonly store: Store) {
    const db = store.db;
    this.overriders = db.prepare("SELECT src_id AS id FROM refs WHERE kind = 'overrides' AND target_id = ? ORDER BY src_id");
    this.parentKind = db.prepare('SELECT p.kind FROM symbols s JOIN symbols p ON p.id = s.parent_id WHERE s.id = ?');
    this.kindOf = db.prepare('SELECT kind FROM symbols WHERE id = ?');
    this.repoCalls = db.prepare(`SELECT DISTINCT r.receiver_type, r.target_name, r.line, show_path(f.path) AS path FROM refs r
      JOIN symbols s ON s.id = r.src_id JOIN files f ON f.id = s.file_id
      WHERE r.src_id = ? AND r.kind = 'call' AND r.target_id IS NULL AND r.receiver_type IN (
        SELECT t.fqn FROM tags g JOIN symbols t ON t.id = g.symbol_id WHERE g.key = 'stereotype' AND g.value = 'repository')
      ORDER BY r.line, r.target_name`);
    this.remotes = db.prepare(`SELECT rc.http_method, rc.target_service, rc.path_norm, rc.confidence, e.symbol_id AS handler,
        COALESCE(m.service_name, m.path) AS service FROM remote_calls rc
      LEFT JOIN endpoints e ON e.id = rc.endpoint_id LEFT JOIN modules m ON m.id = e.module_id WHERE rc.symbol_id = ? ORDER BY rc.line, rc.id`);
    this.produces = db.prepare("SELECT DISTINCT broker, name FROM channels WHERE symbol_id = ? AND direction = 'produce' ORDER BY line, name");
    this.consumers = db.prepare(`SELECT DISTINCT c.symbol_id AS id, COALESCE(m.service_name, m.path) AS service FROM channels c
      LEFT JOIN modules m ON m.id = c.module_id WHERE c.broker = ? AND c.name = ? AND c.direction = 'consume' AND c.name != '{*}' ORDER BY c.symbol_id`);
  }

  private symText(id: number): string {
    const s = symById(this.store, id);
    return s ? `${s.fqn}  ${loc(s.path, s.line)}` : `#${id}`;
  }

  private push(level: number, text: string): void {
    this.lines.push(`${'  '.repeat(level)}${text}`);
  }

  /** callee ids, interface methods replaced by their implementations */
  private next(id: number): { id: number; confidence: number; implOf: string | null }[] {
    const out: { id: number; confidence: number; implOf: string | null }[] = [];
    for (const e of directCallees(this.store, id)) {
      // constructors / DTO instantiation are noise in a request chain
      if ((this.kindOf.get(e.id) as { kind: string } | undefined)?.kind !== 'method') continue;
      const pk = (this.parentKind.get(e.id) as { kind: string } | undefined)?.kind;
      const impls = pk === 'interface' ? (this.overriders.all(e.id) as { id: number }[]) : [];
      if (impls.length) {
        const viaFqn = symById(this.store, e.id)?.fqn ?? null;
        for (const i of impls) out.push({ id: i.id, confidence: Math.min(e.confidence, 1 / impls.length), implOf: viaFqn });
      } else {
        out.push({ id: e.id, confidence: e.confidence, implOf: null });
      }
    }
    return out;
  }

  /** annotations of one printed node, then its children */
  node(id: number, level: number): void {
    const expand = !this.seen.has(id);
    this.seen.add(id);
    for (const r of this.repoCalls.all(id) as { receiver_type: string; target_name: string; line: number; path: string }[]) {
      this.push(level, `[repo] ${r.receiver_type.slice(r.receiver_type.lastIndexOf('.') + 1)}.${r.target_name}  ${loc(r.path, r.line)}`);
    }
    for (const rc of this.remotes.all(id) as { http_method: string; target_service: string | null; path_norm: string | null; confidence: number; handler: number | null; service: string | null }[]) {
      const head = `→ HTTP ${rc.http_method} ${rc.target_service ?? '?'} ${rc.path_norm ?? '?'}`;
      if (rc.handler === null) {
        this.push(level, head);
        continue;
      }
      const h = symById(this.store, rc.handler);
      this.push(level, `${head}  ⇒ ${rc.confidence < 1 ? '~' : ''}${rc.service ?? '?'} ${h ? `${h.fqn}  ${loc(h.path, h.line)}` : '?'}`);
      if (expand && level < MAX_DEPTH) this.children(rc.handler, level + 1);
    }
    for (const p of this.produces.all(id) as { broker: string; name: string }[]) {
      this.push(level, `→ ${p.broker} produce ${p.name}`);
      for (const c of this.consumers.all(p.broker, p.name) as { id: number; service: string | null }[]) {
        this.push(level + 1, `⇒ consumed by ${p.name.includes('{*}') ? '~' : ''}${c.service ?? '?'} ${this.symText(c.id)}`);
      }
    }
    if (expand && level <= MAX_DEPTH) this.children(id, level);
  }

  private children(id: number, level: number): void {
    if (level > MAX_DEPTH) return;
    for (const c of this.next(id)) {
      this.push(level, `${c.confidence < 1 ? '~' : ''}${this.symText(c.id)}${c.implOf ? `  (impl of ${c.implOf})` : ''}`);
      this.node(c.id, level + 1);
    }
  }

  render(e: EndpointRow): void {
    this.lines.push(endpointHeader(this.store, e));
    this.node(e.symbol_id, 1);
  }

  get output(): string[] {
    return this.lines;
  }
}

export function endpoint(store: Store, q: { query: string; limit?: number; offset?: number }): string {
  const eps = findEndpoints(store, q.query);
  if (eps.length === 0) return `No endpoint matches "${q.query}".`;
  const limit = q.limit ?? DEFAULT_LIMIT;
  if (eps.length > MAX_LIST) return truncate(eps.map((e) => endpointHeader(store, e)), limit, q.offset ?? 0).join('\n');
  const p = new ChainPrinter(store);
  for (const e of eps) p.render(e);
  return truncate(p.output, limit, q.offset ?? 0).join('\n');
}
