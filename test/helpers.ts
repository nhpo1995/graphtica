import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'graphtica-test-'));
}

export function copyFixture(name: string): string {
  const src = path.join(here, 'fixtures', name);
  if (!fs.existsSync(src)) throw new Error(`fixture not found: ${name}`);
  const dest = path.join(tmpDir(), name);
  fs.cpSync(src, dest, { recursive: true });
  return dest;
}

export function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

/** Deterministic dump of every framework concept (for golden / incremental-equals-full tests). */
export async function dumpConcepts(root: string): Promise<string[]> {
  const { openStore } = await import('../src/core/store/store.js');
  const { dbPath } = await import('../src/core/root.js');
  const s = openStore(dbPath(root));
  try {
    return conceptRows(s);
  } finally {
    s.close();
  }
}

function conceptRows(s: { db: { prepare(sql: string): { all(): unknown[] } } }): string[] {
  {
    const q = (sql: string) => s.db.prepare(sql).all() as any[];
    return [
      ...q("SELECT path, service_name, port, context_path FROM modules WHERE service_name IS NOT NULL").map((r) => `service ${r.path} ${r.service_name} ${r.port} ${r.context_path}`),
      ...q('SELECT e.http_method, e.path_norm, s.fqn FROM endpoints e JOIN symbols s ON s.id = e.symbol_id').map((r) => `endpoint ${r.http_method} ${r.path_norm} ${r.fqn}`),
      ...q('SELECT s.fqn, e.table_name FROM entities e JOIN symbols s ON s.id = e.symbol_id').map((r) => `entity ${r.fqn} ${r.table_name}`),
      ...q('SELECT s.fqn, t.key, t.value FROM tags t JOIN symbols s ON s.id = t.symbol_id').map((r) => `tag ${r.fqn} ${r.key}=${r.value}`),
      ...q('SELECT s.fqn, c.broker, c.direction, c.name, c.line FROM channels c JOIN symbols s ON s.id = c.symbol_id').map((r) => `channel ${r.fqn} ${r.broker} ${r.direction} ${r.name} ${r.line}`),
      ...q(`SELECT s.fqn, r.client, r.http_method, r.target_service, r.path_norm, r.variants_json, r.line, r.confidence, es.fqn AS ep
        FROM remote_calls r JOIN symbols s ON s.id = r.symbol_id LEFT JOIN endpoints e ON e.id = r.endpoint_id LEFT JOIN symbols es ON es.id = e.symbol_id`)
        .map((r) => `remote ${r.fqn} ${r.client} ${r.http_method} ${r.target_service} ${r.path_norm} ${r.variants_json} ${r.line} ${r.confidence} -> ${r.ep}`),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

/** Files, modules, symbols, refs and every concept of an index DB (for "overlay = full" tests). */
export async function dumpIndexDb(dbFile: string): Promise<string[]> {
  const { openStore } = await import('../src/core/store/store.js');
  const s = openStore(dbFile);
  try {
    const q = (sql: string) => s.db.prepare(sql).all() as any[];
    return [
      ...q('SELECT path, hash, size, parse_ok FROM files').map((r) => `file ${r.path} ${r.hash} ${r.size} ${r.parse_ok}`),
      ...q('SELECT m.path, m.name, m.build_tool, (SELECT group_concat(d.path) FROM module_deps md JOIN modules d ON d.id = md.depends_on_id WHERE md.module_id = m.id) AS deps FROM modules m')
        .map((r) => `module ${r.path} ${r.name} ${r.build_tool} [${r.deps ?? ''}]`),
      ...q('SELECT s.kind, s.fqn, f.path, s.line_start, s.line_end FROM symbols s JOIN files f ON f.id = s.file_id').map((r) => `symbol ${r.kind} ${r.fqn} ${r.path}:${r.line_start}-${r.line_end}`),
      ...q(`SELECT s.fqn AS src, r.kind, r.target_name, t.fqn AS target, r.line, r.confidence, r.receiver_type FROM refs r
        JOIN symbols s ON s.id = r.src_id LEFT JOIN symbols t ON t.id = r.target_id`)
        .map((r) => `ref ${r.src} -${r.kind}-> ${r.target ?? `?${r.target_name}`} @${r.line} ${r.confidence} ${r.receiver_type ?? ''}`),
      ...conceptRows(s),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } finally {
    s.close();
  }
}
