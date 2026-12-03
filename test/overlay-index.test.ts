import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { resolveWorkspace, dbPath } from '../src/core/root.js';
import { indexDbPath } from '../src/core/workspace.js';
import { ensureOverlay, readOverlayMeta } from '../src/core/overlay.js';
import { openStore, SCHEMA_VERSION } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { dumpIndexDb, tmpDir, writeTree } from './helpers.js';
import { overlayFixture, composedFixture, listTree, ORDER_MAIN, USER, USER_PKG } from './overlay-helpers.js';

beforeAll(async () => {
  await javaPlugin.init();
});

async function fullOf(root: string): Promise<string[]> {
  await indexWorkspace(root);
  return dumpIndexDb(dbPath(root));
}

async function overlayOf(wt: string) {
  const ws = resolveWorkspace(wt);
  ensureOverlay(ws);
  await indexWorkspace(ws);
  return ws;
}

/** endpoint FQN each remote call of `fqnPrefix` links to (null = unlinked) */
function links(dbFile: string, fqnPrefix: string): (string | null)[] {
  const s = openStore(dbFile);
  try {
    return (s.db.prepare(`SELECT es.fqn AS ep FROM remote_calls r JOIN symbols s ON s.id = r.symbol_id
      LEFT JOIN endpoints e ON e.id = r.endpoint_id LEFT JOIN symbols es ON es.id = e.symbol_id WHERE s.fqn LIKE ? ORDER BY s.fqn`)
      .all(`${fqnPrefix}%`) as { ep: string | null }[]).map((r) => r.ep);
  } finally {
    s.close();
  }
}

describe('overlay index', () => {
  for (const where of ['inside', 'outside'] as const) {
    it(`equals a full index of the composed workspace (worktree ${where})`, async () => {
      const { root, wt } = overlayFixture(where);
      await indexWorkspace(root);
      const ws = await overlayOf(wt);
      expect(await dumpIndexDb(indexDbPath(ws))).toEqual(await fullOf(composedFixture()));
    });
  }

  it('links calls across services both ways', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const ws = await overlayOf(wt);
    // user-service → POST /orders/new exists only in the worktree
    expect(links(indexDbPath(ws), 'com.shop.user.OrderClient')).toEqual(['com.shop.order.NewOrderController#createNew()']);
    expect(links(dbPath(root), 'com.shop.user.OrderClient')).toEqual([null]);
    expect(links(indexDbPath(ws), 'com.shop.order.UserClient')).toEqual(['com.shop.user.UserController#get(Long)']);
  });

  it('leaves the main index and the worktree untouched', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const before = await dumpIndexDb(dbPath(root));
    const files = listTree(wt);
    const ws = await overlayOf(wt);
    expect(await dumpIndexDb(dbPath(root))).toEqual(before);
    expect(listTree(wt)).toEqual(files);
    expect(readOverlayMeta(ws.overlay!.dir)).toMatchObject({ worktree: wt, repo: path.join(root, 'order-service'), mount: 'order-service', root });
  });

  it('two overlays of two repos do not interfere', async () => {
    const { root, wt } = overlayFixture();
    writeTree(root, { 'user-service/.git/worktrees/u1/HEAD': 'ref: refs/heads/u1\n', 'user-service/.git/worktrees/u1/commondir': '../..\n' });
    const wt2 = path.join(root, 'user-service-u1');
    const userWt = { ...USER, [`${USER_PKG}/Extra.java`]: 'package com.shop.user;\npublic class Extra {}\n' };
    writeTree(wt2, { '.git': 'gitdir: ../user-service/.git/worktrees/u1\n', ...userWt });
    await indexWorkspace(root);
    const a = await overlayOf(wt);
    const b = await overlayOf(wt2);
    expect(a.overlay!.key).not.toBe(b.overlay!.key);
    expect(await dumpIndexDb(indexDbPath(a))).toEqual(await fullOf(composedFixture()));
    const composedB = path.join(tmpDir(), 'parent');
    const pre = (d: string, f: Record<string, string>) => Object.fromEntries(Object.entries(f).map(([p, c]) => [`${d}/${p}`, c]));
    writeTree(composedB, {
      '.graphtica/.keep': '', 'order-service/.git/HEAD': 'ref: refs/heads/main\n', 'user-service/.git/HEAD': 'ref: refs/heads/u1\n',
      ...pre('order-service', ORDER_MAIN), ...pre('user-service', userWt),
    });
    expect(await dumpIndexDb(indexDbPath(b))).toEqual(await fullOf(composedB));
  });

  it('concurrent ensureOverlay leaves one valid DB', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const ws = resolveWorkspace(wt);
    const run = async () => {
      ensureOverlay(ws);
      await indexWorkspace(ws);
    };
    await Promise.all([run(), run()]);
    expect(fs.readdirSync(ws.overlay!.dir).filter((n) => n.includes('tmp'))).toEqual([]);
    expect(await dumpIndexDb(indexDbPath(ws))).toEqual(await fullOf(composedFixture()));
  });

  it('refuses before the main index exists', () => {
    const { root, wt } = overlayFixture();
    expect(() => ensureOverlay(resolveWorkspace(wt))).toThrow(`No index yet. Run \`graphtica index\` in ${root}.`);
  });

  it('recreates an overlay of an older schema', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const ws = await overlayOf(wt);
    const s = openStore(indexDbPath(ws));
    s.setMeta('schema_version', '0');
    s.close();
    ensureOverlay(ws);
    await indexWorkspace(ws);
    const t = openStore(indexDbPath(ws));
    expect(t.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    t.close();
    expect(await dumpIndexDb(indexDbPath(ws))).toEqual(await fullOf(composedFixture()));
  });
});
