import { describe, it, expect, beforeAll } from 'vitest';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore, type Store } from '../src/core/store/store.js';
import { endpoint } from '../src/query/endpoint.js';
import { serviceMap } from '../src/query/service-map.js';
import { moduleOverview } from '../src/query/module-overview.js';
import { findSymbol } from '../src/query/find-symbol.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture } from './helpers.js';

let root: string;
let store: Store;

beforeAll(async () => {
  await javaPlugin.init();
  root = copyFixture('spring-micro');
  initRoot(root);
  await indexWorkspace(root);
  store = openStore(dbPath(root));
  return () => store.close();
});

/** assert that each needle appears, in this order */
function inOrder(text: string, needles: string[]): void {
  let at = 0;
  for (const n of needles) {
    const i = text.indexOf(n, at);
    expect(i, `missing (in order): ${n}\n---\n${text}`).toBeGreaterThanOrEqual(0);
    at = i + n.length;
  }
}

describe('endpoint tool', () => {
  it('POST /orders shows the chain across services and kafka', () => {
    const out = endpoint(store, { query: 'POST /orders' });
    inOrder(out, [
      'POST /orders  order-service  com.shop.order.OrderController#create(OrderRequest)  order-service/src/main/java/com/shop/order/OrderController.java:',
      'com.shop.order.OrderServiceImpl#create(OrderRequest)', '(impl of com.shop.order.OrderService#create(OrderRequest))',
      'com.shop.order.UserClient#get(Long)',
      '→ HTTP GET user-service /users/{*}', '⇒ user-service com.shop.user.UserController#get(Long)',
      'com.shop.user.UserServiceImpl#find(Long)',
      '[repo] UserRepository.findById  user-service/src/main/java/com/shop/user/UserServiceImpl.java:',
    ]);
    expect(out).toContain('→ HTTP GET inventory-service /inventory/api/stock/{*}  ⇒ inventory-service com.shop.inventory.StockController#get(String)');
    expect(out).not.toContain('api.stripe.com');
    expect(out).not.toContain('com.shop.order.Order  ');
    inOrder(out, ['→ kafka produce order-created', '⇒ consumed by user-service com.shop.user.OrderEventsListener#on(OrderEvent)']);
    expect(out).toContain('→ kafka produce audit');
  });

  it('every result line has path:line or is an annotation', () => {
    const lines = endpoint(store, { query: 'POST /orders', limit: 100 }).split('\n');
    for (const l of lines) expect(l, l).toMatch(/\.java:\d+|→|⇒|^… /);
  });

  it('by handler name', () => {
    expect(endpoint(store, { query: 'StockController#get' }).split('\n')[0]).toMatch(/^GET \/inventory\/api\/stock\/\{\*\}  inventory-service  com\.shop\.inventory\.StockController#get\(String\)  /);
  });

  it('by path only, normalized', () => {
    expect(endpoint(store, { query: '/users/{userId}' })).toContain('GET /users/{*}  user-service');
    expect(endpoint(store, { query: '/users/{userId}' })).toContain('DELETE /users/{*}  user-service');
  });

  it('path substring lists matches', () => {
    expect(endpoint(store, { query: '/stock' })).toContain('GET /inventory/api/stock/{*}');
  });

  it('no match', () => {
    expect(endpoint(store, { query: '/nope' })).toBe('No endpoint matches "/nope".');
  });

  it('limit', () => {
    const lines = endpoint(store, { query: 'POST /orders', limit: 3 }).split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/^… \d+ more \(use limit\/offset\)$/);
  });
});

describe('service_map tool', () => {
  it('micro fixture', () => {
    expect(serviceMap(store)).toBe([
      'gateway  :8080  gateway/  0 endpoints',
      '  routes /orders/** -> order-service; /users/** -> user-service',
      'inventory-service  :8083  inventory-service/  1 endpoint',
      '  → HTTP user-service (1)',
      '  ← HTTP from order-service (1)',
      'order-service  :8082  order-service/  2 endpoints',
      '  → HTTP inventory-service (1), user-service (1), external api.stripe.com (1)',
      '  → kafka produce audit (no consumer); order-created → user-service',
      'user-service  :8081  user-service/  2 endpoints',
      '  ← HTTP from inventory-service (1), order-service (1)',
      '  ← kafka consume order-created ← order-service',
    ].join('\n'));
  });

  it('no services', async () => {
    const r = copyFixture('java-basic');
    initRoot(r);
    await indexWorkspace(r);
    const s = openStore(dbPath(r));
    expect(serviceMap(s)).toMatch(/^No Spring services found \(\d+ modules\)\. Use module_overview\.$/);
    s.close();
  });
});

describe('module_overview tool', () => {
  it('by service name', () => {
    const out = moduleOverview(store, { module: 'user-service' });
    expect(out.split('\n')[0]).toBe('Module user-service  (user-service/, service user-service :8081)');
    inOrder(out, ['Key types', 'Endpoints', 'GET /users/{*}  com.shop.user.UserController#get(Long)  user-service/', 'Entities', 'com.shop.user.User  user  user-service/', 'Channels', 'kafka consume order-created  com.shop.user.OrderEventsListener#on(OrderEvent)']);
  });

  it('by directory path', () => {
    const out = moduleOverview(store, { path: 'order-service/src/main/java/com/shop/order' });
    expect(out).toContain('UserClient');
    expect(out).toContain('Remote calls');
    expect(out).not.toContain('com.shop.common.Money');
  });

  it('no match / no args', () => {
    expect(moduleOverview(store, { module: 'nope' })).toBe('No module matches "nope".');
    expect(moduleOverview(store, {})).toBe('Pass module (path, name or service) or path (a directory).');
  });
});

describe('find_symbol service filter', () => {
  it('only the requested service', () => {
    const out = findSymbol(store, { query: 'Money', service: 'user-service' });
    expect(out).toContain('user-service/src/main/java/com/shop/common/Money.java');
    expect(out).not.toContain('order-service/');
  });
});
