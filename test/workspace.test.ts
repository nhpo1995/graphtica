import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { resolveWorkspace, NoRootError } from '../src/core/root.js';
import { overlayKey, indexDbPath, codemapPath, mainWorkspace } from '../src/core/workspace.js';
import { tmpDir, writeTree } from './helpers.js';

const cls = (pkg: string, name: string) => `package ${pkg};\npublic class ${name} { public void run() {} }\n`;

/** parent (root, a repo) + order-service (repo) + worktree order-service-task1 + .claude worktree of the parent */
function parentWorkspace(): string {
  const parent = path.join(tmpDir(), 'parent');
  writeTree(parent, {
    '.graphtica/.keep': '',
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/worktrees/x/HEAD': 'ref: refs/heads/claude-x\n',
    '.git/worktrees/x/commondir': '../..\n',
    '.claude/worktrees/x/.git': 'gitdir: ../../../.git/worktrees/x\n',
    'order-service/.git/HEAD': 'ref: refs/heads/main\n',
    'order-service/.git/worktrees/task1/HEAD': 'ref: refs/heads/task1\n',
    'order-service/.git/worktrees/task1/commondir': '../..\n',
    'order-service/src/main/java/a/Order.java': cls('a', 'Order'),
    'order-service-task1/.git': 'gitdir: ../order-service/.git/worktrees/task1\n',
    'order-service-task1/src/main/java/a/Order.java': cls('a', 'Order'),
  });
  return parent;
}

describe('resolveWorkspace', () => {
  it('worktree inside the parent → overlay', () => {
    const parent = parentWorkspace();
    const wt = path.join(parent, 'order-service-task1');
    const ws = resolveWorkspace(wt);
    expect(ws.root).toBe(parent);
    expect(ws.overlay).not.toBeNull();
    expect(ws.overlay!.mount).toBe('order-service');
    expect(ws.overlay!.worktree).toBe(wt);
    expect(ws.overlay!.repo).toBe(path.join(parent, 'order-service'));
    expect(ws.overlay!.key).toBe(overlayKey(wt));
    expect(ws.overlay!.dir).toBe(path.join(parent, '.graphtica', 'worktrees', overlayKey(wt)));
    expect(indexDbPath(ws)).toBe(path.join(ws.overlay!.dir, 'index.db'));
    expect(codemapPath(ws)).toBe(path.join(ws.overlay!.dir, 'CODEMAP.md'));
  });

  it('start dir deep inside W gives the same workspace as W', () => {
    const parent = parentWorkspace();
    const wt = path.join(parent, 'order-service-task1');
    expect(resolveWorkspace(path.join(wt, 'src', 'main', 'java'))).toEqual(resolveWorkspace(wt));
  });

  it('worktree outside the parent → same root and mount', () => {
    const parent = parentWorkspace();
    const outside = path.join(tmpDir(), 'wt', 'order-task1');
    writeTree(parent, {
      'order-service/.git/worktrees/out/HEAD': 'ref: refs/heads/out\n',
      'order-service/.git/worktrees/out/commondir': '../..\n',
    });
    writeTree(outside, { '.git': `gitdir: ${path.join(parent, 'order-service', '.git', 'worktrees', 'out')}\n` });
    const ws = resolveWorkspace(outside);
    expect(ws.root).toBe(parent);
    expect(ws.overlay!.mount).toBe('order-service');
    expect(ws.overlay!.worktree).toBe(outside);
  });

  it('monolith: the root itself is the repo → mount ""', () => {
    const mono = path.join(tmpDir(), 'mono');
    writeTree(mono, {
      '.graphtica/.keep': '',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/worktrees/x/commondir': '../..\n',
    });
    const wt = path.join(tmpDir(), 'mono-x');
    writeTree(wt, { '.git': `gitdir: ${path.join(mono, '.git', 'worktrees', 'x')}\n` });
    const ws = resolveWorkspace(wt);
    expect(ws.root).toBe(mono);
    expect(ws.overlay!.mount).toBe('');
  });

  it('.claude/worktrees/x of the parent repo → mount ""', () => {
    const parent = parentWorkspace();
    const ws = resolveWorkspace(path.join(parent, '.claude', 'worktrees', 'x', 'order-service'));
    expect(ws.root).toBe(parent);
    expect(ws.overlay!.mount).toBe('');
    expect(ws.overlay!.worktree).toBe(path.join(parent, '.claude', 'worktrees', 'x'));
  });

  it('the main checkout gives the main workspace', () => {
    const parent = parentWorkspace();
    expect(resolveWorkspace(path.join(parent, 'order-service', 'src'))).toEqual(mainWorkspace(parent));
  });

  it('bare repo, one checkout under the root → main workspace', () => {
    const root = tmpDir();
    writeTree(root, {
      '.graphtica/.keep': '',
      'repo.git/HEAD': 'ref: refs/heads/main\n',
      'repo.git/worktrees/a/commondir': '../..\n',
      'a/.git': 'gitdir: ../repo.git/worktrees/a\n',
    });
    expect(resolveWorkspace(path.join(root, 'a'))).toEqual(mainWorkspace(root));
  });

  it('no .graphtica above the main checkout → NoRootError', () => {
    const d = tmpDir();
    writeTree(d, {
      'repo/.git/HEAD': 'ref: refs/heads/main\n',
      'repo/.git/worktrees/w/commondir': '../..\n',
      'w/.git': 'gitdir: ../repo/.git/worktrees/w\n',
    });
    expect(() => resolveWorkspace(path.join(d, 'w'))).toThrow(NoRootError);
  });
});

describe('overlayKey', () => {
  it('is <basename>-<6 hex>', () => {
    expect(overlayKey(path.join(tmpDir(), 'X'))).toMatch(/^X-[0-9a-f]{6}$/);
  });

  it.runIf(process.platform === 'win32')('ignores drive case, separators and a trailing slash on Windows', () => {
    expect(overlayKey('D:\\wt\\X')).toBe(overlayKey('d:/wt/X/'));
  });
});
