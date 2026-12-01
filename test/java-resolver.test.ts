import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, type Store } from '../src/core/store/store.js';
import { walk } from '../src/core/walker.js';
import { fileRules } from '../src/core/file-rules.js';
import { discoverModules, moduleForFile } from '../src/core/modules.js';
import { resolveSites } from '../src/core/resolve.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'java-basic');

/** Test-local loader: extract every file and insert it; the real pipeline is Task 9. */
async function load(root: string): Promise<Store> {
  const store = openStore(':memory:');
  const w = await walk(root, fileRules());
  const mods = discoverModules(root, w.files);
  const ids = new Map<string, number>();
  for (const m of mods) ids.set(m.path, store.upsertModule({ name: m.name, path: m.path, buildTool: m.buildTool, parentPath: m.parentPath }));
  for (const m of mods) store.setModuleDeps(ids.get(m.path)!, m.dependsOnPaths.map((p) => ids.get(p)!));
  for (const f of w.files.filter((x) => x.path.endsWith('.java'))) {
    const src = fs.readFileSync(f.absPath, 'utf8');
    const x = javaPlugin.extract(f.path, src);
    const mod = moduleForFile(mods, f.path);
    const fid = store.insertFile({ moduleId: mod ? ids.get(mod.path)! : null, path: f.path, lang: 'java', hash: 'h', mtime: 0, size: 0, loc: 0, parseOk: x.parseOk, generated: f.generated });
    store.insertExtracted(fid, x);
  }
  resolveSites(store, 'all');
  return store;
}

function targets(store: Store, srcFqn: string, targetName: string, kind = 'call'): [string | null, number][] {
  return (store.db.prepare(`SELECT t.fqn AS fqn, r.confidence AS c FROM refs r JOIN symbols s ON s.id = r.src_id
      LEFT JOIN symbols t ON t.id = r.target_id WHERE s.fqn = ? AND r.target_name = ? AND r.kind = ? ORDER BY t.fqn`)
    .all(srcFqn, targetName, kind) as { fqn: string | null; c: number }[]).map((r) => [r.fqn, r.c]);
}

beforeAll(async () => {
  await javaPlugin.init();
});

describe('java resolver on fixture', () => {
  let store: Store;
  beforeAll(async () => {
    store = await load(FIX);
  });

  it('disambiguates overloads by argument type', () => {
    const t = targets(store, 'com.acme.app.UserController#get(Long)', 'find');
    expect(t).toEqual([['com.acme.app.UserService#find(Long)', 1], ['com.acme.app.UserService#find(Long)', 1]]);
  });

  it('resolves chained calls via return type', () => {
    expect(targets(store, 'com.acme.app.UserController#get(Long)', 'getName')).toEqual([['com.acme.app.User#getName()', 1]]);
  });

  it('resolves inherited methods across modules', () => {
    expect(targets(store, 'com.acme.app.UserController#get(Long)', 'getId')).toEqual([['com.acme.common.BaseEntity#getId()', 1]]);
  });

  it('resolves calls on Lombok-injected fields', () => {
    expect(targets(store, 'com.acme.app.UserServiceImpl#find(Long)', 'findById')).toEqual([['com.acme.app.UserRepository#findById(Long)', 1]]);
  });

  it('resolves type refs: injects, implements, extends', () => {
    expect(targets(store, 'com.acme.app.UserServiceImpl', 'UserRepository', 'injects')).toEqual([['com.acme.app.UserRepository', 1]]);
    expect(targets(store, 'com.acme.app.UserServiceImpl', 'UserService', 'implements')).toEqual([['com.acme.app.UserService', 1]]);
    expect(targets(store, 'com.acme.app.User', 'BaseEntity', 'extends')).toEqual([['com.acme.common.BaseEntity', 1]]);
  });

  it('marks every ref as resolved', () => {
    const r = store.db.prepare('SELECT COUNT(*) AS c FROM refs WHERE resolved = 0').get() as { c: number };
    expect(r.c).toBe(0);
  });
});

describe('java resolver edge cases', () => {
  it('does not guess calls on untyped lambda params; ambiguous overloads split confidence', async () => {
    const root = tmpDir();
    writeTree(root, {
      'pom.xml': '<project><artifactId>x</artifactId></project>',
      'src/p/Repo.java': 'package p;\npublic class Repo {\n  public void find(Long id) {}\n  public void find(String s) {}\n  public void go() {}\n}\n',
      'src/p/Svc.java': 'package p;\nimport java.util.List;\npublic class Svc {\n  private Repo repo;\n  void m(List<Repo> list) {\n    list.forEach(x -> x.go());\n    list.forEach(o -> repo.find(o));\n  }\n}\n',
    });
    const store = await load(root);
    expect(targets(store, 'p.Svc#m(List)', 'go')).toEqual([[null, 1]]);
    expect(targets(store, 'p.Svc#m(List)', 'find')).toEqual([['p.Repo#find(Long)', 0.5], ['p.Repo#find(String)', 0.5]]);
  });

  it('records the receiver type of calls into library classes', async () => {
    const root = tmpDir();
    writeTree(root, {
      'pom.xml': '<project><artifactId>x</artifactId></project>',
      'src/p/Pub.java': 'package p;\nimport org.springframework.kafka.core.KafkaTemplate;\npublic class Pub {\n  private KafkaTemplate template;\n  void m() { template.send("t", "v"); }\n}\n',
    });
    const store = await load(root);
    const row = store.db.prepare("SELECT target_id, receiver_type FROM refs WHERE target_name = 'send'").get() as { target_id: number | null; receiver_type: string };
    expect(row.target_id).toBeNull();
    expect(row.receiver_type).toBe('org.springframework.kafka.core.KafkaTemplate');
  });

  it('prefers the same module when two modules define the same FQN', async () => {
    const root = tmpDir();
    const dto = (tag: string) => `package com.x;\npublic class Dto {\n  public void m() {}\n  public void ${tag}() {}\n}\n`;
    writeTree(root, {
      'svc-a/pom.xml': '<project><artifactId>svc-a</artifactId></project>',
      'svc-b/pom.xml': '<project><artifactId>svc-b</artifactId></project>',
      'svc-a/src/com/x/Dto.java': dto('onlyA'),
      'svc-b/src/com/x/Dto.java': dto('onlyB'),
      'svc-a/src/com/x/Use.java': 'package com.x;\npublic class Use {\n  void run() { new Dto().m(); }\n}\n',
    });
    const store = await load(root);
    const row = store.db.prepare(`SELECT f.path AS path FROM refs r JOIN symbols t ON t.id = r.target_id JOIN files f ON f.id = t.file_id
      WHERE r.target_name = 'm' AND r.kind = 'call'`).all() as { path: string }[];
    expect(row.map((r) => r.path)).toEqual(['svc-a/src/com/x/Dto.java']);
  });
});
