import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot } from '../src/core/root.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture } from './helpers.js';
import { listTree } from './overlay-helpers.js';

/** P3 spec §8.3: the whole P3 flow over MCP with real git and real watchers on a copy of spring-micro. */

const hasGit = spawnSync('git', ['--version']).status === 0;
const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

async function connect(startDir: string): Promise<Client> {
  const server = createMcpServer(startDir);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(b);
  return client;
}

/** Poll a tool until its answer contains (or lacks) `needle`. */
async function until(c: Client, args: Record<string, unknown>, needle: string, present = true): Promise<string> {
  let out = '';
  for (let i = 0; i < 60; i++) {
    out = text(await c.callTool({ name: 'endpoint', arguments: args }));
    if (out.includes(needle) === present) return out;
    await sleep(100);
  }
  throw new Error(`endpoint ${JSON.stringify(args)} never ${present ? 'showed' : 'dropped'} ${needle}:\n${out}`);
}

const addRoute = (file: string, route: string) =>
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('@DeleteMapping("/{id}")', `@PostMapping("/{id}/${route}")`));

beforeAll(async () => {
  await javaPlugin.init();
});

describe('P3 end to end', () => {
  it.skipIf(!hasGit)('edits, branch switch and a worktree overlay over MCP', { timeout: 120000 }, async () => {
    const root = copyFixture('spring-micro');
    const svc = path.join(root, 'user-service');
    git(svc, 'init', '-q', '-b', 'main');
    git(svc, 'add', '.');
    git(svc, 'commit', '-q', '-m', 'base');
    const wt = path.join(root, 'user-service-task1');
    git(svc, 'worktree', 'add', '-q', wt, '-b', 'task1');
    initRoot(root);
    await indexWorkspace(root);
    const main = await connect(root);
    await main.callTool({ name: 'status', arguments: {} });

    // 1. an edit in the main checkout
    const ctl = path.join(svc, 'src/main/java/com/shop/user/UserController.java');
    addRoute(ctl, 'edited');
    await until(main, { query: '/users' }, 'edited');

    // 2. a branch switch in the main checkout
    git(svc, 'checkout', '-q', '-b', 'other');
    git(svc, 'commit', '-q', '-am', 'edited');
    git(svc, 'checkout', '-q', 'main');
    await until(main, { query: '/users' }, 'edited', false);

    // 3. the worktree answers with its own code; the main answer stays the main checkout's
    const before = listTree(wt);
    addRoute(path.join(wt, 'src/main/java/com/shop/user/UserController.java'), 'archive');
    const inWt = await until(main, { query: '/users', cwd: wt }, 'archive');
    expect(inWt).toContain('src/main/java/com/shop/user/UserController.java:');
    expect(inWt).not.toContain('user-service/src/');
    expect(text(await main.callTool({ name: 'endpoint', arguments: { query: '/users' } }))).not.toContain('archive');

    // 4. a second server started in the worktree, in parallel
    const second = await connect(wt);
    await until(second, { query: '/users' }, 'archive');
    await until(main, { query: '/users' }, 'archive', false);
    const st = text(await second.callTool({ name: 'status', arguments: {} }));
    expect(st.split('\n')[0]).toBe(`worktree: ${wt} (branch task1) overlay of ${root}, mount user-service`);
    // nothing written in the worktree besides the edit
    expect(listTree(wt).filter((f) => !f.startsWith('.git'))).toEqual(before.filter((f) => !f.startsWith('.git')));
  });
});
