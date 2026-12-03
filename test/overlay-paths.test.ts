import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { resolveWorkspace } from '../src/core/root.js';
import { indexDbPath, pathView, type Workspace } from '../src/core/workspace.js';
import { ensureOverlay } from '../src/core/overlay.js';
import { openStore, type Store } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { impact } from '../src/query/impact.js';
import { moduleOverview } from '../src/query/module-overview.js';
import { search } from '../src/query/search.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { overlayFixture, ORDER_PKG, USER_PKG } from './overlay-helpers.js';

beforeAll(async () => {
  await javaPlugin.init();
});

async function overlayStore(where: 'inside' | 'outside' = 'inside'): Promise<{ root: string; ws: Workspace; store: Store }> {
  const { root, wt } = overlayFixture(where);
  await indexWorkspace(root);
  const ws = resolveWorkspace(wt);
  ensureOverlay(ws);
  await indexWorkspace(ws);
  const store = openStore(indexDbPath(ws));
  store.view = pathView(ws);
  return { root, ws, store };
}

describe('overlay paths', () => {
  it('shows worktree files relative to the worktree and other services with ../', async () => {
    const { store } = await overlayStore();
    expect(findSymbol(store, { query: 'OrderService' })).toContain(`  ${ORDER_PKG}/OrderService.java:`);
    expect(findSymbol(store, { query: 'UserController' })).toContain(`  ../user-service/${USER_PKG}/UserController.java:`);
    store.close();
  });

  it('shows other services absolute when the worktree is outside the parent', async () => {
    const { root, store } = await overlayStore('outside');
    const abs = path.join(root, 'user-service', USER_PKG, 'UserController.java').replace(/\\/g, '/');
    expect(findSymbol(store, { query: 'UserController' })).toContain(`  ${abs}:`);
    store.close();
  });

  it('impact accepts the worktree-relative and the root-relative file path', async () => {
    const { store } = await overlayStore();
    const a = impact(store, { file: `${ORDER_PKG}/OrderService.java` });
    expect(a).not.toContain('No indexed file');
    expect(impact(store, { file: `order-service/${ORDER_PKG}/OrderService.java` })).toBe(a);
    store.close();
  });

  it('module_overview takes a worktree-relative directory', async () => {
    const { store } = await overlayStore();
    expect(moduleOverview(store, { path: ORDER_PKG })).toContain('OrderService');
    store.close();
  });

  it('search reads the worktree, matches worktree globs and shows worktree paths', async () => {
    const { ws, store } = await overlayStore();
    expect(search(ws, store, { query: 'onlyInWorktree' })).toContain(`${ORDER_PKG}/OrderService.java:`);
    expect(search(ws, store, { query: 'legacyOnlyInMain' })).toBe('No matches.');
    expect(search(ws, store, { query: 'class', glob: 'src/**/*.java' })).toContain(`${ORDER_PKG}/NewOrderController.java:`);
    store.close();
  });
});
