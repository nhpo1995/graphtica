import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import path from 'node:path';
import { indexWorkspace, refStats } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore, Store } from '../src/core/store/store.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { symbolContext } from '../src/query/symbol-context.js';
import { installWarningFilter } from '../src/cli/warnings.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

const POM = (a: string) => `<project><groupId>g</groupId><artifactId>${a}</artifactId></project>`;

async function ws(files: Record<string, string>): Promise<string> {
  const root = tmpDir();
  writeTree(root, files);
  initRoot(root);
  await indexWorkspace(root);
  return root;
}

beforeAll(async () => {
  await javaPlugin.init();
});
afterEach(() => vi.restoreAllMocks());

describe('M1: build/target as Java package names', () => {
  it('indexes package dirs named build/target under src, still skips build output', async () => {
    const root = tmpDir();
    writeTree(root, {
      'svc/pom.xml': POM('svc'),
      'svc/src/main/java/com/acme/build/Tool.java': 'class Tool {}',
      'svc/src/main/java/com/acme/target/Aim.java': 'class Aim {}',
      'svc/target/classes/D.java': 'class D {}',
      'svc/build/out/E.java': 'class E {}',
    });
    const r = await walk(root, fileRules());
    expect(r.files.map((f) => f.path)).toEqual([
      'svc/pom.xml',
      'svc/src/main/java/com/acme/build/Tool.java',
      'svc/src/main/java/com/acme/target/Aim.java',
    ]);
  });
});

describe('M2: resolve ratio', () => {
  it('does not count a call on a project type with no matching method as resolved', async () => {
    const root = await ws({
      'pom.xml': POM('m'),
      'p/Repo.java': 'package p;\npublic class Repo {\n  public void a() {}\n}\n',
      'p/U.java': 'package p;\npublic class U {\n  void m(Repo r) { r.a(); r.missing(); }\n}\n',
    });
    const s = openStore(dbPath(root));
    const calls = s.db.prepare("SELECT target_name, target_id, receiver_type FROM refs WHERE kind = 'call' ORDER BY target_name").all() as any[];
    expect(calls.map((c) => [c.target_name, c.target_id !== null, c.receiver_type])).toEqual([['a', true, 'p.Repo'], ['missing', false, 'p.Repo']]);
    const st = refStats(s);
    const unresolved = s.db.prepare("SELECT COUNT(*) AS c FROM refs WHERE id = site_id AND kind != 'overrides' AND target_id IS NULL AND (receiver_type IS NULL OR receiver_type IN (SELECT fqn FROM symbols))").get() as { c: number };
    expect(st.total - st.resolved).toBe(unresolved.c);
    expect(unresolved.c).toBeGreaterThanOrEqual(1);
    s.close();
  });
});

describe('M3: anonymous class bodies', () => {
  it('calls inside an anonymous class do not bind to the enclosing class', async () => {
    const root = await ws({
      'pom.xml': POM('m'),
      'p/Outer.java': 'package p;\npublic class Outer {\n  void run() {}\n  void m() {\n    Runnable r = new Runnable() {\n      public void run() { run(); }\n    };\n  }\n}\n',
    });
    const s = openStore(dbPath(root));
    const rows = s.db.prepare("SELECT t.fqn AS t FROM refs r JOIN symbols t ON t.id = r.target_id WHERE r.kind = 'call' AND r.target_name = 'run'").all();
    expect(rows).toEqual([]);
    s.close();
  });
});

describe('M4: --full is atomic', () => {
  it('a failure during a full reindex keeps the previous index', async () => {
    const root = await ws({ 'pom.xml': POM('m'), 'p/A.java': 'package p;\npublic class A {}\n' });
    vi.spyOn(Store.prototype, 'insertFile').mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(indexWorkspace(root, { full: true })).rejects.toThrow('boom');
    vi.restoreAllMocks();
    const s = openStore(dbPath(root));
    expect((s.db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c).toBe(1);
    s.close();
  });
});

describe('M5: confidence marker on supertypes', () => {
  it('ambiguous supertypes show ~', async () => {
    const base = 'package p;\npublic class Base {}\n';
    const root = await ws({
      'x/pom.xml': POM('x'), 'y/pom.xml': POM('y'), 'z/pom.xml': POM('z'),
      'x/p/Base.java': base, 'y/p/Base.java': base,
      'z/p/Kid.java': 'package p;\npublic class Kid extends Base {}\n',
    });
    const s = openStore(dbPath(root));
    const out = symbolContext(s, { symbol: 'p.Kid' });
    expect(out).toContain('Extends / implements');
    expect(out).toContain('  ~p.Base');
    s.close();
  });
});

describe('M6: find_symbol substring fallback', () => {
  it('Service finds UserService', async () => {
    const root = await ws({ 'pom.xml': POM('m'), 'p/UserService.java': 'package p;\npublic interface UserService {}\n' });
    const s = openStore(dbPath(root));
    expect(findSymbol(s, { query: 'Service' })).toContain('interface p.UserService');
    s.close();
  });
});

describe('M7: SQLite experimental warning filter', () => {
  it('drops the SQLite ExperimentalWarning and keeps others', () => {
    const seen: string[] = [];
    const restore = installWarningFilter((w) => seen.push(`${w.name}: ${w.message}`));
    process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
    process.emitWarning('something else', 'DeprecationWarning');
    restore();
    expect(seen).toEqual(['DeprecationWarning: something else']);
  });
});

void path;
