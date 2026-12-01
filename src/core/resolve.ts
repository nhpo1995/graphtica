import type { CallSite, RefKind, Resolver } from './types.js';
import type { Store } from './store/store.js';
import { createSymbolIndex, type StoreSymbolIndex } from './symbol-index.js';
import { languageFor } from '../lang/registry.js';

const TYPE_REF_KINDS: RefKind[] = ['import', 'extends', 'implements', 'uses_type', 'injects'];

interface SiteRow { id: number; src_id: number; kind: RefKind; target_name: string; call_json: string | null; path: string }

/**
 * Resolve the given call/type-ref sites (ids of the first row of each site) and write targets back.
 * Type refs are resolved first so supertypes are known when calls are resolved.
 */
/** Returns the symbol index it used (supertypes reloaded), so the caller can reuse it in the same transaction. */
export function resolveSites(store: Store, siteIds: number[] | 'all', index: StoreSymbolIndex = createSymbolIndex(store)): StoreSymbolIndex {
  const rows: SiteRow[] = (siteIds === 'all'
    ? store.db.prepare(`SELECT r.id, r.src_id, r.kind, r.target_name, r.call_json, f.path FROM refs r
        JOIN symbols s ON s.id = r.src_id JOIN files f ON f.id = s.file_id WHERE r.id = r.site_id AND r.kind != 'overrides'`).all()
    : siteIds.length === 0 ? [] : (() => {
      const out: unknown[] = [];
      const stmt = store.db.prepare(`SELECT r.id, r.src_id, r.kind, r.target_name, r.call_json, f.path FROM refs r
        JOIN symbols s ON s.id = r.src_id JOIN files f ON f.id = s.file_id WHERE r.id = ? AND r.kind != 'overrides'`);
      for (const id of new Set(siteIds)) {
        const row = stmt.get(id);
        if (row) out.push(row);
      }
      return out;
    })()) as SiteRow[];

  const resolvers = new Map<string, Resolver>();
  const resolverFor = (path: string): Resolver | null => {
    const lang = languageFor(path);
    if (!lang) return null;
    let r = resolvers.get(lang.id);
    if (!r) resolvers.set(lang.id, (r = lang.createResolver(index)));
    return r;
  };

  const delExtra = store.db.prepare('DELETE FROM refs WHERE site_id = ? AND id != ?');
  const update = store.db.prepare('UPDATE refs SET target_id = ?, confidence = ?, receiver_type = ?, resolved = 1 WHERE id = ?');
  const insertExtra = store.db.prepare(`INSERT INTO refs(src_id, kind, target_name, target_id, line, confidence, site_id, receiver_type, args_json, call_json, resolved)
    SELECT src_id, kind, target_name, ?, line, ?, site_id, receiver_type, args_json, call_json, 1 FROM refs WHERE id = ?`);

  const typeRows = rows.filter((r) => TYPE_REF_KINDS.includes(r.kind));
  const callRows = rows.filter((r) => !TYPE_REF_KINDS.includes(r.kind));

  const run = (batch: SiteRow[]) => {
    for (const row of batch) {
      const src = index.byId(row.src_id);
      const resolver = resolverFor(row.path);
      delExtra.run(row.id, row.id);
      if (!src || !resolver) {
        update.run(null, 1, null, row.id);
        continue;
      }
      const call = row.call_json ? (JSON.parse(row.call_json) as CallSite) : null;
      const out = resolver.resolve({ refId: row.id, kind: row.kind, targetName: row.target_name, call, src, context: index.contextOf(src.fileId) });
      const [first, ...rest] = out.targets;
      update.run(first?.symbolId ?? null, first?.confidence ?? 1, out.receiverType, row.id);
      for (const t of rest) insertExtra.run(t.symbolId, t.confidence, row.id);
    }
  };

  store.tx(() => {
    run(typeRows);
    index.reloadSupertypes();
    run(callRows);
  });
  return index;
}
