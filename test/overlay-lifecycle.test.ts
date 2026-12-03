import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { resolveWorkspace } from '../src/core/root.js';
import { ensureOverlay, listOverlays, pruneOverlays } from '../src/core/overlay.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { FakeSource } from './freshness-helpers.js';
import { byCodeUnit } from '../src/core/format.js';
import { writeTree } from './helpers.js';
import { overlayFixture } from './overlay-helpers.js';

const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');

async function connect(startDir: string) {
  const server = createMcpServer(startDir, { source: () => new FakeSource() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(b);
  return client;
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('overlay lifecycle', () => {
  it('prunes the overlay of a removed worktree and keeps a live one', async () => {
    const { root, wt } = overlayFixture();
    writeTree(root, { 'user-service/.git/worktrees/u1/commondir': '../..\n' });
    const wt2 = path.join(root, 'user-service-u1');
    writeTree(wt2, { '.git': 'gitdir: ../user-service/.git/worktrees/u1\n' });
    await indexWorkspace(root);
    const a = resolveWorkspace(wt);
    const b = resolveWorkspace(wt2);
    ensureOverlay(a);
    ensureOverlay(b);
    expect(listOverlays(root).map((o) => o.key).sort(byCodeUnit)).toEqual([a.overlay!.key, b.overlay!.key].sort(byCodeUnit));
    fs.rmSync(wt, { recursive: true });
    expect(pruneOverlays(root)).toEqual([a.overlay!.key]);
    expect(fs.existsSync(a.overlay!.dir)).toBe(false);
    expect(fs.existsSync(b.overlay!.dir)).toBe(true);
  });

  // a deleted worktree inside the parent is just a missing folder under the root: it gets the main index
  it('a call into a deleted worktree outside the root gets the no-root hint; the next server start prunes it', async () => {
    const { root, wt } = overlayFixture('outside');
    await indexWorkspace(root);
    const client = await connect(root);
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: wt } }))).toContain('OrderService');
    const dir = resolveWorkspace(wt).overlay!.dir;
    fs.rmSync(wt, { recursive: true });
    expect(text(await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: wt } }))).toContain('No Graphtica index found');
    const again = await connect(root);
    await again.callTool({ name: 'status', arguments: {} });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('status at the main root lists the overlays with their size', async () => {
    const { root, wt } = overlayFixture();
    await indexWorkspace(root);
    const client = await connect(root);
    await client.callTool({ name: 'find_symbol', arguments: { query: 'Order', cwd: wt } });
    const st = text(await client.callTool({ name: 'status', arguments: {} }));
    const key = resolveWorkspace(wt).overlay!.key;
    expect(st).toMatch(new RegExp(`worktree overlays:\\n  ${key}  .+order-service-task1  \\d+\\.\\d MB`));
  });
});
