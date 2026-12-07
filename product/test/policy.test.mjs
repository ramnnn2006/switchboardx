import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SwitchboardEngine } from '../dist/engine.js';
import { deniedTools, authorized } from '../dist/policy.js';
import { startServer } from '../dist/server.js';

const engine = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-test-runs', embedded: true });

test('deny_servers and allow_servers resolve to tool ids', () => {
  const d = deniedTools(engine.catalog, { deny_servers: ['gmail'] });
  assert.ok(d.length > 0 && d.every((id) => id.startsWith('gmail/')));
  const a = deniedTools(engine.catalog, { allow_servers: ['github'] });
  assert.ok(!a.some((id) => id.startsWith('github/')) && a.length > 0);
});

test('account rules override the base allow list', () => {
  const p = { allow_servers: ['github'], accounts: { ops: { allow_servers: ['github', 'slack'] } } };
  assert.ok(deniedTools(engine.catalog, p).some((id) => id.startsWith('slack/')));
  assert.ok(!deniedTools(engine.catalog, p, 'ops').some((id) => id.startsWith('slack/')));
});

test('plans never use a denied server', async () => {
  const e = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-test-runs', embedded: true });
  e.setPolicy({ deny_servers: ['gmail'] });
  const p = await e.plan({ task: 'Summarize /tmp/report.md and email it to bob@example.com' });
  assert.ok(!p.steps.some((s) => s.server_id === 'gmail'));
});

test('bearer check is constant-time and open only when no token is set', () => {
  assert.equal(authorized(undefined, undefined), true);
  assert.equal(authorized('Bearer s3cret', 's3cret'), true);
  assert.equal(authorized('Bearer nope', 's3cret'), false);
  assert.equal(authorized(undefined, 's3cret'), false);
});

test('http api rejects missing token but leaves health open', async () => {
  const srv = startServer(engine, 0, 'tok');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/audit`)).status, 401);
  assert.equal((await fetch(`${base}/api/audit`, { headers: { authorization: 'Bearer tok' } })).status, 200);
  srv.close();
});
