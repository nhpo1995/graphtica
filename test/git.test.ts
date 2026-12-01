import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { readGitInfo, readBranch, lockPath } from '../src/core/git.js';
import { tmpDir, writeTree } from './helpers.js';

const norm = (p: string) => p.replace(/\\/g, '/');

describe('readGitInfo', () => {
  it('detects a main checkout (.git directory)', () => {
    const d = tmpDir();
    writeTree(d, { 'repo/.git/HEAD': 'ref: refs/heads/main\n' });
    const g = readGitInfo(path.join(d, 'repo'))!;
    expect(g.kind).toBe('main');
    expect(norm(g.gitDir).endsWith('/repo/.git')).toBe(true);
    expect(g.commonDir).toBe(g.gitDir);
    expect(g.mainWorktree).toBe(path.join(d, 'repo'));
  });

  it('detects a linked worktree and its main checkout', () => {
    const d = tmpDir();
    writeTree(d, {
      'repo/.git/HEAD': 'ref: refs/heads/main\n',
      'repo/.git/worktrees/wt/HEAD': 'ref: refs/heads/task1\n',
      'repo/.git/worktrees/wt/commondir': '../..\n',
      'wt/.git': 'gitdir: ../repo/.git/worktrees/wt\n',
    });
    const g = readGitInfo(path.join(d, 'wt'))!;
    expect(g.kind).toBe('worktree');
    expect(g.gitDir).toBe(path.join(d, 'repo', '.git', 'worktrees', 'wt'));
    expect(g.commonDir).toBe(path.join(d, 'repo', '.git'));
    expect(g.mainWorktree).toBe(path.join(d, 'repo'));
  });

  it('accepts an absolute gitdir path', () => {
    const d = tmpDir();
    writeTree(d, {
      'repo/.git/worktrees/wt/commondir': '../..\n',
      'wt/.git': `gitdir: ${path.join(d, 'repo', '.git', 'worktrees', 'wt')}\n`,
    });
    expect(readGitInfo(path.join(d, 'wt'))!.mainWorktree).toBe(path.join(d, 'repo'));
  });

  it('reports a bare common dir as mainWorktree null', () => {
    const d = tmpDir();
    writeTree(d, {
      'repo.git/HEAD': 'ref: refs/heads/main\n',
      'repo.git/worktrees/a/commondir': '../..\n',
      'a/.git': 'gitdir: ../repo.git/worktrees/a\n',
    });
    const g = readGitInfo(path.join(d, 'a'))!;
    expect(g.kind).toBe('worktree');
    expect(g.commonDir).toBe(path.join(d, 'repo.git'));
    expect(g.mainWorktree).toBeNull();
  });

  it('detects a submodule', () => {
    const d = tmpDir();
    writeTree(d, {
      'parent/.git/modules/sub/HEAD': 'ref: refs/heads/main\n',
      'parent/sub/.git': 'gitdir: ../.git/modules/sub\n',
    });
    const g = readGitInfo(path.join(d, 'parent', 'sub'))!;
    expect(g.kind).toBe('submodule');
    expect(g.gitDir).toBe(path.join(d, 'parent', '.git', 'modules', 'sub'));
    expect(g.commonDir).toBe(g.gitDir);
  });

  it('returns null without .git or with a malformed .git file', () => {
    const d = tmpDir();
    writeTree(d, { 'plain/a.txt': 'x', 'bad/.git': 'nonsense\n' });
    expect(readGitInfo(path.join(d, 'plain'))).toBeNull();
    expect(readGitInfo(path.join(d, 'bad'))).toBeNull();
  });
});

describe('readBranch', () => {
  it('reads branch names and detached heads', () => {
    const d = tmpDir();
    writeTree(d, {
      'a/HEAD': 'ref: refs/heads/feat-x\n',
      'b/HEAD': 'ref: refs/heads/feature/a/b\n',
      'c/HEAD': '0123456789abcdef0123456789abcdef01234567\n',
    });
    expect(readBranch(path.join(d, 'a'))).toBe('feat-x');
    expect(readBranch(path.join(d, 'b'))).toBe('feature/a/b');
    expect(readBranch(path.join(d, 'c'))).toBe('0123456');
    expect(readBranch(path.join(d, 'missing'))).toBeNull();
  });

  it('lockPath points at index.lock in the git dir', () => {
    expect(lockPath(path.join('x', '.git'))).toBe(path.join('x', '.git', 'index.lock'));
  });
});

describe('helpers that replaced backtracking regexes (Sonar S8786)', () => {
  it('trimTrailingSlashes drops only trailing slashes, in linear time', async () => {
    const { trimTrailingSlashes } = await import('../src/core/format.js');
    expect(trimTrailingSlashes('a/b///')).toBe('a/b');
    expect(trimTrailingSlashes('/')).toBe('');
    expect(trimTrailingSlashes('a/b')).toBe('a/b');
    const evil = '/'.repeat(50_000) + 'x';
    const t0 = performance.now();
    expect(trimTrailingSlashes(evil)).toBe(evil);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('reads a gitdir line with CRLF and surrounding spaces', () => {
    const d = tmpDir();
    writeTree(d, { 'repo/.git/modules/sub/HEAD': 'ref: refs/heads/main\n', 'repo/sub/.git': '  gitdir:   ../.git/modules/sub  \r\n' });
    expect(readGitInfo(path.join(d, 'repo', 'sub'))!.gitDir).toBe(path.join(d, 'repo', '.git', 'modules', 'sub'));
  });
});
