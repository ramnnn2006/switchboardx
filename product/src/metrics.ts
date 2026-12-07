export interface PlanSample {
  ms: number;
  steps: number;
  status: 'ok' | 'blocked' | 'review';
  tokens_saved: number;
  tokens_plan: number;
}

/** In-process plan telemetry. Counters only: no task text is stored. */
export class Metrics {
  private n = 0;
  private ms: number[] = [];
  private status = { ok: 0, blocked: 0, review: 0 };
  private saved = 0;
  private planTokens = 0;
  private steps = 0;
  private reports = { runs: 0, worked: 0, failed: 0 };
  readonly since = new Date().toISOString();

  recordPlan(s: PlanSample) {
    this.n++;
    this.ms.push(s.ms);
    if (this.ms.length > 1000) this.ms.shift();
    this.status[s.status]++;
    this.saved += s.tokens_saved;
    this.planTokens += s.tokens_plan;
    this.steps += s.steps;
  }

  recordRun(steps: { worked: boolean }[]) {
    this.reports.runs++;
    for (const s of steps) s.worked ? this.reports.worked++ : this.reports.failed++;
  }

  snapshot() {
    const sorted = [...this.ms].sort((a, b) => a - b);
    const p = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
    const stepsTotal = this.reports.worked + this.reports.failed;
    return {
      since: this.since,
      plans: this.n,
      verdicts: { ...this.status },
      latency_ms: { p50: p(0.5), p95: p(0.95) },
      avg_steps: this.n ? Math.round((this.steps / this.n) * 10) / 10 : 0,
      tokens: { saved_total: this.saved, plan_total: this.planTokens },
      step_success_rate: stepsTotal ? Math.round((this.reports.worked / stepsTotal) * 1000) / 1000 : null,
      reported_runs: this.reports.runs,
    };
  }
}
