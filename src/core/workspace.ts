import crypto from 'node:crypto';
import path from 'node:path';

export const GRAPHTICA_DIR = '.graphtica';

/**
 * An overlay index for a linked git worktree W of repo R (P3 spec §6): the main workspace with the files of R's
 * main checkout (the mount) replaced by W's. Stored paths stay relative to the main root.
 */
export interface Overlay {
  /** overlayKey(worktree) */
  key: string;
  /** absolute W */
  worktree: string;
  /** absolute main checkout of R */
  repo: string;
  /** stored path of R's main checkout; '' = the root itself */
  mount: string;
  /** absolute <root>/.graphtica/worktrees/<key>: overlay index.db, meta.json, CODEMAP.md */
  dir: string;
}

/** What a command or tool call works on: the main index of `root`, or an overlay of it. */
export interface Workspace {
  /** main root, absolute: holds .graphtica/ (rules.yaml, config.json, the main index) */
  root: string;
  overlay: Overlay | null;
}

export function mainWorkspace(root: string): Workspace {
  return { root: path.resolve(root), overlay: null };
}

/** `<basename(W)>-<6 hex of sha1(W)>`; W normalised (resolved, `/`, lower-cased on Windows) so spellings agree. */
export function overlayKey(worktreeAbs: string): string {
  let norm = path.resolve(worktreeAbs).replace(/\\/g, '/');
  if (process.platform === 'win32') norm = norm.toLowerCase();
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 6);
  return `${path.basename(path.resolve(worktreeAbs))}-${hash}`;
}

export function overlayFor(root: string, worktree: string, repo: string): Overlay {
  const absRoot = path.resolve(root);
  const key = overlayKey(worktree);
  return {
    key,
    worktree: path.resolve(worktree),
    repo: path.resolve(repo),
    mount: path.relative(absRoot, path.resolve(repo)).replace(/\\/g, '/'),
    dir: path.join(absRoot, GRAPHTICA_DIR, 'worktrees', key),
  };
}

export function indexDbPath(ws: Workspace): string {
  return ws.overlay ? path.join(ws.overlay.dir, 'index.db') : path.join(ws.root, GRAPHTICA_DIR, 'index.db');
}

export function codemapPath(ws: Workspace): string {
  return ws.overlay ? path.join(ws.overlay.dir, 'CODEMAP.md') : path.join(ws.root, 'CODEMAP.md');
}

export function toWorkspace(x: string | Workspace): Workspace {
  return typeof x === 'string' ? mainWorkspace(x) : x;
}
