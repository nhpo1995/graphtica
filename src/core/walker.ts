import fs from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { byCodeUnit } from './format.js';
import { readGitInfo, type RepoKind } from './git.js';
import type { FileRules } from './types.js';
import { inWorktree, mainWorkspace, toWorkspace, type Workspace } from './workspace.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface WalkedFile { path: string; absPath: string; size: number; mtimeMs: number; generated: boolean }
/** A git checkout under the root: path relative to root ('' = the root itself). */
export interface RepoInfo { path: string; gitDir: string; kind: RepoKind }
export interface WalkResult {
  files: WalkedFile[];
  skippedLarge: string[];
  repos: RepoInfo[];
  /** linked worktrees that were not indexed, including every checkout of a conflicting bare repo (P3 spec §5.4) */
  skippedWorktrees: string[];
  /** bare repositories with several checkouts under the root: none of them indexed (absolute, `/`) */
  bareConflicts: string[];
}

export const ALWAYS_SKIP = new Set(['.git', 'node_modules', '.gradle', '.graphtica', '.idea', '.vscode']);

export interface Matcher { base: string; ig: Ignore }

export function isIgnored(matchers: Matcher[], rel: string, isDir: boolean): boolean {
  for (const m of matchers) {
    const sub = m.base === '' ? rel : rel.startsWith(m.base + '/') ? rel.slice(m.base.length + 1) : null;
    if (sub === null || sub === '') continue;
    if (m.ig.ignores(isDir ? sub + '/' : sub)) return true;
  }
  return false;
}

/** Matchers in effect inside `relDir`: the inherited ones plus its own `.gitignore`, if any. */
export async function withGitignore(absDir: string, relDir: string, matchers: Matcher[]): Promise<Matcher[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(absDir, '.gitignore'), 'utf8');
  } catch {
    return matchers;
  }
  return [...matchers, { base: relDir, ig: ignore().add(text) }];
}

export type DirDecision =
  | { kind: 'skip' }
  | { kind: 'descend' }
  /** a build output dir: only `child` is descended into, and its files are generated */
  | { kind: 'build'; child: string };

/** What the walker does with directory `name` inside `relDir` (git checkouts are decided separately). */
export function decideDir(relDir: string, name: string, matchers: Matcher[], generated: boolean, rules: FileRules): DirDecision {
  if (ALWAYS_SKIP.has(name)) return { kind: 'skip' };
  const rel = relDir === '' ? name : `${relDir}/${name}`;
  // a `build`/`target` dir under a source root (src/...) is a package, not build output
  const underSrc = relDir === 'src' || relDir.startsWith('src/') || relDir.includes('/src/') || relDir.endsWith('/src');
  const child = underSrc ? undefined : rules.buildDirs[name];
  if (child !== undefined) return { kind: 'build', child };
  // build dirs are almost always gitignored; their generated child is indexed anyway
  if (!generated && isIgnored(matchers, rel, true)) return { kind: 'skip' };
  return { kind: 'descend' };
}

/** Whether file `rel` (basename `name`) belongs in the walk; size is checked by the caller. */
export function decideFile(rel: string, name: string, matchers: Matcher[], generated: boolean, rules: FileRules): boolean {
  const ext = path.extname(name).toLowerCase();
  const wanted = rules.extensions.includes(ext) || rules.buildFiles.includes(name) || rules.configFiles.some((re) => re.test(name));
  if (!wanted) return false;
  return generated || !isIgnored(matchers, rel, false);
}

const slash = (p: string) => p.replace(/\\/g, '/');

/**
 * normal: as always. replace: inside an overlay's worktree W (a dir holding `.git` is skipped: nested checkouts come
 * from the main disk). checkouts: inside R's main checkout under an overlay — collect no files, only find nested
 * checkouts, which are walked in normal mode (P3 spec §6.2).
 */
export type WalkMode = 'normal' | 'replace' | 'checkouts';

