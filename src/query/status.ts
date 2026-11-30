import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../core/store/store.js';
import { codemapFingerprint, fingerprint } from '../core/codemap.js';
import { refStats } from '../core/indexer.js';

const count = (store: Store, sql: string): number => (store.db.prepare(sql).get() as { c: number }).c;

export function codemapState(root: string, store: Store): 'fresh' | 'stale' | 'missing' {
  const p = path.join(root, 'CODEMAP.md');
  if (!fs.existsSync(p)) return 'missing';
  const fp = codemapFingerprint(fs.readFileSync(p, 'utf8'));
  return fp === fingerprint(store) ? 'fresh' : 'stale';
}

export function status(root: string, store: Store): string {
  const r = refStats(store);
  const pct = r.total === 0 ? 100 : Math.round((r.resolved / r.total) * 1000) / 10;
  return [
    `root: ${root}`,
    `files: ${count(store, 'SELECT COUNT(*) AS c FROM files')}`,
    `modules: ${count(store, 'SELECT COUNT(*) AS c FROM modules')}`,
    `symbols: ${count(store, 'SELECT COUNT(*) AS c FROM symbols')}`,
    `refs resolved: ${r.resolved}/${r.total} (${pct}%)`,
    `parse errors: ${count(store, 'SELECT COUNT(*) AS c FROM files WHERE parse_ok = 0')}`,
    `skipped large: ${store.getMeta('skipped_large') ?? '0'}`,
    `indexed at: ${store.getMeta('indexed_at') ?? 'never'}`,
    `codemap: ${codemapState(root, store)}`,
    `plugins: ${store.getMeta('plugins_enabled') || 'none'}`,
    `services: ${count(store, 'SELECT COUNT(*) AS c FROM modules WHERE service_name IS NOT NULL')}`,
    `endpoints: ${count(store, 'SELECT COUNT(*) AS c FROM endpoints')}`,
    `remote calls linked: ${count(store, 'SELECT COUNT(*) AS c FROM remote_calls WHERE endpoint_id IS NOT NULL')}/${count(store, 'SELECT COUNT(*) AS c FROM remote_calls')}`,
    `channels: ${count(store, 'SELECT COUNT(*) AS c FROM channels')}`,
    ...(JSON.parse(store.getMeta('openapi_missing') ?? '[]') as string[]).map(
      (m) => `warning: ${m} uses openapi-generator but no generated sources are indexed — build the project to index them`),
  ].join('\n');
}
