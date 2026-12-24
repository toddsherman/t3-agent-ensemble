// Summarize one isolated live drill. Read one journal snapshot and omit session IDs and message text.
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRuns } from "../../audit-data.mjs";
import { concurrency, summarize } from "../../pilot-report.mjs";

const unique = (a) => [...new Set(a.filter(Boolean))];
const round = (x) => Math.round(x * 100) / 100;
const count = (items, field) => items.reduce((n, item) => n + item[field], 0);

export function aggregate(run, steps, rows, now) {
  assert.equal(run.workflow, "team-pilot-provider-drill");
  assert.equal(run.version, 1);
  assert.equal(run.status, "completed", "Wait for the drill to finish before comparing batches");
  const summary = summarize(run, steps, rows, now);
  const work = new Map(summary.steps.map((s) => [s.stage, s]));
  const measurements = [];
  let lastEnd = 0;
  for (const { instanceId, model, width, answers } of JSON.parse(run.result_json).batches) {
    assert.equal(width, answers.length);
    const batch = answers.map(({ name, passed, failure }, i) => {
      assert.equal(name, [instanceId, width, i].join("-"));
      const s = work.get(name);
      assert.ok(s && work.delete(name), "Missing or duplicate " + name);
      assert.equal(s.requested.provider, instanceId);
      assert.equal(s.requested.model, model);
      assert.equal(s.failure, failure);
      assert.equal(passed, failure === null);
      return s;
    });
    const start = Math.min(...batch.map((s) => Date.parse(s.started)));
    const end = Math.max(...batch.map((s) => Date.parse(s.ended)));
    assert.ok(start >= lastEnd && end > start, "Missing or overlapping batch times");
    lastEnd = end;
    const requests = batch.flatMap((s) => s.requests);
    const turns = batch.flatMap((s) => s.turns);
    for (const req of requests) {
      if (req.configured?.provider) assert.equal(req.configured.provider, instanceId);
      if (req.configured?.model) assert.equal(req.configured.model, model);
    }
    for (const t of turns) if (t.observed?.provider) assert.equal(t.observed.provider, instanceId);
    const usage = turns.flatMap((t) => (t.usage ? [t.usage] : []));
    const correct = answers.filter((a) => a.passed).length;
    const perMinute = correct * 60000 / (end - start);
    const baseline = measurements.find((m) => m.provider === instanceId && m.width === 1);
    const { peak, parallelMs, timedTurns } = concurrency(turns, false, now);
    // The intersection is unambiguous for one timed turn per assignment. A retry
    // can create multiple disjoint intervals, so leave this extra measure unknown.
    const fullWidthMs = timedTurns === width && turns.length === width &&
      unique(turns.map((t) => t.session)).length === width && batch.every((s) => s.turns.length === 1)
      ? Math.max(0, Math.min(...turns.map((t) => Date.parse(t.ended))) -
          Math.max(...turns.map((t) => Date.parse(t.started))))
      : null;
    measurements.push({
      provider: instanceId,
      requested: model,
      observedProviders: unique(turns.map((t) => t.observed?.provider)),
      observedModels: unique(turns.map((t) => t.observed?.model)),
      missingModels: turns.filter((t) => !t.observed?.model).length,
      width,
      launched: unique(requests.filter((r) => r.mode === "new").map((r) => r.session)).length,
      ran: unique(turns.map((t) => t.session)).length,
      peak,
      fullWidthMs,
      parallelMs,
      providerTurns: turns.length,
      timedTurns,
      engineRetries: requests.filter((r) => r.round > 0 && r.correction === 0).length,
      corrections: requests.filter((r) => r.correction > 0).length,
      correct,
      failures: answers.flatMap((a) => a.failure ? [a.failure] : []),
      wallMs: end - start,
      correctPerMinute: round(perMinute),
      relativeToSolo: width === 1 ? (correct ? 1 : null) :
        baseline?.correct ? round(perMinute * baseline.wallMs / 60000) : null,
      usageReports: usage.length,
      inputTokens: usage.length ? count(usage, "input") : null,
      outputTokens: usage.length ? count(usage, "output") : null,
      cachedInput: usage.length && usage.every((u) => u.cachedInput !== null) ? count(usage, "cachedInput") : null,
    });
  }
  assert.equal(work.size, 0, "There are unaccounted agent steps");
  return { schema: 1, workflow: run.workflow, version: run.version, run: run.run_id,
    started: summary.started, ended: summary.ended, counts: summary.counts, measurements };
}

if (import.meta.main) {
  const id = process.argv[2];
  assert.ok(id, "Supply the completed provider drill run ID");
  const path = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata/statev2.sqlite");
  const [data] = readRuns(path, { drills: true, run: id }, aggregate);
  assert.ok(data, "Drill not found");
  console.log(JSON.stringify(data, null, 2));
}
