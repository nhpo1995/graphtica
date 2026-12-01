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

describe('P3 indexer options', () => {
  it("derived:'lazy' leaves CODEMAP alone and marks it dirty; refreshDerived catches up", async () => {
    const { refreshDerived } = await import('../src/core/derived.js');
    const { fingerprint, codemapFingerprint } = await import('../src/core/codemap.js');
    const root = fixture();
    await indexWorkspace(root);
    const before = fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8');
    edit(root, `${APP}/UserRepository.java`, (s) => s.replace('public User findById', 'public long countAll() {\n        return 0;\n    }\n\n    public User findById'));
    await indexWorkspace(root, { derived: 'lazy' });
    expect(fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8')).toBe(before);
    const s = openStore(dbPath(root));
    try {
      expect(s.getMeta('derived_dirty')).toBe('1');
      expect(refreshDerived(root, s)).toBe(true);
      expect(s.getMeta('derived_dirty')).toBe('0');
      expect(codemapFingerprint(fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8'))).toBe(fingerprint(s));
      expect(refreshDerived(root, s)).toBe(false);
    } finally {
      s.close();
    }
  });

  it('uses a given walk result instead of walking', async () => {
    const { walk } = await import('../src/core/walker.js');
    const { fileRules } = await import('../src/core/file-rules.js');
    const root = fixture();
    await indexWorkspace(root);
    const w = await walk(root, fileRules());
    const stub = { ...w, files: w.files.filter((f) => !f.path.endsWith('UserRepository.java')) };
    const stats = await indexWorkspace(root, { walked: stub });
    expect(stats.removed).toBe(1);
    const s = openStore(dbPath(root));
    const paths = (s.db.prepare('SELECT path FROM files').all() as any[]).map((r) => r.path);
    s.close();
    expect(paths.some((p: string) => p.endsWith('UserRepository.java'))).toBe(false);
    // a fresh walk restores it, like a normal run
    const again = await indexWorkspace(root, { walked: await walk(root, fileRules()) });
    expect(again.added).toBe(1);
  });

  it('two racing runs parse a changed file once and end equal to full', async () => {
    const root = fixture();
    await indexWorkspace(root);
    edit(root, `${APP}/UserRepository.java`, (s) => s.replace('findById', 'findOne'));
    const [a, b] = await Promise.all([indexWorkspace(root), indexWorkspace(root)]);
    expect(a.added + a.changed + b.added + b.changed).toBe(1);
    const full = fixture();
    edit(full, `${APP}/UserRepository.java`, (s) => s.replace('findById', 'findOne'));
    await indexWorkspace(full, { full: true });
    expect(dumpRefs(root)).toEqual(dumpRefs(full));
  });

  it('records aux files, branches and the start time', async () => {
    const root = fixture();
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const t0 = Date.now();
    await indexWorkspace(root);
    const s = openStore(dbPath(root));
    try {
      const aux = JSON.parse(s.getMeta('aux_files')!);
      const buildFiles = Object.keys(aux).filter((p) => p.endsWith('pom.xml') || p.endsWith('.gradle') || p.endsWith('.kts'));
      expect(buildFiles.length).toBeGreaterThan(0);
      expect(aux[buildFiles[0]]).toMatch(/^\d+\|\d+$/);
      expect(JSON.parse(s.getMeta('branches_at_index')!)).toEqual({ '': 'main' });
      expect(Number(s.getMeta('index_started_at'))).toBeGreaterThanOrEqual(t0);
      expect(JSON.parse(s.getMeta('bare_conflicts')!)).toEqual([]);
    } finally {
      s.close();
    }
  });

  it("incremental equals full with derived:'lazy'", async () => {
    const inc = fixture();
    await indexWorkspace(inc);
    edit(inc, `${APP}/UserRepository.java`, (s) => s.replace('findById', 'findOne'));
    await indexWorkspace(inc, { derived: 'lazy' });
    const full = fixture();
    edit(full, `${APP}/UserRepository.java`, (s) => s.replace('findById', 'findOne'));
    await indexWorkspace(full, { full: true });
    expect(dumpRefs(inc)).toEqual(dumpRefs(full));
  });
});
