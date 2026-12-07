import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import type { Catalog } from './types.js';
import { dotted, slashed } from './catalog.js';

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
export function deniedTools(cat: Catalog, policy: Policy | undefined, account?: string): string[] {
  if (!policy) return [];
  const extra = (account && policy.accounts?.[account]) || {};
  const allow = extra.allow_servers ?? policy.allow_servers;
  const denyServers = new Set([...(policy.deny_servers ?? []), ...(extra.deny_servers ?? [])]);
  const denyTools = new Set([...(policy.deny_tools ?? []), ...(extra.deny_tools ?? [])].map(slashed));
  return cat.tools
    .filter((t) => (allow && !allow.includes(t.server)) || denyServers.has(t.server) || denyTools.has(t.id))
    .map((t) => t.id);
}

export const explainDenied = (ids: string[]) => ids.map(dotted);

/** Constant-time bearer check. No token configured means open (local dev). */
export function authorized(header: string | undefined, token: string | undefined): boolean {
  if (!token) return true;
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}
