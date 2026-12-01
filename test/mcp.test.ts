import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot } from '../src/core/root.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, tmpDir } from './helpers.js';

async function connect(dir: string): Promise<Client> {
  const server = createMcpServer(dir);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(b);
  return client;
}

const text = (r: any): string => r.content.map((c: any) => c.text).join('\n');

beforeAll(async () => {
  await javaPlugin.init();
});

describe('mcp server', () => {
  it('lists exactly the registered tools', async () => {
    const c = await connect(tmpDir());
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['callees', 'callers', 'endpoint', 'find_symbol', 'impact', 'module_overview', 'search', 'service_map', 'status', 'symbol_context']);
  });

  it('answers queries from an indexed workspace, from a subfolder', async () => {
    const root = copyFixture('java-basic');
    initRoot(root);
    await indexWorkspace(root);
    const c = await connect(path.join(root, 'app', 'src'));
    const r = await c.callTool({ name: 'find_symbol', arguments: { query: 'UserRepository' } });
    expect(text(r)).toContain('UserRepository.java:');
  });

  it('returns the init hint when there is no index', async () => {
    const c = await connect(tmpDir());
    const r = await c.callTool({ name: 'status', arguments: {} });
    expect(text(r)).toContain('graphtica init');
  });

  it('endpoint tool answers on a spring workspace', async () => {
    const root = copyFixture('spring-micro');
    initRoot(root);
    await indexWorkspace(root);
    const c = await connect(root);
    const r = await c.callTool({ name: 'endpoint', arguments: { query: 'GET /users/{id}' } });
    expect(text(r)).toContain('GET /users/{*}  user-service  com.shop.user.UserController#get(Long)');
  });
});

describe('mcp instructions', () => {
  it('sends the guidance as server instructions at the handshake', async () => {
    const { serverInstructions } = await import('../src/agent/guidance.js');
    const c = await connect(tmpDir());
    expect(c.getInstructions()).toBe(serverInstructions());
  });
});
