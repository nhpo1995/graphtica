import fs from 'node:fs';
import path from 'node:path';

/** Git metadata read straight from the file system — never runs the git binary (P3 spec §5.9). */

export type RepoKind = 'main' | 'worktree' | 'submodule';

export interface GitInfo {
  kind: RepoKind;
  /** this checkout's git dir (holds HEAD, index, index.lock) */
  gitDir: string;
  /** the repository's shared git dir */
  commonDir: string;
  /** directory of the main checkout; null when the common dir is bare */
  mainWorktree: string | null;
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** null when `absDir` has no `.git` entry or the entry cannot be understood. */
export function readGitInfo(absDir: string): GitInfo | null {
  const dotGit = path.join(absDir, '.git');
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return { kind: 'main', gitDir: dotGit, commonDir: dotGit, mainWorktree: absDir };
  if (!st.isFile()) return null;
  // string ops, not a lazy regex with \s* on both sides (backtracking, Sonar S8786)
  const line = (readText(dotGit) ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('gitdir:'));
  const target = line?.slice('gitdir:'.length).trim();
  if (!target) return null;
  const gitDir = path.resolve(absDir, target);
  const segments = gitDir.split(/[\\/]/);
  if (segments.at(-2) === 'worktrees') {
    const common = readText(path.join(gitDir, 'commondir'))?.trim();
    const commonDir = common ? path.resolve(gitDir, common) : path.dirname(path.dirname(gitDir));
    const mainWorktree = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : null;
    return { kind: 'worktree', gitDir, commonDir, mainWorktree };
  }
  return { kind: 'submodule', gitDir, commonDir: gitDir, mainWorktree: absDir };
}

/** Branch name from `<gitDir>/HEAD`; the first 7 characters of the commit when detached; null if unreadable. */
export function readBranch(gitDir: string): string | null {
  const head = readText(path.join(gitDir, 'HEAD'))?.trim();
  if (!head) return null;
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) return ref[1];
  if (/^[0-9a-f]{7,64}$/i.test(head)) return head.slice(0, 7);
  return null;
}

export function lockPath(gitDir: string): string {
  return path.join(gitDir, 'index.lock');
}
