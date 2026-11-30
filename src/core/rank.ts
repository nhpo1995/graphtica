import type { Store } from './store/store.js';

const DAMPING = 0.85;
const ITERATIONS = 30;

/** PageRank over resolved refs (except imports); sets symbols.rank and files.rank (= sum of its symbols). */
export function computeRanks(store: Store): void {
  const ids = (store.db.prepare('SELECT id FROM symbols ORDER BY id').all() as { id: number }[]).map((r) => r.id);
  const n = ids.length;
  if (n === 0) return;
  const pos = new Map(ids.map((id, i) => [id, i]));
  const edges = store.db.prepare("SELECT src_id, target_id, confidence FROM refs WHERE target_id IS NOT NULL AND kind != 'import' AND src_id != target_id")
    .all() as { src_id: number; target_id: number; confidence: number }[];
  const out = new Float64Array(n);
  const adj: { from: number; to: number; w: number }[] = [];
  for (const e of edges) {
    const from = pos.get(e.src_id);
    const to = pos.get(e.target_id);
    if (from === undefined || to === undefined) continue;
    adj.push({ from, to, w: e.confidence });
    out[from] += e.confidence;
  }
  let rank = new Float64Array(n).fill(1 / n);
  for (let it = 0; it < ITERATIONS; it++) {
    const next = new Float64Array(n);
    let dangling = 0;
    for (let i = 0; i < n; i++) if (out[i] === 0) dangling += rank[i];
    const base = (1 - DAMPING) / n + (DAMPING * dangling) / n;
    next.fill(base);
    for (const e of adj) next[e.to] += (DAMPING * rank[e.from] * e.w) / out[e.from];
    rank = next;
  }
  store.tx(() => {
    const upd = store.db.prepare('UPDATE symbols SET rank = ? WHERE id = ?');
    for (let i = 0; i < n; i++) upd.run(rank[i], ids[i]);
    store.db.exec('UPDATE files SET rank = COALESCE((SELECT SUM(rank) FROM symbols WHERE symbols.file_id = files.id), 0)');
  });
}
