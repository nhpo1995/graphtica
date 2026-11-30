import { byCodeUnit } from '../src/core/format.js';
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
const q = (sql: string) => query(root, sql);

const remote = (r: string, fqn: string) => query(r, `SELECT r.client, r.http_method, r.variants_json FROM remote_calls r JOIN symbols s ON s.id = r.symbol_id WHERE s.fqn = '${fqn}'`)
  .map((x) => ({ client: x.client, http: x.http_method, variants: JSON.parse(x.variants_json) }));

beforeAll(async () => {
  await javaPlugin.init();
  root = copyFixture('spring-micro');
  initRoot(root);
  await indexWorkspace(root);
});

describe('spring microservices', () => {
  it('services', () => {
    expect(q('SELECT path, service_name, port, context_path FROM modules ORDER BY path')).toEqual([
      { path: 'gateway', service_name: 'gateway', port: 8080, context_path: null },
      { path: 'inventory-service', service_name: 'inventory-service', port: 8083, context_path: '/inventory' },
      { path: 'order-service', service_name: 'order-service', port: 8082, context_path: null },
      { path: 'user-service', service_name: 'user-service', port: 8081, context_path: null },
    ]);
  });

  it('feign remote call', () => {
    expect(remote(root, 'com.shop.order.UserClient#get(Long)')).toEqual([
      { client: 'feign', http: 'GET', variants: [{ targetService: 'user-service', path: '/users/{*}' }] },
    ]);
  });

  it('http interface remote call', () => {
    expect(remote(root, 'com.shop.inventory.InventoryHttp#get(Long)')).toEqual([
      { client: 'http_interface', http: 'GET', variants: [{ targetService: 'user-service', path: '/users/{*}' }] },
    ]);
  });

  it('feign interface methods are not endpoints', () => {
    expect(q("SELECT s.fqn FROM endpoints e JOIN symbols s ON s.id = e.symbol_id WHERE s.fqn LIKE '%UserClient%' OR s.fqn LIKE '%InventoryHttp%'")).toEqual([]);
  });

  it('kafka consume channel with constant topic', () => {
    expect(q("SELECT s.fqn, c.broker, c.direction, c.name FROM channels c JOIN symbols s ON s.id = c.symbol_id WHERE c.direction = 'consume'")).toEqual([
      { fqn: 'com.shop.user.OrderEventsListener#on(OrderEvent)', broker: 'kafka', direction: 'consume', name: 'order-created' },
    ]);
  });

  it('commented-out call produces no ref', () => {
    expect(q("SELECT r.id FROM refs r JOIN symbols s ON s.id = r.src_id WHERE s.fqn LIKE 'com.shop.order.OrderServiceImpl#%' AND r.target_name = 'delete'")).toEqual([]);
  });

  const POM = '<project><groupId>g</groupId><artifactId>m</artifactId><dependencies><dependency><groupId>org.springframework.kafka</groupId><artifactId>spring-kafka</artifactId></dependency></dependencies></project>';

  it('ambiguous constant topic is unknown', async () => {
    const r = tmpDir();
    writeTree(r, {
      'pom.xml': POM,
      'a/Topics.java': 'package a;\npublic class Topics {\n  public static final String ORDER_CREATED = "one";\n}\n',
      'b/Topics.java': 'package b;\npublic class Topics {\n  public static final String ORDER_CREATED = "two";\n}\n',
      'c/L.java': 'package c;\npublic class L {\n  @KafkaListener(topics = Topics.ORDER_CREATED)\n  public void on(String m) {}\n}\n',
    });
    initRoot(r);
    await indexWorkspace(r);
    expect(query(r, 'SELECT name FROM channels')).toEqual([{ name: '{*}' }]);
  });

  it('placeholder topic and class-level listener', async () => {
    const r = tmpDir();
    writeTree(r, {
      'pom.xml': POM,
      'src/main/resources/application.yml': 'app:\n  topic: t1\n',
      'c/L.java': 'package c;\npublic class L {\n  @KafkaListener(topics = "${app.topic}")\n  public void on(String m) {}\n}\n',
      'c/K.java': 'package c;\n@KafkaListener(topics = {"t2", "t3"})\npublic class K {\n  @KafkaHandler\n  public void h(String m) {}\n}\n',
    });
    initRoot(r);
    await indexWorkspace(r);
    expect(query(r, 'SELECT s.fqn, c.name FROM channels c JOIN symbols s ON s.id = c.symbol_id ORDER BY c.name')).toEqual([
      { fqn: 'c.L#on(String)', name: 't1' }, { fqn: 'c.K', name: 't2' }, { fqn: 'c.K', name: 't3' },
    ]);
  });
});

