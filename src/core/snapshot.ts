import fs from 'node:fs/promises';
import path from 'node:path';
import { byCodeUnit } from './format.js';
import type { FileRules } from './types.js';
import {
  walk, startState, withGitignore, decideFile, MAX_FILE_BYTES,
  type RepoInfo, type WalkedFile, type WalkResult,
} from './walker.js';

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
const under = (p: string, dir: string): boolean => dir === '' || p === dir || p.startsWith(dir + '/');
const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/**
 * In-memory WalkResult patched by changed paths or subtree rescans, so the refresher never walks the whole
 * workspace for a few edits (P3 spec §5.1.1). Invariant: `result()` equals a fresh `walk()` of the same disk.
 */
export class WorkspaceSnapshot {
  private files = new Map<string, WalkedFile>();
  private large = new Set<string>();
  private repos = new Map<string, RepoInfo>();
  private worktrees = new Set<string>();
  private bare: string[] = [];

  private constructor(private readonly root: string, private readonly rules: FileRules) {}

  static async create(root: string, rules: FileRules): Promise<WorkspaceSnapshot> {
    const s = new WorkspaceSnapshot(path.resolve(root), rules);
    await s.rescan('');
    return s;
  }

  /** Re-walk the subtree `dirRel` ('' = everything), replacing what the snapshot holds under it. */
  async rescan(dirRel: string): Promise<void> {
    const dir = norm(dirRel);
    this.dropUnder(dir);
    if (this.inSkippedWorktree(dir)) return;
    const w = await walk(this.root, this.rules, { under: dir });
    for (const f of w.files) this.files.set(f.path, f);
    for (const p of w.skippedLarge) this.large.add(p);
    for (const r of w.repos) this.repos.set(r.path, r);
    for (const p of w.skippedWorktrees) this.worktrees.add(p);
    if (dir === '') this.bare = w.bareConflicts;
  }

  /** Bring the given paths (files or directories, relative to root) up to date with the disk. */
  async applyPaths(paths: Iterable<string>): Promise<void> {
    for (const raw of paths) {
      const p = norm(raw);
      if (p === '') {
        await this.rescan('');
        continue;
      }
      const name = p.slice(p.lastIndexOf('/') + 1);
      // ignore rules or a checkout boundary changed: everything under that directory may change
      if (name === '.gitignore' || name === '.git') {
        await this.rescan(dirOf(p));
        continue;
      }
      let st;
      try {
        st = await fs.stat(path.join(this.root, p));
      } catch {
        this.dropUnder(p);
        continue;
      }
      if (st.isDirectory()) {
        await this.rescan(p);
        continue;
      }
      this.files.delete(p);
      this.large.delete(p);
      if (!st.isFile() || this.inSkippedWorktree(p)) continue;
      const dir = dirOf(p);
      // case-insensitive file systems stat `A.java` after a rename to `a.java`: keep only the name on disk
      if (!(await this.exactName(dir, name))) continue;
      const state = await startState(this.root, dir, this.rules);
      if (state === null) continue;
      const matchers = await withGitignore(state.abs, state.rel, state.matchers);
      if (!decideFile(p, name, matchers, state.generated, this.rules)) continue;
      if (st.size > MAX_FILE_BYTES) {
        this.large.add(p);
        continue;
      }
      this.files.set(p, { path: p, absPath: path.join(this.root, p), size: st.size, mtimeMs: Math.floor(st.mtimeMs), generated: state.generated });
    }
  }

  result(): WalkResult {
    return {
      files: [...this.files.values()].sort((a, b) => byCodeUnit(a.path, b.path)),
      skippedLarge: [...this.large].sort(byCodeUnit),
      repos: [...this.repos.values()].sort((a, b) => byCodeUnit(a.path, b.path)),
      skippedWorktrees: [...this.worktrees].sort(byCodeUnit),
      bareConflicts: [...this.bare],
    };
  }

  private async exactName(dir: string, name: string): Promise<boolean> {
    try {
      return (await fs.readdir(path.join(this.root, dir))).includes(name);
    } catch {
      return false;
    }
  }

  private inSkippedWorktree(p: string): boolean {
    for (const w of this.worktrees) if (under(p, w)) return true;
    return false;
  }

  private dropUnder(dir: string): void {
    for (const k of [...this.files.keys()]) if (under(k, dir)) this.files.delete(k);
    for (const k of [...this.large]) if (under(k, dir)) this.large.delete(k);
    for (const k of [...this.repos.keys()]) if (under(k, dir)) this.repos.delete(k);
    for (const k of [...this.worktrees]) if (under(k, dir)) this.worktrees.delete(k);
  }
}
