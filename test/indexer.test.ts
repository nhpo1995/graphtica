import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture } from './helpers.js';

const APP = 'app/src/main/java/com/acme/app';

function fixture(): string {
  const root = copyFixture('java-basic');
  initRoot(root);
  return root;
}

function dumpRefs(root: string): string[] {
  const s = openStore(dbPath(root));
  const rows = s.db.prepare(`SELECT src.fqn AS src, r.kind AS kind, r.target_name AS tn, t.fqn AS target, r.confidence AS c, r.line AS line
    FROM refs r JOIN symbols src ON src.id = r.src_id LEFT JOIN symbols t ON t.id = r.target_id`).all() as any[];
  s.close();
  return rows.map((r) => `${r.src}|${r.kind}|${r.tn}|${r.target}|${r.c}|${r.line}`).sort();
}

function edit(root: string, rel: string, fn: (s: string) => string): void {
  const p = path.join(root, rel);
  fs.writeFileSync(p, fn(fs.readFileSync(p, 'utf8')));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(p, t, t);
}

async function expectIncrementalEqualsFull(change: (root: string) => void): Promise<void> {
  const inc = fixture();
  await indexWorkspace(inc);
  change(inc);
  await indexWorkspace(inc);
  const full = fixture();
  change(full);
  await indexWorkspace(full, { full: true });
  expect(dumpRefs(inc)).toEqual(dumpRefs(full));
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('indexWorkspace', () => {
  it('indexes the fixture and resolves refs', async () => {
    const root = fixture();
    const st = await indexWorkspace(root);
    expect(st.added).toBe(8);
    expect(st.parseErrors).toBe(0);
    expect(st.refsTotal).toBeGreaterThan(0);
    expect(st.refsResolved / st.refsTotal).toBeGreaterThan(0.5);
    const s = openStore(dbPath(root));
    const row = s.db.prepare(`SELECT t.fqn AS fqn FROM refs r JOIN symbols src ON src.id = r.src_id JOIN symbols t ON t.id = r.target_id
      WHERE src.fqn = 'com.acme.app.UserController#get(Long)' AND r.target_name = 'find' LIMIT 1`).get() as { fqn: string };
    expect(row.fqn).toBe('com.acme.app.UserService#find(Long)');
    s.close();
  });

  it('second run with no changes is a no-op', async () => {
    const root = fixture();
    const first = await indexWorkspace(root);
    const second = await indexWorkspace(root);
    expect(second.unchanged).toBe(first.added);
    expect([second.added, second.changed, second.removed]).toEqual([0, 0, 0]);
  });

  it('computes overrides', async () => {
    const root = fixture();
    await indexWorkspace(root);
    expect(dumpRefs(root).some((r) => r.startsWith('com.acme.app.UserServiceImpl#find(Long)|overrides|find|com.acme.app.UserService#find(Long)|'))).toBe(true);
  });

  it('incremental equals full: body-only edit', async () => {
    await expectIncrementalEqualsFull((r) => edit(r, `${APP}/UserRepository.java`, (s) => s.replace('return new User();', 'User u = new User();\n        return u;')));
  });

  it('incremental equals full: renamed method', async () => {
    await expectIncrementalEqualsFull((r) => edit(r, `${APP}/UserRepository.java`, (s) => s.replace('findById', 'getById')));
  });

  it('incremental equals full: deleted file', async () => {
    await expectIncrementalEqualsFull((r) => fs.rmSync(path.join(r, `${APP}/User.java`)));
  });

  it('incremental equals full: added file', async () => {
    await expectIncrementalEqualsFull((r) => fs.writeFileSync(path.join(r, `${APP}/AuditService.java`),
      'package com.acme.app;\n\npublic class AuditService {\n    private UserRepository repo;\n\n    public void audit(Long id) {\n        repo.findById(id);\n    }\n}\n'));
  });

  it('incremental equals full: interface return type change', async () => {
    await expectIncrementalEqualsFull((r) => edit(r, `${APP}/UserService.java`, (s) => s.replace('User find(Long id);', 'BaseUser find(Long id);')));
  });

  it('keeps going when a file has syntax errors', async () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, `${APP}/Broken.java`), 'package com.acme.app;\nclass Broken { void m( { }\n');
    const st = await indexWorkspace(root);
    expect(st.parseErrors).toBe(1);
    expect(st.added).toBe(9);
    const s = openStore(dbPath(root));
    const row = s.db.prepare("SELECT parse_ok FROM files WHERE path LIKE '%Broken.java'").get() as { parse_ok: number };
    expect(row.parse_ok).toBe(0);
    s.close();
  });

  it('onlyPaths limits the diff', async () => {
    const root = fixture();
    await indexWorkspace(root);
    edit(root, `${APP}/UserRepository.java`, (s) => s + '\n');
    edit(root, `${APP}/User.java`, (s) => s + '\n');
    const st = await indexWorkspace(root, { onlyPaths: [`${APP}/UserRepository.java`] });
    expect(st.changed).toBe(1);
  });
});
