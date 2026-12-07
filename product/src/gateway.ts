import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import type { SwitchboardEngine } from './engine.js';
import type { Catalog, PlanStep, ToolNode } from './types.js';
import { parseMcpConfig, toolsFromListing, type ServerSpec } from './importer.js';
import { deniedTools } from './policy.js';
import { fingerprint } from './integrity.js';
import { checkGuard } from './guard.js';
import { dotted, slashed } from './catalog.js';

type Conn = { client: import('@modelcontextprotocol/sdk/client/index.js').Client; spec: ServerSpec };

export interface CallResult {
  ok: boolean;
  tool_id: string;
  refused?: { by: 'unknown' | 'policy' | 'pin' | 'guard' | 'destructive'; reason: string };
  result?: unknown;
}

const MAX_SCRIPT_CALLS = 25;
const SCRIPT_TIMEOUT_MS = 30_000;

/**
 * Gateway mode: Switchboard connects to the user's downstream stdio MCP servers,
 * serves one catalog, and runs calls itself. Every call is checked against policy,
 * pinned definitions and the lethal-trifecta guard (across the whole session, so
 * "read private" then "fetch untrusted" then "send" is stopped at the send).
 */
export class Gateway {
  private conns = new Map<string, Conn>();
  private session: ToolNode[] = [];
  readonly skipped: { name: string; reason: string }[] = [];
  readonly failed: { name: string; error: string }[] = [];

  constructor(private engine: SwitchboardEngine) {}

  static specsFromConfig(path: string, only?: string[]) {
    const { servers, skipped } = parseMcpConfig(readFileSync(path, 'utf8'));
    return { servers: servers.filter((s) => !only || only.includes(s.name)), skipped };
  }

  async start(specs: ServerSpec[]): Promise<Catalog> {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const tools: ToolNode[] = [];
    const servers: Catalog['servers'] = [];
    for (const spec of specs) {
      // never proxy ourselves: that would recurse
      if ([spec.command, ...spec.args].some((a) => /switchhboard-mcp|switchboardx/.test(a))) {
        this.skipped.push({ name: spec.name, reason: 'is switchboard itself' });
        continue;
      }
      try {
        const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: { ...getDefaultEnvironment(), ...spec.env }, stderr: 'pipe' });
        const client = new Client({ name: 'switchboardx-gateway', version: '0.1.0' });
        await client.connect(transport);
        const t = toolsFromListing(spec.name, (await client.listTools()).tools);
        this.conns.set(spec.name, { client, spec });
        tools.push(...t);
        servers.push({ id: spec.name, tools: t.length });
      } catch (e) {
        this.failed.push({ name: spec.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const types = [...new Set(tools.flatMap((t) => [...t.consumes.map((c) => c.type), ...t.yields.map((y) => y.type)]))].sort();
    const cat: Catalog = { generated_at: new Date().toISOString(), provenance: 'gateway: live tools/list of downstream servers', servers, types, tools };
    if (this.engine.hydra) await this.engine.ingest(cat);
    else this.engine.catalog = cat;
    return cat;
  }

  /** Refuse before forwarding when policy, pins, the session guard or the destructive flag say no. */
  async callTool(rawId: string, args: Record<string, unknown> = {}, opts: { allow_destructive?: boolean } = {}): Promise<CallResult> {
    const id = slashed(rawId);
    const tool = this.engine.catalog.tools.find((t) => t.id === id);
    const out = dotted(id);
    if (!tool) return { ok: false, tool_id: out, refused: { by: 'unknown', reason: 'no such tool; use search_tools' } };

    if (deniedTools(this.engine.catalog, this.engine.policy).includes(id))
      return { ok: false, tool_id: out, refused: { by: 'policy', reason: 'denied by policy' } };

    const pinned = this.engine.pinned?.[id];
    if (this.engine.pinned && (!pinned || pinned !== fingerprint(tool)))
      return { ok: false, tool_id: out, refused: { by: 'pin', reason: pinned ? 'definition changed since it was pinned' : 'tool is not in the pinned snapshot' } };

    const steps = [...this.session, tool].map((t, i) => ({ order: i + 1, tool_id: dotted(t.id), server_id: t.server } as PlanStep));
    const verdict = checkGuard(steps, [...this.session, tool], !!opts.allow_destructive);
    if (verdict.status === 'blocked') return { ok: false, tool_id: out, refused: { by: 'guard', reason: verdict.reason ?? 'blocked by guard' } };
    if (verdict.status === 'review') return { ok: false, tool_id: out, refused: { by: 'destructive', reason: verdict.reason ?? 'destructive tool; pass allow_destructive' } };

    const conn = this.conns.get(tool.server);
    if (!conn) return { ok: false, tool_id: out, refused: { by: 'unknown', reason: `server ${tool.server} is not connected` } };
    let ok = true;
    let result: unknown;
    try {
      const r = await conn.client.callTool({ name: tool.name, arguments: args });
      ok = !r.isError;
      result = r.structuredContent ?? r.content;
    } catch (e) {
      ok = false;
      result = e instanceof Error ? e.message : String(e);
    }
    this.session.push(tool);
    this.engine.metrics.recordRun([{ worked: ok }]);
    if (this.session.length >= 2) {
      const [a, b] = this.session.slice(-2);
      await this.engine.reportRun({ steps: [{ tool_id: dotted(a.id), worked: true }, { tool_id: dotted(b.id), worked: ok }] }).catch(() => {});
    }
    return { ok, tool_id: out, result };
  }

  /**
   * Run a plan_script-style script. `call` goes through callTool, so every check applies.
   * node:vm limits what the script can reach (no require, fs, process, network) but is not a
   * hard security boundary: only run scripts that came from your own planner/agent.
   */
  async runScript(script: string, inputs: Record<string, unknown> = {}, opts: { allow_destructive?: boolean } = {}) {
    let calls = 0;
    const log: CallResult[] = [];
    const call = async (id: string, args: Record<string, unknown>) => {
      if (++calls > MAX_SCRIPT_CALLS) throw new Error(`script exceeded ${MAX_SCRIPT_CALLS} calls`);
      const r = await this.callTool(id, args, opts);
      log.push({ ...r, result: undefined });
      if (!r.ok) throw new Error(r.refused ? `refused (${r.refused.by}): ${r.refused.reason}` : `call failed: ${id}`);
      return unwrap(r.result);
    };
    const body = script.replace(/export default\s+async function run/, 'async function run');
    const ctx = vm.createContext({ call, inputs, JSON, Math, Date, Object, Array, String, Number, Promise });
    let timer: NodeJS.Timeout | undefined;
    try {
      const fn = vm.runInContext(`(${body.trim().replace(/;$/, '')}\n)`, ctx, { timeout: 1000 }) as (a: unknown) => Promise<unknown>;
      const value = await Promise.race([
        fn({ call, inputs }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`script timed out after ${SCRIPT_TIMEOUT_MS}ms`)), SCRIPT_TIMEOUT_MS); }),
      ]);
      return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)), calls: log };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), calls: log };
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    await Promise.all([...this.conns.values()].map((c) => c.client.close().catch(() => {})));
    this.conns.clear();
  }
}

/** MCP content arrays of one text block become the text (JSON-parsed when possible). */
function unwrap(result: unknown): unknown {
  if (Array.isArray(result) && result.length === 1 && (result[0] as { type?: string }).type === 'text') {
    const text = (result[0] as { text: string }).text;
    try { return JSON.parse(text); } catch { return text; }
  }
  return result;
}
