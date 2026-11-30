import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, dumpConcepts, tmpDir, writeTree } from './helpers.js';

let root: string;
const query = (r: string, sql: string): any[] => {
  const s = openStore(dbPath(r));
  try {
    return s.db.prepare(sql).all() as any[];
  } finally {
    s.close();
  }
};
const remotes = (r: string, fqnLike: string) => query(r, `SELECT s.fqn, r.client, r.http_method, r.variants_json FROM remote_calls r JOIN symbols s ON s.id = r.symbol_id
  WHERE s.fqn LIKE '${fqnLike}' ORDER BY r.line`).map((x) => ({ fqn: x.fqn, client: x.client, http: x.http_method, variants: JSON.parse(x.variants_json) }));

beforeAll(async () => {
  await javaPlugin.init();
  root = copyFixture('spring-micro');
  initRoot(root);
  await indexWorkspace(root);
});

const POM = '<project><groupId>g</groupId><artifactId>m</artifactId><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-webflux</artifactId></dependency></dependencies></project>';

async function ws(files: Record<string, string>): Promise<string> {
  const r = tmpDir();
  writeTree(r, { 'pom.xml': POM, ...files });
  initRoot(r);
  await indexWorkspace(r);
  return r;
}

describe('http clients', () => {
  it('RestTemplate with @Value + concat; port match and prod variant collapse', () => {
    expect(remotes(root, 'com.shop.order.OrderServiceImpl#create(OrderRequest)')).toEqual([
      { fqn: 'com.shop.order.OrderServiceImpl#create(OrderRequest)', client: 'rest_template', http: 'GET', variants: [{ targetService: 'inventory-service', path: '/inventory/api/stock/{*}' }] },
    ]);
  });

  it('external host', () => {
    expect(remotes(root, 'com.shop.order.OrderServiceImpl#charge(%')).toEqual([
      { fqn: 'com.shop.order.OrderServiceImpl#charge(ChargeRequest)', client: 'rest_template', http: 'POST', variants: [{ targetService: 'api.stripe.com', path: '/v1/charges' }] },
    ]);
  });

  it('WebClient chains', async () => {
    const r = await ws({
      'p/W.java': 'package p;\nimport org.springframework.web.reactive.function.client.WebClient;\npublic class W {\n  private WebClient webClient;\n  void a(Long id) {\n    webClient.get()\n      .uri("/users/{id}", id)\n      .retrieve();\n  }\n  void b() {\n    webClient.post().uri(b -> b.path("/x").build()).retrieve();\n  }\n  void c() {\n    webClient.method(HttpMethod.PATCH).uri("http://user-service/u").retrieve();\n  }\n}\n',
    });
    expect(remotes(r, 'p.W#%').map((x) => [x.fqn, x.client, x.http, x.variants])).toEqual([
      ['p.W#a(Long)', 'web_client', 'GET', [{ targetService: null, path: '/users/{*}' }]],
      ['p.W#b()', 'web_client', 'POST', [{ targetService: null, path: null }]],
      ['p.W#c()', 'web_client', 'PATCH', [{ targetService: 'user-service', path: '/u' }]],
    ]);
  });

  it('RestClient chain', async () => {
    const r = await ws({
      'p/R.java': 'package p;\nimport org.springframework.web.client.RestClient;\npublic class R {\n  private final RestClient restClient;\n  R(RestClient c) { this.restClient = c; }\n  void a() {\n    restClient.delete().uri("lb://order-service/orders/{id}", 1).retrieve();\n  }\n}\n',
    });
    expect(remotes(r, 'p.R#%').map((x) => [x.client, x.http, x.variants])).toEqual([
      ['rest_client', 'DELETE', [{ targetService: 'order-service', path: '/orders/{*}' }]],
    ]);
  });

  it('RestTemplate exchange with HttpMethod', async () => {
    const r = await ws({
      'p/X.java': 'package p;\nimport org.springframework.web.client.RestTemplate;\npublic class X {\n  private RestTemplate rt;\n  void a(String url) {\n    rt.exchange("http://inv/items", HttpMethod.PUT, null, String.class);\n    rt.exchange(url, HttpMethod.GET, null, String.class);\n  }\n}\n',
    });
    expect(remotes(r, 'p.X#%').map((x) => [x.http, x.variants])).toEqual([
      ['PUT', [{ targetService: 'inv', path: '/items' }]],
      ['GET', [{ targetService: null, path: null }]],
    ]);
  });
});

describe('kafka producer', () => {
  it('KafkaTemplate.send with literal and @Value topic', () => {
    expect(query(root, "SELECT s.fqn, c.name FROM channels c JOIN symbols s ON s.id = c.symbol_id WHERE c.direction = 'produce' ORDER BY c.name")).toEqual([
      { fqn: 'com.shop.order.OrderServiceImpl#create(OrderRequest)', name: 'audit' },
      { fqn: 'com.shop.order.OrderServiceImpl#create(OrderRequest)', name: 'order-created' },
    ]);
  });
});

describe('gateway', () => {
  it('routes become tags on the application class', () => {
    expect(query(root, "SELECT s.fqn, t.value FROM tags t JOIN symbols s ON s.id = t.symbol_id WHERE t.key = 'gateway_route' ORDER BY t.value")).toEqual([
      { fqn: 'com.shop.gateway.GatewayApplication', value: '/orders/** -> order-service' },
      { fqn: 'com.shop.gateway.GatewayApplication', value: '/users/** -> user-service' },
    ]);
  });
});

describe('incremental equals full', () => {
  it('config URL change', async () => {
    const edit = (dir: string) => {
      const yml = path.join(dir, 'order-service/src/main/resources/application.yml');
      fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace('http://localhost:8083', 'http://localhost:9999'));
      const t = new Date(Date.now() + 10000);
      fs.utimesSync(yml, t, t);
    };
    const inc = copyFixture('spring-micro');
    initRoot(inc);
    await indexWorkspace(inc);
    edit(inc);
    await indexWorkspace(inc);
    const full = copyFixture('spring-micro');
    edit(full);
    initRoot(full);
    await indexWorkspace(full, { full: true });
    const a = await dumpConcepts(inc);
    expect(a).toEqual(await dumpConcepts(full));
    const rc = remotes(inc, 'com.shop.order.OrderServiceImpl#create(OrderRequest)')[0];
    expect(rc.variants).toEqual([{ targetService: null, path: '/inventory/api/stock/{*}' }, { targetService: 'inventory-service', path: '/inventory/api/stock/{*}' }]);
  });
});
