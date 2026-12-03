import fs from 'node:fs';
import path from 'node:path';
import { readGitInfo } from './git.js';
import { GRAPHTICA_DIR, mainWorkspace, overlayFor, type Workspace } from './workspace.js';

export { GRAPHTICA_DIR } from './workspace.js';

export class NoRootError extends Error {
  constructor(dir: string) {
    super(`No Graphtica index found from ${dir}. Run \`graphtica init\` in your workspace root (the parent folder of your repos).`);
    this.name = 'NoRootError';
  }
}

/** Nearest ancestor (including startDir) containing .graphtica/. */
export function findRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, GRAPHTICA_DIR);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export class WorktreeError extends Error {
  constructor(readonly worktree: string, readonly repo: string, readonly root: string) {
    super(`This folder is a git worktree of ${repo}; the index at ${root} describes another checkout. Graphtica support for worktrees is coming (P3b).`);
    this.name = 'WorktreeError';
  }
}

function hasGraphticaDir(dir: string): boolean {
  const candidate = path.join(dir, GRAPHTICA_DIR);
  return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();
}

/**
 * Workspace for a command or tool call started in `startDir` (P3 spec §6.3).
 * Walking up, the first `.graphtica/` gives the main workspace. A linked worktree met before it gives an overlay:
 * the root is looked up from the worktree's main checkout, and the mount is that checkout. A worktree of a bare
 * repo has no main checkout and is walked past like a plain folder (P3a: its single checkout is in the main index).
 */
export function resolveWorkspace(startDir: string): Workspace {
  let dir = path.resolve(startDir);
  for (;;) {
    if (hasGraphticaDir(dir)) return mainWorkspace(dir);
    const git = readGitInfo(dir);
    if (git !== null && git.kind === 'worktree' && git.mainWorktree !== null) {
      const root = findRoot(git.mainWorktree);
      if (root === null) throw new NoRootError(path.resolve(startDir));
      return { root, overlay: overlayFor(root, dir, git.mainWorktree) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new NoRootError(path.resolve(startDir));
    dir = parent;
  }
}

/** Main root for `startDir`; a worktree is reported as a WorktreeError until overlays are answered (P3b, Task 7). */
export function resolveRoot(startDir: string): string {
  const ws = resolveWorkspace(startDir);
  if (ws.overlay) throw new WorktreeError(ws.overlay.worktree, ws.overlay.repo, ws.root);
  return ws.root;
}

export function requireRoot(startDir: string): string {
  return resolveRoot(startDir);
}

export function initRoot(dir: string): { root: string; created: boolean } {
  const root = path.resolve(dir);
  const p = path.join(root, GRAPHTICA_DIR);
  const created = !fs.existsSync(p);
  fs.mkdirSync(p, { recursive: true });
  return { root, created };
}

export function dbPath(root: string): string {
  return path.join(root, GRAPHTICA_DIR, 'index.db');
}
