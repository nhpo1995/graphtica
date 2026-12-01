import type { Store } from '../core/store/store.js';

export interface ServiceRow { id: number; path: string; service: string; port: number | null }

export function listServices(store: Store): ServiceRow[] {
  return store.db.prepare(`SELECT id, path, service_name AS service, port FROM modules WHERE service_name IS NOT NULL ORDER BY service_name, path`)
    .all() as unknown as ServiceRow[];
}

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
const dir = (p: string): string => (p === '' ? '(root)/' : `${p}/`);

/** Outgoing HTTP targets of a module: linked services, then unlinked known services, externals, unknown. */
export function httpTargets(store: Store, moduleId: number): string[] {
  const known = new Set((store.db.prepare('SELECT service_name FROM modules WHERE service_name IS NOT NULL').all() as { service_name: string }[]).map((r) => r.service_name));
  const rows = store.db.prepare(`SELECT COALESCE(em.service_name, em.path) AS linked, rc.target_service FROM remote_calls rc
    LEFT JOIN endpoints e ON e.id = rc.endpoint_id LEFT JOIN modules em ON em.id = e.module_id WHERE rc.module_id = ?`).all(moduleId) as { linked: string | null; target_service: string | null }[];
  const linked = new Map<string, number>();
  const unlinked = new Map<string, number>();
  const external = new Map<string, number>();
  let unknown = 0;
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of rows) {
    if (r.linked !== null) inc(linked, r.linked);
    else if (r.target_service === null) unknown++;
    else if (known.has(r.target_service)) inc(unlinked, r.target_service);
    else inc(external, r.target_service);
  }
  const sorted = (m: Map<string, number>) => [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return [
    ...sorted(linked).map(([k, n]) => `${k} (${n})`),
    ...sorted(unlinked).map(([k, n]) => `${k} (${n}, unlinked)`),
    ...sorted(external).map(([k, n]) => `external ${k} (${n})`),
    ...(unknown ? [`unknown (${unknown})`] : []),
  ];
}

export function serviceMap(store: Store): string {
  const services = listServices(store);
  if (services.length === 0) {
    const n = (store.db.prepare('SELECT COUNT(*) AS c FROM modules').get() as { c: number }).c;
    return `No Spring services found (${n} modules). Use module_overview.`;
  }
  const db = store.db;
  const epCount = db.prepare('SELECT COUNT(*) AS c FROM endpoints WHERE module_id = ?');
  const incomingHttp = db.prepare(`SELECT COALESCE(cm.service_name, cm.path) AS svc, COUNT(*) AS c FROM remote_calls rc
    JOIN endpoints e ON e.id = rc.endpoint_id JOIN modules cm ON cm.id = rc.module_id WHERE e.module_id = ? GROUP BY svc ORDER BY svc`);
  const produced = db.prepare("SELECT DISTINCT broker, name FROM channels WHERE module_id = ? AND direction = 'produce' ORDER BY broker, name");
  const consumed = db.prepare("SELECT DISTINCT broker, name FROM channels WHERE module_id = ? AND direction = 'consume' ORDER BY broker, name");
  const peers = db.prepare(`SELECT DISTINCT COALESCE(m.service_name, m.path) AS svc FROM channels c JOIN modules m ON m.id = c.module_id
    WHERE c.broker = ? AND c.name = ? AND c.direction = ? AND c.name != '{*}' ORDER BY svc`);
  const routes = db.prepare(`SELECT t.value FROM tags t JOIN symbols s ON s.id = t.symbol_id JOIN files f ON f.id = s.file_id
    WHERE f.module_id = ? AND t.key = 'gateway_route' ORDER BY t.value`);

  const out: string[] = [];
  for (const s of services) {
    out.push(`${s.service}  :${s.port ?? '?'}  ${dir(s.path)}  ${plural((epCount.get(s.id) as { c: number }).c, 'endpoint')}`);
    const r = (routes.all(s.id) as { value: string }[]).map((x) => x.value);
    if (r.length) out.push(`  routes ${r.join('; ')}`);
    const http = httpTargets(store, s.id);
    if (http.length) out.push(`  → HTTP ${http.join(', ')}`);
    const inc = incomingHttp.all(s.id) as { svc: string; c: number }[];
    if (inc.length) out.push(`  ← HTTP from ${inc.map((x) => `${x.svc} (${x.c})`).join(', ')}`);
    const groupBy = (rows: { broker: string; name: string }[], dirWord: string, peerDir: string, none: string, arrow: string) => {
      const byBroker = new Map<string, string[]>();
      for (const c of rows) {
        // a name with an unknown part ({*}) can only be matched uncertainly (A1)
        const mark = c.name.includes('{*}') ? '~' : '';
        const ps = (peers.all(c.broker, c.name, peerDir) as { svc: string }[]).map((x) => mark + x.svc);
        const l = byBroker.get(c.broker) ?? [];
        l.push(ps.length ? `${c.name} ${arrow} ${ps.join(', ')}` : `${c.name} (${none})`);
        byBroker.set(c.broker, l);
      }
      for (const [b, items] of byBroker) out.push(`  ${arrow} ${b} ${dirWord} ${items.join('; ')}`);
    };
    groupBy(produced.all(s.id) as { broker: string; name: string }[], 'produce', 'consume', 'no consumer', '→');
    groupBy(consumed.all(s.id) as { broker: string; name: string }[], 'consume', 'produce', 'no producer', '←');
  }
  return out.join('\n');
}
