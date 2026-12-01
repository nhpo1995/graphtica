import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, type McpOptions } from '../src/mcp/server.js';
import type { ChangeSink, ChangeSource, WatchState } from '../src/core/freshness/source.js';
import type { RepoInfo } from '../src/core/walker.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot } from '../src/core/root.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, dumpConcepts, tmpDir } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';
const REPO = `${APP}/UserRepository.java`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');

class FakeSource implements ChangeSource {
  sink: ChangeSink | null = null;
  async start(_root: string, _repos: RepoInfo[], sink: ChangeSink): Promise<void> {
    this.sink = sink;
  }
  updateRepos(): void {}
  stop(): void {}
  state(): WatchState {
    return { kind: 'ok' };
  }
}

async function connect(dir: string, opts: McpOptions = {}): Promise<Client> {
  const server = createMcpServer(dir, opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(b);
  return client;
}

async function indexedJavaBasic(git = false): Promise<string> {
  const root = copyFixture('java-basic');
  initRoot(root);
  if (git) {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feat-x\n');
  }
  await indexWorkspace(root);
  return root;
}

function addMethod(root: string, name = 'countAll'): void {
  const p = path.join(root, REPO);
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('public User findById', `public long ${name}() {\n        return 0;\n    }\n\n    public User findById`));
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('mcp freshness', () => {
  it('an edit with its event is in the very next answer, with no warning', async () => {
    const root = await indexedJavaBasic();
    const src = new FakeSource();
    const c = await connect(root, { source: () => src });
    await c.callTool({ name: 'status', arguments: {} });
    addMethod(root);
    src.sink!.path(REPO);
    const out = text(await c.callTool({ name: 'find_symbol', arguments: { query: 'countAll' } }));
    expect(out).toContain('UserRepository#countAll()');
    expect(out).not.toContain('⚠');
  });

  it('manual mode warns first and is quiet after graphtica index', async () => {
    const root = await indexedJavaBasic();
    const src = new FakeSource();
    const c = await connect(root, { source: () => src, freshness: 'manual' });
    await c.callTool({ name: 'status', arguments: {} });
    addMethod(root);
    src.sink!.path(REPO);
    const out = text(await c.callTool({ name: 'find_symbol', arguments: { query: 'countAll' } }));
    expect(out.split('\n')[0]).toBe('⚠ 1 files changed since last index ((root)) — run `graphtica index`');
    await indexWorkspace(root);
    const after = text(await c.callTool({ name: 'find_symbol', arguments: { query: 'countAll' } }));
    expect(after).not.toContain('⚠');
    expect(after).toContain('#countAll()');
  });

  it('status shows freshness, watch, repos and branches', async () => {
    const root = await indexedJavaBasic(true);
    const src = new FakeSource();
    const c = await connect(root, { source: () => src, freshness: 'manual' });
    const out = text(await c.callTool({ name: 'status', arguments: {} }));
    expect(out).toContain('freshness: manual   watch: ok');
    expect(out).toContain('repos:');
    expect(out).toMatch(/\(root\)\s+feat-x\s+up to date/);
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const after = text(await c.callTool({ name: 'status', arguments: {} }));
    expect(after).toMatch(/\(root\)\s+main\s+up to date \(indexed on feat-x\)/);
  });

  it('status refreshes a stale CODEMAP; other tools never touch it', async () => {
    const root = await indexedJavaBasic();
    const src = new FakeSource();
    const c = await connect(root, { source: () => src });
    await c.callTool({ name: 'status', arguments: {} });
    const cm = path.join(root, 'CODEMAP.md');
    const before = fs.readFileSync(cm, 'utf8');
    addMethod(root);
    src.sink!.path(REPO);
    await c.callTool({ name: 'find_symbol', arguments: { query: 'countAll' } });
    await c.callTool({ name: 'callers', arguments: { symbol: 'com.acme.app.UserRepository#findById(Long)' } });
    expect(fs.readFileSync(cm, 'utf8')).toBe(before);
    const st = text(await c.callTool({ name: 'status', arguments: {} }));
    expect(st).toContain('codemap: fresh');
    expect(fs.readFileSync(cm, 'utf8')).not.toBe(before);
  });

  it('a server started before the first index answers once the index exists (Review Focus 5)', async () => {
    const root = copyFixture('java-basic');
    initRoot(root);
    const src = new FakeSource();
    const c = await connect(root, { source: () => src });
    expect(text(await c.callTool({ name: 'find_symbol', arguments: { query: 'UserRepository' } }))).toContain('graphtica index');
    await indexWorkspace(root);
    expect(text(await c.callTool({ name: 'find_symbol', arguments: { query: 'UserRepository' } }))).toContain('UserRepository.java:');
  });
});

const hasGit = spawnSync('git', ['--version']).status === 0;

describe('mcp freshness with real git', () => {
  it.skipIf(!hasGit)('follows git checkout with the real watchers', { timeout: 60000 }, async () => {
    const root = copyFixture('spring-micro');
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feat');
    const ctl = path.join(root, 'user-service/src/main/java/com/shop/user/UserController.java');
    fs.writeFileSync(ctl, fs.readFileSync(ctl, 'utf8').replace('@DeleteMapping("/{id}")', '@PostMapping("/{id}/archive")'));
    git('commit', '-q', '-am', 'archive');
    git('checkout', '-q', 'main');
    initRoot(root);
    await indexWorkspace(root);
    const c = await connect(root);
    await c.callTool({ name: 'status', arguments: {} });

    const check = async (expectArchive: boolean) => {
      for (let i = 0; i < 50; i++) {
        const out = text(await c.callTool({ name: 'endpoint', arguments: { query: '/users' } }));
        if (out.includes('archive') === expectArchive) return;
        await sleep(100);
      }
      throw new Error(`endpoint never ${expectArchive ? 'showed' : 'dropped'} the archive route`);
    };
    git('checkout', '-q', 'feat');
    await check(true);
    const full = copyFixture('spring-micro');
    fs.writeFileSync(path.join(full, 'user-service/src/main/java/com/shop/user/UserController.java'), fs.readFileSync(ctl, 'utf8'));
    initRoot(full);
    await indexWorkspace(full, { full: true });
    expect(await dumpConcepts(root)).toEqual(await dumpConcepts(full));
    git('checkout', '-q', 'main');
    await check(false);
  });
});

describe('cli status', () => {
  it('prints the repos table', async () => {
    const root = await indexedJavaBasic(true);
    const { fileURLToPath, pathToFileURL } = await import('node:url');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(here, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
      path.join(here, '..', 'src', 'cli', 'index.ts'), 'status'], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('repos:');
    expect(r.stdout).toMatch(/\(root\)\s+feat-x\s+up to date/);
    expect(r.stdout).not.toContain('freshness:');
    void tmpDir;
  });
});

describe('mcp before the first index finished (review I6)', () => {
  it('an index.db without a completed index still gets the hint', async () => {
    const { openStore } = await import('../src/core/store/store.js');
    const { dbPath } = await import('../src/core/root.js');
    const root = copyFixture('java-basic');
    initRoot(root);
    openStore(dbPath(root)).close(); // schema only, as a CLI index creates it before its first commit
    const c = await connect(root, { source: () => new FakeSource() });
    expect(text(await c.callTool({ name: 'find_symbol', arguments: { query: 'UserRepository' } }))).toContain('graphtica index');
    await indexWorkspace(root);
    expect(text(await c.callTool({ name: 'find_symbol', arguments: { query: 'UserRepository' } }))).toContain('UserRepository.java:');
  });
});
