import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, SCHEMA_VERSION, IndexVersionError } from '../src/core/store/store.js';
import type { Extracted } from '../src/core/types.js';
import { tmpDir } from './helpers.js';

function sample(): Extracted {
  return {
    context: { packageName: 'com.x', singleImports: {}, wildcardImports: [], staticImports: [] },
    symbols: [
      { localId: 1, parentLocalId: null, kind: 'class', name: 'UserService', fqn: 'com.x.UserService', signature: 'class UserService', modifiers: ['public'], lineStart: 1, lineEnd: 10, doc: null, typeRef: null, paramTypes: null },
      { localId: 2, parentLocalId: 1, kind: 'method', name: 'find', fqn: 'com.x.UserService#find(Long)', signature: 'User find(Long id)', modifiers: [], lineStart: 2, lineEnd: 4, doc: 'Finds.', typeRef: 'User', paramTypes: ['Long'] },
    ],
    annotations: [{ symbolLocalId: 1, name: 'Service', args: {} }],
    refs: [{ srcLocalId: 2, kind: 'call', targetName: 'findById', line: 3 }],
    comments: [{ lineStart: 5, colStart: 1, lineEnd: 5, colEnd: 10, kind: 'line' }],
    constants: [],
    parseOk: true,
  };
}

function count(store: ReturnType<typeof openStore>, table: string): number {
  return (store.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
}

describe('store', () => {
  it('opens empty in-memory store with schema version', () => {
    const s = openStore(':memory:');
    expect(SCHEMA_VERSION).toBe(2);
    expect(s.getMeta('schema_version')).toBe('2');
    s.close();
  });

  it('recreates DB when schema_version differs', () => {
    const p = path.join(tmpDir(), 'index.db');
    let s = openStore(p);
    s.insertFile({ moduleId: null, path: 'a/A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    s.setMeta('schema_version', '0');
    s.close();
    s = openStore(p);
    expect(count(s, 'files')).toBe(0);
    expect(s.getMeta('schema_version')).toBe('2');
    s.close();
  });

  it('older schema is rebuilt', () => {
    const p = path.join(tmpDir(), 'index.db');
    let s = openStore(p);
    s.insertFile({ moduleId: null, path: 'a/A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    s.setMeta('schema_version', String(SCHEMA_VERSION - 1));
    s.close();
    s = openStore(p);
    expect(count(s, 'files')).toBe(0);
    expect(s.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    s.close();
  });

  it('newer schema is refused, not deleted', () => {
    const p = path.join(tmpDir(), 'index.db');
    let s = openStore(p);
    s.insertFile({ moduleId: null, path: 'a/A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    s.setMeta('schema_version', String(SCHEMA_VERSION + 1));
    s.close();
    expect(() => openStore(p)).toThrow(IndexVersionError);
    expect(() => openStore(p)).toThrow(`Index at ${p} was built by a newer Graphtica (schema ${SCHEMA_VERSION + 1}); upgrade graphtica or delete .graphtica/.`);
    const db = new DatabaseSync(p, { readOnly: true });
    expect((db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c).toBe(1);
    db.close();
  });

  it('deleteFile cascades to symbols, refs, comments, annotations', () => {
    const s = openStore(':memory:');
    const fid = s.insertFile({ moduleId: null, path: 'a/A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    const r = s.insertExtracted(fid, sample());
    expect(r.localToId.size).toBe(2);
    expect(r.insertedNames.has('find')).toBe(true);
    s.deleteFile('a/A.java');
    for (const t of ['symbols', 'refs', 'comments', 'annotations', 'file_context']) expect(count(s, t)).toBe(0);
    s.close();
  });

  it("ref target becomes NULL when target symbol's file is deleted", () => {
    const s = openStore(':memory:');
    const fa = s.insertFile({ moduleId: null, path: 'A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    const fb = s.insertFile({ moduleId: null, path: 'B.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    s.insertExtracted(fa, sample());
    const b = s.insertExtracted(fb, { ...sample(), refs: [], annotations: [], comments: [] });
    const target = b.localToId.get(2)!;
    s.db.prepare('UPDATE refs SET target_id = ?').run(target);
    s.deleteFile('B.java');
    const row = s.db.prepare('SELECT target_id FROM refs').get() as { target_id: number | null };
    expect(row.target_id).toBeNull();
    s.close();
  });

  it('fts finds symbol by name prefix', () => {
    const s = openStore(':memory:');
    const fid = s.insertFile({ moduleId: null, path: 'A.java', lang: 'java', hash: 'h', mtime: 1, size: 1, loc: 1, parseOk: true, generated: false });
    const r = s.insertExtracted(fid, sample());
    const rows = s.db.prepare("SELECT rowid FROM symbols_fts WHERE symbols_fts MATCH 'User*'").all() as { rowid: number }[];
    expect(rows.map((x) => x.rowid)).toContain(r.localToId.get(1));
    s.close();
  });
});

describe('newer schema over MCP', () => {
  it('answers with the upgrade hint', async () => {
    const { indexedJavaBasic, FakeSource } = await import('./freshness-helpers.js');
    const { createMcpServer } = await import('../src/mcp/server.js');
    const { dbPath } = await import('../src/core/root.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const root = await indexedJavaBasic();
    const s = openStore(dbPath(root));
    s.setMeta('schema_version', String(SCHEMA_VERSION + 1));
    s.close();
    const server = createMcpServer(root, { source: () => new FakeSource() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(b);
    const r: any = await client.callTool({ name: 'find_symbol', arguments: { query: 'UserService' } });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('was built by a newer Graphtica');
    await client.close();
  });
});
