import type { Catalog } from './types.js';
import { dotted } from './catalog.js';

const tok = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter(Boolean);

interface Index { n: number; avgdl: number; df: Map<string, number>; docs: { tool_id: string; server_id: string; len: number; tf: Map<string, number> }[] }
const indexes = new WeakMap<Catalog, Index>();

/** Built once per catalog (rebuilt if the tool count changes), not per query. */
function indexOf(catalog: Catalog): Index {
  const hit = indexes.get(catalog);
  if (hit && hit.n === catalog.tools.length) return hit;
  const df = new Map<string, number>();
  const docs = catalog.tools.map((t) => {
    const terms = tok(`${t.name} ${t.description}`);
    const tf = new Map<string, number>();
    for (const term of terms) tf.set(term, (tf.get(term) ?? 0) + 1);
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    return { tool_id: dotted(t.id), server_id: t.server, len: terms.length, tf };
  });
  const idx = { n: docs.length, avgdl: docs.reduce((a, d) => a + d.len, 0) / Math.max(1, docs.length), df, docs };
  indexes.set(catalog, idx);
  return idx;
}

/** BM25 top-k over name+description. No graph, no order: the comparison the bench table uses. */
export function bm25TopK(catalog: Catalog, task: string, k = 5): { tool_id: string; server_id: string; score: number }[] {
  const { n: N, avgdl, df, docs } = indexOf(catalog);
  const q = new Set(tok(task));
  const k1 = 1.2, b = 0.75;
  const scored = docs.map((d) => {
    let score = 0;
    for (const term of q) {
      const n = df.get(term) ?? 0;
      if (!n) continue;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const f = d.tf.get(term) ?? 0;
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgdl));
    }
    return { tool_id: d.tool_id, server_id: d.server_id, score: Math.round(score * 10000) / 10000 };
  });
  return scored.filter((s) => s.score > 0).sort((a, b2) => b2.score - a.score).slice(0, k);
}
