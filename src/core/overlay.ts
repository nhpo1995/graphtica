import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GRAPHTICA_DIR, indexDbPath, mainWorkspace, type Workspace } from './workspace.js';
import { readGitInfo } from './git.js';
import { byCodeUnit } from './format.js';
import { SCHEMA_VERSION } from './store/store.js';

/** `<overlay dir>/meta.json`: which worktree the overlay describes (P3 spec §6.1). */
export interface OverlayMeta { worktree: string; repo: string; mount: string; root: string; createdAt: string }

const META = 'meta.json';

export function readOverlayMeta(dir: string): OverlayMeta | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8')) as OverlayMeta;
    return typeof m?.worktree === 'string' && typeof m.repo === 'string' ? m : null;
  } catch {
    return null;
  }
}

/** Value of a meta key, read-only, or null (no file, no table, no row). */
function readMeta(dbFile: string, key: string): string | null {
  if (!fs.existsSync(dbFile)) return null;
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      // the CLI and the MCP server may be writing: wait like Store does instead of failing
      db.exec('PRAGMA busy_timeout = 5000');
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
      if (!hasMeta) return null;
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * Whether a complete index run has gone over the worktree of `ws` (true for the main index). Stored in the overlay
 * DB itself, so an overlay copied by a process that died before indexing is indexed by the next one.
 */
export function overlayIndexed(ws: Workspace): boolean {
  return !ws.overlay || readMeta(indexDbPath(ws), 'overlay_worktree') !== null;
}

const removeDb = (p: string) => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(p + suffix, { force: true });
};
const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Create the overlay DB of `ws` when it is missing or of an older schema: a consistent copy of the main index
 * (`VACUUM INTO` a unique temp file, then a hard link), so the next index run only parses what differs in the worktree.
 * Writes meta.json. Never writes inside the worktree (P3 spec §6.3 step 4). Returns whether this call made the DB.
 */
export function ensureOverlay(ws: Workspace): boolean {
  const ov = ws.overlay;
  if (!ov) return false;
  let created = false;
  const mainDb = indexDbPath(mainWorkspace(ws.root));
  if (readMeta(mainDb, 'indexed_at') === null) throw new Error(`No index yet. Run \`graphtica index\` in ${ws.root}.`);
  fs.mkdirSync(ov.dir, { recursive: true });
  const target = indexDbPath(ws);
  const v = readMeta(target, 'schema_version');
  // a newer schema is left for openStore to refuse (IndexVersionError)
  if (v !== null && Number(v) < SCHEMA_VERSION) removeDb(target);
  if (!fs.existsSync(target)) {
    const tmp = path.join(ov.dir, `index.db.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
    try {
      const db = new DatabaseSync(mainDb, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec(`VACUUM INTO ${sqlString(tmp)}`);
      } finally {
        db.close();
      }
      // link, not rename: rename would replace a copy another process already opened (POSIX); EEXIST = it won
      try {
        fs.linkSync(tmp, target);
        created = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    } catch (e) {
      if (!fs.existsSync(target)) throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  if (readOverlayMeta(ov.dir) === null) {
    const meta: OverlayMeta = { worktree: ov.worktree, repo: ov.repo, mount: ov.mount, root: ws.root, createdAt: new Date().toISOString() };
    fs.writeFileSync(path.join(ov.dir, META), JSON.stringify(meta, null, 2) + '\n');
  }
  return created;
}

export interface OverlayEntry { key: string; dir: string; meta: OverlayMeta | null; bytes: number }

function sizeOf(dir: string): number {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        total += fs.statSync(path.join(dir, name)).size;
      } catch { /* gone meanwhile */ }
    }
  } catch { /* gone */ }
  return total;
}

/** Overlay indexes under `<root>/.graphtica/worktrees/`, sorted by key. */
export function listOverlays(root: string): OverlayEntry[] {
  const base = path.join(root, GRAPHTICA_DIR, 'worktrees');
  let names: string[];
  try {
    names = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return names.sort(byCodeUnit).map((key) => {
    const dir = path.join(base, key);
    return { key, dir, meta: readOverlayMeta(dir), bytes: sizeOf(dir) };
  });
}

/** Whether the overlay still describes a live linked worktree of the same repo. */
function isLive(meta: OverlayMeta | null): boolean {
  if (meta === null) return false;
  const git = readGitInfo(meta.worktree);
  return git !== null && git.kind === 'worktree' && git.mainWorktree !== null && path.resolve(git.mainWorktree) === path.resolve(meta.repo);
}

const isYoung = (dir: string): boolean => {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs < 60_000;
  } catch {
    return false;
  }
};

/** Delete overlays whose worktree is gone (or no longer a worktree of that repo); returns their keys (spec §6.8). */
export function pruneOverlays(root: string): string[] {
  const removed: string[] = [];
  for (const o of listOverlays(root)) {
    if (isLive(o.meta)) continue;
    // no meta.json yet: maybe another process is creating it right now
    if (o.meta === null && isYoung(o.dir)) continue;
    try {
      fs.rmSync(o.dir, { recursive: true, force: true });
      removed.push(o.key);
    } catch { /* in use on Windows: the next run tries again */ }
  }
  return removed;
}
