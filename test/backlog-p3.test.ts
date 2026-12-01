import { describe, it, expect, beforeAll } from 'vitest';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { endpoint } from '../src/query/endpoint.js';
import { impact } from '../src/query/impact.js';
import { serviceMap } from '../src/query/service-map.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { dumpConcepts, tmpDir, writeTree } from './helpers.js';

type Tree = Record<string, string>;

const pom = (artifact: string, deps: string[]) => `<project><groupId>g</groupId><artifactId>${artifact}</artifactId><dependencies>${
  deps.map((d) => { const [g, a] = d.split(':'); return `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId></dependency>`; }).join('')}</dependencies></project>`;
const WEB = 'org.springframework.boot:spring-boot-starter-web';
const FEIGN = 'org.springframework.cloud:spring-cloud-starter-openfeign';
const KAFKA = 'org.springframework.kafka:spring-kafka';
const app = (pkg: string) => `package ${pkg};\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n@SpringBootApplication\npublic class App {}\n`;

async function ws(files: Tree): Promise<string> {
  const r = tmpDir();
  writeTree(r, files);
  initRoot(r);
  await indexWorkspace(r);
  return r;
}

function q<T>(root: string, fn: (s: ReturnType<typeof openStore>) => T): T {
  const s = openStore(dbPath(root));
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

/** index `before`, apply `after`, index again; must equal a fresh index of the final tree */
async function incEqualsFullConcepts(before: Tree, after: Tree): Promise<void> {
  const inc = await ws(before);
  writeTree(inc, after);
  await indexWorkspace(inc);
  const full = await ws({ ...before, ...after });
  expect(await dumpConcepts(inc)).toEqual(await dumpConcepts(full));
}

beforeAll(async () => {
  await javaPlugin.init();
});

// 1. host / service-name case
const caseTree: Tree = {
  'user/pom.xml': pom('user', [WEB]),
  'user/src/main/resources/application.yml': 'spring:\n  application:\n    name: USER-SERVICE\n',
  'user/src/main/java/u/App.java': app('u'),
  'user/src/main/java/u/UserController.java': 'package u;\nimport org.springframework.web.bind.annotation.*;\n@RestController\n@RequestMapping("/users")\npublic class UserController {\n  @GetMapping("/{id}")\n  public String get(@PathVariable Long id) { return ""; }\n}\n',
  'order/pom.xml': pom('order', [WEB, FEIGN]),
  'order/src/main/resources/application.yml': 'spring:\n  application:\n    name: order-service\n',
  'order/src/main/java/o/App.java': app('o'),
  'order/src/main/java/o/UserClient.java': 'package o;\nimport org.springframework.cloud.openfeign.FeignClient;\nimport org.springframework.web.bind.annotation.*;\n@FeignClient(name = "user-service")\npublic interface UserClient {\n  @GetMapping("/users/{id}")\n  String get(@PathVariable("id") Long id);\n}\n',
};

describe('backlog 1: service names are case-insensitive', () => {
  it('links a Feign client to a service whose name differs only in case', async () => {
    const r = await ws(caseTree);
    const linked = q(r, (s) => s.db.prepare('SELECT COUNT(*) AS c FROM remote_calls WHERE endpoint_id IS NOT NULL').get() as { c: number });
    expect(linked.c).toBe(1);
  });
  it('incremental equals full', async () => {
    await incEqualsFullConcepts({ ...caseTree, 'user/src/main/resources/application.yml': 'spring:\n  application:\n    name: user-service\n' }, {
      'user/src/main/resources/application.yml': caseTree['user/src/main/resources/application.yml'],
    });
  });
});

// 2. test sources
const testTree: Tree = {
  'pom.xml': pom('mono', [WEB]),
  'src/main/resources/application.yml': 'spring:\n  application:\n    name: mono\n',
  'src/main/java/m/App.java': app('m'),
  'src/test/java/m/TestApp.java': app('m.t').replace('class App', 'class TestApp'),
  'src/test/java/m/FakeController.java': 'package m;\nimport org.springframework.web.bind.annotation.*;\n@RestController\npublic class FakeController {\n  @GetMapping("/fake")\n  public String f() { return ""; }\n}\n',
  'svc/pom.xml': pom('svc', [WEB]),
  'svc/src/test/java/s/SvcTestApp.java': app('s'),
  'svc/src/test/java/s/SvcFake.java': 'package s;\nimport org.springframework.web.bind.annotation.*;\n@RestController\npublic class SvcFake {\n  @GetMapping("/svc-fake")\n  public String f() { return ""; }\n}\n',
};

describe('backlog 2: test sources create no concepts', () => {
  it('no endpoint and no service from src/test/java, in the root module and in a child module', async () => {
    const r = await ws(testTree);
    const dump = await dumpConcepts(r);
    expect(dump.filter((l) => l.startsWith('endpoint'))).toEqual([]);
    expect(dump.filter((l) => l.startsWith('service'))).toEqual(['service  mono null null']);
  });
  it('incremental equals full', async () => {
    const { ['svc/src/test/java/s/SvcFake.java']: fake, ...rest } = testTree;
    await incEqualsFullConcepts(rest, { 'svc/src/test/java/s/SvcFake.java': fake });
  });
});

// 3. partly unknown channel names
const chanTree: Tree = {
  'a/pom.xml': pom('a', [WEB, KAFKA]),
  'a/src/main/resources/application.yml': 'spring:\n  application:\n    name: a-service\n',
  'a/src/main/java/a/App.java': app('a'),
  'a/src/main/java/a/Api.java': 'package a;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.kafka.core.KafkaTemplate;\n@RestController\npublic class Api {\n  private KafkaTemplate<String, String> kafka;\n  @PostMapping("/orders")\n  public void create(String region) {\n    kafka.send("orders-" + region, "x");\n  }\n}\n',
  'b/pom.xml': pom('b', [KAFKA]),
  'b/src/main/resources/application.yml': 'spring:\n  application:\n    name: b-service\n',
  'b/src/main/java/b/App.java': app('b'),
  'b/src/main/java/b/L.java': 'package b;\nimport org.springframework.kafka.annotation.KafkaListener;\npublic class L {\n  @KafkaListener(topics = "orders-${region}")\n  public void on(String v) {}\n}\n',
};

describe('backlog 3: names containing {*} are joined only as uncertain', () => {
  it('endpoint, impact and service_map mark the join with ~', async () => {
    const r = await ws(chanTree);
    expect(q(r, (s) => s.db.prepare("SELECT name FROM channels ORDER BY direction").all() as { name: string }[]).map((x) => x.name)).toEqual(['orders-{*}', 'orders-{*}']);
    const ep = q(r, (s) => endpoint(s, { query: 'POST /orders' }));
    expect(ep).toMatch(/⇒ consumed by ~b-service b\.L#on\(String\)/);
    const im = q(r, (s) => impact(s, { symbol: 'b.L#on(String)' }));
    expect(im).toMatch(/triggered by kafka orders-\{\*\} ← ~a-service a\.Api#create\(String\)/);
    const sm = q(r, (s) => serviceMap(s));
    expect(sm).toContain('orders-{*} → ~b-service');
    expect(sm).toContain('orders-{*} ← ~a-service');
  });
});

// 4. .properties beats .yml
const propsTree: Tree = {
  'pom.xml': pom('p', [WEB]),
  'src/main/java/p/App.java': app('p'),
  'src/main/resources/application.yml': 'spring:\n  application:\n    name: from-yml\nserver:\n  port: 8081\n',
  'src/main/resources/application.properties': 'spring.application.name=from-properties\n',
};

describe('backlog 4: application.properties wins over application.yml', () => {
  it('uses the .properties value when both define a key, the .yml value otherwise', async () => {
    const r = await ws(propsTree);
    expect((await dumpConcepts(r)).filter((l) => l.startsWith('service'))).toEqual(['service  from-properties 8081 null']);
  });
  it('incremental equals full', async () => {
    const { ['src/main/resources/application.properties']: props, ...rest } = propsTree;
    await incEqualsFullConcepts(rest, { 'src/main/resources/application.properties': props });
  });
});

// 5. module_overview ambiguity
describe('backlog 5: module_overview lists ambiguous modules', () => {
  it('two modules named common → both paths, and a hint to pass path', async () => {
    const { moduleOverview } = await import('../src/query/module-overview.js');
    const r = await ws({
      'a/common/pom.xml': pom('common', []),
      'a/common/src/main/java/x/A.java': 'package x;\npublic class A {}\n',
      'b/common/pom.xml': pom('common', []),
      'b/common/src/main/java/y/B.java': 'package y;\npublic class B {}\n',
    });
    const out = q(r, (s) => moduleOverview(s, { module: 'common' }));
    expect(out).toContain('a/common');
    expect(out).toContain('b/common');
    expect(out).toContain('pass path');
    expect(q(r, (s) => moduleOverview(s, { module: 'a/common' }))).toContain('x.A');
  });
});

// 6. CODEMAP fingerprint covers config
describe('backlog 6: a config-only change makes CODEMAP stale', () => {
  it('after a lazy update that only changed application.yml, codemap is stale', async () => {
    const { codemapState } = await import('../src/query/status.js');
    const r = await ws(propsTree);
    expect(q(r, (s) => codemapState(r, s))).toBe('fresh');
    writeTree(r, { 'src/main/resources/application.yml': 'spring:\n  application:\n    name: from-yml\nserver:\n  port: 9999\n' });
    await indexWorkspace(r, { derived: 'lazy' });
    expect(q(r, (s) => codemapState(r, s))).toBe('stale');
  });
});
