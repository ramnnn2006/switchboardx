import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SwitchboardEngine } from '../dist/engine.js';

const engine = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-test-runs', embedded: true });

test('search_tools returns ids without schemas and scopes by server', () => {
  const r = engine.searchTools('send an email', 5);
  assert.ok(r.hits.length > 0);
  assert.ok(r.hits.every((h) => !('schema' in h) && h.tool_id.includes('.')));
  const scoped = engine.searchTools('send an email', 5, 'gmail');
  assert.ok(scoped.hits.every((h) => h.server_id === 'gmail'));
});

test('get_schema loads only the requested tools and reports savings', () => {
  const id = engine.searchTools('send an email', 1).hits[0].tool_id;
  const r = engine.getSchemas([id, 'nope.missing']);
  assert.equal(r.loaded, 1);
  assert.deepEqual(r.unknown, ['nope.missing']);
  assert.ok(r.tokens.saved > 0 && r.tokens.saved < r.tokens.preload_all);
});
