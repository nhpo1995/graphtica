import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Refresher } from '../src/core/freshness/refresher.js';
import { NoWatchSource, type ChangeSink, type ChangeSource, type WatchState } from '../src/core/freshness/source.js';
import { readFreshnessConfig } from '../src/core/freshness/config.js';
import type { RepoInfo } from '../src/core/walker.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';
const REPO = `${APP}/UserRepository.java`;

class FakeSource implements ChangeSource {
  sink: ChangeSink | null = null;
  repos: RepoInfo[] = [];
  async start(_root: string, repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.sink = sink;
    this.repos = repos;
  }
  updateRepos(repos: RepoInfo[]): void {
    this.repos = repos;
  }
  stop(): void {}
  state(): WatchState {
    return { kind: 'ok' };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(mode: 'auto' | 'manual' = 'auto', opts: { git?: boolean; maxWaitMs?: number; source?: ChangeSource } = {}) {
  const root = copyFixture('java-basic');
  initRoot(root);
  if (opts.git) {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  }
  await indexWorkspace(root);
  const source = opts.source ?? new FakeSource();
  const r = new Refresher(root, { mode, source, quietMs: 20, maxWaitMs: opts.maxWaitMs ?? 2000 });
  r.start();
  return { root, source: source as FakeSource, r };
}

function addMethod(root: string, name = 'countAll'): void {
  const p = path.join(root, REPO);
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('public User findById', `public long ${name}() {\n        return 0;\n    }\n\n    public User findById`));
}

function find(root: string, q: string): string {
  const s = openStore(dbPath(root));
  try {
    return findSymbol(s, { query: q });
  } finally {
    s.close();
  }
}

const meta = (root: string, key: string) => {
  const s = openStore(dbPath(root));
  try {
    return s.getMeta(key);
  } finally {
    s.close();
  }
};

beforeAll(async () => {
  await javaPlugin.init();
});

describe('Refresher auto', () => {
  it('an edit with its event is visible after beforeTool', async () => {
    const { root, source, r } = await setup();
    await r.beforeTool();
    addMethod(root);
    source.sink!.path(REPO);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('UserRepository#countAll()');
  });

  it('an event that arrives during the settle window is included', async () => {
    const { root, source, r } = await setup();
    await r.beforeTool();
    addMethod(root);
    const p = r.beforeTool();
    setTimeout(() => source.sink!.path(REPO), 5);
    expect(await p).toEqual([]);
    expect(find(root, 'countAll')).toContain('UserRepository#countAll()');
  });

  it('waits for index.lock; an event during the wait is kept for the next call', async () => {
    const { root, source, r } = await setup('auto', { git: true });
    await r.beforeTool();
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    addMethod(root, 'first');
    source.sink!.path(REPO);
    const p = r.beforeTool();
    await sleep(100);
    addMethod(root, 'second');
    source.sink!.path(REPO);
    fs.rmSync(lock);
    expect(await p).toEqual([]);
    expect(find(root, 'first')).toContain('#first()');
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'second')).toContain('#second()');
  });

  it('answers with the updating line when the lock never goes away, then catches up', async () => {
    const { root, source, r } = await setup('auto', { git: true, maxWaitMs: 300 });
    await r.beforeTool();
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    addMethod(root);
    source.sink!.path(REPO);
    expect(await r.beforeTool()).toEqual(['⚠ index is updating (1 files pending) — results may be outdated']);
    fs.rmSync(lock);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });

  it('does no work without a tool call', async () => {
    const { root, source, r } = await setup();
    await r.beforeTool();
    const indexedAt = meta(root, 'indexed_at');
    const codemap = fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8');
    for (let i = 0; i < 50; i++) {
      addMethod(root, `m${i}`);
      source.sink!.path(REPO);
    }
    await sleep(200);
    expect(meta(root, 'indexed_at')).toBe(indexedAt);
    expect(fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8')).toBe(codemap);
  });

  it('rescans on every call when the source is off', async () => {
    const { root, r } = await setup('auto', { source: new NoWatchSource() });
    expect(r.header()).toBe('freshness: auto   watch: off');
    await r.beforeTool();
    addMethod(root);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });
});

describe('Refresher manual', () => {
  it('warns about real edits only and clears after graphtica index', async () => {
    const { root, source, r } = await setup('manual');
    expect(await r.beforeTool()).toEqual([]);
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, `${APP}/User.java`), t, t);
    source.sink!.path(`${APP}/User.java`);
    expect(await r.beforeTool()).toEqual([]);
    addMethod(root);
    source.sink!.path(REPO);
    expect(await r.beforeTool()).toEqual(['⚠ 1 files changed since last index ((root)) — run `graphtica index`']);
    expect(find(root, 'countAll')).toContain('No symbol matches');
    expect(r.pendingByRepo()).toEqual(new Map([['', 1]]));
    await indexWorkspace(root);
    expect(await r.beforeTool()).toEqual([]);
  });

  it('a file edited after the index run started stays pending', async () => {
    const { root, source, r } = await setup('manual');
    addMethod(root, 'a');
    source.sink!.path(REPO);
    expect((await r.beforeTool())[0]).toContain('1 files changed');
    await indexWorkspace(root);
    addMethod(root, 'b');
    const p = path.join(root, REPO);
    const t = new Date(Number(meta(root, 'index_started_at')) + 1);
    fs.utimesSync(p, t, t);
    expect((await r.beforeTool())[0]).toContain('1 files changed');
  });

  it('header shows the mode', async () => {
    const { r } = await setup('manual');
    expect(r.header()).toBe('freshness: manual   watch: ok');
  });
});

describe('readFreshnessConfig', () => {
  it('reads the mode from .graphtica/config.json', () => {
    const root = copyFixture('java-basic');
    initRoot(root);
    expect(readFreshnessConfig(root)).toBeNull();
    fs.writeFileSync(path.join(root, '.graphtica', 'config.json'), '{"freshness":"manual"}');
    expect(readFreshnessConfig(root)).toBe('manual');
    fs.writeFileSync(path.join(root, '.graphtica', 'config.json'), '{garbage');
    expect(readFreshnessConfig(root)).toBeNull();
    fs.writeFileSync(path.join(root, '.graphtica', 'config.json'), '{"freshness":"sometimes"}');
    expect(readFreshnessConfig(root)).toBeNull();
  });
});

describe('Refresher startup catch-up (review I1, I2)', () => {
  it('manual: changes made while the server was down are reported on the first call', async () => {
    const root = copyFixture('java-basic');
    initRoot(root);
    await indexWorkspace(root);
    addMethod(root);
    const r = new Refresher(root, { mode: 'manual', source: new FakeSource(), quietMs: 20 });
    r.start();
    expect(await r.beforeTool()).toEqual(['⚠ 1 files changed since last index ((root)) — run `graphtica index`']);
  });

  it('auto: a startup index that fails keeps the backlog for the next call', { timeout: 30000 }, async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = copyFixture('java-basic');
    initRoot(root);
    await indexWorkspace(root);
    addMethod(root);
    const locker = new DatabaseSync(dbPath(root));
    locker.exec('BEGIN IMMEDIATE');
    const r = new Refresher(root, { mode: 'auto', source: new FakeSource(), quietMs: 20, maxWaitMs: 300 });
    r.start();
    expect((await r.beforeTool())[0]).toContain('index is updating');
    locker.exec('COMMIT');
    locker.close();
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });
});