interface Pending { abs: string; rel: string; matchers: Matcher[]; generated: boolean; gitDir: string }

/** Walk the workspace (or only the subtree `opts.under`, a stored path) and collect the files the rules select. */
export async function walk(target: string | Workspace, rules: FileRules, opts: { under?: string } = {}): Promise<WalkResult> {
  const ws = toWorkspace(target);
  const overlay = ws.overlay;
  const files: WalkedFile[] = [];
  const skippedLarge: string[] = [];
  const repos: RepoInfo[] = [];
  const skippedWorktrees: string[] = [];
  const bareConflicts: string[] = [];
  /** checkouts of bare repositories, by common dir: decided after the walk (A1: never by visit order) */
  const bare = new Map<string, Pending[]>();

  async function visit(absDir: string, relDir: string, matchers: Matcher[], generated: boolean, mode: WalkMode = 'normal'): Promise<void> {
    if (mode === 'normal' && overlay !== null && relDir === overlay.mount) {
      await visitMount(absDir, relDir, matchers, generated);
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasGit = entries.some((e) => e.name === '.git');
    // in W, a checkout (W's own, or one nested in R's main checkout at the same place) comes from the main disk only
    if (mode === 'replace' && (hasGit || !inWorktree(ws, relDir))) return;
    if (hasGit && mode === 'checkouts') mode = 'normal';
    if (hasGit) {
      const info = readGitInfo(absDir);
      if (info !== null) {
        if (info.kind === 'worktree' && relDir !== '') {
          if (info.mainWorktree !== null) {
            skippedWorktrees.push(relDir);
            return;
          }
          const key = slash(info.commonDir);
          const list = bare.get(key) ?? [];
          list.push({ abs: absDir, rel: relDir, matchers, generated, gitDir: info.gitDir });
          bare.set(key, list);
          return;
        }
        repos.push({ path: relDir, gitDir: info.gitDir, kind: info.kind });
      }
    }
    await visitEntries(absDir, relDir, entries, matchers, generated, mode);
  }

  /** The overlay's mount: W's files in its place, plus the checkouts nested in R's main checkout. */
  async function visitMount(mainAbs: string, relDir: string, matchers: Matcher[], generated: boolean): Promise<void> {
    const w = overlay!.worktree;
    const info = readGitInfo(w);
    if (info !== null) repos.push({ path: relDir, gitDir: info.gitDir, kind: info.kind });
    try {
      await visitEntries(w, relDir, await fs.readdir(w, { withFileTypes: true }), matchers, generated, 'replace');
    } catch { /* worktree gone */ }
    try {
      await visitEntries(mainAbs, relDir, await fs.readdir(mainAbs, { withFileTypes: true }), matchers, generated, 'checkouts');
    } catch { /* main checkout gone */ }
  }

  async function visitEntries(absDir: string, relDir: string, entries: import('node:fs').Dirent[], matchers: Matcher[], generated: boolean, mode: WalkMode): Promise<void> {
    const local = entries.some((e) => e.isFile() && e.name === '.gitignore') ? await withGitignore(absDir, relDir, matchers) : matchers;
    for (const e of entries) {
      const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;
      const abs = path.join(absDir, e.name);
      if (e.isDirectory()) {
        const d = decideDir(relDir, e.name, local, generated, rules);
        if (d.kind === 'skip') continue;
        if (d.kind === 'build') {
          const g = path.join(abs, d.child);
          try {
            if ((await fs.stat(g)).isDirectory()) await visit(g, `${rel}/${d.child}`, local, true, mode);
          } catch { /* no generated sources */ }
          continue;
        }
        await visit(abs, rel, local, generated, mode);
      } else if (e.isFile()) {
        if (mode === 'checkouts') continue;
        if (!decideFile(rel, e.name, local, generated, rules)) continue;
        let st;
        try {
          st = await fs.stat(abs);
        } catch {
          continue;
        }
        if (st.size > MAX_FILE_BYTES) {
          skippedLarge.push(rel);
          continue;
        }
        files.push({ path: rel, absPath: abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs), generated });
      }
    }
  }

  const start = await startState(ws, opts.under ?? '', rules);
  if (start !== null) await visit(start.abs, start.rel, start.matchers, start.generated, start.mode);
  if (start !== null && start.mode === 'replace') {
    // below the mount, the same folder on the main disk may hold nested checkouts: walk it as visitMount does
    const main = await startState(mainWorkspace(ws.root), start.rel, rules);
    if (main !== null) {
      try {
        await visitEntries(main.abs, main.rel, await fs.readdir(main.abs, { withFileTypes: true }), main.matchers, main.generated, 'checkouts');
      } catch { /* not on the main disk */ }
    }
  }
  for (const [commonDir, list] of bare) {
    if (list.length > 1) {
      bareConflicts.push(commonDir);
      // none of them is indexed: later updates must skip them like any other linked worktree
      for (const c of list) skippedWorktrees.push(c.rel);
      continue;
    }
    const only = list[0];
    repos.push({ path: only.rel, gitDir: only.gitDir, kind: 'worktree' });
    let entries;
    try {
      entries = await fs.readdir(only.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    await visitEntries(only.abs, only.rel, entries, only.matchers, only.generated, 'normal');
  }

  files.sort((a, b) => byCodeUnit(a.path, b.path));
  skippedLarge.sort(byCodeUnit);
  repos.sort((a, b) => byCodeUnit(a.path, b.path));
  skippedWorktrees.sort(byCodeUnit);
  bareConflicts.sort(byCodeUnit);
  return { files, skippedLarge, repos, skippedWorktrees, bareConflicts };
}

/**
 * Walker state on entering `relDir` (a stored path): inherited `.gitignore` matchers, the generated flag, the disk dir
 * and the walk mode. null when the walker would never reach that directory (ignored, build output, inside a skipped dir).
 * Under an overlay's mount (outside nested checkouts) the `.gitignore` files from the mount down are W's.
 * Linked worktrees on the way are not checked here; callers that need it consult the snapshot's repos.
 */
export async function startState(target: string | Workspace, relDir: string, rules: FileRules): Promise<{ abs: string; rel: string; matchers: Matcher[]; generated: boolean; mode: WalkMode } | null> {
  const ws = toWorkspace(target);
  const absRoot = path.resolve(ws.root);
  const overlay = ws.overlay;
  // the mount itself starts in normal mode: visit() swaps W in there
  const fromW = overlay !== null && relDir !== overlay.mount && inWorktree(ws, relDir);
  const diskOf = (rel: string): string => {
    if (fromW) {
      const mount = overlay!.mount;
      if (mount === '' || rel === mount || rel.startsWith(mount + '/')) {
        const sub = mount === '' ? rel : rel.slice(mount.length + 1);
        return sub === '' ? overlay!.worktree : path.join(overlay!.worktree, sub);
      }
    }
    return rel === '' ? absRoot : path.join(absRoot, rel);
  };
  // matchers inherited by relDir: every ancestor's .gitignore, not relDir's own (the walk adds that)
  let matchers: Matcher[] = [];
  let generated = false;
  let rel = '';
  const parts = relDir === '' ? [] : relDir.split('/');
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i];
    matchers = await withGitignore(diskOf(rel), rel, matchers);
    const d = decideDir(rel, name, matchers, generated, rules);
    if (d.kind === 'skip') return null;
    const next = rel === '' ? name : `${rel}/${name}`;
    if (d.kind === 'build') {
      if (parts[i + 1] !== d.child) return null;
      rel = `${next}/${d.child}`;
      generated = true;
      i++;
    } else {
      rel = next;
    }
  }
  return { abs: diskOf(rel), rel, matchers, generated, mode: fromW ? 'replace' : 'normal' };
}
