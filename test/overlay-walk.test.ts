import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { resolveWorkspace } from '../src/core/root.js';
import { diskPath, storedPath } from '../src/core/workspace.js';
import { WorkspaceSnapshot } from '../src/core/snapshot.js';
import { tmpDir, writeTree } from './helpers.js';
import { overlayFixture, composedFixture, ORDER_PKG } from './overlay-helpers.js';

const sizes = (w: Awaited<ReturnType<typeof walk>>) => w.files.map((f) => [f.path, f.size, f.generated]);

describe('overlay walk', () => {
  for (const where of ['inside', 'outside'] as const) {
    it(`equals the walk of the composed tree (worktree ${where} the parent)`, async () => {
      const { wt } = overlayFixture(where);
      const ws = resolveWorkspace(wt);
      const w = await walk(ws, fileRules());
      expect(sizes(w)).toEqual(sizes(await walk(composedFixture(), fileRules())));
      const svc = w.files.find((f) => f.path === `order-service/${ORDER_PKG}/OrderService.java`)!;
      expect(svc.absPath).toBe(path.join(wt, ORDER_PKG, 'OrderService.java'));
      expect(w.repos.map((r) => `${r.path}:${r.kind}`)).toEqual(['order-service:worktree', 'user-service:main']);
      expect(w.repos[0].gitDir).toBe(path.join(ws.root, 'order-service', '.git', 'worktrees', 'task1'));
    });
  }

  it('parent-repo worktree keeps the nested service repos from the main checkout', async () => {
    const root = path.join(tmpDir(), 'parent');
    writeTree(root, {
      '.graphtica/.keep': '',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/worktrees/x/commondir': '../..\n',
      'common/src/C.java': 'package c;\npublic class C {}\n',
      'common/src/OnlyMain.java': 'package c;\npublic class OnlyMain {}\n',
      'order-service/.git/HEAD': 'ref: refs/heads/main\n',
      'order-service/src/Order.java': 'package a;\npublic class Order {}\n',
    });
    const wt = path.join(root, '.claude', 'worktrees', 'x');
    writeTree(wt, {
      '.git': 'gitdir: ../../../.git/worktrees/x\n',
      'common/src/C.java': 'package c;\npublic class C { int changed; }\n',
    });
    const ws = resolveWorkspace(wt);
    expect(ws.overlay!.mount).toBe('');
    const w = await walk(ws, fileRules());
    expect(w.files.map((f) => [f.path, f.absPath])).toEqual([
      ['common/src/C.java', path.join(wt, 'common', 'src', 'C.java')],
      ['order-service/src/Order.java', path.join(root, 'order-service', 'src', 'Order.java')],
    ]);
    expect(w.repos.map((r) => `${r.path}:${r.kind}`)).toEqual([':worktree', 'order-service:main']);
  });

  it('snapshot of an overlay equals a fresh walk after applyPaths', async () => {
    const { wt } = overlayFixture();
    const ws = resolveWorkspace(wt);
    const snap = await WorkspaceSnapshot.create(ws, fileRules());
    fs.writeFileSync(path.join(wt, ORDER_PKG, 'OrderService.java'), 'package com.shop.order;\npublic class OrderService {}\n');
    writeTree(wt, { [`${ORDER_PKG}/D.java`]: 'package com.shop.order;\npublic class D {}\n' });
    fs.rmSync(path.join(wt, ORDER_PKG, 'UserClient.java'));
    await snap.applyPaths([`order-service/${ORDER_PKG}/OrderService.java`, `order-service/${ORDER_PKG}/D.java`, `order-service/${ORDER_PKG}/UserClient.java`]);
    expect(snap.result()).toEqual(await walk(ws, fileRules()));
    await snap.rescan('order-service');
    expect(snap.result()).toEqual(await walk(ws, fileRules()));
  });

  it('diskPath and storedPath round-trip', () => {
    const { root, wt } = overlayFixture('outside');
    const ws = resolveWorkspace(wt);
    const inW = `order-service/${ORDER_PKG}/OrderService.java`;
    expect(diskPath(ws, inW)).toBe(path.join(wt, ORDER_PKG, 'OrderService.java'));
    expect(storedPath(ws, diskPath(ws, inW))).toBe(inW);
    const other = 'user-service/pom.xml';
    expect(diskPath(ws, other)).toBe(path.join(root, 'user-service', 'pom.xml'));
    expect(storedPath(ws, diskPath(ws, other))).toBe(other);
    expect(storedPath(ws, path.join(root, 'order-service', 'pom.xml'))).toBeNull();
    expect(storedPath(ws, path.join(tmpDir(), 'x.java'))).toBeNull();
  });

  it('diskPath keeps a checkout nested in the mount on the main disk', () => {
    const root = path.join(tmpDir(), 'parent');
    writeTree(root, {
      '.graphtica/.keep': '',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/worktrees/x/commondir': '../..\n',
      'svc/.git/HEAD': 'ref: refs/heads/main\n',
      'svc/A.java': 'class A {}\n',
    });
    const wt = path.join(tmpDir(), 'x');
    writeTree(wt, { '.git': `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n` });
    const ws = resolveWorkspace(wt);
    expect(diskPath(ws, 'svc/A.java')).toBe(path.join(root, 'svc', 'A.java'));
    expect(storedPath(ws, path.join(root, 'svc', 'A.java'))).toBe('svc/A.java');
    expect(diskPath(ws, 'README.md')).toBe(path.join(wt, 'README.md'));
    expect(storedPath(ws, path.join(root, 'README.md'))).toBeNull();
  });
});
