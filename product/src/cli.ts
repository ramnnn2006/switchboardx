#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { SwitchboardEngine } from './engine.js';
import { startServer } from './server.js';
import { startMcp } from './mcp.js';
import { Gateway } from './gateway.js';
import { importConfig, ingestStdio } from './importer.js';
import { loadPolicy } from './policy.js';
import type { Catalog } from './types.js';

const args = process.argv.slice(2);
const cmd = args[0];

const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);

async function ingest() {
  // switchboardx ingest --server "npx -y @modelcontextprotocol/server-filesystem /tmp" --name filesystem [--catalog out.json]
  const serverCmd = flag('server');
  const name = flag('name');
  if (!serverCmd || !name) {
    console.error('usage: switchhboard-mcp ingest --server "<command...>" --name <server-id> [--catalog out.json]');
    process.exit(1);
  }
  const [command, ...rest] = serverCmd.split(/\s+/);
  const tools = await ingestStdio({ name, command, args: rest, env: {} });
  const out = flag('catalog') ?? `${name}.catalog.json`;
  let cat: Catalog = { generated_at: new Date().toISOString(), provenance: `ingested from live tools/list of ${serverCmd}`, servers: [{ id: name, tools: tools.length }], types: [], tools };
  if (existsSync(out)) {
    const prev = JSON.parse(readFileSync(out, 'utf8')) as Catalog;
    const map = new Map(prev.tools.map((t) => [t.id, t]));
    for (const t of tools) map.set(t.id, t);
    const sm = new Map(prev.servers.map((s) => [s.id, s]));
    sm.set(name, { id: name, tools: tools.length });
    cat = { ...prev, servers: [...sm.values()], tools: [...map.values()] };
  }
  cat.types = [...new Set(cat.tools.flatMap((t) => [...t.consumes.map((c) => c.type), ...t.yields.map((y) => y.type)]))].sort();
  writeFileSync(out, JSON.stringify(cat));
  console.log(`ingested ${tools.length} tools from "${serverCmd}" into ${out} (${cat.tools.length} total)`);
}

function loadPins(path?: string) {
  return path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>) : undefined;
}

async function withEngine<T>(opts: { catalogPath?: string; embedded: boolean }, fn: (e: SwitchboardEngine) => Promise<T>): Promise<T> {
  const engine = await SwitchboardEngine.create(opts);
  try { return await fn(engine); } finally { await engine.close(); }
}

async function main() {
  const catalogPath = flag('catalog') ?? process.env.SB_CATALOG;
  const apiUrl = process.env.SB_API_URL;
  const embedded = has('embedded');

  if (cmd === 'ingest') return ingest();

  if (cmd === 'import') {
    // switchhboard-mcp import --config ~/.cursor/mcp.json [--only a,b] [--catalog out.json]
    const cfg = flag('config');
    if (!cfg) { console.error('usage: switchhboard-mcp import --config <mcp.json> [--only name,name] [--catalog out.json]'); process.exit(1); }
    const r = await importConfig(cfg, flag('only')?.split(','));
    const out = flag('catalog') ?? 'imported.catalog.json';
    writeFileSync(out, JSON.stringify(r.catalog));
    console.log(`imported ${r.catalog.tools.length} tools from ${r.catalog.servers.length} servers into ${out}`);
    for (const f of r.failed) console.error(`failed: ${f.name}: ${f.error}`);
    for (const k of r.skipped) console.error(`skipped: ${k.name}: ${k.reason}`);
    return;
  }

  if (cmd === 'gateway') {
    // switchhboard-mcp gateway --config mcp.json [--only a,b] [--pins f] [--policy f]
    const cfg = flag('config');
    if (!cfg) { console.error('usage: switchhboard-mcp gateway --config <mcp.json> [--only name,name] [--pins file] [--policy file]'); process.exit(1); }
    const engine = await SwitchboardEngine.create({ catalogPath, embedded: true });
    engine.setPins(loadPins(flag('pins') ?? process.env.SB_PINS));
    engine.setPolicy(loadPolicy(flag('policy') ?? process.env.SB_POLICY));
    const gw = new Gateway(engine);
    const { servers, skipped } = Gateway.specsFromConfig(cfg, flag('only')?.split(','));
    const cat = await gw.start(servers);
    for (const k of [...skipped, ...gw.skipped]) console.error(`skipped: ${k.name}: ${k.reason}`);
    for (const f of gw.failed) console.error(`failed: ${f.name}: ${f.error}`);
    console.error(`gateway: ${cat.tools.length} tools from ${cat.servers.length} servers`);
    process.on('SIGINT', () => gw.close().finally(() => process.exit(0)));
    await startMcp(engine, undefined, gw);
    return;
  }

  const pinFile = flag('pins') ?? process.env.SB_PINS;
  if (cmd === 'pin' || cmd === 'audit') {
    const engine = await SwitchboardEngine.create({ catalogPath, embedded });
    if (cmd === 'pin') {
      const out = pinFile ?? 'switchboard.pins.json';
      writeFileSync(out, JSON.stringify(engine.pins(), null, 1));
      console.log(`pinned ${engine.catalog.tools.length} tool definitions to ${out}`);
    } else {
      const report = engine.audit(loadPins(pinFile));
      console.log(JSON.stringify(report, null, 1));
      await engine.close();
      if (report.status === 'flagged') process.exit(2);
      return;
    }
    await engine.close();
    return;
  }

  if (cmd === 'serve') {
    const engine = await SwitchboardEngine.create({ catalogPath, embedded });
    engine.setPins(loadPins(pinFile));
    engine.setPolicy(loadPolicy(flag('policy') ?? process.env.SB_POLICY));
    startServer(engine, Number(flag('port') ?? process.env.SB_PORT ?? process.env.PORT ?? 8787));
    return;
  }
  if (cmd === 'plan' || cmd === 'script') {
    const task = flag('task') ?? args.slice(1).filter((a) => !a.startsWith('--')).join(' ');
    if (!task) { console.error(`usage: switchhboard-mcp ${cmd} --task "..."`); process.exit(1); }
    return withEngine({ catalogPath, embedded }, async (engine) => {
      if (cmd === 'plan') return console.log(JSON.stringify(await engine.plan({ task }), null, 1));
      const r = await engine.planScript({ task });
      console.log(r.runnable ? r.script : `blocked: ${r.reason}`);
    });
  }
  if (cmd === 'galaxy' || cmd === 'stats') {
    return withEngine({ catalogPath, embedded }, async (engine) =>
      console.log(cmd === 'galaxy' ? JSON.stringify(engine.galaxy()) : JSON.stringify(await engine.stats(), null, 1)));
  }
  if (cmd === undefined || cmd === 'mcp') {
    // no-arg: stdio MCP server, the `npx -y switchhboard-mcp` integration path
    const engine = apiUrl ? null : await SwitchboardEngine.create({ catalogPath, embedded });
    engine?.setPins(loadPins(pinFile));
    engine?.setPolicy(loadPolicy(flag('policy') ?? process.env.SB_POLICY));
    await startMcp(engine, apiUrl);
    return;
  }
  console.error(`unknown command: ${cmd}\ncommands: (none)|mcp, serve, ingest, import, gateway, pin, audit, plan, script, galaxy, stats [--embedded]`);
  process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
