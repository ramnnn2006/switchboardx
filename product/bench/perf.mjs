// Micro-benchmarks for the hot paths. Median of 5 rounds, ms per operation.
import { SwitchboardEngine } from '../dist/engine.js';
import { loadCatalog } from '../dist/catalog.js';
import { deniedTools } from '../dist/policy.js';

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
async function bench(label, fn, n) {
  const rounds = [];
  for (let r = 0; r < 5; r++) {
    const s = process.hrtime.bigint();
    for (let i = 0; i < n; i++) await fn(i);
    rounds.push(Number(process.hrtime.bigint() - s) / 1e6 / n);
  }
  console.log(`${label.padEnd(26)} ${median(rounds).toFixed(4)} ms/op`);
}

const engine = await SwitchboardEngine.create({ memoryDir: '/tmp/sbx-perf', embedded: true });
const tasks = [
  'Open a PR on acme/api fixing the flaky login test',
  'Find a free meeting slot next week and send the invite',
  'Summarize this page and email it to me',
  'Comment on PROJ-142 saying the fix is deployed',
];
const pins = engine.pins();
const policy = { deny_servers: ['gmail'], deny_tools: ['github.create_issue'] };
console.log(`catalog: ${engine.catalog.tools.length} tools`);
await bench('loadCatalog', () => loadCatalog(), 5);
await bench('plan', (i) => engine.plan({ task: tasks[i % 4] }), 200);
await bench('plan_script', (i) => engine.planScript({ task: tasks[i % 4] }), 200);
await bench('search_tools', () => engine.searchTools('send an email', 5), 200);
await bench('audit (with pins)', () => engine.audit(pins), 100);
await bench('pin snapshot', () => engine.pins(), 100);
await bench('policy check per call', () => deniedTools(engine.catalog, policy), 500);
