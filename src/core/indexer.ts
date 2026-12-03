import crypto from 'node:crypto';
import fs from 'node:fs';
import { GRAPHTICA_DIR } from './root.js';
import { codemapPath, indexDbPath, toWorkspace, type Workspace } from './workspace.js';
import { walk, type WalkedFile, type WalkResult } from './walker.js';
import { readBranch } from './git.js';
import { discoverModules, moduleForFile } from './modules.js';
import { openStore, type Store } from './store/store.js';
import { resolveSites } from './resolve.js';
import { createSymbolIndex, TYPE_KINDS, type StoreSymbolIndex } from './symbol-index.js';
import { allLanguages, languageFor } from '../lang/registry.js';
import type { IndexedSymbol } from './types.js';
import { GRAPHTICA_VERSION } from './version.js';
import { computeRanks } from './rank.js';
import { writeCodemap } from './codemap.js';
import path from 'node:path';
import { fileRules, isConfigFile } from './file-rules.js';
import { frameworkFingerprint, runFrameworks } from './framework.js';

export { GRAPHTICA_VERSION } from './version.js';

export interface IndexStats {
  added: number; changed: number; removed: number; unchanged: number; parseErrors: number;
  skippedLarge: number; refsTotal: number; refsResolved: number; ms: number;
}

export interface IndexOptions {
  onlyPaths?: string[];
  full?: boolean;
  profile?: string;
  /** use this walk instead of walking (the refresher's in-memory snapshot) */
  walked?: WalkResult;
  /** 'eager' (default): PageRank + CODEMAP after a change; 'lazy': defer them (meta derived_dirty = '1') */
  derived?: 'eager' | 'lazy';
  /** ms epoch: when the DB stays locked by another writer, retry until then, then throw IndexBusyError */
  deadline?: number;
}

/** Another process held the write lock past the caller's deadline. */
export class IndexBusyError extends Error {
  constructor() {
    super('index is busy (another graphtica process is writing)');
    this.name = 'IndexBusyError';
  }
}

const isBusy = (e: unknown): boolean => {
  const x = e as { errcode?: number; message?: string };
  return x?.errcode === 5 || x?.errcode === 6 || /database is (locked|busy)/i.test(x?.message ?? '');
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `fn`; while another writer holds the DB, retry until `deadline` (none = fail at once), then IndexBusyError. */
async function retryWhileBusy(fn: () => void, deadline: number | undefined): Promise<void> {
  for (;;) {
    try {
      fn();
      return;
    } catch (e) {
      if (!isBusy(e) || deadline === undefined) throw e;
      if (Date.now() >= deadline) throw new IndexBusyError();
      await sleep(50);
    }
  }
}

/** size|mtime of every walked non-source file (config, build) and the user rules file. */
function auxFiles(root: string, w: WalkResult): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of w.files) if (languageFor(f.path) === null) out[f.path] = `${f.size}|${f.mtimeMs}`;
  const rules = `${GRAPHTICA_DIR}/rules.yaml`;
  try {
    const st = fs.statSync(path.join(root, rules));
    out[rules] = `${st.size}|${Math.floor(st.mtimeMs)}`;
  } catch { /* no user rules */ }
  return out;
}

const sha1 = (buf: Buffer): string => crypto.createHash('sha1').update(buf).digest('hex');
/** Content fingerprint stored in files.hash (change detection only). */
export { sha1 as contentHash };
const lastSegment = (t: string): string => t.slice(t.lastIndexOf('.') + 1);

let initialized = false;
async function initLanguages(): Promise<void> {
  if (initialized) return;
  for (const l of allLanguages) await l.init();
  initialized = true;
}

function syncModules(store: Store, ws: Workspace, files: WalkedFile[]) {
  const mods = discoverModules(ws, files);
  const ids = new Map<string, number>();
  // parents first so parent ids exist
  for (const m of [...mods].sort((a, b) => a.path.length - b.path.length)) {
    ids.set(m.path, store.upsertModule({ name: m.name, path: m.path, buildTool: m.buildTool, parentPath: m.parentPath }));
  }
  for (const m of mods) store.setModuleDeps(ids.get(m.path)!, m.dependsOnPaths.map((p) => ids.get(p)!).filter((x) => x !== undefined));
  const keep = new Set(mods.map((m) => m.path));
  for (const row of store.listModules()) if (!keep.has(row.path)) store.db.prepare('DELETE FROM modules WHERE id = ?').run(row.id);
  return { mods, ids };
}