describe('cross-service links (golden)', () => {
  const dumpLinks = (r: string): string[] => query(r, `SELECT s.fqn, rc.client, rc.http_method, rc.path_norm, m.service_name AS svc, es.fqn AS ep, rc.confidence
      FROM remote_calls rc JOIN symbols s ON s.id = rc.symbol_id LEFT JOIN endpoints e ON e.id = rc.endpoint_id
      LEFT JOIN symbols es ON es.id = e.symbol_id LEFT JOIN modules m ON m.id = e.module_id`)
    .map((x) => `${x.fqn} ${x.client} ${x.http_method} ${x.path_norm} -> ${x.ep ? `${x.svc} ${x.ep} ${x.confidence}` : '(none)'}`).sort(byCodeUnit);

  it('links', () => {
    expect(dumpLinks(root)).toEqual([
      'com.shop.inventory.InventoryHttp#get(Long) http_interface GET /users/{*} -> user-service com.shop.user.UserController#get(Long) 1',
      'com.shop.order.OrderServiceImpl#charge(ChargeRequest) rest_template POST /v1/charges -> (none)',
      'com.shop.order.OrderServiceImpl#create(OrderRequest) rest_template GET /inventory/api/stock/{*} -> inventory-service com.shop.inventory.StockController#get(String) 1',
      'com.shop.order.UserClient#get(Long) feign GET /users/{*} -> user-service com.shop.user.UserController#get(Long) 1',
    ]);
  });

  it('kafka channel join', () => {
    expect(q(`SELECT pm.service_name AS ps, ps.fqn AS producer, cm.service_name AS cs, cs.fqn AS consumer FROM channels p
        JOIN channels c ON c.broker = p.broker AND c.name = p.name AND c.direction = 'consume' AND p.direction = 'produce'
        JOIN symbols ps ON ps.id = p.symbol_id JOIN symbols cs ON cs.id = c.symbol_id
        JOIN modules pm ON pm.id = p.module_id JOIN modules cm ON cm.id = c.module_id WHERE p.name = 'order-created'`)).toEqual([
      { ps: 'order-service', producer: 'com.shop.order.OrderServiceImpl#create(OrderRequest)', cs: 'user-service', consumer: 'com.shop.user.OrderEventsListener#on(OrderEvent)' },
    ]);
  });

  it('incremental equals full: controller removed, then restored', async () => {
    const ctl = 'user-service/src/main/java/com/shop/user/UserController.java';
    const inc = copyFixture('spring-micro');
    initRoot(inc);
    await indexWorkspace(inc);
    const saved = fs.readFileSync(path.join(inc, ctl), 'utf8');
    fs.rmSync(path.join(inc, ctl));
    await indexWorkspace(inc);
    const full = copyFixture('spring-micro');
    fs.rmSync(path.join(full, ctl));
    initRoot(full);
    await indexWorkspace(full, { full: true });
    expect(await dumpConcepts(inc)).toEqual(await dumpConcepts(full));
    expect(dumpLinks(inc).find((l) => l.startsWith('com.shop.order.UserClient'))).toContain('(none)');
    fs.writeFileSync(path.join(inc, ctl), saved);
    await indexWorkspace(inc);
    expect(dumpLinks(inc).find((l) => l.startsWith('com.shop.order.UserClient'))).toContain('UserController#get(Long) 1');
  });
});
