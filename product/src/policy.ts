import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import type { Catalog } from './types.js';
import { slashed } from './catalog.js';

export interface Policy {
  /** if set, only these servers may appear in plans */
  allow_servers?: string[];
  deny_servers?: string[];
  deny_tools?: string[];
  /** extra rules for named accounts, merged over the base policy */
  accounts?: Record<string, Omit<Policy, 'accounts'>>;
}

export function loadPolicy(path?: string): Policy | undefined {
  return path ? (JSON.parse(readFileSync(path, 'utf8')) as Policy) : undefined;
}

/** Tool ids (server/tool) the policy forbids for this account. */
const denyCache = new WeakMap<Policy, WeakMap<Catalog, { n: number; byAccount: Map<string, string[]> }>>();

export function deniedTools(cat: Catalog, policy: Policy | undefined, account?: string): string[] {
  if (!policy) return [];
  let perCat = denyCache.get(policy);
  if (!perCat) denyCache.set(policy, (perCat = new WeakMap()));
  let hit = perCat.get(cat);
  if (!hit || hit.n !== cat.tools.length) perCat.set(cat, (hit = { n: cat.tools.length, byAccount: new Map() }));
  const key = account ?? '';
  let out = hit.byAccount.get(key);
  if (!out) hit.byAccount.set(key, (out = computeDenied(cat, policy, account)));
  return out;
}

function computeDenied(cat: Catalog, policy: Policy, account?: string): string[] {
  const extra = (account && policy.accounts?.[account]) || {};
  const allow = extra.allow_servers ?? policy.allow_servers;
  const denyServers = new Set([...(policy.deny_servers ?? []), ...(extra.deny_servers ?? [])]);
  const denyTools = new Set([...(policy.deny_tools ?? []), ...(extra.deny_tools ?? [])].map(slashed));
  return cat.tools
    .filter((t) => (allow && !allow.includes(t.server)) || denyServers.has(t.server) || denyTools.has(t.id))
    .map((t) => t.id);
}

/** Constant-time bearer check. No token configured means open (local dev). */
export function authorized(header: string | undefined, token: string | undefined): boolean {
  if (!token) return true;
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}
