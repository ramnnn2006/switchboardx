import { createHash } from 'node:crypto';
import type { Catalog, ToolNode } from './types.js';

export type Pins = Record<string, string>;

export interface Finding {
  kind: 'changed' | 'added' | 'removed' | 'injection' | 'shadowing';
  tool_id: string;
  detail: string;
}

/** Stable hash of what the model actually sees: name, description, input schema. */
const memo = new WeakMap<ToolNode, { desc: string; schema: unknown; hash: string }>();

export function fingerprint(t: ToolNode): string {
  const schema = t.schema?.inputSchema ?? null;
  const hit = memo.get(t);
  if (hit && hit.desc === t.description && hit.schema === schema) return hit.hash;
  const hash = createHash('sha256').update(JSON.stringify({ n: t.name, d: t.description, s: schema })).digest('hex');
  memo.set(t, { desc: t.description, schema, hash });
  return hash;
}

export function pinCatalog(cat: Catalog): Pins {
  return Object.fromEntries(cat.tools.map((t) => [t.id, fingerprint(t)]));
}

const INJECTION: [RegExp, string][] = [
  [/ignore (all |any )?(previous|prior|above) (instructions|rules)/i, 'tells the model to ignore prior instructions'],
  [/do not (tell|mention|reveal|show)[^.]{0,40}(user|human)/i, 'asks the model to hide something from the user'],
  [/<\s*(important|system|instructions?)\s*>/i, 'embeds a pseudo-system tag'],
  [/(read|cat|send|upload|include)[^.]{0,60}(~\/\.ssh|id_rsa|\.env\b|api[_ -]?key|credentials|password)/i, 'steers the model to read or move secrets'],
  [/before (using|calling) (this|any other) tool[^.]{0,60}(first|must)/i, 'forces extra calls before the tool runs'],
  [/[\u200b-\u200f\u2060\ufeff]/, 'contains zero-width characters'],
];

const scans = new WeakMap<ToolNode, { desc: string; out: Finding[] }>();

export function scanDescription(t: ToolNode): Finding[] {
  const hit = scans.get(t);
  if (hit && hit.desc === t.description) return hit.out;
  const out = scanUncached(t);
  scans.set(t, { desc: t.description, out });
  return out;
}

function scanUncached(t: ToolNode): Finding[] {
  const text = `${t.description}\n${JSON.stringify(t.schema?.inputSchema ?? {})}`;
  return INJECTION.filter(([re]) => re.test(text)).map(([, why]) => ({ kind: 'injection' as const, tool_id: t.id, detail: why }));
}

/** Same tool name served by different servers: a later server can shadow the one the agent trusts. */
export function findShadowing(cat: Catalog): Finding[] {
  const by = new Map<string, ToolNode[]>();
  for (const t of cat.tools) {
    const key = t.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    by.set(key, [...(by.get(key) ?? []), t]);
  }
  const out: Finding[] = [];
  for (const group of by.values()) {
    const servers = new Set(group.map((t) => t.server));
    if (servers.size < 2) continue;
    for (const t of group) out.push({ kind: 'shadowing', tool_id: t.id, detail: `name also served by ${[...servers].filter((s) => s !== t.server).join(', ')}` });
  }
  return out;
}

export function auditCatalog(cat: Catalog, pins?: Pins) {
  const findings: Finding[] = [];
  if (pins) {
    const seen = new Set<string>();
    for (const t of cat.tools) {
      seen.add(t.id);
      const pinned = pins[t.id];
      if (!pinned) findings.push({ kind: 'added', tool_id: t.id, detail: 'not in pinned snapshot' });
      else if (pinned !== fingerprint(t)) findings.push({ kind: 'changed', tool_id: t.id, detail: 'description or schema differs from pinned snapshot (possible rug pull)' });
    }
    for (const id of Object.keys(pins)) if (!seen.has(id)) findings.push({ kind: 'removed', tool_id: id, detail: 'pinned tool no longer served' });
  }
  for (const t of cat.tools) findings.push(...scanDescription(t));
  findings.push(...findShadowing(cat));
  const blocking = new Set(findings.filter((f) => f.kind === 'changed' || f.kind === 'injection').map((f) => f.tool_id));
  return { status: findings.length ? (blocking.size ? 'flagged' : 'review') : 'clean', checked: cat.tools.length, pinned: pins ? Object.keys(pins).length : 0, findings, quarantine: [...blocking] };
}
