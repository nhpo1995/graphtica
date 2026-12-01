import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store/store.js';
import { computeRanks } from './rank.js';
import { writeCodemap } from './codemap.js';

/**
 * PageRank + CODEMAP, deferred by lazy index runs (P3 spec §5.2): run them when meta `derived_dirty` is set
 * or CODEMAP.md is missing. Returns whether anything ran.
 */
export function refreshDerived(root: string, store: Store): boolean {
  const dirty = store.getMeta('derived_dirty') === '1';
  const missing = !fs.existsSync(path.join(root, 'CODEMAP.md'));
  if (!dirty && !missing) return false;
  if (dirty) computeRanks(store);
  writeCodemap(root, store);
  store.setMeta('derived_dirty', '0');
  return true;
}
