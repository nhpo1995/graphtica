import { byCodeUnit } from '../src/core/format.js';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { setFrameworkPluginsForTest } from '../src/framework/registry.js';
import { resolveArg } from '../src/framework/values.js';
import { loadModuleConfig } from '../src/framework/config.js';
import { javaPlugin } from '../src/lang/java/index.js';
import type { ArgValue, FrameworkPlugin } from '../src/core/types.js';
import { tmpDir, writeTree } from './helpers.js';

const POM = (a: string, deps: [string, string][] = []) =>
  `<project><groupId>g</groupId><artifactId>${a}</artifactId><dependencies>${deps.map(([g, d]) => `<dependency><groupId>${g}</groupId><artifactId>${d}</artifactId></dependency>`).join('')}</dependencies></project>`;

async function ws(files: Record<string, string>): Promise<string> {
  const root = tmpDir();
  writeTree(root, files);
  initRoot(root);
  await indexWorkspace(root);
  return root;
}

function touch(root: string, files: Record<string, string>, remove: string[] = []): void {
  for (const r of remove) fs.rmSync(path.join(root, r));
  writeTree(root, files);
  const t = new Date(Date.now() + 10000);
  for (const rel of Object.keys(files)) fs.utimesSync(path.join(root, rel), t, t);
}

const rows = (root: string, sql: string): any[] => {
  const s = openStore(dbPath(root));
  try {
    return s.db.prepare(sql).all() as any[];
  } finally {
    s.close();
  }
};

beforeAll(async () => {
  await javaPlugin.init();
});
afterEach(() => setFrameworkPluginsForTest(null));

describe('framework runtime', () => {
  it('detect by dependency, import or config', async () => {
    const seen: string[] = [];
    setFrameworkPluginsForTest([{
      id: 'fake', language: 'java',
      detect: { dependency: ['spring-kafka'], import: ['org.springframework.kafka'] },
      enrich: (ctx) => { seen.push(ctx.module.path); },
    }]);
    const root = await ws({
      'a/pom.xml': POM('a', [['org.springframework.kafka', 'spring-kafka']]),
      'a/p/A.java': 'package p;\npublic class A {}\n',
      'b/pom.xml': POM('b'),
      'b/p/B.java': 'package p;\nimport org.springframework.kafka.annotation.KafkaListener;\npublic class B {}\n',
      'c/pom.xml': POM('c'),
      'c/p/C.java': 'package p;\npublic class C {}\n',
    });
    expect(seen.sort(byCodeUnit)).toEqual(['a', 'b']);
    expect(rows(root, "SELECT value FROM meta WHERE key = 'plugins_enabled'")[0].value).toBe('fake:2');
  });

  it('detect by config key', async () => {
    const seen: string[] = [];
    setFrameworkPluginsForTest([{ id: 'gw', language: 'java', detect: { config: ['spring.cloud.gateway'] }, enrich: (ctx) => { seen.push(ctx.module.path); } }]);
    await ws({
      'a/pom.xml': POM('a'), 'a/src/main/resources/application.yml': 'spring:\n  cloud:\n    gateway:\n      routes: []\n      x: 1\n',
      'b/pom.xml': POM('b'),
    });
    expect(seen).toEqual(['a']);
  });

  const tagEveryClass: FrameworkPlugin = {
    id: 'tagger', language: 'java', detect: {},
    enrich: (ctx) => {
      const ids = ctx.db.prepare("SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.module_id = ? AND s.kind = 'class'").all(ctx.module.id) as { id: number }[];
      for (const { id } of ids) ctx.emit.tag({ symbolId: id, key: 'x', value: ctx.config.get('x') ?? 'none' });
    },
  };

  it('rerun wipes previous concepts', async () => {
    setFrameworkPluginsForTest([tagEveryClass]);
    const root = await ws({ 'pom.xml': POM('m'), 'p/A.java': 'package p;\npublic class A {}\n', 'p/B.java': 'package p;\npublic class B {}\n' });
    expect(rows(root, 'SELECT COUNT(*) AS c FROM tags')[0].c).toBe(2);
    touch(root, { 'p/A.java': 'package p;\npublic class A { }\n' }, ['p/B.java']);
    await indexWorkspace(root);
    expect(rows(root, 'SELECT s.fqn FROM tags t JOIN symbols s ON s.id = t.symbol_id').map((r) => r.fqn)).toEqual(['p.A']);
  });

  it('config-only change reruns frameworks', async () => {
    setFrameworkPluginsForTest([tagEveryClass]);
    const root = await ws({ 'pom.xml': POM('m'), 'src/main/resources/application.yml': 'x: 1\n', 'p/A.java': 'package p;\npublic class A {}\n' });
    expect(rows(root, 'SELECT value FROM tags').map((r) => r.value)).toEqual(['1']);
    touch(root, { 'src/main/resources/application.yml': 'x: 2\n' });
    await indexWorkspace(root);
    expect(rows(root, 'SELECT value FROM tags').map((r) => r.value)).toEqual(['2']);
  });

  it('no change → frameworks do not rerun', async () => {
    let runs = 0;
    setFrameworkPluginsForTest([{ id: 'count', language: 'java', detect: {}, enrich: () => { runs++; } }]);
    const root = await ws({ 'pom.xml': POM('m'), 'p/A.java': 'package p;\npublic class A {}\n' });
    await indexWorkspace(root);
    expect(runs).toBe(1);
  });

  it('emit writes concept rows with normalized paths', async () => {
    setFrameworkPluginsForTest([{
      id: 'emitter', language: 'java', detect: {},
      enrich: (ctx) => {
        const id = (ctx.db.prepare("SELECT id FROM symbols WHERE kind = 'method'").get() as { id: number }).id;
        ctx.emit.service({ moduleId: ctx.module.id, name: 'svc', port: 8081, contextPath: '/c' });
        ctx.emit.endpoint({ symbolId: id, moduleId: ctx.module.id, httpMethod: 'GET', path: '/c/users/{id}' });
        ctx.emit.remoteCall({ symbolId: id, moduleId: ctx.module.id, client: 'x', httpMethod: 'POST', line: 3, variants: [{ targetService: 'a', path: '/a/{x}' }, { targetService: 'b', path: null }] });
        ctx.emit.channel({ symbolId: id, moduleId: ctx.module.id, broker: 'kafka', direction: 'produce', name: 't', line: 3 });
        ctx.emit.entity({ symbolId: id, tableName: 'tbl' });
      },
    }]);
    const root = await ws({ 'pom.xml': POM('m'), 'p/A.java': 'package p;\npublic class A {\n  void m() {}\n}\n' });
    expect(rows(root, "SELECT service_name, port, context_path FROM modules")).toEqual([{ service_name: 'svc', port: 8081, context_path: '/c' }]);
    expect(rows(root, 'SELECT http_method, path, path_norm FROM endpoints')).toEqual([{ http_method: 'GET', path: '/c/users/{id}', path_norm: '/c/users/{*}' }]);
    const rc = rows(root, 'SELECT client, target_service, http_method, path, path_norm, line, confidence, variants_json FROM remote_calls')[0];
    expect(rc).toMatchObject({ client: 'x', target_service: 'a', http_method: 'POST', path: '/a/{x}', path_norm: '/a/{*}', line: 3, confidence: 1 });
    expect(JSON.parse(rc.variants_json)).toEqual([{ targetService: 'a', path: '/a/{x}' }, { targetService: 'b', path: null }]);
    expect(rows(root, 'SELECT broker, direction, name FROM channels')).toEqual([{ broker: 'kafka', direction: 'produce', name: 't' }]);
    expect(rows(root, 'SELECT table_name FROM entities')).toEqual([{ table_name: 'tbl' }]);
  });
});

