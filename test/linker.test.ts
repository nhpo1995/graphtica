import { describe, it, expect } from 'vitest';
import { openStore, type Store } from '../src/core/store/store.js';
import { linkRemoteCalls } from '../src/core/linker.js';
import { normalizePath } from '../src/core/paths.js';

interface Ep { svc: string; method: string; path: string }
interface Rc { svc: string; method: string; variants: { targetService: string | null; path: string | null }[] }

/** modules a, b, c… one per service; one symbol per endpoint/remote call */
function setup(eps: Ep[], rcs: Rc[]): { store: Store; ep: number[]; rc: number[] } {
  const store = openStore(':memory:');
  const mods = new Map<string, number>();
  const mod = (svc: string) => {
    let id = mods.get(svc);
    if (id === undefined) {
      id = store.upsertModule({ name: svc, path: svc, buildTool: null, parentPath: null });
      store.db.prepare('UPDATE modules SET service_name = ? WHERE id = ?').run(svc, id);
      mods.set(svc, id);
    }
    return id;
  };
  let n = 0;
  const sym = (svc: string) => {
    const f = store.insertFile({ moduleId: mod(svc), path: `${svc}/F${n}.java`, lang: 'java', hash: 'h', mtime: 0, size: 0, loc: 1, parseOk: true, generated: false });
    n++;
    return Number(store.db.prepare("INSERT INTO symbols(file_id, kind, name, fqn) VALUES (?, 'method', 'm', ?)").run(f, `${svc}.M${n}#m()`).lastInsertRowid);
  };
  const ep = eps.map((e) => Number(store.db.prepare('INSERT INTO endpoints(symbol_id, http_method, path, path_norm, module_id) VALUES (?, ?, ?, ?, ?)')
    .run(sym(e.svc), e.method, e.path, normalizePath(e.path), mod(e.svc)).lastInsertRowid));
  const rc = rcs.map((r) => {
    const p = r.variants[0];
    return Number(store.db.prepare(`INSERT INTO remote_calls(symbol_id, client, target_service, http_method, path, path_norm, line, confidence, module_id, variants_json)
      VALUES (?, 'x', ?, ?, ?, ?, 1, 1, ?, ?)`).run(sym(r.svc), p.targetService, r.method, p.path, p.path === null ? null : normalizePath(p.path), mod(r.svc), JSON.stringify(r.variants)).lastInsertRowid);
  });
  return { store, ep, rc };
}

const row = (store: Store, id: number) => store.db.prepare('SELECT endpoint_id, confidence, target_service, path, path_norm FROM remote_calls WHERE id = ?').get(id) as any;

describe('linker', () => {
  it('service + method + path match', () => {
    const { store, ep, rc } = setup([{ svc: 'users', method: 'GET', path: '/users/{id}' }, { svc: 'users', method: 'DELETE', path: '/users/{id}' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: 'users', path: '/users/{x}' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0])).toMatchObject({ endpoint_id: ep[0], confidence: 1 });
  });

  it('ANY endpoint matches GET', () => {
    const { store, ep, rc } = setup([{ svc: 'users', method: 'ANY', path: '/u' }], [{ svc: 'orders', method: 'GET', variants: [{ targetService: 'users', path: '/u' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0]).endpoint_id).toBe(ep[0]);
  });

  it('no service name → path match on other services with confidence 0.5', () => {
    const { store, ep, rc } = setup([{ svc: 'users', method: 'GET', path: '/u' }, { svc: 'orders', method: 'GET', path: '/u' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: null, path: '/u' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0])).toMatchObject({ endpoint_id: ep[0], confidence: 0.5 });
  });

  it('no service name and two candidates → no link', () => {
    const { store, rc } = setup([{ svc: 'users', method: 'GET', path: '/u' }, { svc: 'billing', method: 'GET', path: '/u' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: null, path: '/u' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0]).endpoint_id).toBeNull();
  });

  it('unknown or external service → no link', () => {
    const { store, rc } = setup([{ svc: 'users', method: 'GET', path: '/u' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: 'api.stripe.com', path: '/u' }] },
        { svc: 'orders', method: 'GET', variants: [{ targetService: 'users', path: '/other' }] },
        { svc: 'orders', method: 'POST', variants: [{ targetService: 'users', path: '/u' }] },
        { svc: 'orders', method: 'GET', variants: [{ targetService: 'users', path: null }] }]);
    linkRemoteCalls(store);
    expect(rc.map((id) => row(store, id).endpoint_id)).toEqual([null, null, null, null]);
  });

  it('second variant matches → row shows that variant', () => {
    const { store, ep, rc } = setup([{ svc: 'inv', method: 'GET', path: '/stock' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: null, path: '/nope' }, { targetService: 'inv', path: '/stock/' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0])).toMatchObject({ endpoint_id: ep[0], confidence: 1, target_service: 'inv', path_norm: '/stock' });
  });

  it('exact method beats ANY on the same path', () => {
    const { store, ep, rc } = setup([{ svc: 'users', method: 'ANY', path: '/u' }, { svc: 'users', method: 'GET', path: '/u' }],
      [{ svc: 'orders', method: 'GET', variants: [{ targetService: 'users', path: '/u' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0])).toMatchObject({ endpoint_id: ep[1], confidence: 1 });
  });

  it('two modules with the same service name and path → no link (A1)', () => {
    const store0 = setup([{ svc: 'users', method: 'GET', path: '/u' }], []);
    const { store } = store0;
    const m2 = store.upsertModule({ name: 'users2', path: 'users2', buildTool: null, parentPath: null });
    store.db.prepare("UPDATE modules SET service_name = 'users' WHERE id = ?").run(m2);
    const f = store.insertFile({ moduleId: m2, path: 'users2/F.java', lang: 'java', hash: 'h', mtime: 0, size: 0, loc: 1, parseOk: true, generated: false });
    const sid = Number(store.db.prepare("INSERT INTO symbols(file_id, kind, name, fqn) VALUES (?, 'method', 'm', 'u2#m()')").run(f).lastInsertRowid);
    store.db.prepare("INSERT INTO endpoints(symbol_id, http_method, path, path_norm, module_id) VALUES (?, 'GET', '/u', '/u', ?)").run(sid, m2);
    const rcId = Number(store.db.prepare("INSERT INTO remote_calls(symbol_id, client, target_service, http_method, path, path_norm, line, confidence, module_id, variants_json) VALUES (?, 'x', 'users', 'GET', '/u', '/u', 1, 1, ?, ?)")
      .run(sid, m2, JSON.stringify([{ targetService: 'users', path: '/u' }])).lastInsertRowid);
    linkRemoteCalls(store);
    expect(row(store, rcId).endpoint_id).toBeNull();
  });

  it('ANY call against GET and POST on the same path → no link', () => {
    const { store, rc } = setup([{ svc: 'users', method: 'GET', path: '/u' }, { svc: 'users', method: 'POST', path: '/u' }],
      [{ svc: 'orders', method: 'ANY', variants: [{ targetService: 'users', path: '/u' }] }]);
    linkRemoteCalls(store);
    expect(row(store, rc[0]).endpoint_id).toBeNull();
  });
});
