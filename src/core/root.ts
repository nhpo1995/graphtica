import fs from 'node:fs';
import path from 'node:path';
import { readGitInfo } from './git.js';

export const GRAPHTICA_DIR = '.graphtica';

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
 * Root for a command or tool call started in `startDir` (P3 spec §5.4).
 * Walking up, a linked worktree met before any `.graphtica/` never borrows the main checkout's index:
 * the root is looked up from the worktree's main checkout and reported as a WorktreeError.
 */
export function resolveRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    if (hasGraphticaDir(dir)) return dir;
    const git = readGitInfo(dir);
    if (git !== null && git.kind === 'worktree') {
      const repo = git.mainWorktree ?? git.commonDir;
      const root = findRoot(git.mainWorktree ?? path.dirname(git.commonDir));
      if (root === null) throw new NoRootError(path.resolve(startDir));
      throw new WorktreeError(dir, repo, root);
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new NoRootError(path.resolve(startDir));
    dir = parent;
  }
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
