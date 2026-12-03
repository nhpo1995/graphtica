import crypto from 'node:crypto';
import fs from 'node:fs';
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

const slash = (p: string) => p.replace(/\\/g, '/');
const under = (p: string, dir: string): boolean => dir === '' || p === dir || p.startsWith(dir + '/');
const hasDotGit = (abs: string): boolean => fs.existsSync(path.join(abs, '.git'));

/** Inside the overlay's mount: the nearest dir strictly below the mount that is a checkout on the main disk, or null. */
function nestedCheckout(ws: Workspace, rel: string): string | null {
  const mount = ws.overlay!.mount;
  // the mount itself is R's main checkout, not a checkout nested in it
  if (rel === mount) return null;
  const parts = rel.split('/');
  const start = mount === '' ? 1 : mount.split('/').length + 1;
  for (let i = start; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    if (hasDotGit(path.join(ws.root, dir))) return dir;
  }
  return null;
}

/** Whether stored path `rel` is served from the worktree W (under the mount, outside a nested checkout). */
export function inWorktree(ws: Workspace, rel: string): boolean {
  if (!ws.overlay) return false;
  return under(rel, ws.overlay.mount) && nestedCheckout(ws, rel) === null;
}

/**
 * Stored path → absolute path on disk. Under an overlay's mount that is W, except inside a checkout nested in R's
 * main checkout (a repo inside the parent repo), whose files keep coming from the main disk (P3 spec §6.2).
 */
export function diskPath(ws: Workspace, rel: string): string {
  if (inWorktree(ws, rel)) {
    const mount = ws.overlay!.mount;
    const sub = mount === '' ? rel : rel.slice(mount.length + 1);
    return sub === '' ? ws.overlay!.worktree : path.join(ws.overlay!.worktree, sub);
  }
  return rel === '' ? ws.root : path.join(ws.root, rel);
}

function relInside(base: string, abs: string): string | null {
  const r = path.relative(base, abs);
  if (r === '') return '';
  if (r.startsWith('..') || path.isAbsolute(r)) return null;
  return slash(r);
}

/** Absolute path → stored path; null outside the workspace, or in R's main checkout that W replaces. */
export function storedPath(ws: Workspace, abs: string): string | null {
  const a = path.resolve(abs);
  if (ws.overlay) {
    const inW = relInside(ws.overlay.worktree, a);
    if (inW !== null) {
      const mount = ws.overlay.mount;
      return mount === '' ? inW : inW === '' ? mount : `${mount}/${inW}`;
    }
  }
  const rel = relInside(ws.root, a);
  if (rel === null) return null;
  if (ws.overlay && under(rel, ws.overlay.mount) && nestedCheckout(ws, rel) === null) return null;
  return rel;
}

/** How stored paths are shown to, and read from, the agent (P3 spec §6.5). */
export interface PathView {
  /** stored → shown, always `/` separators */
  show(stored: string): string;
  /** user input (W-relative, root-relative, `../x` from W, or absolute) → candidate stored paths, in that order */
  toStored(input: string): string[];
}

const cleanInput = (input: string): string => {
  let p = slash(input.trim());
  while (p.startsWith('./')) p = p.slice(2);
  while (p.endsWith('/') && p.length > 1) p = p.slice(0, -1);
  return p;
};

export const identityView: PathView = {
  show: (p) => p,
  toStored: (input) => [cleanInput(input)],
};

/** Main index: stored paths as they are. Overlay: relative to the worktree W (spec §6.5). */
export function pathView(ws: Workspace): PathView {
  const ov = ws.overlay;
  if (!ov) {
    return {
      show: (p) => p,
      toStored: (input) => {
        if (path.isAbsolute(input)) {
          const s = storedPath(ws, input);
          return s === null ? [] : [s];
        }
        return [cleanInput(input)];
      },
    };
  }
  // other services relative to W only when W sits in the parent of the root, else absolute (spec §6.5)
  const relOk = relInside(path.dirname(ws.root), ov.worktree) !== null;
  return {
    show(stored) {
      const disk = diskPath(ws, stored);
      const inW = relInside(ov.worktree, disk);
      if (inW !== null) return inW;
      return relOk ? slash(path.relative(ov.worktree, disk)) : slash(disk);
    },
    toStored(input) {
      const out: string[] = [];
      const add = (s: string | null) => {
        if (s !== null && !out.includes(s)) out.push(s);
      };
      if (path.isAbsolute(input)) {
        add(storedPath(ws, input));
        return out;
      }
      const p = cleanInput(input);
      add(storedPath(ws, path.resolve(ov.worktree, p)));
      if (!p.startsWith('..')) add(p);
      return out;
    },
  };
}
