import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Extracted } from '../types.js';
import { identityView, type PathView } from '../workspace.js';

export const SCHEMA_VERSION = 2;

function loadSchema(): string {
  return fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
}

function storedVersion(db: DatabaseSync): string | null {
  const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!t) return null;
  const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined;
  return row?.value ?? null;
}

function removeDbFiles(p: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(p + suffix, { force: true });
}

/** The index was built by a newer Graphtica: it is left alone instead of being deleted (backlog, P3a review). */
export class IndexVersionError extends Error {
  constructor(dbPath: string, readonly stored: number) {
    super(`Index at ${dbPath} was built by a newer Graphtica (schema ${stored}); upgrade graphtica or delete .graphtica/.`);
    this.name = 'IndexVersionError';
  }
}

export function openStore(dbPath: string): Store {
  let db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    const v = storedVersion(db);
    if (v !== null && Number(v) > SCHEMA_VERSION) {
      db.close();
      throw new IndexVersionError(dbPath, Number(v));
    }
    if (v !== null && v !== String(SCHEMA_VERSION)) {
      db.close();
      removeDbFiles(dbPath);
      db = new DatabaseSync(dbPath);
    }
  }
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(loadSchema());
  const store = new Store(db);
  // queries print file paths through show_path(), so an overlay can show them relative to its worktree (P3 spec §6.5)
  db.function('show_path', { deterministic: true }, (p) => (typeof p === 'string' ? store.view.show(p) : p));
  if (store.getMeta('schema_version') === null) store.setMeta('schema_version', String(SCHEMA_VERSION));
  return store;
}

export interface FileRow { id: number; path: string; hash: string; mtime: number; size: number }
export interface ModuleRow { id: number; name: string; path: string; buildTool: string | null; parentId: number | null }
export interface NewFile {
  moduleId: number | null; path: string; lang: string; hash: string; mtime: number; size: number;
  loc: number; parseOk: boolean; generated: boolean;
}

export class Store {
  /** how stored paths are shown and parsed; set by the MCP server / CLI for an overlay */
  view: PathView = identityView;

  constructor(public db: DatabaseSync) {}

  close(): void {
    this.db.close();
  }

  private txDepth = 0;

  /** Reentrant: nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  upsertModule(m: { name: string; path: string; buildTool: string | null; parentPath: string | null }): number {
    const parent = m.parentPath === null ? null
      : (this.db.prepare('SELECT id FROM modules WHERE path = ?').get(m.parentPath) as { id: number } | undefined)?.id ?? null;
    this.db.prepare(`INSERT INTO modules(name, path, build_tool, parent_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET name = excluded.name, build_tool = excluded.build_tool, parent_id = excluded.parent_id`)
      .run(m.name, m.path, m.buildTool, parent);
    return (this.db.prepare('SELECT id FROM modules WHERE path = ?').get(m.path) as { id: number }).id;
  }

  setModuleDeps(moduleId: number, dependsOn: number[]): void {
    this.db.prepare('DELETE FROM module_deps WHERE module_id = ?').run(moduleId);
    const ins = this.db.prepare('INSERT INTO module_deps(module_id, depends_on_id) VALUES (?, ?)');
    for (const d of dependsOn) ins.run(moduleId, d);
  }

  listModules(): ModuleRow[] {
    return (this.db.prepare('SELECT id, name, path, build_tool, parent_id FROM modules ORDER BY path').all() as any[])
      .map((r) => ({ id: r.id, name: r.name, path: r.path, buildTool: r.build_tool, parentId: r.parent_id }));
  }

  listFiles(): FileRow[] {
    return this.db.prepare('SELECT id, path, hash, mtime, size FROM files ORDER BY path').all() as unknown as FileRow[];
  }

  deleteFile(path: string): void {
    this.db.prepare('DELETE FROM files WHERE path = ?').run(path);
  }

  insertFile(f: NewFile): number {
    const r = this.db.prepare(`INSERT INTO files(module_id, path, lang, hash, mtime, size, loc, parse_ok, generated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.moduleId, f.path, f.lang, f.hash, f.mtime, f.size, f.loc, f.parseOk ? 1 : 0, f.generated ? 1 : 0);
    return Number(r.lastInsertRowid);
  }

  insertExtracted(fileId: number, x: Extracted): { localToId: Map<number, number>; insertedNames: Set<string> } {
    const localToId = new Map<number, number>();
    const insertedNames = new Set<string>();
    this.db.prepare('INSERT INTO file_context(file_id, package, imports_json) VALUES (?, ?, ?)')
      .run(fileId, x.context.packageName, JSON.stringify(x.context));
    const insSym = this.db.prepare(`INSERT INTO symbols(file_id, parent_id, kind, name, fqn, signature, modifiers, line_start, line_end, doc, type_ref, param_types)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const s of x.symbols) {
      const parent = s.parentLocalId === null ? null : localToId.get(s.parentLocalId) ?? null;
      const r = insSym.run(fileId, parent, s.kind, s.name, s.fqn, s.signature, s.modifiers.join(' '), s.lineStart, s.lineEnd,
        s.doc, s.typeRef, s.paramTypes === null ? null : JSON.stringify(s.paramTypes));
      localToId.set(s.localId, Number(r.lastInsertRowid));
      insertedNames.add(s.name);
    }
    const insAnn = this.db.prepare('INSERT INTO annotations(symbol_id, name, args_json) VALUES (?, ?, ?)');
    for (const a of x.annotations) {
      const id = localToId.get(a.symbolLocalId);
      if (id !== undefined) insAnn.run(id, a.name, JSON.stringify(a.args));
    }
    const insRef = this.db.prepare(`INSERT INTO refs(src_id, kind, target_name, line, call_json, args_json, resolved)
      VALUES (?, ?, ?, ?, ?, ?, 0)`);
    const setSite = this.db.prepare('UPDATE refs SET site_id = id WHERE id = ?');
    for (const r of x.refs) {
      const src = localToId.get(r.srcLocalId);
      if (src === undefined) continue;
      const res = insRef.run(src, r.kind, r.targetName, r.line, r.call ? JSON.stringify(r.call) : null, r.args ? JSON.stringify(r.args) : null);
      setSite.run(res.lastInsertRowid);
    }
    const insCom = this.db.prepare('INSERT INTO comments(file_id, line_start, line_end, kind, col_start, col_end) VALUES (?, ?, ?, ?, ?, ?)');
    for (const c of x.comments) insCom.run(fileId, c.lineStart, c.lineEnd, c.kind, c.colStart, c.colEnd);
    const insConst = this.db.prepare('INSERT INTO constants(symbol_id, value, value_expr) VALUES (?, ?, ?)');
    for (const c of x.constants) {
      const id = localToId.get(c.symbolLocalId);
      if (id !== undefined) insConst.run(id, c.value, c.valueExpr);
    }
    return { localToId, insertedNames };
  }
}
