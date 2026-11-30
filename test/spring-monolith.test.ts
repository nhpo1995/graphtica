import { byCodeUnit } from '../src/core/format.js';
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { copyFixture, dumpConcepts } from './helpers.js';

let root: string;
const q = (sql: string): any[] => {
  const s = openStore(dbPath(root));
  try {
    return s.db.prepare(sql).all() as any[];
  } finally {
    s.close();
  }
};

beforeAll(async () => {
  await javaPlugin.init();
  root = copyFixture('spring-monolith');
  initRoot(root);
  await indexWorkspace(root);
});

describe('spring monolith', () => {
  it('service from @SpringBootApplication + application.yml', () => {
    expect(q("SELECT path, service_name, port, context_path FROM modules")).toEqual([{ path: '', service_name: 'shop', port: 8080, context_path: '/shop' }]);
  });

  it('endpoints', () => {
    const rows = q('SELECT e.http_method AS m, e.path_norm AS p, s.fqn FROM endpoints e JOIN symbols s ON s.id = e.symbol_id').map((r) => `${r.m} ${r.p} ${r.fqn}`).sort(byCodeUnit);
    expect(rows).toEqual([
      'GET /shop/api/customers com.shop.web.CustomersController#list()',
      'GET /shop/orders/search com.shop.web.OrderController#search(String)',
      'GET /shop/orders/stats com.shop.web.OrderController#stats()',
      'GET /shop/orders/{*} com.shop.web.OrderController#get(Long)',
      'POST /shop/orders com.shop.web.OrderController#create(OrderRequest)',
    ]);
  });

  it('entities', () => {
    expect(q('SELECT s.fqn, e.table_name FROM entities e JOIN symbols s ON s.id = e.symbol_id ORDER BY s.fqn')).toEqual([
      { fqn: 'com.shop.domain.Order', table_name: 'orders' },
      { fqn: 'com.shop.domain.OrderLine', table_name: 'order_line' },
    ]);
  });

  it('stereotype and bean tags', () => {
    const tags = q("SELECT s.fqn, t.value FROM tags t JOIN symbols s ON s.id = t.symbol_id WHERE t.key = 'stereotype'").map((r) => `${r.fqn}=${r.value}`);
    expect(tags).toEqual(expect.arrayContaining([
      'com.shop.web.OrderController=controller',
      'com.shop.service.OrderServiceImpl=service',
      'com.shop.repo.OrderRepository=repository',
    ]));
  });

  it('repository uses_type to its entity', () => {
    expect(q(`SELECT t.fqn FROM refs r JOIN symbols s ON s.id = r.src_id JOIN symbols t ON t.id = r.target_id
      WHERE s.fqn = 'com.shop.repo.OrderRepository' AND r.kind = 'uses_type'`).map((r) => r.fqn)).toEqual(['com.shop.domain.Order']);
  });

  it('plugins_enabled', () => {
    expect(q("SELECT value FROM meta WHERE key = 'plugins_enabled'")[0].value).toMatch(/^spring-core-services:1,spring-core:1,spring-web:1,spring-data:1/);
  });

  it('incremental equals full after config + controller edit', async () => {
    const inc = copyFixture('spring-monolith');
    initRoot(inc);
    await indexWorkspace(inc);
    const edit = (dir: string) => {
      const yml = path.join(dir, 'src/main/resources/application.yml');
      fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace('/shop', '/v2'));
      const ctl = path.join(dir, 'src/main/java/com/shop/web/OrderController.java');
      fs.writeFileSync(ctl, fs.readFileSync(ctl, 'utf8').replace(/\s+@AdminGet\("\/stats"\)[\s\S]*?return "ok";\s*\}/, ''));
      const t = new Date(Date.now() + 10000);
      fs.utimesSync(yml, t, t);
      fs.utimesSync(ctl, t, t);
    };
    edit(inc);
    await indexWorkspace(inc);
    const full = copyFixture('spring-monolith');
    edit(full);
    initRoot(full);
    await indexWorkspace(full, { full: true });
    const a = await dumpConcepts(inc);
    expect(a).toEqual(await dumpConcepts(full));
    expect(a).toContain('endpoint POST /v2/orders com.shop.web.OrderController#create(OrderRequest)');
    expect(a.some((l) => l.includes('stats'))).toBe(false);
  });
});
