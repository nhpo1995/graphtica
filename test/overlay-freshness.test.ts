import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { resolveWorkspace, dbPath } from '../src/core/root.js';
import { indexDbPath, type Workspace } from '../src/core/workspace.js';
import { Refresher } from '../src/core/freshness/refresher.js';
import { openStore } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { FakeSource } from './freshness-helpers.js';
import { overlayFixture, ORDER_PKG, USER_PKG } from './overlay-helpers.js';

beforeAll(async () => {
  await javaPlugin.init();
});

function find(dbFile: string, q: string): string {
  const s = openStore(dbFile);
  try {
    return findSymbol(s, { query: q });
  } finally {
    s.close();
  }
}

function addMethod(file: string, name: string): void {
  const text = fs.readFileSync(file, 'utf8');
  const i = text.lastIndexOf('}');
  fs.writeFileSync(file, `${text.slice(0, i)}    public void ${name}() {}\n}\n`);
}

async function started(mode: 'auto' | 'manual'): Promise<{ root: string; wt: string; ws: Workspace; src: FakeSource; r: Refresher }> {
  const { root, wt } = overlayFixture();
  await indexWorkspace(root);
  const ws = resolveWorkspace(wt);
  const src = new FakeSource();
  const r = new Refresher(ws, { mode, source: src });
  r.start();
  expect(await r.beforeTool()).toEqual([]);
  return { root, wt, ws, src, r };
}

describe('overlay refresher', () => {
  it('answers an edit in the worktree from the overlay', async () => {
    const { root, wt, ws, src, r } = await started('auto');
    addMethod(path.join(wt, ORDER_PKG, 'OrderService.java'), 'addedInWorktree');
    src.sink!.path(`order-service/${ORDER_PKG}/OrderService.java`);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(indexDbPath(ws), 'addedInWorktree')).toContain('OrderService#addedInWorktree()');
    expect(find(dbPath(root), 'addedInWorktree')).toContain('No symbol');
  });

  it('sees an edit in another service', async () => {
    const { root, ws, src, r } = await started('auto');
    addMethod(path.join(root, 'user-service', USER_PKG, 'UserController.java'), 'addedInUserService');
    src.sink!.path(`user-service/${USER_PKG}/UserController.java`);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(indexDbPath(ws), 'addedInUserService')).toContain('UserController#addedInUserService()');
  });

  it('manual mode warns about the worktree change under its repo', async () => {
    const { wt, src, r } = await started('manual');
    addMethod(path.join(wt, ORDER_PKG, 'OrderService.java'), 'pending');
    src.sink!.path(`order-service/${ORDER_PKG}/OrderService.java`);
    expect(await r.beforeTool()).toEqual(['⚠ 1 files changed since last index (order-service) — run `graphtica index`']);
  });
});
