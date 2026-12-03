import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { resolveWorkspace } from '../src/core/root.js';
import { diskPath, indexDbPath, inWorktree } from '../src/core/workspace.js';
import { WorkspaceSnapshot } from '../src/core/snapshot.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { ensureOverlay, overlayIndexed } from '../src/core/overlay.js';
import { Refresher } from '../src/core/freshness/refresher.js';
import { openStore } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { FakeSource } from './freshness-helpers.js';
import { overlayFixture } from './overlay-helpers.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

/** Fixes from the P3b final review. */

beforeAll(async () => {
  await javaPlugin.init();
});

/** a monolith repo as the root, and its worktree elsewhere (mount '') */
function monolith(): { root: string; wt: string } {
  const root = path.join(tmpDir(), 'mono');
  writeTree(root, {
    '.graphtica/.keep': '',
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/worktrees/x/commondir': '../..\n',
    'pom.xml': '<project><artifactId>mono</artifactId></project>\n',
    'src/main/java/A.java': 'class A {}\n',
  });
  const wt = path.join(tmpDir(), 'mono-x');
  writeTree(wt, {
    '.git': `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`,
    'pom.xml': '<project><artifactId>mono</artifactId></project>\n',
    'src/main/java/A.java': 'class A { int w; }\n',
  });
  return { root, wt };
}

describe('mount "" (review Important 1)', () => {
  it('the mount itself is served from the worktree', () => {
    const { wt } = monolith();
    const ws = resolveWorkspace(wt);
    expect(inWorktree(ws, '')).toBe(true);
    expect(diskPath(ws, '')).toBe(wt);
  });

  it('a new top-level file in the worktree reaches the snapshot', async () => {
    const { wt } = monolith();
    const ws = resolveWorkspace(wt);
    const snap = await WorkspaceSnapshot.create(ws, fileRules());
    writeTree(wt, { 'Top.java': 'class Top {}\n', 'payment/pom.xml': '<project/>\n' });
    await snap.applyPaths(['Top.java', 'payment']);
    expect(snap.result()).toEqual(await walk(ws, fileRules()));
    expect(snap.result().files.map((f) => f.path)).toContain('Top.java');
  });
});

describe('rescan below the mount keeps deeper nested checkouts (review Important 2)', () => {
  it('rescan of a folder holding a nested repo two levels down equals a fresh walk', async () => {
    const root = path.join(tmpDir(), 'parent');
    writeTree(root, {
      '.graphtica/.keep': '',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/worktrees/x/commondir': '../..\n',
      'services/Common.java': 'class Common {}\n',
      'services/order/.git/HEAD': 'ref: refs/heads/main\n',
      'services/order/src/main/java/O.java': 'class O {}\n',
    });
    const wt = path.join(tmpDir(), 'x');
    writeTree(wt, { '.git': `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`, 'services/Common.java': 'class Common { int w; }\n' });
    const ws = resolveWorkspace(wt);
    const snap = await WorkspaceSnapshot.create(ws, fileRules());
    const full = await walk(ws, fileRules());
    expect(full.files.map((f) => f.path)).toEqual(['services/Common.java', 'services/order/src/main/java/O.java']);
    await snap.rescan('services');
    expect(snap.result()).toEqual(full);
  });
});

describe('a plain worktree folder where the main checkout has a nested repo (review Minor 1)', () => {
  it('is taken from the nested repo once, and indexing succeeds', async () => {
    const root = path.join(tmpDir(), 'parent');
    writeTree(root, {
      '.graphtica/.keep': '',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/worktrees/x/commondir': '../..\n',
      'X/.git/HEAD': 'ref: refs/heads/main\n',
      'X/A.java': 'class A {}\n',
    });
    const wt = path.join(tmpDir(), 'x');
    writeTree(wt, { '.git': `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`, 'X/B.java': 'class B {}\n' });
    await indexWorkspace(root);
    const ws = resolveWorkspace(wt);
    const w = await walk(ws, fileRules());
    expect(w.files.map((f) => f.path)).toEqual(['X/A.java']);
    ensureOverlay(ws);
    await expect(indexWorkspace(ws)).resolves.toBeDefined();
    expect(fs.existsSync(path.join(wt, '.graphtica'))).toBe(false);
  });
});

describe('an overlay copied but never indexed (review Important 3)', () => {
  it('manual mode still indexes it once, even when another process made the copy', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const ws = resolveWorkspace(wt);
    // a process that crashed right after copying the main index
    expect(ensureOverlay(ws)).toBe(true);
    const r = new Refresher(ws, { mode: 'manual', source: new FakeSource() });
    r.start();
    await r.beforeTool();
    const s = openStore(indexDbPath(ws));
    try {
      expect(findSymbol(s, { query: 'com.shop.order.Old' })).toContain('No symbol matches');
    } finally {
      s.close();
    }
    expect(overlayIndexed(ws)).toBe(true);
    r.stop();
  });

  it('the CLI indexes it once too', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const ws = resolveWorkspace(wt);
    ensureOverlay(ws);
    expect(overlayIndexed(ws)).toBe(false);
    await indexWorkspace(ws);
    expect(overlayIndexed(ws)).toBe(true);
  });
});

describe('one overlay per worktree, however its path is spelled (review Important 4)', () => {
  it('a link to the worktree gets the same overlay', () => {
    const { root, wt } = overlayFixture('outside');
    const link = path.join(tmpDir(), 'link-to-wt');
    fs.symlinkSync(wt, link, 'junction');
    const a = resolveWorkspace(wt);
    const b = resolveWorkspace(link);
    expect(b.root).toBe(a.root);
    expect(b.overlay).toEqual(a.overlay);
    expect(a.overlay!.mount).toBe('order-service');
    expect(fs.realpathSync.native(a.root)).toBe(a.root);
    expect(root).toBeTruthy();
  });

  it.skipIf(process.platform !== 'win32')('a different letter case gets the same overlay', () => {
    const { wt } = overlayFixture('outside');
    const a = resolveWorkspace(wt);
    const b = resolveWorkspace(wt.toUpperCase());
    expect(b.overlay).toEqual(a.overlay);
  });
});

describe('several processes create the same overlay at once (review Important 5)', () => {
  it('exactly one copy wins and no temp file is left', { timeout: 60000 }, async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const overlayTs = path.resolve('src/core/overlay.ts');
    const rootTs = path.resolve('src/core/root.ts');
    const script = `
      const { ensureOverlay } = await import(${JSON.stringify(pathToFileURL(overlayTs).href)});
      const { resolveWorkspace } = await import(${JSON.stringify(pathToFileURL(rootTs).href)});
      process.stdout.write(String(ensureOverlay(resolveWorkspace(${JSON.stringify(wt)}))));`;
    const run = () => new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd() }, (err, out, errOut) =>
        err ? reject(new Error(errOut)) : resolve(out.trim()));
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    expect(results.filter((r) => r === 'true')).toHaveLength(1);
    const dir = resolveWorkspace(wt).overlay!.dir;
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});
