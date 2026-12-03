import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../core/store/store.js';
import { codemapFingerprint, fingerprint } from '../core/codemap.js';
import { refStats } from '../core/indexer.js';
import { readBranch, readGitInfo } from '../core/git.js';
import { listOverlays } from '../core/overlay.js';
import type { RepoInfo } from '../core/walker.js';
import { codemapPath, toWorkspace, type Workspace } from '../core/workspace.js';

const count = (store: Store, sql: string): number => (store.db.prepare(sql).get() as { c: number }).c;

export function codemapState(target: string | Workspace, store: Store): 'fresh' | 'stale' | 'missing' {
  const p = codemapPath(toWorkspace(target));
  if (!fs.existsSync(p)) return 'missing';
  const fp = codemapFingerprint(fs.readFileSync(p, 'utf8'));
  return fp === fingerprint(store) ? 'fresh' : 'stale';
}

export interface StatusExtra {
  /** MCP only: the session folder line and, with several client roots, the roots lines */
  session?: string[];
  /** MCP only: 'freshness: auto   watch: ok' */
  header?: string;
  /** files that differ from the index, per repo path ('' = root) */
  pendingByRepo?: Map<string, number>;
  /** git checkouts under the root; when given, a repos table is printed (P3 spec §5.9) */
  repos?: RepoInfo[];
}

function readJson<T>(store: Store, key: string, fallback: T): T {
  try {
    const v = store.getMeta(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

function reposTable(store: Store, repos: RepoInfo[], pending: Map<string, number>): string[] {
  const atIndex = readJson<Record<string, string | null>>(store, 'branches_at_index', {});
  const rows = [...repos]
    .filter((r) => r.path !== '')
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((r) => ({ path: r.path, name: r.path, branch: readBranch(r.gitDir) ?? '-' }));
  const rootRepo = repos.find((r) => r.path === '');
  rows.push({ path: '', name: '(root)', branch: rootRepo ? readBranch(rootRepo.gitDir) ?? '-' : '-' });
  const w1 = Math.max(...rows.map((r) => r.name.length));
  const w2 = Math.max(...rows.map((r) => r.branch.length));
  const lines = rows.map((r) => {
    const n = pending.get(r.path) ?? 0;
    const was = atIndex[r.path];
    const moved = was && r.branch !== '-' && was !== r.branch ? ` (indexed on ${was})` : '';
    const state = n > 0 ? `${n} files changed since last index` : 'up to date';
    return `  ${r.name.padEnd(w1)}   ${r.branch.padEnd(w2)}   ${state}${moved}`;
  });
  return ['repos:', ...lines];
}

/** Main index only: the worktree overlays kept under .graphtica/worktrees/ (P3 spec §6.8). */
function overlayLines(ws: Workspace): string[] {
  if (ws.overlay) return [];
  const list = listOverlays(ws.root);
  if (list.length === 0) return [];
  return ['worktree overlays:', ...list.map((o) => `  ${o.key}  ${o.meta?.worktree ?? '?'}  ${(o.bytes / 1024 / 1024).toFixed(1)} MB`)];
}

/** First status lines: which index answers (P3 spec §6.6, §6.7). */
export function indexLines(ws: Workspace): string[] {
  if (!ws.overlay) return [`index: main  ${ws.root}`];
  const ov = ws.overlay;
  const git = readGitInfo(ov.worktree);
  const branch = (git && readBranch(git.gitDir)) ?? '-';
  return [`worktree: ${ov.worktree} (branch ${branch}) overlay of ${ws.root}, mount ${ov.mount || '(root)'}`, `codemap: ${codemapPath(ws)}`];
}

export function status(target: string | Workspace, store: Store, extra: StatusExtra = {}): string {
  const ws = toWorkspace(target);
  const root = ws.root;
  const r = refStats(store);
  const pct = r.total === 0 ? 100 : Math.round((r.resolved / r.total) * 1000) / 10;
  return [
    ...indexLines(ws),
    ...(extra.session ?? []),
    `root: ${root}`,
    `files: ${count(store, 'SELECT COUNT(*) AS c FROM files')}`,
    `modules: ${count(store, 'SELECT COUNT(*) AS c FROM modules')}`,
    `symbols: ${count(store, 'SELECT COUNT(*) AS c FROM symbols')}`,
    `refs resolved: ${r.resolved}/${r.total} (${pct}%)`,
    `parse errors: ${count(store, 'SELECT COUNT(*) AS c FROM files WHERE parse_ok = 0')}`,
    `skipped large: ${store.getMeta('skipped_large') ?? '0'}`,
    `indexed at: ${store.getMeta('indexed_at') ?? 'never'}`,
    `codemap: ${codemapState(ws, store)}`,
    `plugins: ${store.getMeta('plugins_enabled') || 'none'}`,
    `services: ${count(store, 'SELECT COUNT(*) AS c FROM modules WHERE service_name IS NOT NULL')}`,
    `endpoints: ${count(store, 'SELECT COUNT(*) AS c FROM endpoints')}`,
    `remote calls linked: ${count(store, 'SELECT COUNT(*) AS c FROM remote_calls WHERE endpoint_id IS NOT NULL')}/${count(store, 'SELECT COUNT(*) AS c FROM remote_calls')}`,
    `channels: ${count(store, 'SELECT COUNT(*) AS c FROM channels')}`,
    ...(JSON.parse(store.getMeta('openapi_missing') ?? '[]') as string[]).map(
      (m) => `warning: ${m} uses openapi-generator but no generated sources are indexed — build the project to index them`),
    ...readJson<string[]>(store, 'bare_conflicts', []).map(
      (c) => `warning: several checkouts of ${c} under the root — none indexed; keep one checkout or open the session in it`),
    ...overlayLines(ws),
    ...(extra.header ? [extra.header] : []),
    ...(extra.repos ? reposTable(store, extra.repos, extra.pendingByRepo ?? new Map()) : []),
  ].join('\n');
}
