import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer, IDLE_MS } from '../src/mcp/server.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { overlayKey } from '../src/core/workspace.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { FakeSource } from './freshness-helpers.js';
import { overlayFixture, listTree, ORDER_PKG } from './overlay-helpers.js';

const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');

class CountingSource extends FakeSource {
  stops = 0;
  override stop(): void {
    this.stops++;
  }
}

async function connect(startDir: string, roots: string[] | null, opts: { now?: () => number; sources?: CountingSource[] } = {}) {
  const server = createMcpServer(startDir, {
    now: opts.now,
    source: () => {
      const s = new CountingSource();
      opts.sources?.push(s);
      return s;
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const state = { roots: roots ?? [] };
  const client = roots === null
    ? new Client({ name: 't', version: '0' })
    : new Client({ name: 't', version: '0' }, { capabilities: { roots: { listChanged: true } } });
  if (roots !== null) {
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: state.roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  }
  await client.connect(b);
  return { client, state };
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => text(await client.callTool({ name, arguments: args }));

async function indexed() {
  const f = overlayFixture();
  await indexWorkspace(f.root);
  return f;
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('MCP answers from the worktree overlay', () => {
  it('cwd = worktree answers from the overlay, without cwd from the main index', async () => {
    const { root, wt } = await indexed();
    const { client } = await connect(root, null);
    expect(await call(client, 'find_symbol', { query: 'NewOrderController', cwd: wt })).toContain(`${ORDER_PKG}/NewOrderController.java:`);
    expect(await call(client, 'find_symbol', { query: 'NewOrderController' })).toContain('No symbol');
    expect(await call(client, 'find_symbol', { query: 'Old', cwd: wt })).not.toContain('class com.shop.order.Old ');
  });

  it('follows roots/list_changed into the worktree; status names the overlay first', async () => {
    const { root, wt } = await indexed();
    const { client, state } = await connect(root, [root]);
    expect(await call(client, 'find_symbol', { query: 'NewOrderController' })).toContain('No symbol');
    state.roots = [wt];
    await client.sendRootsListChanged();
    expect(await call(client, 'find_symbol', { query: 'NewOrderController' })).toContain(`${ORDER_PKG}/NewOrderController.java:`);
    const st = (await call(client, 'status')).split('\n');
    expect(st[0]).toBe(`worktree: ${wt} (branch task1) overlay of ${root}, mount order-service`);
    expect(st[1]).toBe(`codemap: ${path.join(root, '.graphtica', 'worktrees', overlayKey(wt), 'CODEMAP.md')}`);
    expect(fs.existsSync(path.join(root, '.graphtica', 'worktrees', overlayKey(wt), 'CODEMAP.md'))).toBe(true);
  });

  it('a server started inside the worktree answers from the overlay and writes nothing there', async () => {
    const { root, wt } = await indexed();
    const before = listTree(wt);
    const { client } = await connect(wt, null);
    expect(await call(client, 'find_symbol', { query: 'NewOrderController' })).toContain(`${ORDER_PKG}/NewOrderController.java:`);
    expect(fs.existsSync(path.join(root, '.graphtica', 'worktrees', overlayKey(wt), 'index.db'))).toBe(true);
    await call(client, 'status');
    expect(listTree(wt)).toEqual(before);
  });

  it('status on the main index starts with the index line; no roots is reported', async () => {
    const { root } = await indexed();
    const { client } = await connect(root, null);
    const st = (await call(client, 'status')).split('\n');
    expect(st[0]).toBe(`index: main  ${root}`);
    expect(st).toContain(`session folder: ${root} (client did not report roots)`);
  });

  it('lists every client root with the index it maps to', async () => {
    const { root, wt } = await indexed();
    const { client } = await connect(root, [root, wt]);
    const st = await call(client, 'status');
    expect(st).toContain(`roots:\n  ${root} → main\n  ${wt} → overlay ${overlayKey(wt)}`);
  });

  it('stops an idle overlay refresher and restarts it on use', async () => {
    const { root, wt } = await indexed();
    let t = 1_000_000;
    const sources: CountingSource[] = [];
    const { client } = await connect(root, null, { now: () => t, sources });
    await call(client, 'find_symbol', { query: 'Order', cwd: wt });
    const overlaySource = sources[sources.length - 1];
    t += IDLE_MS + 1;
    await call(client, 'find_symbol', { query: 'Order' });
    expect(overlaySource.stops).toBe(1);
    expect(await call(client, 'find_symbol', { query: 'NewOrderController', cwd: wt })).toContain(`${ORDER_PKG}/NewOrderController.java:`);
  });
});

describe('CLI in a worktree', () => {
  const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'index.ts');
  const TSX = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const cli = (args: string[], cwd: string) => spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8' });

  it('status and map work on the overlay and write nothing in the worktree', async () => {
    const { root, wt } = await indexed();
    const before = listTree(wt);
    const st = cli(['status'], wt);
    expect(st.status).toBe(0);
    expect(st.stdout.split('\n')[0]).toBe(`worktree: ${wt} (branch task1) overlay of ${root}, mount order-service`);
    const idx = cli(['index'], wt);
    expect(idx.status).toBe(0);
    expect(idx.stdout).toContain(`CODEMAP.md written to ${path.join(root, '.graphtica', 'worktrees', overlayKey(wt))}`);
    expect(listTree(wt)).toEqual(before);
  });
});
