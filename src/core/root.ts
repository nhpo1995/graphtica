import fs from 'node:fs';
import path from 'node:path';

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

export function requireRoot(startDir: string): string {
  const root = findRoot(startDir);
  if (root === null) throw new NoRootError(path.resolve(startDir));
  return root;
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
