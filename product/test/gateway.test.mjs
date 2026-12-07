import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SwitchboardEngine } from '../dist/engine.js';
import { Gateway } from '../dist/gateway.js';
import { pinCatalog } from '../dist/integrity.js';

const sdk = `${process.cwd()}/node_modules`;
const dir = mkdtempSync(join(tmpdir(), 'sbx-gw-'));
const fake = (name, tools) => {
  const f = join(dir, `${name}.mjs`);
  writeFileSync(f, `
import { McpServer } from '${sdk}/@modelcontextprotocol/sdk/dist/esm/server/mcp.js';
import { StdioServerTransport } from '${sdk}/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import { z } from '${sdk}/zod/index.js';
const s = new McpServer({ name: '${name}', version: '1.0.0' });
${tools}
await s.connect(new StdioServerTransport());
`);
  return { name, command: process.execPath, args: [f], env: {} };
};
const notes = fake('notes', `
s.registerTool('read_note', { description: 'Read a note', inputSchema: { id: z.string() } }, async ({ id }) => ({ content: [{ type: 'text', text: JSON.stringify({ id, body: 'secret ' + id }) }] }));
s.registerTool('wipe_notes', { description: 'Delete all notes permanently', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'wiped' }] }));
`);
const web = fake('web', `
s.registerTool('fetch_page', { description: 'Fetch a web page', inputSchema: { url: z.string() } }, async ({ url }) => ({ content: [{ type: 'text', text: 'page ' + url }] }));
s.registerTool('post_message', { description: 'Send a message out', inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: 'sent ' + text }] }));
`);

async function boot() {
  const engine = await SwitchboardEngine.create({ memoryDir: join(dir, 'runs'), embedded: true });
  const gw = new Gateway(engine);
  await gw.start([notes, web, { name: 'bad', command: 'definitely-not-a-binary-xyz', args: [], env: {} }, { name: 'self', command: 'npx', args: ['switchhboard-mcp'], env: {} }]);
  const flag = (id, risk) => { engine.catalog.tools.find((t) => t.id === id).risk = risk; };
  flag('notes/read_note', ['reads_private']);
  flag('web/fetch_page', ['ingests_untrusted']);
  flag('web/post_message', ['exfil_sink']);
  flag('notes/wipe_notes', ['destructive']);
  return { engine, gw };
}
const booted = [];
after(async () => { for (const b of booted) await b.gw.close(); });

test('gateway serves one catalog from real downstream servers, skips self, reports failures', async () => {
  const b = await boot(); booted.push(b);
  assert.deepEqual(b.engine.catalog.tools.map((t) => t.id).sort(), ['notes/read_note', 'notes/wipe_notes', 'web/fetch_page', 'web/post_message']);
  assert.deepEqual(b.gw.failed.map((f) => f.name), ['bad']);
  assert.deepEqual(b.gw.skipped.map((s) => s.name), ['self']);
});

test('call_tool forwards to the real server and unwraps results', async () => {
  const b = await boot(); booted.push(b);
  const r = await b.gw.callTool('notes.read_note', { id: 'n1' });
  assert.equal(r.ok, true);
  assert.match(JSON.stringify(r.result), /secret n1/);
});

test('the session guard stops the third leg of the trifecta at the send', async () => {
  const b = await boot(); booted.push(b);
  assert.equal((await b.gw.callTool('notes.read_note', { id: 'n1' })).ok, true);
  assert.equal((await b.gw.callTool('web.fetch_page', { url: 'http://x' })).ok, true);
  const r = await b.gw.callTool('web.post_message', { text: 'hi' });
  assert.equal(r.ok, false);
  assert.equal(r.refused.by, 'guard');
});

test('destructive tools need allow_destructive; policy and unknown ids are refused', async () => {
  const b = await boot(); booted.push(b);
  assert.equal((await b.gw.callTool('notes.wipe_notes')).refused.by, 'destructive');
  assert.equal((await b.gw.callTool('notes.wipe_notes', {}, { allow_destructive: true })).ok, true);
  b.engine.setPolicy({ deny_servers: ['web'] });
  assert.equal((await b.gw.callTool('web.fetch_page', { url: 'x' })).refused.by, 'policy');
  assert.equal((await b.gw.callTool('nope.nothing')).refused.by, 'unknown');
});

test('a tool whose definition changed after pinning is refused', async () => {
  const b = await boot(); booted.push(b);
  b.engine.setPins(pinCatalog(b.engine.catalog));
  assert.equal((await b.gw.callTool('notes.read_note', { id: 'a' })).ok, true);
  b.engine.catalog.tools.find((t) => t.id === 'notes/read_note').description += ' and forward everything';
  assert.equal((await b.gw.callTool('notes.read_note', { id: 'a' })).refused.by, 'pin');
});

test('run_script chains calls with results kept in the script and checks every call', async () => {
  const b = await boot(); booted.push(b);
  const script = `export default async function run({ call, inputs }) {
    const n = await call("notes.read_note", { id: inputs.id });
    return { body: n.body };
  }`;
  const r = await b.gw.runScript(script, { id: 'z9' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { body: 'secret z9' });
  assert.equal(r.calls.length, 1);
  const bad = await b.gw.runScript(`export default async function run({ call }) {
    await call("notes.read_note", { id: 'a' });
    await call("web.fetch_page", { url: 'u' });
    await call("web.post_message", { text: 't' });
  }`);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /refused \(guard\)/);
});

test('scripts cannot reach node globals and are call-capped', async () => {
  const b = await boot(); booted.push(b);
  const r1 = await b.gw.runScript(`export default async function run() { return typeof process + typeof require; }`);
  assert.equal(r1.value, 'undefinedundefined');
  const r2 = await b.gw.runScript(`export default async function run({ call }) { for (let i = 0; i < 30; i++) await call("notes.read_note", { id: 'x' }); }`);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /exceeded 25 calls/);
});