describe('resolveArg', () => {
  async function ctxFor(files: Record<string, string>, srcFqn: string) {
    const root = await ws(files);
    const s = openStore(dbPath(root));
    const id = (s.db.prepare('SELECT id FROM symbols WHERE fqn = ?').get(srcFqn) as { id: number }).id;
    const cfgFiles = Object.keys(files).filter((f) => f.includes('application'));
    const config = loadModuleConfig(root, cfgFiles);
    return { s, id, run: (v: ArgValue) => resolveArg(s.db, config, id, v) };
  }

  it('literal, concat with unknown part, placeholder in literal', async () => {
    const { s, run } = await ctxFor({ 'pom.xml': POM('m'), 'application.yml': 'u: http://h\n', 'p/A.java': 'package p;\npublic class A {\n  void m() {}\n}\n' }, 'p.A#m()');
    expect(run({ kind: 'string', value: 'x' })).toEqual(['x']);
    expect(run({ kind: 'concat', parts: [{ kind: 'string', value: 'http://h/users/' }, { kind: 'name', name: 'id' }] })).toEqual(['http://h/users/{*}']);
    expect(run({ kind: 'string', value: '${u}/x' })).toEqual(['http://h/x']);
    expect(run({ kind: 'unknown' })).toEqual(['{*}']);
    s.close();
  });

  it('static final constant in the same class and qualified constant', async () => {
    const { s, run } = await ctxFor({
      'pom.xml': POM('m'),
      'p/A.java': 'package p;\npublic class A {\n  static final String T = "orders";\n  void m() {}\n}\n',
      'p/Topics.java': 'package p;\npublic class Topics {\n  public static final String X = "x-topic";\n}\n',
    }, 'p.A#m()');
    expect(run({ kind: 'name', name: 'T' })).toEqual(['orders']);
    expect(run({ kind: 'name', name: 'Topics.X' })).toEqual(['x-topic']);
    s.close();
  });

  it('@Value field resolved through config', async () => {
    const { s, run } = await ctxFor({
      'pom.xml': POM('m'), 'src/main/resources/application.yml': 'inv:\n  url: http://localhost:8083\n',
      'p/A.java': 'package p;\npublic class A {\n  @Value("${inv.url}") String base;\n  void m() {}\n}\n',
    }, 'p.A#m()');
    expect(run({ kind: 'concat', parts: [{ kind: 'name', name: 'base' }, { kind: 'string', value: '/x' }] })).toEqual(['http://localhost:8083/x']);
    s.close();
  });

  it('ambiguous constant is unknown', async () => {
    const { s, run } = await ctxFor({
      'pom.xml': POM('m'),
      'a/Topics.java': 'package a;\npublic class Topics {\n  public static final String T = "one";\n}\n',
      'b/Topics.java': 'package b;\npublic class Topics {\n  public static final String T = "two";\n}\n',
      'c/U.java': 'package c;\npublic class U {\n  void m() {}\n}\n',
    }, 'c.U#m()');
    expect(run({ kind: 'name', name: 'Topics.T' })).toEqual(['{*}']);
    s.close();
  });

  it('single import disambiguates a qualified constant', async () => {
    const { s, run } = await ctxFor({
      'pom.xml': POM('m'),
      'a/Topics.java': 'package a;\npublic class Topics {\n  public static final String T = "one";\n}\n',
      'b/Topics.java': 'package b;\npublic class Topics {\n  public static final String T = "two";\n}\n',
      'c/U.java': 'package c;\nimport b.Topics;\npublic class U {\n  void m() {}\n}\n',
    }, 'c.U#m()');
    expect(run({ kind: 'name', name: 'Topics.T' })).toEqual(['two']);
    s.close();
  });
});
