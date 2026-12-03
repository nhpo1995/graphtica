import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { indexDbPath, mainWorkspace, type Workspace } from './workspace.js';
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

const removeDb = (p: string) => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(p + suffix, { force: true });
};
const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Create the overlay DB of `ws` when it is missing or of an older schema: a consistent copy of the main index
 * (`VACUUM INTO` a unique temp file, then rename), so the next index run only parses what differs in the worktree.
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
        db.exec(`VACUUM INTO ${sqlString(tmp)}`);
      } finally {
        db.close();
      }
      // another process may have won the race: keep its copy
      if (fs.existsSync(target)) fs.rmSync(tmp, { force: true });
      else {
        fs.renameSync(tmp, target);
        created = true;
      }
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(target)) throw e;
    }
  }
  if (readOverlayMeta(ov.dir) === null) {
    const meta: OverlayMeta = { worktree: ov.worktree, repo: ov.repo, mount: ov.mount, root: ws.root, createdAt: new Date().toISOString() };
    fs.writeFileSync(path.join(ov.dir, META), JSON.stringify(meta, null, 2) + '\n');
  }
  return created;
}
