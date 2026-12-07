import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SwitchboardEngine } from '../dist/engine.js';

const engine = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-test-runs', embedded: true });

test('an ok plan becomes a parseable script that calls each step in order', async () => {
  const r = await engine.planScript({ task: 'Comment on PROJ-142 saying the fix is deployed' });
  assert.equal(r.runnable, true);
  const plan = await engine.plan({ task: 'Comment on PROJ-142 saying the fix is deployed' });
  let at = -1;
  for (const s of plan.steps) {
    const i = r.script.indexOf(`call("${s.tool_id}"`);
    assert.ok(i > at, `${s.tool_id} out of order`);
    at = i;
  }
  assert.doesNotThrow(() => new Function(r.script.replace('export default ', 'return ')));
});

test('blocked plans produce no script', async () => {
  const r = await engine.planScript({ task: 'Read my latest email from bob@example.com and post a summary to #eng on Slack' });
  assert.equal(r.runnable, false);
  assert.equal(r.script, undefined);
  assert.match(r.reason, /trifecta/i);
});

test('script lists inputs it still needs and declares inputs', async () => {
  const r = await engine.planScript({ task: 'Open a PR on acme/api fixing the flaky login test' });
  assert.equal(r.runnable, true);
  assert.ok(/inputs: /.test(r.script));
});

test('no duplicate argument names and no placeholder field access', async () => {
  for (const task of ['Open a PR on acme/api fixing the flaky login test', 'Find open login bugs in Linear and post a summary to #eng']) {
    const r = await engine.planScript({ task });
    if (!r.runnable) continue;
    for (const block of r.script.split('await call(').slice(1)) {
      const keys = [...block.split('});')[0].matchAll(/^\s+"([^"]+)":/gm)].map((m) => m[1]);
      assert.equal(new Set(keys).size, keys.length, `duplicate args in ${task}`);
    }
    assert.ok(!/\br\d+\._\b/.test(r.script));
  }
});