function recomputeOverrides(store: Store, changedFileIds: number[], extraTypeIds: number[] = [], shared?: StoreSymbolIndex): void {
  store.db.prepare("DELETE FROM refs WHERE kind = 'overrides' AND target_id IS NULL").run();
  if (changedFileIds.length === 0 && extraTypeIds.length === 0) return;
  const index = shared ?? createSymbolIndex(store);
  const placeholders = changedFileIds.map(() => '?').join(',');
  const changedTypes = changedFileIds.length === 0 ? [] : (store.db.prepare(`SELECT id FROM symbols WHERE file_id IN (${placeholders}) AND kind IN ('class','interface','enum','record','annotation')`)
    .all(...changedFileIds) as { id: number }[]).map((r) => r.id);
  for (const id of extraTypeIds) if (!changedTypes.includes(id)) changedTypes.push(id);
  const affected = new Set<number>(changedTypes);
  // subtypes (transitively) of changed types
  let frontier = changedTypes;
  const subStmt = store.db.prepare("SELECT DISTINCT src_id FROM refs WHERE kind IN ('extends','implements') AND target_id = ?");
  while (frontier.length) {
    const next: number[] = [];
    for (const t of frontier) {
      for (const r of subStmt.all(t) as { src_id: number }[]) {
        if (!affected.has(r.src_id)) {
          affected.add(r.src_id);
          next.push(r.src_id);
        }
      }
    }
    frontier = next;
  }
  const methodsOf = store.db.prepare("SELECT id FROM symbols WHERE parent_id = ? AND kind = 'method'");
  const delOv = store.db.prepare("DELETE FROM refs WHERE kind = 'overrides' AND src_id = ?");
  const insOv = store.db.prepare("INSERT INTO refs(src_id, kind, target_name, target_id, line, confidence, resolved) VALUES (?, 'overrides', ?, ?, ?, 1, 1)");
  const setSite = store.db.prepare('UPDATE refs SET site_id = id WHERE id = ?');
  const lineOf = store.db.prepare('SELECT line_start FROM symbols WHERE id = ?');
  const sig = (m: IndexedSymbol) => `${m.name}(${(m.paramTypes ?? []).map(lastSegment).join(',')})`;

  for (const typeId of affected) {
    const t = index.byId(typeId);
    if (!t || !TYPE_KINDS.has(t.kind)) continue;
    // ancestors, nearest first, excluding self
    const ancestors: number[] = [];
    const seen = new Set<number>([typeId]);
    let level = index.supertypes(typeId);
    while (level.length) {
      const next: number[] = [];
      for (const a of level) {
        if (seen.has(a)) continue;
        seen.add(a);
        ancestors.push(a);
        next.push(...index.supertypes(a));
      }
      level = next;
    }
    for (const { id } of methodsOf.all(typeId) as { id: number }[]) {
      delOv.run(id);
      const m = index.byId(id);
      if (!m) continue;
      for (const a of ancestors) {
        for (const sm of index.members(a, m.name)) {
          if (sm.kind !== 'method' || sig(sm) !== sig(m)) continue;
          const line = (lineOf.get(id) as { line_start: number }).line_start;
          const r = insOv.run(id, sm.name, sm.id, line);
          setSite.run(r.lastInsertRowid);
        }
      }
    }
  }
}

