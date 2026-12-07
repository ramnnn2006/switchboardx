import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMcpConfig, importConfig } from '../dist/importer.js';
import { Metrics } from '../dist/metrics.js';
import { SwitchboardEngine } from '../dist/engine.js';

test('parseMcpConfig keeps stdio servers and reports remote ones as skipped', () => {
  const r = parseMcpConfig(JSON.stringify({ mcpServers: {
    fs: { command: 'npx', args: ['-y', 'x', '/tmp'], env: { A: 1 } },
    remote: { url: 'https://example.com/mcp' },
    empty: {},
  } }));
  assert.deepEqual(r.servers, [{ name: 'fs', command: 'npx', args: ['-y', 'x', '/tmp'], env: { A: '1' } }]);
  assert.deepEqual(r.skipped.map((s) => s.name), ['remote', 'empty']);
});

test('importConfig ingests a real stdio MCP server and reports a broken one without aborting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-imp-'));
  const srv = join(dir, 'srv.mjs');
  writeFileSync(srv, `
import { McpServer } from '${process.cwd()}/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js';
import { StdioServerTransport } from '${process.cwd()}/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import { z } from '${process.cwd()}/node_modules/zod/index.js';
const s = new McpServer({ name: 'demo', version: '1.0.0' });
s.registerTool('read_note', { description: 'Read a note by file path', inputSchema: { path: z.string() } }, async () => ({ content: [{ type: 'text', text: 'hi' }] }));
await s.connect(new StdioServerTransport());
`);
  const cfg = join(dir, 'mcp.json');
  writeFileSync(cfg, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [srv] }, broken: { command: 'definitely-not-a-binary-xyz' } } }));
  const r = await importConfig(cfg);
  assert.deepEqual(r.catalog.tools.map((t) => t.id), ['demo/read_note']);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].name, 'broken');
});

test('metrics count plans, verdicts and step outcomes without storing task text', async () => {
  const m = new Metrics();
  m.recordPlan({ ms: 10, steps: 2, status: 'ok', tokens_saved: 100, tokens_plan: 20 });
  m.recordPlan({ ms: 30, steps: 3, status: 'blocked', tokens_saved: 50, tokens_plan: 10 });
  m.recordRun([{ worked: true }, { worked: false }]);
  const s = m.snapshot();
  assert.equal(s.plans, 2);
  assert.equal(s.verdicts.blocked, 1);
  assert.equal(s.tokens.saved_total, 150);
  assert.equal(s.step_success_rate, 0.5);
  assert.ok(!JSON.stringify(s).includes('task'));
});

test('engine records metrics for each plan', async () => {
  const e = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-test-runs', embedded: true });
  await e.plan({ task: 'Create a Linear issue titled login page is broken' });
  assert.equal(e.metrics.snapshot().plans, 1);
});
