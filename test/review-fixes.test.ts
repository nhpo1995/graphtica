import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { discoverModules } from '../src/core/modules.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

type Tree = Record<string, string>;
const POM = (a: string, deps: string[] = [], group = 'g') =>
  `<project><groupId>${group}</groupId><artifactId>${a}</artifactId><dependencies>${deps.map((d) => `<dependency><groupId>${group}</groupId><artifactId>${d}</artifactId></dependency>`).join('')}</dependencies></project>`;

async function ws(files: Tree): Promise<string> {
  const root = tmpDir();
  writeTree(root, files);
  initRoot(root);
  await indexWorkspace(root);
  return root;
}

function dump(root: string): string[] {
  const s = openStore(dbPath(root));
  const rows = s.db.prepare(`SELECT src.fqn AS src, r.kind AS kind, r.target_name AS tn, tf.path AS tp, t.fqn AS target, r.confidence AS c
    FROM refs r JOIN symbols src ON src.id = r.src_id LEFT JOIN symbols t ON t.id = r.target_id LEFT JOIN files tf ON tf.id = t.file_id`).all() as any[];
  s.close();
  return rows.map((r) => `${r.src}|${r.kind}|${r.tn}|${r.tp}|${r.target}|${r.c}`).sort();
}

function edges(root: string, targetName: string): string[] {
  return dump(root).filter((l) => l.split('|')[1] === 'call' && l.split('|')[2] === targetName).map((l) => {
    const [src, , , tp, target, c] = l.split('|');
    return `${src} -> ${target}@${tp} ${c}`;
  });
}

function write(root: string, files: Tree, remove: string[] = []): void {
  for (const r of remove) fs.rmSync(path.join(root, r));
  writeTree(root, files);
  const t = new Date(Date.now() + 10000);
  for (const rel of Object.keys(files)) fs.utimesSync(path.join(root, rel), t, t);
}

