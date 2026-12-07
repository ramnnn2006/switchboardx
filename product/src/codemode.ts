import type { Plan } from './types.js';

const ident = (s: string) => s.replace(/[^a-zA-Z0-9_]/g, '_');

/**
 * Turn a plan into one script an agent can run in a code-mode sandbox.
 * `call(toolId, args)` is supplied by the sandbox. Intermediate results stay in
 * variables; only the final `return` goes back to the model's context.
 * Blocked plans produce no script.
 */
export function planToScript(plan: Plan): { runnable: boolean; reason?: string; script?: string; inputs: { name: string; type: string }[] } {
  if (plan.guard.status === 'blocked') return { runnable: false, reason: plan.guard.reason, inputs: [] };
  const heldNames = new Map(plan.held.map((h) => [h.type, ident(h.type)]));
  const inputs: { name: string; type: string }[] = [];
  const produced = new Map<string, string>(); // type -> "var.field"
  const lines: string[] = [];
  const need = (type: string) => {
    if (produced.has(type)) return produced.get(type)!;
    const name = heldNames.get(type) ?? ident(type);
    if (!inputs.some((i) => i.type === type)) inputs.push({ name, type });
    return `inputs.${name}`;
  };
  const vars: string[] = [];
  for (const s of plan.steps) {
    const v = `r${s.order}`;
    const byParam = new Map<string, { param: string; type: string }>();
    for (const c of s.consumes) {
      const cur = byParam.get(c.param);
      // one value per param: prefer a value we hold, then the first one produced
      if (!cur || (heldNames.has(c.type) && !heldNames.has(cur.type))) byParam.set(c.param, c);
    }
    const args = [...byParam.values()].map((c) => `    ${JSON.stringify(c.param)}: ${need(c.type)},`).join('\n');
    lines.push(`// ${s.role}: ${s.tool_id}${s.risk?.length ? `  [risk: ${s.risk.join(', ')}]` : ''}`);
    lines.push(`const ${v} = await call(${JSON.stringify(s.tool_id)}, {${args ? `\n${args}\n  ` : ''}});`);
    for (const y of s.yields) if (!produced.has(y.type)) produced.set(y.type, /^[a-zA-Z]/.test(ident(y.field ?? '')) ? `${v}.${ident(y.field)}` : v);
    vars.push(v);
  }
  const last = plan.steps.filter((s) => s.role === 'goal').map((s) => `r${s.order}`);
  const script = [
    `// task: ${plan.task.replace(/\s+/g, ' ').slice(0, 120)}`,
    `// inputs: ${inputs.map((i) => `${i.name} (${i.type})`).join(', ') || 'none'}`,
    'export default async function run({ call, inputs }) {',
    ...lines.map((l) => '  ' + l.replace(/\n/g, '\n  ')),
    `  return { ${(last.length ? last : vars.slice(-1)).join(', ')} };`,
    '}',
  ].join('\n');
  return { runnable: true, script, inputs };
}
