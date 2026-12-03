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

function hasGraphticaDir(dir: string): boolean {
  const candidate = path.join(dir, GRAPHTICA_DIR);
  return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();
}

/** The real path (links resolved, the disk's letter case), or the resolved path when it cannot be read. */
function canonical(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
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
      // canonical paths: one overlay per worktree whatever the spelling (links, letter case)
      const repo = canonical(git.mainWorktree);
      const root = findRoot(repo);
      if (root === null) throw new NoRootError(path.resolve(startDir));
      return { root, overlay: overlayFor(root, canonical(dir), repo) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new NoRootError(path.resolve(startDir));
    dir = parent;
  }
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
