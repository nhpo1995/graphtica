import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from '../src/mcp/server.js';
import { NoWatchSource } from '../src/core/freshness/source.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

const cls = (pkg: string, name: string) => `package ${pkg};\npublic class ${name} { public void run() {} }\n`;
const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');

async function parentWorkspace(): Promise<string> {
  const parent = path.join(tmpDir(), 'parent');
  writeTree(parent, {
    '.graphtica/.keep': '',
    'order-service/.git/HEAD': 'ref: refs/heads/main\n',
    'order-service/.git/worktrees/task1/HEAD': 'ref: refs/heads/task1\n',
    'order-service/.git/worktrees/task1/commondir': '../..\n',
    'order-service/src/main/java/a/Order.java': cls('a', 'Order'),
    'order-service-task1/.git': 'gitdir: ../order-service/.git/worktrees/task1\n',
    'order-service-task1/src/main/java/a/Order.java': cls('a', 'Order'),
  });
  await indexWorkspace(parent);
  return parent;
}

const worktreeMessage = (parent: string) =>
  `This folder is a git worktree of ${path.join(parent, 'order-service')}; the index at ${parent} describes another checkout. Graphtica support for worktrees is coming (P3b).`;

async function connect(startDir: string, roots: string[] | null) {
  const server = createMcpServer(startDir, { source: () => new NoWatchSource() });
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

beforeAll(async () => {
  await javaPlugin.init();
});

describe('session folder from MCP roots', () => {
  it('answers for the reported root and names it in status', async () => {
    const parent = await parentWorkspace();
    const { client } = await connect(parent, [path.join(parent, 'order-service')]);
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order' } }))).toContain('order-service/src/main/java/a/Order.java');
    const st = text(await client.callTool({ name: 'status', arguments: {} }));
    expect(st.split('\n')[0]).toBe(`session folder: ${path.join(parent, 'order-service')} (roots)`);
  });

  it('switches to the worktree message after roots/list_changed', async () => {
    const parent = await parentWorkspace();
    const { client, state } = await connect(parent, [path.join(parent, 'order-service')]);
    await client.callTool({ name: 'find_symbol', arguments: { query: 'Order' } });
    state.roots = [path.join(parent, 'order-service-task1')];
    await client.sendRootsListChanged();
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order' } }))).toBe(worktreeMessage(parent));
  });

  it('cwd wins over roots; a relative cwd resolves against the start dir', async () => {
    const parent = await parentWorkspace();
    const { client } = await connect(parent, [path.join(parent, 'order-service')]);
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: path.join(parent, 'order-service-task1') } }))).toBe(worktreeMessage(parent));
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: 'order-service-task1/src' } }))).toBe(worktreeMessage(parent));
  });
});

describe('session folder without roots', () => {
  it('uses cwd when given, else the start dir, and says roots were not reported', async () => {
    const parent = await parentWorkspace();
    const { client } = await connect(parent, null);
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: path.join(parent, 'order-service-task1') } }))).toBe(worktreeMessage(parent));
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order' } }))).toContain('Order.java');
    const st = text(await client.callTool({ name: 'status', arguments: {} }));
    expect(st.split('\n')[0]).toBe(`session folder: ${parent} (client did not report roots)`);
  });

  it('every tool accepts an optional cwd', async () => {
    const parent = await parentWorkspace();
    const { client } = await connect(parent, null);
    for (const t of (await client.listTools()).tools) {
      expect((t.inputSchema.properties as any)?.cwd, t.name).toBeDefined();
      expect(t.inputSchema.required ?? [], t.name).not.toContain('cwd');
    }
  });
});