export function refStats(store: Store): { total: number; resolved: number } {
  const r = store.db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN target_id IS NOT NULL
        OR (receiver_type IS NOT NULL AND receiver_type NOT IN (SELECT fqn FROM symbols)) THEN 1 ELSE 0 END) AS resolved
    FROM refs WHERE id = site_id AND kind != 'overrides'`).get() as { total: number; resolved: number | null };
  return { total: r.total, resolved: r.resolved ?? 0 };
}

export async function indexWorkspace(target: string | Workspace, opts: IndexOptions = {}): Promise<IndexStats> {
  const t0 = Date.now();
  await initLanguages();
  const ws = toWorkspace(target);
  const root = ws.root;
  const store = openStore(indexDbPath(ws));
  try {
    const stats: IndexStats = { added: 0, changed: 0, removed: 0, unchanged: 0, parseErrors: 0, skippedLarge: 0, refsTotal: 0, refsResolved: 0, ms: 0 };

    const rules = fileRules();
    // taken before any file is read: a file modified after this stays pending even if this run read it (manual mode)
    const startedAt = Date.now();
    const w = opts.walked ?? await walk(ws, rules);
    stats.skippedLarge = w.skippedLarge.length;
    const sources = w.files.filter((f) => languageFor(f.path) !== null);
    const only = opts.onlyPaths ? new Set(opts.onlyPaths.map((p) => p.replace(/\\/g, '/'))) : null;

    let moduleGraphChanged = false;
    let frameworkRan = false;
    const run = () => store.tx(() => {
    store.setMeta('root_name', path.basename(path.resolve(root)));
    stats.added = stats.changed = stats.removed = stats.unchanged = stats.parseErrors = 0;
    // the diff runs inside the write transaction, so a second writer sees this run's hashes and parses nothing again
    const known = opts.full ? new Map<string, ReturnType<Store['listFiles']>[number]>() : new Map(store.listFiles().map((f) => [f.path, f]));
    const toAdd: WalkedFile[] = [];
    const toChange: { f: WalkedFile; buf: Buffer }[] = [];
    const toRemove: string[] = [];
    const seen = new Set<string>();

    for (const f of sources) {
      seen.add(f.path);
      const k = known.get(f.path);
      if (only && !only.has(f.path)) {
        if (k) stats.unchanged++;
        continue;
      }
      if (!k) {
        toAdd.push(f);
        continue;
      }
      if (k.size === f.size && k.mtime === f.mtimeMs) {
        stats.unchanged++;
        continue;
      }
      let buf: Buffer;
      try {
        buf = fs.readFileSync(f.absPath);
      } catch {
        continue;
      }
      if (sha1(buf) === k.hash) {
        store.db.prepare('UPDATE files SET mtime = ?, size = ? WHERE path = ?').run(f.mtimeMs, f.size, f.path);
        stats.unchanged++;
      } else {
        toChange.push({ f, buf });
      }
    }
    for (const p of known.keys()) {
      if (seen.has(p)) continue;
      if (only && !only.has(p)) continue;
      toRemove.push(p);
    }

      // --full: wipe inside the same transaction so a failure keeps the previous index
      if (opts.full) store.db.exec('DELETE FROM files; DELETE FROM module_deps; DELETE FROM modules;');
      const { mods, ids } = syncModules(store, ws, w.files);
      const moduleIdOf = (p: string): number | null => {
        const m = moduleForFile(mods, p);
        return m ? ids.get(m.path) ?? null : null;
      };
      const setMod = store.db.prepare('UPDATE files SET module_id = ? WHERE path = ?');
      for (const f of sources) if (known.has(f.path)) setMod.run(moduleIdOf(f.path), f.path);

      // module graph changes (pom/gradle edits) change type-resolution preferences everywhere
      const moduleFp = mods.map((m) => `${m.path}|${m.name}|${m.dependsOnPaths.join(',')}|${m.externalDeps.join(',')}|${m.openApiGenerator}`).join('\n');
      const prevModuleFp = store.getMeta('module_fp');
      const modulesChanged = prevModuleFp !== null && prevModuleFp !== moduleFp;
      store.setMeta('module_fp', moduleFp);

      const deleting = [...toRemove, ...toChange.map((c) => c.f.path)];
      // types defined in files being deleted, plus their subtypes (transitively): calls whose receiver is one of
      // these types may now resolve differently (new override, changed supertype, removed type)
      const typeFqns = new Set<string>();
      const subtypeIds = new Set<number>();
      if (deleting.length) {
        const typesIn = store.db.prepare(`SELECT s.id, s.fqn FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = ? AND s.kind IN ('class','interface','enum','record','annotation')`);
        const subsOf = store.db.prepare(`SELECT s.id, s.fqn FROM refs r JOIN symbols s ON s.id = r.src_id
          WHERE r.kind IN ('extends','implements') AND r.target_id = ?`);
        let frontier: number[] = [];
        for (const p of deleting) {
          for (const t of typesIn.all(p) as { id: number; fqn: string }[]) {
            typeFqns.add(t.fqn);
            frontier.push(t.id);
          }
        }
        const seen = new Set(frontier);
        while (frontier.length) {
          const next: number[] = [];
          for (const id of frontier) {
            for (const s of subsOf.all(id) as { id: number; fqn: string }[]) {
              typeFqns.add(s.fqn);
              if (!seen.has(s.id)) {
                seen.add(s.id);
                subtypeIds.add(s.id);
                next.push(s.id);
              }
            }
          }
          frontier = next;
        }
      }

      // refs elsewhere pointing into files being deleted → re-resolve their whole source symbol (covers chained calls)
      const affectedSrc = new Set<number>();
      if (deleting.length) {
        const stmt = store.db.prepare(`SELECT r.src_id AS src FROM refs r JOIN symbols t ON t.id = r.target_id JOIN files tf ON tf.id = t.file_id
          JOIN symbols s ON s.id = r.src_id JOIN files sf ON sf.id = s.file_id WHERE tf.path = ? AND sf.path != tf.path AND r.kind != 'overrides'`);
        const del = new Set(deleting);
        for (const p of deleting) {
          for (const r of stmt.all(p) as { src: number }[]) affectedSrc.add(r.src);
        }
        // drop sources that live in files being deleted
        const fileOfSym = store.db.prepare('SELECT f.path AS path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?');
        for (const s of [...affectedSrc]) {
          const row = fileOfSym.get(s) as { path: string } | undefined;
          if (!row || del.has(row.path)) affectedSrc.delete(s);
        }
      }
      for (const p of deleting) store.deleteFile(p);
      stats.removed = toRemove.length;

      const newSites: number[] = [];
      const insertedNames = new Set<string>();
      const changedFileIds: number[] = [];
      const ingest = (f: WalkedFile, buf: Buffer) => {
        const lang = languageFor(f.path)!;
        const source = buf.toString('utf8');
        const loc = source.split('\n').length;
        let x;
        try {
          x = lang.extract(f.path, source);
        } catch {
          x = null;
        }
        const parseOk = x?.parseOk ?? false;
        if (!parseOk) stats.parseErrors++;
        const fid = store.insertFile({ moduleId: moduleIdOf(f.path), path: f.path, lang: lang.id, hash: sha1(buf), mtime: f.mtimeMs, size: f.size, loc, parseOk, generated: f.generated });
        changedFileIds.push(fid);
        if (!x) return;
        const r = store.insertExtracted(fid, x);
        for (const n of r.insertedNames) insertedNames.add(n);
        for (const row of store.db.prepare('SELECT r.id FROM refs r JOIN symbols s ON s.id = r.src_id WHERE s.file_id = ? AND r.id = r.site_id').all(fid) as { id: number }[]) {
          newSites.push(row.id);
        }
      };
      for (const f of toAdd) {
        let buf: Buffer;
        try {
          buf = fs.readFileSync(f.absPath);
        } catch {
          continue;
        }
        ingest(f, buf);
        stats.added++;
      }
      for (const c of toChange) {
        ingest(c.f, c.buf);
        stats.changed++;
      }

      // re-resolve set
      if (modulesChanged) {
        const index = resolveSites(store, 'all');
        recomputeOverrides(store, (store.db.prepare('SELECT id FROM files').all() as { id: number }[]).map((r) => r.id), [], index);
        moduleGraphChanged = true;
      } else {
        const sites = new Set<number>(newSites);
        const srcSites = store.db.prepare("SELECT id FROM refs WHERE src_id = ? AND id = site_id AND kind != 'overrides'");
        for (const s of affectedSrc) for (const r of srcSites.all(s) as { id: number }[]) sites.add(r.id);
        // types (re)defined in this run: anything that names them may now bind differently (e.g. shadowing a wildcard import)
        const insertedTypeNames = new Set<string>();
        if (changedFileIds.length) {
          const typeRows = store.db.prepare(`SELECT name, fqn FROM symbols WHERE file_id IN (${changedFileIds.map(() => '?').join(',')})
            AND kind IN ('class','interface','enum','record','annotation')`).all(...changedFileIds) as { name: string; fqn: string }[];
          for (const t of typeRows) {
            insertedTypeNames.add(t.name);
            typeFqns.add(t.fqn);
          }
        }
        const candidates = store.db.prepare("SELECT id, kind, target_id, target_name, receiver_type FROM refs WHERE resolved = 1 AND id = site_id AND kind != 'overrides'")
          .all() as { id: number; kind: string; target_id: number | null; target_name: string; receiver_type: string | null }[];
        for (const r of candidates) {
          const tn = lastSegment(r.target_name);
          if (r.target_id === null && (insertedNames.has(r.target_name) || insertedNames.has(tn))) sites.add(r.id);
          else if (r.kind !== 'call' && insertedTypeNames.has(tn)) sites.add(r.id);
          else if (r.receiver_type !== null && (typeFqns.has(r.receiver_type) || insertedTypeNames.has(lastSegment(r.receiver_type)))) sites.add(r.id);
        }
        const index = sites.size ? resolveSites(store, [...sites]) : undefined;
        recomputeOverrides(store, changedFileIds, [...subtypeIds], index);
      }
      // framework layer: recomputed fully whenever sources, modules, config, user rules or profile changed
      const configWalked = w.files.filter((f) => isConfigFile(rules, f.path.slice(f.path.lastIndexOf('/') + 1)));
      const ffp = frameworkFingerprint(ws, configWalked, opts.profile);
      if (modulesChanged || stats.added + stats.changed + stats.removed > 0 || store.getMeta('framework_fp') !== ffp) {
        runFrameworks(store, ws, configWalked.map((f) => f.path), { profile: opts.profile, modules: mods });
        store.setMeta('framework_fp', ffp);
        frameworkRan = true;
      }
      // build files declare an OpenAPI generator but no generated sources exist yet (spec §7.3)
      const genCount = store.db.prepare('SELECT COUNT(*) AS c FROM files WHERE module_id = ? AND generated = 1');
      const openapiMissing = mods.filter((m) => m.openApiGenerator && (genCount.get(ids.get(m.path)!) as { c: number }).c === 0).map((m) => m.path || '(root)');
      store.setMeta('openapi_missing', JSON.stringify(openapiMissing));
      store.setMeta('indexed_at', new Date().toISOString());
      // a complete run over the worktree: the overlay no longer describes the main checkout (see overlayIndexed)
      if (ws.overlay && only === null) store.setMeta('overlay_worktree', ws.overlay.worktree);
      store.setMeta('graphtica_version', GRAPHTICA_VERSION);
      store.setMeta('skipped_large', String(stats.skippedLarge));
      store.setMeta('index_started_at', String(startedAt));
      store.setMeta('aux_files', JSON.stringify(auxFiles(root, w)));
      store.setMeta('branches_at_index', JSON.stringify(Object.fromEntries(w.repos.map((r) => [r.path, readBranch(r.gitDir)]))));
      store.setMeta('bare_conflicts', JSON.stringify(w.bareConflicts));
      if (opts.derived === 'lazy' && (moduleGraphChanged || frameworkRan || stats.added + stats.changed + stats.removed > 0)) {
        store.setMeta('derived_dirty', '1');
      }
    });
    await retryWhileBusy(run, opts.deadline);

    const anyChange = moduleGraphChanged || frameworkRan || stats.added + stats.changed + stats.removed > 0;
    if (opts.derived !== 'lazy') {
      await retryWhileBusy(() => {
        const dirty = anyChange || store.getMeta('derived_dirty') === '1';
        if (dirty) computeRanks(store);
        if (dirty || !fs.existsSync(codemapPath(ws))) writeCodemap(ws, store);
        store.setMeta('derived_dirty', '0');
      }, opts.deadline);
    }
    // lazy runs answer tool calls: the resolve-rate summary is only for the CLI and status
    if (opts.derived !== 'lazy') {
      const rs = refStats(store);
      stats.refsTotal = rs.total;
      stats.refsResolved = rs.resolved;
    }
    stats.ms = Date.now() - t0;
    return stats;
  } finally {
    store.close();
  }
}
