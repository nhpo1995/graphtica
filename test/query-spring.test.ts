import { describe, it, expect, beforeAll } from 'vitest';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore, type Store } from '../src/core/store/store.js';
import { endpoint } from '../src/query/endpoint.js';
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
