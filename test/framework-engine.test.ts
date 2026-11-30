import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, type Store } from '../src/core/store/store.js';
import { runFrameworks } from '../src/core/framework.js';
import { pluginFromYaml } from '../src/framework/engine.js';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { setFrameworkPluginsForTest } from '../src/framework/registry.js';
import { javaPlugin } from '../src/lang/java/index.js';
import type { ArgValue } from '../src/core/types.js';
import { tmpDir, writeTree } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const NEST = fs.readFileSync(path.join(here, 'fixtures', 'framework', 'nestjs.yaml'), 'utf8');

const SPRING_WEB = `
id: web
language: java
endpoints:
  require_class: [RestController, Controller]
  class_prefix: { annotation: RequestMapping, arg: [value, path] }
  inherit: true
  methods:
    - { annotation: GetMapping, http: GET, arg: [value, path] }
    - { annotation: PostMapping, http: POST, arg: [value, path] }
    - { annotation: RequestMapping, http_from_arg: method, arg: [value, path] }
`;

const s = (v: string): ArgValue => ({ kind: 'string', value: v });

interface SynSym { key: string; kind: string; name: string; parent?: string; anns?: [string, Record<string, ArgValue>][]; generated?: boolean }

/** Build a store with one module and the given symbols (no language plugin involved). */
function synth(syms: SynSym[], overrides: [string, string][] = []): { store: Store; id: (k: string) => number } {
  const store = openStore(':memory:');
  const mod = store.upsertModule({ name: 'm', path: '', buildTool: null, parentPath: null });
  const ids = new Map<string, number>();
  const files = new Map<boolean, number>();
  const fileFor = (gen: boolean) => {
    let f = files.get(gen);
    if (f === undefined) {
      f = store.insertFile({ moduleId: mod, path: gen ? 'gen/X.ts' : 'src/X.ts', lang: 'ts', hash: 'h', mtime: 0, size: 0, loc: 1, parseOk: true, generated: gen });
      files.set(gen, f);
    }
    return f;
  };
  let line = 1;
  for (const x of syms) {
    const parent = x.parent ? ids.get(x.parent)! : null;
    const parentFqn = parent ? (store.db.prepare('SELECT fqn FROM symbols WHERE id = ?').get(parent) as { fqn: string }).fqn : '';
    const fqn = parent ? `${parentFqn}#${x.name}()` : `app.${x.name}`;
    const r = store.db.prepare('INSERT INTO symbols(file_id, parent_id, kind, name, fqn, signature, line_start, line_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(fileFor(!!x.generated), parent, x.kind, x.name, fqn, x.name, line, line);
    line++;
    const id = Number(r.lastInsertRowid);
    ids.set(x.key, id);
    for (const [n, args] of x.anns ?? []) store.db.prepare('INSERT INTO annotations(symbol_id, name, args_json) VALUES (?, ?, ?)').run(id, n, JSON.stringify(args));
  }
  for (const [a, b] of overrides) {
    const r = store.db.prepare("INSERT INTO refs(src_id, kind, target_name, target_id, line, confidence, resolved) VALUES (?, 'overrides', 'x', ?, 1, 1, 1)").run(ids.get(a)!, ids.get(b)!);
    store.db.prepare('UPDATE refs SET site_id = id WHERE id = ?').run(r.lastInsertRowid);
  }
  return { store, id: (k) => ids.get(k)! };
}

const endpoints = (store: Store): string[] =>
  (store.db.prepare('SELECT e.http_method AS m, e.path_norm AS p, s.fqn FROM endpoints e JOIN symbols s ON s.id = e.symbol_id ORDER BY s.fqn, e.http_method, e.path_norm').all() as any[])
    .map((r) => `${r.m} ${r.p} ${r.fqn}`);

beforeAll(async () => {
  await javaPlugin.init();
});
afterEach(() => {
  setFrameworkPluginsForTest(null);
  vi.restoreAllMocks();
});

describe('yaml engine', () => {
  it('nestjs controller via yaml', () => {
    const { store } = synth([
      { key: 'c', kind: 'class', name: 'UsersController', anns: [['Controller', { value: s('users') }]] },
      { key: 'f', kind: 'method', name: 'findOne', parent: 'c', anns: [['Get', { value: s(':id') }]] },
      { key: 'p', kind: 'method', name: 'create', parent: 'c', anns: [['Post', {}]] },
      { key: 'x', kind: 'class', name: 'Plain' },
      { key: 'y', kind: 'method', name: 'get', parent: 'x', anns: [['Get', { value: s('nope') }]] },
    ]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(NEST, 'nestjs.yaml') });
    expect(endpoints(store)).toEqual(['POST /users app.UsersController#create()', 'GET /users/{*} app.UsersController#findOne()']);
    expect(store.db.prepare('SELECT key, value FROM tags').all()).toEqual([{ key: 'stereotype', value: 'controller' }]);
  });

  it('request mapping method from arg and ANY', () => {
    const { store } = synth([
      { key: 'c', kind: 'class', name: 'C', anns: [['RestController', {}]] },
      { key: 'a', kind: 'method', name: 'a', parent: 'c', anns: [['RequestMapping', { value: s('/a'), method: { kind: 'name', name: 'RequestMethod.POST' } }]] },
      { key: 'b', kind: 'method', name: 'b', parent: 'c', anns: [['RequestMapping', { value: s('/b') }]] },
      { key: 'd', kind: 'method', name: 'd', parent: 'c', anns: [['RequestMapping', { path: { kind: 'array', items: [s('/d1'), s('/d2')] }, method: { kind: 'array', items: [{ kind: 'name', name: 'GET' }, { kind: 'name', name: 'RequestMethod.PUT' }] } }]] },
    ]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(SPRING_WEB, 'web.yaml') });
    expect(endpoints(store)).toEqual([
      'POST /a app.C#a()', 'ANY /b app.C#b()',
      'GET /d1 app.C#d()', 'GET /d2 app.C#d()', 'PUT /d1 app.C#d()', 'PUT /d2 app.C#d()',
    ]);
  });

  it('meta-annotation', () => {
    const { store } = synth([
      { key: 'ag', kind: 'annotation', name: 'AdminGet', anns: [['GetMapping', {}]] },
      { key: 'c', kind: 'class', name: 'C', anns: [['RestController', {}], ['RequestMapping', { value: s('/x') }]] },
      { key: 'm', kind: 'method', name: 'stats', parent: 'c', anns: [['AdminGet', { value: s('/admin') }]] },
    ]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(SPRING_WEB, 'web.yaml') });
    expect(endpoints(store)).toEqual(['GET /x/admin app.C#stats()']);
  });

  it('meta-annotated stereotype on the class (require_class)', () => {
    const { store } = synth([
      { key: 'api', kind: 'annotation', name: 'ApiController', anns: [['RestController', {}]] },
      { key: 'c', kind: 'class', name: 'C', anns: [['ApiController', {}]] },
      { key: 'm', kind: 'method', name: 'g', parent: 'c', anns: [['GetMapping', { value: s('/g') }]] },
    ]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(SPRING_WEB, 'web.yaml') });
    expect(endpoints(store)).toEqual(['GET /g app.C#g()']);
  });

  it('inherit from generated interface', () => {
    const { store } = synth([
      { key: 'api', kind: 'interface', name: 'UsersApi', generated: true, anns: [['RequestMapping', { value: s('/api') }]] },
      { key: 'al', kind: 'method', name: 'list', parent: 'api', generated: true, anns: [['GetMapping', { value: s('/users') }]] },
      { key: 'c', kind: 'class', name: 'UsersController', anns: [['RestController', {}]] },
      { key: 'cl', kind: 'method', name: 'list', parent: 'c' },
    ], [['cl', 'al']]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(SPRING_WEB, 'web.yaml') });
    expect(endpoints(store)).toEqual(['GET /api/users app.UsersController#list()']);
  });

  it('inherited mapping uses the controller class prefix when it has one', () => {
    const { store } = synth([
      { key: 'api', kind: 'interface', name: 'UsersApi', anns: [['RequestMapping', { value: s('/v1') }]] },
      { key: 'al', kind: 'method', name: 'get', parent: 'api', anns: [['GetMapping', { value: s('/users/{id}') }]] },
      { key: 'c', kind: 'class', name: 'UsersController', anns: [['RestController', {}], ['RequestMapping', { value: s('/api') }]] },
      { key: 'cl', kind: 'method', name: 'get', parent: 'c' },
      { key: 'api2', kind: 'interface', name: 'OrdersApi' },
      { key: 'ol', kind: 'method', name: 'list', parent: 'api2', anns: [['GetMapping', { value: s('/orders') }]] },
      { key: 'c2', kind: 'class', name: 'OrdersController', anns: [['RestController', {}], ['RequestMapping', { value: s('/shop') }]] },
      { key: 'cl2', kind: 'method', name: 'list', parent: 'c2' },
    ], [['cl', 'al'], ['cl2', 'ol']]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(SPRING_WEB, 'web.yaml') });
    expect(endpoints(store)).toEqual(['GET /shop/orders app.OrdersController#list()', 'GET /api/users/{*} app.UsersController#get()']);
  });

  it('context path from the module service is prepended', () => {
    const { store } = synth([
      { key: 'c', kind: 'class', name: 'C', anns: [['RestController', {}]] },
      { key: 'm', kind: 'method', name: 'g', parent: 'c', anns: [['GetMapping', { value: s('/g') }]] },
    ]);
    const svc = { id: 'svc', language: 'java', detect: {}, enrich: (ctx: any) => ctx.emit.service({ moduleId: ctx.module.id, name: 's', port: null, contextPath: '/ctx' }) };
    runFrameworks(store, tmpDir(), [], { plugins: [svc, ...pluginFromYaml(SPRING_WEB, 'web.yaml')] });
    expect(endpoints(store)).toEqual(['GET /ctx/g app.C#g()']);
  });

  it('entities, channels and remote interfaces', () => {
    const yaml = `
id: misc
language: java
entities:
  - { annotation: Entity, table: { annotation: Table, arg: name }, default: snake_case }
channels:
  - { annotation: KafkaListener, broker: kafka, direction: consume, arg: [topics, value] }
remote_interfaces:
  - client: feign
    class: { annotation: FeignClient, service_arg: [name, value], url_arg: url, path_arg: path }
    methods:
      - { annotation: GetMapping, http: GET, arg: [value, path] }
`;
    const { store } = synth([
      { key: 'e1', kind: 'class', name: 'UserAccount', anns: [['Entity', {}]] },
      { key: 'e2', kind: 'class', name: 'Order', anns: [['Entity', {}], ['Table', { name: s('orders') }]] },
      { key: 'l', kind: 'class', name: 'L' },
      { key: 'lm', kind: 'method', name: 'on', parent: 'l', anns: [['KafkaListener', { topics: { kind: 'array', items: [s('a'), s('b')] } }]] },
      { key: 'f', kind: 'interface', name: 'UserClient', anns: [['FeignClient', { name: s('user-service'), path: s('/api') }]] },
      { key: 'fm', kind: 'method', name: 'get', parent: 'f', anns: [['GetMapping', { value: s('/users/{id}') }]] },
      { key: 'g', kind: 'interface', name: 'Ext', anns: [['FeignClient', { name: s('ext'), url: s('https://api.ext.com/v1') }]] },
      { key: 'gm', kind: 'method', name: 'ping', parent: 'g', anns: [['GetMapping', { value: s('/ping') }]] },
    ]);
    runFrameworks(store, tmpDir(), [], { plugins: pluginFromYaml(yaml, 'misc.yaml') });
    expect(store.db.prepare('SELECT s.name, e.table_name FROM entities e JOIN symbols s ON s.id = e.symbol_id ORDER BY s.name').all())
      .toEqual([{ name: 'Order', table_name: 'orders' }, { name: 'UserAccount', table_name: 'user_account' }]);
    expect(store.db.prepare('SELECT broker, direction, name FROM channels ORDER BY name').all())
      .toEqual([{ broker: 'kafka', direction: 'consume', name: 'a' }, { broker: 'kafka', direction: 'consume', name: 'b' }]);
    const rc = store.db.prepare('SELECT s.name, r.client, r.http_method, r.target_service, r.path_norm, r.variants_json FROM remote_calls r JOIN symbols s ON s.id = r.symbol_id ORDER BY s.name').all() as any[];
    expect(rc.map((r) => [r.name, r.client, r.http_method, r.target_service, r.path_norm])).toEqual([
      ['get', 'feign', 'GET', 'user-service', '/api/users/{*}'],
      ['ping', 'feign', 'GET', 'api.ext.com', '/v1/ping'],
    ]);
  });

  it('zod error names the source', () => {
    expect(() => pluginFromYaml('id: 1', 'x.yaml')).toThrow(/x\.yaml/);
  });

  it('several documents in one file', () => {
    expect(pluginFromYaml(`id: a\nlanguage: java\n---\nid: b\nlanguage: java\n`, 'm.yaml').map((p) => p.id)).toEqual(['a', 'b']);
  });
});

describe('user rules.yaml', () => {
  const POM = '<project><groupId>g</groupId><artifactId>m</artifactId></project>';
  it('user tag rule is applied', async () => {
    const root = tmpDir();
    writeTree(root, {
      'pom.xml': POM,
      'p/Billing.java': 'package p;\n@DomainService\npublic class Billing {}\n',
      '.graphtica/rules.yaml': 'id: mine\nlanguage: java\ntags:\n  - { annotation: DomainService, key: stereotype, value: domain-service }\n',
    });
    initRoot(root);
    await indexWorkspace(root);
    const st = openStore(dbPath(root));
    expect(st.db.prepare('SELECT key, value FROM tags').all()).toEqual([{ key: 'stereotype', value: 'domain-service' }]);
    expect(st.getMeta('plugins_enabled')).toContain('mine:1');
    st.close();
  });

  it('malformed rules.yaml is reported and skipped', async () => {
    const root = tmpDir();
    writeTree(root, { 'pom.xml': POM, 'p/A.java': 'package p;\npublic class A {}\n', '.graphtica/rules.yaml': 'id: [unclosed\n' });
    initRoot(root);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await indexWorkspace(root);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('rules.yaml');
  });
});
