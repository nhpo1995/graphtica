import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store/store.js';
import type { WalkResult, WalkedFile } from './walker.js';
import { languageFor } from '../lang/registry.js';
import { GRAPHTICA_DIR } from './root.js';
import { toWorkspace, type Workspace } from './workspace.js';
import { byCodeUnit, trimTrailingSlashes } from './format.js';
// the indexer's content hash (change detection, not security): pending must compare with exactly what it stored
import { contentHash as sha1 } from './indexer.js';

/** A file whose disk state differs from the index. repo = RepoInfo.path owning it ('' = root). */
export interface PendingChange { path: string; repo: string }

const RULES = `${GRAPHTICA_DIR}/rules.yaml`;

function readMeta<T>(store: Store, key: string, fallback: T): T {
  try {
    const v = store.getMeta(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

/**
 * Files that differ from the index, without writing anything (P3 spec §5.1 step 3, manual mode; §5.9 status).
 * Sources: missing in the DB, gone from disk, or size/mtime changed and sha1 changed (touched-only files are clean).
 * A file whose size/mtime still match but whose mtime is at or after the last index start is hashed too
 * (it may have changed within the same timestamp the indexer read it — "racy clean", as in git).
 * Config / build files and `.graphtica/rules.yaml`: compared by size|mtime with meta `aux_files`.
 * `candidates` limits the check to those paths (a directory covers everything under it); absent → the whole walk.
 */
export function diffAgainstIndex(target: string | Workspace, store: Store, walked: WalkResult, candidates?: Iterable<string>): PendingChange[] {
  const root = toWorkspace(target).root;
  const only = candidates ? [...new Set([...candidates].map((p) => trimTrailingSlashes(p.replace(/\\/g, '/'))))] : null;
  // a candidate names a file or a directory (everything under it)
  const want = (p: string) => only === null || only.some((c) => c === '' || p === c || p.startsWith(c + '/'));
  const startedAt = Number(store.getMeta('index_started_at') ?? '0');
  const db = new Map(store.listFiles().map((f) => [f.path, f]));
  const aux = readMeta<Record<string, string>>(store, 'aux_files', {});
  const out = new Set<string>();

  const onDisk = new Map<string, WalkedFile>();
  for (const f of walked.files) onDisk.set(f.path, f);

  for (const f of walked.files) {
    if (!want(f.path)) continue;
    if (languageFor(f.path) === null) {
      if (aux[f.path] !== `${f.size}|${f.mtimeMs}`) out.add(f.path);
      continue;
    }
    const k = db.get(f.path);
    if (!k) {
      out.add(f.path);
      continue;
    }
    const sameStat = k.size === f.size && k.mtime === f.mtimeMs;
    if (sameStat && f.mtimeMs < startedAt) continue;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(f.absPath);
    } catch {
      out.add(f.path);
      continue;
    }
    if (sha1(buf) !== k.hash) out.add(f.path);
  }
  for (const p of db.keys()) if (!onDisk.has(p) && want(p)) out.add(p);
  for (const p of Object.keys(aux)) if (p !== RULES && !onDisk.has(p) && want(p)) out.add(p);

  if (want(RULES)) {
    let now: string | undefined;
    try {
      const st = fs.statSync(path.join(root, RULES));
      now = `${st.size}|${Math.floor(st.mtimeMs)}`;
    } catch { /* absent */ }
    if (now !== aux[RULES]) out.add(RULES);
  }

  const repos = [...walked.repos].map((r) => r.path).sort((a, b) => b.length - a.length);
  const repoOf = (p: string) => repos.find((r) => r === '' || p === r || p.startsWith(r + '/')) ?? '';
  return [...out].sort(byCodeUnit).map((p) => ({ path: p, repo: repoOf(p) }));
}
