import type { Catalog, ToolSchema } from './types.js';
import { bm25TopK } from './baseline.js';
import { dotted, slashed } from './catalog.js';

export interface ToolHit {
  tool_id: string;
  server_id: string;
  description: string;
  score: number;
  schema_tokens: number;
}

/** Step 1 of progressive discovery: names and one-line descriptions only, no schemas. */
export function searchTools(catalog: Catalog, query: string, k = 5, server?: string) {
  const byId = new Map(catalog.tools.map((t) => [dotted(t.id), t]));
  const ranked = bm25TopK(catalog, query, server ? catalog.tools.length : k);
  const hits: ToolHit[] = (server ? ranked.filter((h) => h.server_id === server).slice(0, k) : ranked).map((h) => {
    const t = byId.get(h.tool_id)!;
    return { tool_id: h.tool_id, server_id: h.server_id, description: t.description.split('\n')[0].slice(0, 160), score: h.score, schema_tokens: t.schemaTokens };
  });
  const preload = catalog.tools.reduce((a, t) => a + t.schemaTokens, 0);
  return { query, hits, tokens: { preload_all: preload, search_result_schemas: hits.reduce((a, h) => a + h.schema_tokens, 0) } };
}

/** Step 2: load full schemas only for the tools the agent picked. */
export function getSchemas(catalog: Catalog, ids: string[]) {
  const byId = new Map(catalog.tools.map((t) => [t.id, t]));
  const schemas: { tool_id: string; schema: ToolSchema | null; consumes: unknown; yields: unknown }[] = [];
  const unknown: string[] = [];
  for (const raw of ids) {
    const t = byId.get(slashed(raw));
    if (!t) { unknown.push(raw); continue; }
    schemas.push({ tool_id: dotted(t.id), schema: t.schema ?? null, consumes: t.consumes, yields: t.yields });
  }
  const loaded = ids.length - unknown.length;
  const tokens = [...byId.values()].filter((t) => ids.map(slashed).includes(t.id)).reduce((a, t) => a + t.schemaTokens, 0);
  const preload = catalog.tools.reduce((a, t) => a + t.schemaTokens, 0);
  return { schemas, unknown, loaded, tokens: { loaded: tokens, preload_all: preload, saved: Math.max(0, preload - tokens) } };
}
