import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Refresher } from '../src/core/freshness/refresher.js';
import { FsChangeSource } from '../src/core/freshness/fs-source.js';
import type { ChangeSink, ChangeSource, WatchState } from '../src/core/freshness/source.js';
import type { RepoInfo } from '../src/core/walker.js';
import { WorkspaceSnapshot } from '../src/core/snapshot.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, tmpDir, writeTree } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';
const REPO = `${APP}/UserRepository.java`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeSource implements ChangeSource {
  sink: ChangeSink | null = null;
  updates = 0;
  constructor(private readonly startWith: Promise<void> = Promise.resolve()) {}
  async start(_root: string, _repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.sink = sink;
    await this.startWith;
  }
  updateRepos(): void {
    this.updates++;
  }
  stop(): void {}
  state(): WatchState {
    return { kind: 'ok' };
  }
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

async function indexed(git = false): Promise<string> {
  const root = copyFixture('java-basic');
  initRoot(root);
  if (git) {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  }
  await indexWorkspace(root);
  return root;
}

beforeAll(async () => {
  await javaPlugin.init();
});
afterEach(() => vi.restoreAllMocks());

describe('stale index.lock', () => {
  it('a lock older than a minute (crashed git) is ignored', async () => {
    const root = await indexed(true);
    const source = new FakeSource();
    const r = new Refresher(root, { mode: 'auto', source, quietMs: 20, maxWaitMs: 300 });
    r.start();
    expect(await r.beforeTool()).toEqual([]);
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    addMethod(root);
    source.sink!.path(REPO);
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });
});

describe('M4: every write of indexWorkspace retries while the DB is busy', () => {
  it('root_name is written inside the retry loop', { timeout: 30000 }, async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = await indexed();
    addMethod(root);
    const locker = new DatabaseSync(dbPath(root));
    locker.exec('BEGIN IMMEDIATE');
    setTimeout(() => {
      locker.exec('COMMIT');
      locker.close();
    }, 100);
    await indexWorkspace(root, { derived: 'lazy', deadline: Date.now() + 20_000 });
    expect(find(root, 'countAll')).toContain('#countAll()');
  });

  it('CLI index waits for a busy DB instead of failing', { timeout: 60000 }, async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = await indexed();
    addMethod(root);
    const here = path.dirname(fileURLToPath(import.meta.url));
    const cli = path.join(here, '..', 'src', 'cli', 'index.ts');
    const tsx = pathToFileURL(path.join(here, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const locker = new DatabaseSync(dbPath(root));
    locker.exec('BEGIN IMMEDIATE');
    const child = spawn(process.execPath, ['--import', tsx, cli, 'index'], { cwd: root });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    // longer than one busy_timeout (5 s): without a deadline the CLI gives up before the lock is released
    setTimeout(() => {
      locker.exec('COMMIT');
      locker.close();
    }, 8000);
    const code = await new Promise<number | null>((res) => child.on('close', res));
    expect(err).not.toContain('locked');
    expect(code).toBe(0);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });
});

/** fs.watch stand-in: records each watcher so the test can fire events and errors */
function fakeWatch() {
  const regs: { dir: string; listener: (ev: string, name: string | null) => void; w: EventEmitter & { close(): void } }[] = [];
  const watchFn = ((p: string, _o: any, l: any) => {
    const w = Object.assign(new EventEmitter(), { close: () => undefined });
    regs.push({ dir: path.resolve(p), listener: l, w });
    return w;
  }) as unknown as typeof fs.watch;
  return { regs, watchFn };
}

function svcWorkspace(): { root: string; repos: RepoInfo[] } {
  const root = tmpDir();
  writeTree(root, {
    'svc/.git/HEAD': 'ref: refs/heads/main\n',
    'svc/pom.xml': '<project/>',
    'svc/src/main/java/a/A.java': 'package a;\npublic class A {}\n',
  });
  return { root, repos: [{ path: 'svc', gitDir: path.join(root, 'svc', '.git') } as RepoInfo] };
}

describe('FsChangeSource git watcher errors', () => {
  it('a git watcher that errored is recreated by the next updateRepos', async () => {
    const { root, repos } = svcWorkspace();
    const { regs, watchFn } = fakeWatch();
    const src = new FsChangeSource({ platform: 'win32', watchFn });
    const rescans: string[] = [];
    await src.start(root, repos, { path: () => undefined, rescan: (d) => rescans.push(d) });
    const gitDir = path.resolve(repos[0].gitDir);
    const onGit = () => regs.filter((r) => r.dir === gitDir);
    expect(onGit()).toHaveLength(1);
    onGit()[0].w.emit('error', Object.assign(new Error('io'), { code: 'EIO' }));
    expect(rescans).toContain('svc');
    src.updateRepos(repos);
    expect(onGit()).toHaveLength(2);
  });

  it('the refresher hands the repos back to the source after a rescan, so lost watchers come back', async () => {
    const root = await indexed();
    const source = new FakeSource();
    const r = new Refresher(root, { mode: 'auto', source, quietMs: 20 });
    r.start();
    await r.beforeTool();
    const before = source.updates;
    source.sink!.rescan('');
    await r.beforeTool();
    expect(source.updates).toBeGreaterThan(before);
  });
});

describe('FsChangeSource directory change events', () => {
  async function fired(platform: NodeJS.Platform) {
    const { root, repos } = svcWorkspace();
    const { regs, watchFn } = fakeWatch();
    const src = new FsChangeSource({ platform, watchFn });
    const paths: string[] = [];
    const rescans: string[] = [];
    await src.start(root, repos, { path: (p) => paths.push(p), rescan: (d) => rescans.push(d) });
    const tree = regs.find((r) => r.dir === path.resolve(root))!;
    tree.listener('change', path.join('svc', 'src', 'main', 'java', 'a'));
    await sleep(100);
    return { paths, rescans };
  }

  it('darwin: a change on a directory (FSEvents "scan subdirs") rescans it', async () => {
    const { rescans } = await fired('darwin');
    expect(rescans).toContain('svc/src/main/java/a');
  });

  it('win32: a directory mtime change stays silent', async () => {
    const { paths, rescans } = await fired('win32');
    expect(paths).toEqual([]);
    expect(rescans).toEqual([]);
  });
});

describe('Refresher startup', () => {
  it('manual: a call during startup gets no "updating" line', async () => {
    const root = await indexed();
    const r = new Refresher(root, { mode: 'manual', source: new FakeSource(new Promise(() => undefined)), quietMs: 20, maxWaitMs: 100 });
    r.start();
    expect(await r.beforeTool()).toEqual([]);
  });

  it('a snapshot that failed at startup is retried on the next call', async () => {
    const root = await indexed();
    addMethod(root);
    const real = WorkspaceSnapshot.create.bind(WorkspaceSnapshot);
    vi.spyOn(WorkspaceSnapshot, 'create').mockRejectedValueOnce(new Error('boom')).mockImplementation(real);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = new Refresher(root, { mode: 'auto', source: new FakeSource(), quietMs: 20, maxWaitMs: 2000 });
    r.start();
    await r.beforeTool();
    expect(await r.beforeTool()).toEqual([]);
    expect(find(root, 'countAll')).toContain('#countAll()');
  });
});
