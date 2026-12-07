import { readFileSync } from 'node:fs';
import type { Catalog, ToolNode } from './types.js';
import { inferConsumes, inferYields, inferRisk } from './typing.js';
import { schemaTokens } from './catalog.js';

export interface ServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ParsedConfig {
  servers: ServerSpec[];
  skipped: { name: string; reason: string }[];
}

/** Read an mcp.json / claude_desktop_config.json style file: { mcpServers: { name: { command, args, env } } }. */
export function parseMcpConfig(text: string): ParsedConfig {
  const raw = JSON.parse(text) as { mcpServers?: Record<string, Record<string, unknown>>; servers?: Record<string, Record<string, unknown>> };
  const entries = raw.mcpServers ?? raw.servers ?? {};
  const servers: ServerSpec[] = [];
  const skipped: ParsedConfig['skipped'] = [];
  for (const [name, e] of Object.entries(entries)) {
    if (typeof e.command === 'string' && e.command) {
      servers.push({
        name,
        command: e.command,
        args: Array.isArray(e.args) ? e.args.map(String) : [],
        env: e.env && typeof e.env === 'object' ? Object.fromEntries(Object.entries(e.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {},
      });
    } else skipped.push({ name, reason: typeof e.url === 'string' ? 'remote (url) servers are not imported yet; ingest needs a stdio command' : 'no command' });
  }
  return { servers, skipped };
}

export function toolsFromListing(name: string, listed: { name: string; description?: string; inputSchema?: unknown }[]): ToolNode[] {
  return listed.map((t) => {
    const schema = { name: t.name, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown> };
    return {
      id: `${name}/${t.name}`,
      server: name,
      name: t.name,
      description: t.description ?? '',
      consumes: inferConsumes(name, schema),
      yields: inferYields(name, schema),
      risk: inferRisk(schema),
      schemaTokens: schemaTokens(schema),
      schema,
    };
  });
}

/** Connect an MCP client to one stdio server. Caller closes it. */
export async function connectStdio(spec: ServerSpec, clientName = 'switchboardx-ingest') {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: { ...getDefaultEnvironment(), ...spec.env }, stderr: 'pipe' });
  const client = new Client({ name: clientName, version: '0.1.0' });
  await client.connect(transport);
  return client;
}

/** Start one stdio server, read its tools/list, shut it down. */
export async function ingestStdio(spec: ServerSpec): Promise<ToolNode[]> {
  const client = await connectStdio(spec);
  try {
    return toolsFromListing(spec.name, (await client.listTools()).tools);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function importConfig(path: string, only?: string[]): Promise<{ catalog: Catalog; failed: { name: string; error: string }[]; skipped: ParsedConfig['skipped'] }> {
  const { servers, skipped } = parseMcpConfig(readFileSync(path, 'utf8'));
  const tools: ToolNode[] = [];
  const failed: { name: string; error: string }[] = [];
  const done: Catalog['servers'] = [];
  for (const s of servers.filter((x) => !only || only.includes(x.name))) {
    try {
      const t = await ingestStdio(s);
      tools.push(...t);
      done.push({ id: s.name, tools: t.length });
    } catch (e) {
      failed.push({ name: s.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const types = [...new Set(tools.flatMap((t) => [...t.consumes.map((c) => c.type), ...t.yields.map((y) => y.type)]))].sort();
  return { catalog: { generated_at: new Date().toISOString(), provenance: `imported from ${path}`, servers: done, types, tools }, failed, skipped };
}
