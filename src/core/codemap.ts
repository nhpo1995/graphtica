import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store/store.js';
import { compactSignature, estimateTokens } from './format.js';
import { GRAPHTICA_VERSION } from './version.js';
import { httpTargets, listServices, type ServiceRow } from '../query/service-map.js';
import { codemapPath, pathView, toWorkspace, type Workspace } from './workspace.js';

export const DEFAULT_BUDGET_TOKENS = 2000;
const MAX_METHODS = 5;
const MAX_ENDPOINTS = 15;
const TOOLS_P1 = 'find_symbol, symbol_context, callers, callees, search';
const TOOLS_P2 = 'endpoint, service_map, impact, module_overview, find_symbol, symbol_context, callers, callees, search';

export function fingerprint(store: Store): string {
  const rows = store.db.prepare('SELECT path, hash FROM files ORDER BY path').all() as { path: string; hash: string }[];
  const h = crypto.createHash('sha1');
  for (const r of rows) h.update(`${r.path}\t${r.hash}\n`);
  // config, build files, user rules and profile feed services/ports/endpoints in the map too (backlog: config-only edits)
  h.update(`framework\t${store.getMeta('framework_fp') ?? ''}\nmodules\t${store.getMeta('module_fp') ?? ''}\n`);
  return h.digest('hex').slice(0, 12);
}

/** Extract the fingerprint from a CODEMAP header line, or null. */
export function codemapFingerprint(md: string): string | null {
  return md.match(/^<!-- graphtica v\S+ fingerprint:([0-9a-f]+) -->/)?.[1] ?? null;
}

interface TypeRow { id: number; kind: string; fqn: string; signature: string; path: string; line: number; generated: number; score: number; pkg: string; module_id: number | null }
interface TypeEntry { generated: boolean; text: string; moduleId: number | null }

function moduleSection(store: Store, title = '## Modules', onlyNonServices = false): string[] {
  const mods = store.db.prepare(`SELECT m.id, m.path, (SELECT COUNT(*) FROM files f WHERE f.module_id = m.id) AS files FROM modules m
    ${onlyNonServices ? 'WHERE m.service_name IS NULL' : ''} ORDER BY m.path`).all() as any[];
  const depsOf = store.db.prepare('SELECT d.path AS path FROM module_deps md JOIN modules d ON d.id = md.depends_on_id WHERE md.module_id = ? ORDER BY d.path');
  const lines = [title];
  for (const m of mods) {
    const deps = (depsOf.all(m.id) as { path: string }[]).map((d) => d.path || '(root)');
    lines.push(`${m.path || '(root)'}  ${m.files} files${deps.length ? `  → depends on ${deps.join(', ')}` : ''}`);
  }
  const orphans = (store.db.prepare('SELECT COUNT(*) AS c FROM files WHERE module_id IS NULL').get() as { c: number }).c;
  if (orphans) lines.push(`(no module)  ${orphans} files`);
  return lines;
}

function typeEntries(store: Store): TypeEntry[] {
  const types = store.db.prepare(`SELECT s.id, s.kind, s.fqn, s.signature, show_path(f.path) AS path, s.line_start AS line, f.generated, fc.package AS pkg, f.module_id,
      s.rank + COALESCE((SELECT SUM(m.rank) FROM symbols m WHERE m.parent_id = s.id), 0) AS score
    FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN file_context fc ON fc.file_id = f.id
    WHERE s.kind IN ('class','interface','enum','record','annotation')`).all() as unknown as TypeRow[];
  types.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
  const incoming = store.db.prepare(`SELECT COUNT(*) AS c FROM refs r JOIN symbols t ON t.id = r.target_id JOIN symbols s ON s.id = r.src_id
    WHERE (t.id = ? OR t.parent_id = ?) AND r.kind NOT IN ('import','overrides') AND s.id != ? AND COALESCE(s.parent_id, -1) != ?`);
  const methods = store.db.prepare("SELECT signature FROM symbols WHERE parent_id = ? AND kind IN ('method','constructor') ORDER BY rank DESC, line_start LIMIT ?");
  return types.map((t) => {
    const c = (incoming.get(t.id, t.id, t.id, t.id) as { c: number }).c;
    const lines = [`${t.path}:${t.line}${c ? `  ← ${c}` : ''}`, `  ${compactSignature(t.signature)}`];
    for (const m of methods.all(t.id, MAX_METHODS) as { signature: string }[]) lines.push(`    ${compactSignature(m.signature)}`);
    return { generated: t.generated === 1, text: lines.join('\n'), moduleId: t.module_id };
  });
}