async function incEqualsFull(before: Tree, after: Tree, remove: string[] = []): Promise<void> {
  const inc = await ws(before);
  write(inc, after, remove);
  await indexWorkspace(inc);
  const full = tmpDir();
  writeTree(full, before);
  write(full, after, remove);
  initRoot(full);
  await indexWorkspace(full, { full: true });
  expect(dump(inc)).toEqual(dump(full));
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('C1: ambiguous receiver type across unrelated modules', () => {
  it('splits confidence instead of picking one module', async () => {
    const foo = 'package p;\npublic class Foo {\n  public void go() {}\n}\n';
    const root = await ws({
      'x/pom.xml': POM('x'), 'y/pom.xml': POM('y'), 'z/pom.xml': POM('z'),
      'x/p/Foo.java': foo, 'y/p/Foo.java': foo,
      'z/p/Use.java': 'package p;\npublic class Use {\n  void run(Foo f) { f.go(); }\n}\n',
    });
    expect(edges(root, 'go')).toEqual([
      'p.Use#run(Foo) -> p.Foo#go()@x/p/Foo.java 0.5',
      'p.Use#run(Foo) -> p.Foo#go()@y/p/Foo.java 0.5',
    ]);
  });
});

describe('C2: incremental equals full', () => {
  const pom = { 'pom.xml': POM('m') };
  const A = 'package p;\npublic class A {\n  public void bar() {}\n}\n';
  const B = 'package p;\npublic class B {\n  public void bar() {}\n}\n';
  it('override added in receiver type (field receiver)', async () => {
    await incEqualsFull(
      { ...pom, 'p/A.java': A, 'p/C.java': 'package p;\npublic class C extends A {\n}\n', 'p/U.java': 'package p;\npublic class U {\n  private C c;\n  void m() { c.bar(); }\n}\n' },
      { 'p/C.java': 'package p;\npublic class C extends A {\n  public void bar() {}\n}\n' },
    );
  });
  it('supertype changed (local variable receiver)', async () => {
    await incEqualsFull(
      { ...pom, 'p/A.java': A, 'p/B.java': B, 'p/C.java': 'package p;\npublic class C extends A {\n}\n', 'p/U.java': 'package p;\npublic class U {\n  C make() { return null; }\n  void m() { C c = make(); c.bar(); }\n}\n' },
      { 'p/C.java': 'package p;\npublic class C extends B {\n}\n' },
    );
  });
  it('extends removed (field receiver)', async () => {
    await incEqualsFull(
      { ...pom, 'p/A.java': A, 'p/C.java': 'package p;\npublic class C extends A {\n}\n', 'p/U.java': 'package p;\npublic class U {\n  private C c;\n  void m() { c.bar(); }\n}\n' },
      { 'p/C.java': 'package p;\npublic class C {\n}\n' },
    );
  });
  it('new same-package class shadows a wildcard import', async () => {
    await incEqualsFull(
      { ...pom, 'q/Foo.java': 'package q;\npublic class Foo {\n  public void go() {}\n}\n', 'p/U.java': 'package p;\nimport q.*;\npublic class U {\n  void m(Foo f) { f.go(); }\n}\n' },
      { 'p/Foo.java': 'package p;\npublic class Foo {\n  public void go() {}\n}\n' },
    );
  });
});

describe('I5: overrides through a renamed middle ancestor', () => {
  it('incremental equals full', async () => {
    await incEqualsFull(
      {
        'pom.xml': POM('m'),
        'p/A.java': 'package p;\npublic class A {\n  public void m() {}\n}\n',
        'p/B.java': 'package p;\npublic class B extends A {\n}\n',
        'p/C.java': 'package p;\npublic class C extends B {\n  public void m() {}\n}\n',
      },
      { 'p/B.java': 'package p;\npublic class B2 extends A {\n}\n' },
    );
  });
});

describe('I6: module dependency change re-resolves', () => {
  it('incremental equals full after pom edit', async () => {
    const foo = 'package p;\npublic class Foo {\n  public void go() {}\n}\n';
    await incEqualsFull(
      {
        'x/pom.xml': POM('x'), 'y/pom.xml': POM('y'), 'z/pom.xml': POM('z', ['x']),
        'x/p/Foo.java': foo, 'y/p/Foo.java': foo,
        'z/p/Use.java': 'package p;\npublic class Use {\n  void run(Foo f) { f.go(); }\n}\n',
      },
      { 'z/pom.xml': POM('z', ['y']) },
    );
  });
});

describe('I1: unknown-typed locals never fall back to a same-named field', () => {
  it('lambda param and var shadowing a field produce no edge', async () => {
    const root = await ws({
      'pom.xml': POM('m'),
      'p/Repo.java': 'package p;\npublic class Repo {\n  public void cancel() {}\n  public Object find() { return null; }\n}\n',
      'p/S.java': 'package p;\nimport java.util.List;\npublic class S {\n  private Repo order;\n  void a(List<Object> xs) { xs.forEach(order -> order.cancel()); }\n  void b(Repo s) { var order = s.find(); order.cancel(); }\n}\n',
    });
    expect(edges(root, 'cancel')).toEqual(['p.S#a(List) -> null@null 1', 'p.S#b(Repo) -> null@null 1']);
  });
});

describe('I2/I3: overload selection', () => {
  it('considers supertype overloads and rejects definite argument mismatches', async () => {
    const root = await ws({
      'pom.xml': POM('m'),
      'p/Base.java': 'package p;\npublic class Base {\n  public void save(String s) {}\n}\n',
      'p/Child.java': 'package p;\npublic class Child extends Base {\n  public void save(int i) {}\n}\n',
      'p/U.java': 'package p;\npublic class U {\n  void m(Child c) { c.save("x"); }\n}\n',
    });
    expect(edges(root, 'save')).toEqual(['p.U#m(Child) -> p.Base#save(String)@p/Base.java 1']);
  });

  it('does not let an Object overload win over an unverified subtype overload', async () => {
    const root = await ws({
      'pom.xml': POM('m'),
      'p/L.java': 'package p;\nimport java.util.List;\nimport java.util.ArrayList;\npublic class L {\n  void log(Object o) {}\n  void log(List l) {}\n  void m() { log(new ArrayList()); }\n}\n',
    });
    const e = edges(root, 'log');
    expect(e.every((x) => x.endsWith(' 0.5'))).toBe(true);
    expect(e).toHaveLength(2);
  });
});

describe('I4: generated sources under a gitignored build dir', () => {
  it('are still indexed', async () => {
    const root = tmpDir();
    writeTree(root, {
      'svc/.gitignore': 'target/\nbuild/\n',
      'svc/src/A.java': 'class A {}',
      'svc/target/generated-sources/openapi/E.java': 'class E {}',
      'svc/target/classes/D.java': 'class D {}',
      'svc/build/generated/F.java': 'class F {}',
    });
    const r = await walk(root, fileRules());
    expect(r.files.map((f) => f.path)).toEqual(['svc/build/generated/F.java', 'svc/src/A.java', 'svc/target/generated-sources/openapi/E.java']);
  });
});

describe('I7: maven dependency matching uses groupId:artifactId', () => {
  it('links to the module with the matching group, not the last one seen', async () => {
    const root = tmpDir();
    writeTree(root, {
      'repo-a/common/pom.xml': POM('common', [], 'com.a'),
      'repo-b/common/pom.xml': POM('common', [], 'com.b'),
      'repo-a/app/pom.xml': POM('app', ['common'], 'com.a'),
    });
    const w = await walk(root, fileRules());
    const app = discoverModules(root, w.files).find((m) => m.path === 'repo-a/app')!;
    expect(app.dependsOnPaths).toEqual(['repo-a/common']);
  });
});

describe('I8: concurrent writers wait instead of failing', () => {
  it('sets a busy timeout', () => {
    const s = openStore(path.join(tmpDir(), 'i.db'));
    const row = s.db.prepare('PRAGMA busy_timeout').get() as Record<string, number>;
    expect(Object.values(row)[0]).toBe(5000);
    s.close();
  });
});

describe('P2: supertype type arguments', () => {
  it('incremental equals full when entity file is added later', async () => {
    await incEqualsFull(
      { 'pom.xml': POM('m'), 'p/UserRepository.java': 'package p;\npublic interface UserRepository extends Repo<User, Long> {}\n', 'p/Repo.java': 'package p;\npublic interface Repo<E, I> {}\n' },
      { 'p/User.java': 'package p;\npublic class User {}\n' },
    );
  });
});
