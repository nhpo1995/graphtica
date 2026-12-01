import fs from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { byCodeUnit } from './format.js';
import { readGitInfo, type RepoKind } from './git.js';
import type { FileRules } from './types.js';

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

interface Pending { abs: string; rel: string; matchers: Matcher[]; generated: boolean; gitDir: string }

/** Walk `root` (or only the subtree `opts.under`, relative to root) and collect the files the rules select. */
export async function walk(root: string, rules: FileRules, opts: { under?: string } = {}): Promise<WalkResult> {
  const absRoot = path.resolve(root);
  const files: WalkedFile[] = [];
  const skippedLarge: string[] = [];
  const repos: RepoInfo[] = [];
  const skippedWorktrees: string[] = [];
  const bareConflicts: string[] = [];
  /** checkouts of bare repositories, by common dir: decided after the walk (A1: never by visit order) */
  const bare = new Map<string, Pending[]>();

  async function visit(absDir: string, relDir: string, matchers: Matcher[], generated: boolean): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === '.git')) {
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
    await visitEntries(absDir, relDir, entries, matchers, generated);
  }

  async function visitEntries(absDir: string, relDir: string, entries: import('node:fs').Dirent[], matchers: Matcher[], generated: boolean): Promise<void> {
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
            if ((await fs.stat(g)).isDirectory()) await visit(g, `${rel}/${d.child}`, local, true);
          } catch { /* no generated sources */ }
          continue;
        }
        await visit(abs, rel, local, generated);
      } else if (e.isFile()) {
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

  const start = await startState(absRoot, opts.under ?? '', rules);
  if (start !== null) await visit(start.abs, start.rel, start.matchers, start.generated);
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
    await visitEntries(only.abs, only.rel, entries, only.matchers, only.generated);
  }

  files.sort((a, b) => byCodeUnit(a.path, b.path));
  skippedLarge.sort(byCodeUnit);
  repos.sort((a, b) => byCodeUnit(a.path, b.path));
  skippedWorktrees.sort(byCodeUnit);
  bareConflicts.sort(byCodeUnit);
  return { files, skippedLarge, repos, skippedWorktrees, bareConflicts };
}

/**
 * Walker state on entering `relDir` (relative to root): inherited `.gitignore` matchers and the generated flag.
 * null when the walker would never reach that directory (ignored, build output, inside a skipped dir).
 * Linked worktrees on the way are not checked here; callers that need it consult the snapshot's repos.
 */
export async function startState(absRoot: string, relDir: string, rules: FileRules): Promise<{ abs: string; rel: string; matchers: Matcher[]; generated: boolean } | null> {
  // matchers inherited by relDir: every ancestor's .gitignore, not relDir's own (the walk adds that)
  let matchers: Matcher[] = [];
  let generated = false;
  let rel = '';
  const parts = relDir === '' ? [] : relDir.split('/');
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i];
    matchers = await withGitignore(path.join(absRoot, rel), rel, matchers);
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
  return { abs: path.join(absRoot, rel), rel, matchers, generated };
}