const nonGeneratedFirst = (xs: TypeEntry[]): TypeEntry[] => [...xs.filter((x) => !x.generated), ...xs.filter((x) => x.generated)];

/** `com.x.OrderController#create(OrderRequest)` → `OrderController#create` */
function shortHandler(fqn: string): string {
  const [type, method] = fqn.split('#');
  return `${type.slice(type.lastIndexOf('.') + 1)}#${(method ?? '').split('(')[0]}`;
}

/** Greedy fill: append items while the estimate stays within budget. */
function fill(out: string, items: string[], budget: number): { out: string; stopped: boolean } {
  for (const it of items) {
    const candidate = `${out}\n${it}`;
    if (estimateTokens(candidate) > budget) return { out, stopped: true };
    out = candidate;
  }
  return { out, stopped: false };
}

function servicesTable(store: Store, services: ServiceRow[]): string[] {
  const db = store.db;
  const epCount = db.prepare('SELECT COUNT(*) AS c FROM endpoints WHERE module_id = ?');
  const produced = db.prepare("SELECT DISTINCT name FROM channels WHERE module_id = ? AND direction = 'produce' ORDER BY name");
  const routes = db.prepare(`SELECT t.value FROM tags t JOIN symbols s ON s.id = t.symbol_id JOIN files f ON f.id = s.file_id
    WHERE f.module_id = ? AND t.key = 'gateway_route' ORDER BY t.value`);
  const table = ['## Services', '| service | port | path | endpoints | calls |', '|---|---|---|---|---|'];
  for (const sv of services) {
    const calls: string[] = [];
    const http = httpTargets(store, sv.id);
    if (http.length) calls.push(`HTTP ${http.join(', ')}`);
    const topics = (produced.all(sv.id) as { name: string }[]).map((r) => r.name);
    if (topics.length) calls.push(`kafka ${topics.join(', ')}`);
    const r = (routes.all(sv.id) as { value: string }[]).map((x) => x.value);
    if (r.length) calls.push(`routes ${r.join('; ')}`);
    table.push(`| ${sv.service} | ${sv.port ?? '-'} | ${sv.path === '' ? '(root)' : sv.path}/ | ${(epCount.get(sv.id) as { c: number }).c} | ${calls.join('; ') || '-'} |`);
  }
  return table;
}

