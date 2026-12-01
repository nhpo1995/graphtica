import type { Store } from './store/store.js';
import type { RemoteCallVariant } from './types.js';
import { normalizePath } from './paths.js';

interface EpRow { id: number; http_method: string; path_norm: string; module_id: number | null; service_name: string | null }
interface RcRow { id: number; http_method: string; module_id: number | null; variants_json: string | null; target_service: string | null; path: string | null }

const methodOk = (a: string, b: string): boolean => a === 'ANY' || b === 'ANY' || a === b;

/** Prefer endpoints whose method equals the call's exactly; several left → ambiguous (caller refuses to pick, A1). */
function narrow(cands: EpRow[], method: string): EpRow[] {
  const exact = cands.filter((e) => e.http_method === method);
  return exact.length ? exact : cands;
}

/**
 * spec §7.5: link each remote call to an endpoint. Variants are tried in order, the first match wins.
 * - named service: endpoints of that service, same method (ANY matches all, exact method preferred), equal normalized path; exactly one → confidence 1, several → no link (A1)
 * - no service: same match across other modules' services; exactly one → confidence 0.5; several → no link (A1)
 * Linking is recomputed from scratch (callers wipe remote_calls before re-emitting).
 */
export function linkRemoteCalls(store: Store): void {
  const db = store.db;
  const eps = db.prepare(`SELECT e.id, e.http_method, e.path_norm, e.module_id, m.service_name FROM endpoints e
    LEFT JOIN modules m ON m.id = e.module_id ORDER BY e.id`).all() as unknown as EpRow[];
  const byPath = new Map<string, EpRow[]>();
  for (const e of eps) {
    const l = byPath.get(e.path_norm) ?? [];
    l.push(e);
    byPath.set(e.path_norm, l);
  }
  // service ids are case-insensitive (Eureka, Spring Cloud LoadBalancer): compare lower-cased
  const knownServices = new Set((db.prepare('SELECT service_name FROM modules WHERE service_name IS NOT NULL').all() as { service_name: string }[]).map((r) => r.service_name.toLowerCase()));

  const update = db.prepare('UPDATE remote_calls SET endpoint_id = ?, confidence = ?, target_service = ?, path = ?, path_norm = ? WHERE id = ?');
  const rcs = db.prepare('SELECT id, http_method, module_id, variants_json, target_service, path FROM remote_calls').all() as unknown as RcRow[];
  for (const rc of rcs) {
    const variants: RemoteCallVariant[] = rc.variants_json ? JSON.parse(rc.variants_json) : [{ targetService: rc.target_service, path: rc.path }];
    let linked = false;
    for (const v of variants) {
      if (v.path === null) continue;
      const norm = normalizePath(v.path);
      const cands = (byPath.get(norm) ?? []).filter((e) => methodOk(e.http_method, rc.http_method));
      let ep: EpRow | null = null;
      let conf = 1;
      if (v.targetService !== null) {
        const target = v.targetService.toLowerCase();
        if (!knownServices.has(target)) continue;
        const m = narrow(cands.filter((e) => e.service_name?.toLowerCase() === target), rc.http_method);
        if (m.length !== 1) continue;
        ep = m[0];
      } else {
        const m = narrow(cands.filter((e) => e.service_name !== null && e.module_id !== rc.module_id), rc.http_method);
        if (m.length !== 1) continue;
        ep = m[0];
        conf = 0.5;
      }
      update.run(ep.id, conf, v.targetService, v.path, norm, rc.id);
      linked = true;
      break;
    }
    if (!linked) {
      const p = variants[0];
      update.run(null, 1, p?.targetService ?? null, p?.path ?? null, p?.path ? normalizePath(p.path) : null, rc.id);
    }
  }
}
