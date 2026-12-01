import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore, type Store } from '../src/core/store/store.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { symbolContext } from '../src/query/symbol-context.js';
import { callers, callees } from '../src/query/call-graph.js';
import { search } from '../src/query/search.js';
import { status } from '../src/query/status.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, tmpDir, writeTree } from './helpers.js';

let root: string;
let store: Store;

beforeAll(async () => {
  await javaPlugin.init();
  root = copyFixture('java-basic');
  initRoot(root);
  await indexWorkspace(root);
  store = openStore(dbPath(root));
});
afterAll(() => store.close());

describe('queries', () => {
  it('findSymbol matches by name prefix with location', () => {
    const out = findSymbol(store, { query: 'UserServ' });
    const first = out.split('\n')[0];
    expect(first).toMatch(/^(interface com\.acme\.app\.UserService|class com\.acme\.app\.UserServiceImpl)\s/);
    expect(first).toContain('app/src/main/java/com/acme/app/');
  });

  it('findSymbol truncates with a hint', () => {
    const lines = findSymbol(store, { query: 'find', limit: 2 }).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(/^… \d+ more \(use limit\/offset\)$/);
  });

  it('callers of an implementation include callers via the interface', () => {
    const out = callers(store, { symbol: 'com.acme.app.UserServiceImpl#find(Long)' });
    expect(out).toContain('com.acme.app.UserController#get(Long)');
    expect(out).toContain(' (via com.acme.app.UserService#find(Long))');
  });

  it('callees list resolved targets', () => {
    expect(callees(store, { symbol: 'com.acme.app.UserController#get(Long)' })).toContain('com.acme.app.User#getName()');
  });

  it('symbolContext reports ambiguity and full context', () => {
    expect(symbolContext(store, { symbol: 'find' })).toContain('Ambiguous: pass a fully-qualified name.');
    const ctx = symbolContext(store, { symbol: 'com.acme.app.UserService#find(Long)' });
    expect(ctx).toContain('Definition');
    expect(ctx).toContain('Implemented by');
    expect(ctx).toContain('com.acme.app.UserServiceImpl#find(Long)');
    expect(ctx).toContain('Callers');
  });

  it('unknown symbols give a helpful message', () => {
    expect(callers(store, { symbol: 'Nope#x()' })).toBe('No symbol matches "Nope#x()". Try find_symbol.');
  });

  it('search separates code from comments', () => {
    expect(search(root, store, { query: 'deleteAll', scope: 'code' })).toBe('No matches.');
    const all = search(root, store, { query: 'deleteAll', scope: 'all' });
    expect(all.split('\n')).toHaveLength(1);
    expect(all).toContain('[commented_code]');
    expect(search(root, store, { query: 'Display name', scope: 'comment' })).toContain('[doc]');
    const code = search(root, store, { query: 'findById' });
    expect(code).toContain('[code]');
    expect(code).toMatch(/UserServiceImpl\.java:\d+/);
  });

  it('status reports counts and codemap freshness', () => {
    const out = status(root, store);
    expect(out).toContain('refs resolved:');
    expect(out).toContain('codemap: fresh');
    const p = path.join(root, 'CODEMAP.md');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/fingerprint:[0-9a-f]+/, 'fingerprint:000000000000'));
    expect(status(root, store)).toContain('codemap: stale');
    fs.rmSync(p);
    expect(status(root, store)).toContain('codemap: missing');
  });
});

describe('status (P2)', () => {
  it('framework health on the micro fixture', async () => {
    const r = copyFixture('spring-micro');
    initRoot(r);
    await indexWorkspace(r);
    const s = openStore(dbPath(r));
    const out = status(r, s);
    s.close();
    expect(out).toMatch(/^plugins: spring-core-services:4,/m);
    expect(out).toContain('services: 4');
    expect(out).toContain('endpoints: 5');
    expect(out).toContain('remote calls linked: 3/4');
    expect(out).toContain('channels: 3');
  });

  it('warns when openapi-generator is configured but nothing is generated', async () => {
    const r = tmpDir();
    writeTree(r, {
      'api/pom.xml': '<project><groupId>g</groupId><artifactId>api</artifactId><build><plugins><plugin><artifactId>openapi-generator-maven-plugin</artifactId></plugin></plugins></build></project>',
      'api/src/main/java/p/A.java': 'package p;\npublic class A {}\n',
    });
    initRoot(r);
    await indexWorkspace(r);
    const s = openStore(dbPath(r));
    expect(status(r, s)).toMatch(/^warning: api uses openapi-generator but no generated sources are indexed — build the project to index them$/m);
    s.close();
  });
});

describe('find_symbol exact name first', () => {
  it('lists an exact name match before higher-ranked partial matches', async () => {
    const ws = tmpDir();
    initRoot(ws);
    const files: Record<string, string> = {};
    // 40 RefundXxx classes that call each other so they get a rank > 0
    for (let i = 0; i < 40; i++) {
      files[`src/com/x/Refund${i}.java`] = `package com.x;\npublic class Refund${i} { Refund${(i + 1) % 40} next; void run() { next.run(); } }\n`;
    }
    writeTree(ws, files);
    await indexWorkspace(ws);
    writeTree(ws, { 'src/com/x/Refund.java': 'package com.x;\npublic class Refund { }\n' });
    await indexWorkspace(ws, { derived: 'lazy' });
    const s = openStore(dbPath(ws));
    try {
      expect(findSymbol(s, { query: 'Refund' }).split('\n')[0]).toContain('com.x.Refund ');
      expect(findSymbol(s, { query: 'com.x.Refund' }).split('\n')[0]).toContain('com.x.Refund ');
    } finally {
      s.close();
    }
  });
});