/** spec §12: header → services table (always complete) → per-service sections (round-robin by rank) → other modules. */
function servicesCodemap(store: Store, budget: number, head: string[], services: ServiceRow[]): string {
  const db = store.db;
  let out = [...head, '', ...servicesTable(store, services)].join('\n');

  const eps = db.prepare(`SELECT e.http_method, e.path_norm, s.fqn, f.path, s.line_start AS line FROM endpoints e
    JOIN symbols s ON s.id = e.symbol_id JOIN files f ON f.id = s.file_id WHERE e.module_id = ? ORDER BY e.path_norm, e.http_method, s.fqn`);
  const ents = db.prepare(`SELECT s.name, e.table_name FROM entities e JOIN symbols s ON s.id = e.symbol_id JOIN files f ON f.id = s.file_id
    WHERE f.module_id = ? ORDER BY s.name`);
  const types = typeEntries(store);
  const serviceIds = new Set(services.map((s) => s.id));
  const queues = services.map((sv) => {
    const items: string[] = [];
    for (const e of (eps.all(sv.id) as any[]).slice(0, MAX_ENDPOINTS)) items.push(`${e.http_method} ${e.path_norm} → ${shortHandler(e.fqn)}  ${e.path}:${e.line}`);
    const en = ents.all(sv.id) as { name: string; table_name: string }[];
    if (en.length) items.push(`Entities: ${en.map((x) => `${x.name}(${x.table_name})`).join(', ')}`);
    for (const t of nonGeneratedFirst(types.filter((x) => x.moduleId === sv.id))) items.push(t.text);
    return { header: `\n## ${sv.service}`, items };
  });

  // round-robin so one large service cannot starve the others; render grouped by service
  const taken = queues.map(() => 0);
  let used = estimateTokens(out);
  let stopped = false;
  for (let round = 0; !stopped; round++) {
    let any = false;
    for (let i = 0; i < queues.length && !stopped; i++) {
      const q = queues[i];
      if (round >= q.items.length) continue;
      any = true;
      const add = (taken[i] === 0 ? estimateTokens(q.header) + 1 : 0) + estimateTokens(q.items[round]) + 1;
      if (used + add > budget) stopped = true;
      else {
        used += add;
        taken[i] = round + 1;
      }
    }
    if (!any) break;
  }
  for (let i = 0; i < queues.length; i++) {
    if (taken[i] > 0) out += `\n${queues[i].header}\n${queues[i].items.slice(0, taken[i]).join('\n')}`;
  }
  if (!stopped) {
    const others = moduleSection(store, '## Other modules', true);
    let r = { out, stopped: false };
    if (others.length > 1) r = fill(out, ['', ...others], budget);
    out = r.out;
    const rest = nonGeneratedFirst(types.filter((t) => t.moduleId === null || !serviceIds.has(t.moduleId)));
    if (!r.stopped && rest.length) out = fill(out, ['', '## Key types  (← = incoming references)', ...rest.map((t) => t.text)], budget).out;
  }
  return out + '\n';
}

export function renderCodemap(store: Store, opts: { budgetTokens?: number } = {}): string {
  const budget = opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const root = store.getMeta('root_name') ?? 'workspace';
  const nFiles = (store.db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c;
  const nMods = (store.db.prepare('SELECT COUNT(*) AS c FROM modules').get() as { c: number }).c;
  const services = listServices(store);
  const fpLine = `<!-- graphtica v${GRAPHTICA_VERSION} fingerprint:${fingerprint(store)} -->`;
  const hint = (tools: string) => `> Generated by Graphtica. If this looks stale, call the \`status\` tool or run \`graphtica index\`. Use the MCP tools (${tools}) to dig deeper.`;
  if (services.length) {
    return servicesCodemap(store, budget, [fpLine, `# CODEMAP — ${root} (${services.length} services, ${nMods} modules, ${nFiles} files)`, hint(TOOLS_P2)], services);
  }
  const head = [
    fpLine,
    `# CODEMAP — ${root} (${nFiles} files, ${nMods} modules)`,
    hint(TOOLS_P1),
    '',
    ...moduleSection(store),
    '',
    '## Key types  (← = incoming references)',
  ].join('\n');
  let out = head;
  for (const e of nonGeneratedFirst(typeEntries(store))) {
    const candidate = `${out}\n${e.text}`;
    if (estimateTokens(candidate) > budget) break;
    out = candidate;
  }
  return out + '\n';
}

export function writeCodemap(target: string | Workspace, store: Store, opts: { budgetTokens?: number } = {}): void {
  const ws = toWorkspace(target);
  // an overlay's CODEMAP shows paths as its tools do: relative to the worktree
  const prev = store.view;
  store.view = pathView(ws);
  try {
    fs.writeFileSync(codemapPath(ws), renderCodemap(store, opts));
  } finally {
    store.view = prev;
  }
}
