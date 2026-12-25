// No provider, live server or private database needed.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { knowledge, messages, exportKnowledge } from "../team-context.mjs";
import { applyFeedback, report, summarize, overview, exportRuns } from "../pilot-report.mjs";
import { aggregate } from "../benchmark/providers/report.mjs";

const at = (n) => new Date(1800000000000 + n).toISOString();
const key = (suffix) =>
  "workflow:" +
  createHash("sha256")
    .update("run1/" + suffix)
    .digest("hex");
const run = { run_id: "run1", started_at: at(0), ended_at: at(300), version: 10, status: "stopped" };
const marker = "PRIVATE-WORKFLOW-TEXT";
const one = (stage) => ({
  name: stage,
  kind: "agent",
  started_at: at(0),
  ended_at: at(270),
  status: "completed",
  attempts: 1,
});
const turn = (id, session, a, b) => ({
  provider_turn_id: id,
  stage: "worker-0",
  thread_id: session,
  status: b === null ? "running" : "completed",
  started_at: at(a),
  completed_at: b === null ? null : at(b),
  provider: "a",
  model: "reported",
});
const audit = (name, data, time = 0) => ({
  name: "audit." + name,
  kind: "step",
  status: "completed",
  attempts: 1,
  started_at: at(time),
  ended_at: at(time),
  audit: JSON.stringify({ schema: 1, ...data }),
});
const dispatch = {
  stage: "worker-0",
  role: "tests",
  provider: "a",
  model: "requested",
  mode: "new",
  trigger: "assigned",
  route: [{ provider: "a", model: "requested", state: "selected" }],
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pilot-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE workflow_runs (run_id, workflow,version,status,started_at,updated_at,ended_at,result_json,input_json);
    CREATE TABLE workflow_steps (run_id,name,kind,attempts,status,thread_id,turn_id,started_at,ended_at,result_json);
    CREATE TABLE orchestration_v2_projection_runs (run_id,thread_id,ordinal,status,requested_at,completed_at,payload_json,provider_instance_id,provider);
    CREATE TABLE orchestration_v2_projection_run_attempts (run_id,thread_id,attempt_id,attempt_ordinal,status,provider_instance_id,provider);
    CREATE TABLE orchestration_v2_projection_provider_turns (run_attempt_id,thread_id,provider_turn_id,ordinal,started_at,completed_at,status,payload_json);
  `);
  const write = (table, ...data) =>
    db.prepare("INSERT INTO " + table + " VALUES (" + data.map(() => "?").join(",") + ")").run(...data);
  for (const [id, name] of [
    ["run1", "team-pilot"],
    ["test", "team-pilot-routing-drill"],
    ["unrelated", "other"],
  ]) {
    write(
      "workflow_runs",
      id,
      name,
      10,
      "stopped",
      at(0),
      at(300),
      at(300),
      JSON.stringify({ goal: marker }),
      JSON.stringify({ project: "/" + marker, goal: marker })
    );
  }
  const first = key("worker-0/0"),
    second = key("worker-0/1");
  function step(s, thread = null, request = null, value = null) {
    write(
      "workflow_steps",
      "run1",
      s.name,
      s.kind,
      s.attempts,
      s.status,
      thread,
      request,
      s.started_at,
      s.ended_at,
      s.audit ?? JSON.stringify(value)
    );
  }
  step(audit("dispatch.worker-0", dispatch));
  step(audit("result.worker-0", { outcome: "done", failure: null }));
  // The workflow step points only at the last correction, after an engine retry.
  step({ ...one("worker-0"), attempts: 2, started_at: at(60) }, second, "output", {
    status: "ready",
    summary: marker,
    checks: [{ evidence: marker }],
  });
  step(audit("dispatch.repair-tests", { ...dispatch, stage: "repair-tests", mode: "continue" }, 190));
  step({ ...one("repair-tests"), started_at: at(190) }, second, "repair", { status: "ready" });
  step(
    audit(
      "skip.integrate",
      { stage: "integrate", role: "integration", reason: "cooldown", provider: "a", model: "requested" },
      270
    )
  );
  function request(id, thread, ordinal, msg, start, end, actual, usage) {
    const status = id === "first" ? "failed" : "completed";
    write(
      "orchestration_v2_projection_runs",
      id,
      thread,
      ordinal,
      status,
      at(start),
      at(end),
      JSON.stringify({
        userMessageId: msg,
        modelSelection: { model: "selected", instanceId: "a" },
        output: marker,
      }),
      "a",
      "a"
    );
    if (actual === false) return;
    write("orchestration_v2_projection_run_attempts", id, thread, id + "-attempt", 1, status, "a", "a");
    write(
      "orchestration_v2_projection_provider_turns",
      id + "-attempt",
      thread,
      id + "-turn",
      1,
      at(start),
      at(end),
      status,
      JSON.stringify({ model: actual, turnTokenUsage: usage, tokenUsage: { inputTokens: 9999 }, output: marker })
    );
  }
  request("first", first, 1, first, 10, 50, "first-model");
  request("retry", second, 1, second, 60, 130, "reported", {
    usageStatus: "complete",
    inputTokens: 110,
    outputTokens: 10,
    cachedInputTokens: 40,
  });
  request("output", second, 2, key("worker-0/1/correct/0"), 130, 180, null, {
    usageStatus: "partial",
    inputTokens: 80,
  });
  request("human", second, 3, "manual-followup", 181, 189, marker);
  request("repair", second, 4, key("repair-tests/0"), 190, 270, "reported");
  step(
    { ...one("verify-repair"), status: "failed", started_at: at(271), ended_at: at(272) },
    key("verify-repair/0"),
    "empty"
  );
  request("empty", key("verify-repair/0"), 1, key("verify-repair/0"), 271, 272, false);
  db.close();
  return { dir, file };
}

test("journal joins retry, correction and continuation, excluding unrelated follow-ups and empty provider rows", (t) => {
  const { file } = fixture(t);
  const before = readFileSync(file);
  const [r] = report(file);
  assert.equal(r.counts.dispatches, 3);
  assert.equal(r.counts.launched, 3);
  assert.equal(r.counts.sessions, 3);
  assert.equal(r.counts.ran, 2);
  assert.equal(r.counts.engineRetries, 1);
  assert.equal(r.counts.corrections, 1);
  assert.equal(r.counts.continuations, 1);
  assert.equal(r.counts.withoutProviderTurn, 1);
  assert.equal(r.counts.missingModel, 1);
  assert.equal(r.counts.providerTurns, 4);
  assert.equal(r.counts.skipped, 1);
  assert.equal(r.steps[0].requested.model, "requested");
  assert.equal(r.steps[0].elapsedMs, 270);
  assert.equal(r.steps[0].requests[0].configured.model, "selected");
  assert.equal(r.steps[0].turns[1].observed.model, "reported");
  assert.equal(r.steps[0].turns[2].observed.model, null);
  assert.deepEqual(
    r.providers.find((p) => p.model === "a/reported"),
    { model: "a/reported", turns: 2, reported: 1, input: 110, output: 10, cachedInput: 40 }
  );
  assert.equal(r.providers.find((p) => p.model === "a/unknown").input, null);
  assert.ok(!JSON.stringify(r).includes(marker));
  assert.deepEqual(readFileSync(file), before);
});
test("filters keep drills and unrelated workflows out unless explicitly selected", (t) => {
  const { file } = fixture(t);
  assert.equal(report(file).length, 1);
  assert.equal(report(file, { drills: true }).length, 2);
  assert.equal(report(file, { project: "/wrong" }).length, 0);
  assert.equal(report(file, { project: "/" + marker, run: "run1" }).length, 1);
  assert.equal(report(file, { run: "test" }).length, 0);
  assert.equal(report(file, { active: true }).length, 0);
});
test("no session or turn invented for a dispatch interrupted before agent startup", () => {
  const r = summarize(run, [audit("dispatch.worker-0", dispatch)], []);
  assert.equal(r.counts.newRequests, 1);
  assert.equal(r.counts.launched, 0);
  assert.equal(r.counts.ran, 0);
  assert.equal(r.steps[0].outcome, "unconfirmed");
  assert.equal(overview([r]).byRole[0].pending, 1);
});
test("a fixed provider drill can omit a routing list and still show a wrong answer", () => {
  const records = [
    audit("dispatch.worker-0", { ...dispatch, route: undefined }),
    one("worker-0"),
    audit("result.worker-0", { outcome: "done", failure: "incorrect", passed: false }),
  ];
  const r = summarize(run, records, [turn("only", "one", 10, 100)]);
  assert.deepEqual(r.steps[0].route, []);
  assert.equal(r.steps[0].requested.model, "requested");
  assert.equal(r.steps[0].failure, "incorrect");
  assert.equal(overview([r]).byRole[0].failed, 1);
  assert.equal(r.counts.peak, 1);
  assert.equal(r.verified, false);
});

test("drill throughput counts correct answers, includes failed time and measures real overlap", () => {
  const records = [],
    rows = [],
    batches = [];
  for (const width of [1, 2]) {
    const answers = [];
    const start = width === 1 ? 0 : 100;
    for (let i = 0; i < width; i++) {
      const name = "a-" + width + "-" + i;
      const failure = i ? "incorrect" : null;
      answers.push({ name, failure, passed: !failure, returned: true });
      records.push(
        audit("dispatch." + name, { ...dispatch, stage: name }, start),
        { ...one(name), started_at: at(start), ended_at: at(start + 100) },
        audit("result." + name, { outcome: "done", failure }, start + 100)
      );
      rows.push({ ...turn(name, name, start + i * 20, start + 80), stage: name });
    }
    batches.push({ instanceId: "a", model: "requested", width, answers });
  }
  const finished = {
    ...run,
    workflow: "team-pilot-provider-drill",
    version: 1,
    status: "completed",
    result_json: JSON.stringify({ batches }),
  };
  const [, measured] = aggregate(finished, records, rows, Date.now()).measurements;
  assert.equal(measured.peak, 2);
  assert.equal(measured.fullWidthMs, 60);
  assert.equal(measured.parallelMs, 60);
  assert.equal(measured.correct, 1);
  assert.equal(measured.wallMs, 100);
  assert.equal(measured.relativeToSolo, 1);
  assert.equal(measured.inputTokens, null);
  assert.throws(() => aggregate({ ...finished, status: "waiting" }, records, rows, Date.now()), /Wait/);
});

test("failed start records normalized reason without counting a provider turn", () => {
  const r = summarize(
    run,
    [
      audit("dispatch.worker-0", dispatch),
      { ...one("worker-0"), status: "failed" },
      audit("result.worker-0", { outcome: "failed", failure: "start-failed" }),
    ],
    []
  );
  assert.equal(r.steps[0].failure, "start-failed");
  assert.equal(r.counts.providerTurns, 0);
  assert.equal(overview([r]).byRole[0].failed, 1);
});
test("concurrency merges overlapping turns on the same thread and handles touching endpoints", () => {
  const rows = [
    turn("a", "one", 10, 100),
    turn("b", "one", 30, 60),
    turn("c", "two", 40, 70),
    turn("d", "three", 70, 120),
    turn("d", "three", 70, 120),
  ];
  const r = summarize(run, [one("worker-0")], rows);
  assert.equal(r.counts.peak, 2);
  assert.equal(r.counts.parallelMs, 60);
  assert.equal(r.counts.providerTurns, 4);
  assert.equal(r.counts.running, 0);
});
test("live snapshots count only active distinct sessions and preserve incomplete timing", () => {
  const rows = [
    turn("a", "one", 10, null),
    turn("b", "one", 20, null),
    turn("c", "two", 30, null),
    turn("d", "three", 40, 50),
  ];
  const r = summarize({ ...run, status: "waiting", ended_at: null }, [one("worker-0")], rows, Date.parse(at(55)));
  assert.equal(r.counts.running, 2);
  assert.equal(overview([r]).agents.running, 2);
  assert.equal(r.counts.peak, 3);
  assert.equal(r.counts.parallelMs, 25);
  const closed = summarize(run, [one("worker-0")], rows);
  assert.equal(closed.counts.running, 0);
  assert.equal(closed.counts.timedTurns, 1);
});
test("legacy exact turn link and proposal still identify a role without new audit metadata", () => {
  const r = summarize(
    run,
    [
      { ...one("plan"), proposal: JSON.stringify({ route: "team", jobs: [{ role: "component", task: marker }] }) },
      one("worker-0"),
    ],
    []
  );
  assert.equal(r.steps[1].role, "component");
  assert.equal(r.assessments[1].risk, null);
  assert.equal(r.counts.plannedWorkers, null);
  assert.equal(r.approvedPlan, null);
  assert.ok(!JSON.stringify(r).includes(marker));
});
test("verification is tied to the candidate commit and separate from step success", () => {
  const result = {
    candidate: { commit: "a".repeat(40) },
    verification: { reports: [{ commit: "b".repeat(40), status: "passed" }] },
  };
  const r = summarize({ ...run, status: "completed", result_json: JSON.stringify(result) }, [one("plan")], []);
  assert.equal(r.verified, false);
  assert.equal(overview([r]).byRole[0].succeeded, 1);
  assert.equal(overview([r]).verified, 0);
});
test("private repeatable export and command-line summary", (t) => {
  const { dir, file } = fixture(t);
  const out = join(dir, "records");
  const cli = fileURLToPath(new URL("../pilot-report.mjs", import.meta.url));
  const value = JSON.parse(
    execFileSync(process.execPath, [cli, "--db", file, "--latest", "--summary", "--json", "--export", out], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  assert.equal(value.runs, 1);
  exportRuns(report(file), out);
  assert.deepEqual(readdirSync(out), ["run1.json"]);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.equal(statSync(join(out, "run1.json")).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(out, "run1.json"), "utf8").includes(marker));
  assert.throws(() => exportRuns([{ run: "../outside" }], out), /Unsafe/);
});

test("capacity dashboard respects active reservations, adaptation and cooldowns", (t) => {
  const { file } = fixture(t);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE workflow_store(key TEXT PRIMARY KEY,value_json TEXT)");
  const add = (k, v) => db.prepare("INSERT INTO workflow_store VALUES (?,?)").run(k, JSON.stringify(v));
  add("team-pilot/v11/capacity", {
    active: { one: { provider: "codex", total: 5, maximum: 3 } },
    health: { codex: { limit: 1, healthy: 2 } },
  });
  add("team-pilot/v9/cooldown/antigravity", { until: Date.now() + 60000 });
  db.close();
  const cli = fileURLToPath(new URL("../pilot-report.mjs", import.meta.url));
  const snapshot = JSON.parse(
    execFileSync(process.execPath, [cli, "--db", file, "--capacity", "--json"], { encoding: "utf8" })
  );
  assert.equal(snapshot.total, 5);
  assert.equal(snapshot.occupied, 1);
  const provider = (id) => snapshot.providers.find((p) => p.provider === id);
  assert.equal(provider("codex").limit, 1);
  assert.equal(provider("codex").healthy, 2);
  assert.equal(provider("codex").available, 0);
  assert.equal(provider("antigravity").available, 0);
  assert.equal(provider("opencode").available, 4);
});

test("capacity decisions stay separate from provider quota and raw diagnostic text", () => {
  const seat = {
    preferred: "a",
    reason: "performance",
    maximum: 3,
    limit: 2,
    occupied: 2,
    active: 4,
    total: 10,
    waitedMs: 312,
    detail: marker,
  };
  const records = [
    audit("dispatch.worker-0", { ...dispatch, capacity: seat, ownerIndex: 0, trigger: "performance" }),
    one("worker-0"),
    audit("performance.worker-0", {
      provider: "a",
      before: 2,
      after: 3,
      reason: "recovery",
      elapsedMs: 123,
      detail: marker,
    }),
  ];
  const r = summarize(run, records, []);
  assert.equal(r.steps[0].capacity.limit, 2);
  assert.equal(r.steps[0].ownerIndex, 0);
  assert.equal(r.counts.performanceReroutes, 1);
  assert.equal(r.counts.capacityReroutes, 0);
  assert.equal(r.counts.queueMs, 312);
  assert.equal(r.counts.queued, 1);
  assert.equal(r.counts.limitChanges, 1);
  assert.equal(r.creditSwitches, 0);
  assert.equal(overview([r]).agents.performanceReroutes, 1);
  assert.ok(!JSON.stringify(r).includes(marker));
});

test("v12 / audit counts checkpoint activity without private content or invented time savings", () => {
  const commit = "a".repeat(40);
  const done = {
    ...run,
    version: 12,
    status: "completed",
    result_json: JSON.stringify({
      candidate: { commit },
      verification: { reports: [{ status: "passed", commit }] },
    }),
  };
  const steps = [
    audit("limits", { oversight: "risk", memory: true, maxSpecialists: 4 }),
    audit("dispatch.worker-0-check-base", { ...dispatch, stage: "worker-0-check-base", role: "checker" }),
    one("worker-0-check-base"),
    audit("checker.a", { stage: "worker-0", phase: "base", verdict: "concern", finding: marker }),
    audit("checker.b", { stage: "worker-0", phase: "diff", verdict: "clear", commit }),
    audit("response.a", { stage: "worker-0", answered: true, response: marker }),
    audit("coordinator.load", { records: 1, notes: 2, pending: 1, omitted: 3, text: marker }),
    audit("coordinator.save", { notes: 3 }),
    audit("checkpoint.worker", { stage: "worker-0" }),
    audit("mail.worker-0", {
      events: [
        { id: "abc", from: "job-1", to: "job-2", kind: "QUESTION", bytes: 7, text: marker },
        { id: "other", from: "job-1", to: "job-3", kind: "QUESTION", bytes: 8, text: marker },
      ],
    }),
    audit("inbox.worker-1", { target: "job-2", ids: ["abc"] }),
    audit("inbox.integrate", { target: "integrate", ids: ["abc", "other"] }),
    { ...one("post.worker-0"), kind: "step", result_json: marker },
  ];
  const r = summarize(done, steps, []);
  assert.ok(r.verified);
  assert.equal(r.ensemble.checker.dispatches, 1);
  assert.equal(r.ensemble.warnings, 1);
  assert.equal(r.ensemble.responses, 1);
  assert.equal(r.ensemble.clearedAfterWarning, 1);
  assert.equal(r.ensemble.checkpoints, 1);
  assert.equal(r.ensemble.notesLoaded, 2);
  assert.equal(r.ensemble.recordsOmitted, 3);
  assert.equal(overview([r]).ensemble.pendingCandidates, 1);
  assert.equal(r.ensemble.notesSaved, 3);
  assert.equal(r.ensemble.delivered, 1);
  assert.equal(r.ensemble.messageBytes, 15);
  assert.equal(r.ensemble.checker.outputTokens, null);
  assert.equal(overview([r]).ensemble.estimatedSavedMinutes, null);
  assert.ok(!JSON.stringify(r).includes(marker));
  assert.throws(() => applyFeedback([r], { run1: { ratings: { "worker-0.diff": "useful" } } }), /Unknown/);
  assert.throws(() => applyFeedback([r], { run1: { soloMinutes: 7 } }), /both/);
  const feedback = { run1: { soloMinutes: 10, handsOnMinutes: 15, ratings: { "worker-0.base": "useful" } } };
  const aggregate = overview(applyFeedback([r], feedback)).ensemble;
  assert.equal(aggregate.estimatedSavedMinutes, -5);
  assert.equal(aggregate.rated, 1);
  assert.equal(aggregate.useful, 1);
  const stopped = summarize({ ...done, status: "stopped" }, steps, []);
  assert.equal(overview(applyFeedback([stopped], feedback)).ensemble.estimatedSavedMinutes, null);
});

test("B36 / journal reports only OKF outcomes and counts, keeping earlier runs unchanged", () => {
  const limits = audit("limits", { memory: true });
  const entry = { status: "published", records: 3, pending: 2, notes: 4, path: marker, contents: marker };
  const r = summarize({ ...run, version: 14 }, [
    limits,
    audit("okf.load", entry),
    audit("okf.save", { ...entry, status: "unavailable", error: marker }),
    audit("okf.extra", entry),
  ], []);
  assert.deepEqual(r.ensemble.snapshots[0], { phase: "load", status: "published", records: 3, pending: 2, notes: 4 });
  assert.equal(r.ensemble.snapshots.length, 2);
  assert.ok(!JSON.stringify(r).includes(marker));
  assert.equal(overview([r]).ensemble.okfPublished, 1);
  assert.equal(overview([r]).ensemble.okfUnavailable, 1);
  const legacy = summarize({ ...run, version: 13 }, [limits], []);
  assert.equal(legacy.ensemble.snapshots, undefined);
  assert.equal(overview([legacy]).ensemble.okfPublished, undefined);
});

test("v12 / OKF snapshot requires an ancestor and current file, preserves provenance and refuses overwrite", (t) => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "pilot-knowledge-")));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: sandbox,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  const save = (text) => {
    writeFileSync(join(sandbox, "one.js"), text);
    git("add", "one.js");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  };
  git("init", "-q");
  save("let one = 1;");
  const commit = git("rev-parse", "HEAD");
  const blob = git("rev-parse", "HEAD:one.js");
  const now = Date.now();
  const record = {
    run: "r1",
    base: commit,
    commit,
    at: now,
    expires: now + 60000,
    method: "pinned",
    repaired: false,
    route: "solo",
    workers: 0,
    notes: [
      { file: "one.js", blob, author: "integrate", kind: "pattern", text: marker + " [unsafe](file:///tmp)" },
    ],
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE workflow_store(key TEXT PRIMARY KEY,value_json TEXT)");
  const key = "team-pilot/v12/project/" + createHash("sha256").update(JSON.stringify(sandbox)).digest("hex");
  db.prepare("INSERT INTO workflow_store VALUES (?,?)").run(
    key,
    JSON.stringify([record, { ...record, run: "r2", commit: "f".repeat(40) }])
  );
  const active = knowledge(db, sandbox, now);
  assert.deepEqual(active, [record]);
  assert.deepEqual(knowledge(db, sandbox, now + 60000), []);
  const dir = join(sandbox, "bundle");
  exportKnowledge(active, dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.throws(() => exportKnowledge(active, dir), /EEXIST/);
  const names = readdirSync(dir);
  assert.equal(names.length, 3);
  for (const name of names) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  const read = (n) => readFileSync(join(dir, n), "utf8");
  const index = read("index.md");
  assert.match(index, /okf_version: "0.3"/);
  assert.match(index, /Private Agent Ensemble knowledge/);
  const verification = names.find((n) => /^[a-f0-9]{24}\.md$/.test(n));
  const note = names.find((n) => n.endsWith("-1.md"));
  assert.ok(index.includes("(" + verification + ")") && index.includes("(" + note + ")"));
  assert.match(read(verification), /status: stable/);
  assert.match(read(verification), /by: agent-ensemble\/21/);
  assert.match(read(verification), /x-agent-ensemble-confidence: "recorded"/);
  assert.match(read(note), /x-agent-ensemble-confidence: "proposed"/);
  assert.ok(!read(verification).includes(marker));
  assert.match(read(note), /status: draft/);
  assert.ok(
    read(note).includes(blob) &&
      read(note).includes("    " + marker) &&
      read(note).includes("(" + verification + ")")
  );
  save("let one = 2;");
  assert.deepEqual(knowledge(db, sandbox, now)[0].notes, []);
});

test("v12 / message search is private, scoped to the requested project and completed posts", (t) => {
  const { dir, file } = fixture(t);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.prepare("UPDATE workflow_runs SET input_json=? WHERE run_id='run1'").run(JSON.stringify({ project: dir }));
  const event = { specversion: "1.0", id: "evt-1", data: { text: marker } };
  for (const [name, status] of [
    ["post.worker-0", "completed"],
    ["post.other", "failed"],
    ["inbox.worker-1", "completed"],
  ])
    db.prepare("INSERT INTO workflow_steps(run_id,name,status,result_json,started_at) VALUES (?,?,?,?,?)").run(
      "run1",
      name,
      status,
      JSON.stringify([event]),
      at(100)
    );
  assert.deepEqual(messages(db, dir, "run1", "Workflow-Text"), [event]);
  assert.deepEqual(messages(db, dir, "run1", "missing"), []);
  db.prepare("UPDATE workflow_runs SET workflow='agent-ensemble' WHERE run_id='run1'").run();
  assert.deepEqual(messages(db, dir, "run1", "Workflow-Text"), [event]);
  assert.throws(() => messages(db, tmpdir(), "run1"), /matching/);
  assert.throws(() => messages(db, dir, "other"), /matching/);
  const cli = fileURLToPath(new URL("../team-context.mjs", import.meta.url));
  assert.deepEqual(
    JSON.parse(
      execFileSync(
        process.execPath,
        [cli, "--db", file, "--project", dir, "--messages", "run1", "--search", "PRIVATE"],
        { encoding: "utf8" }
      )
    ),
    [event]
  );
  assert.ok(!JSON.stringify(report(file)).includes(marker));
});

test("v13 / audit exposes decisions and comparable time only, including failed contracts", () => {
  const commit = "a".repeat(40);
  const rows = [
    audit(
      "plan",
      {
        route: "investigate",
        assignments: [],
        decomposition: { proposed: 0, merged: 0, edges: 0, text: marker },
        forecast: { selected: 90, solo: 95, verification: 10, writer: 40, fanout: 40, text: marker },
        reserve: { writer: 1, review: 1, milliseconds: 0 },
      },
      10
    ),
    audit("context", { available: 7, planner: 2, writer: 1, notes: marker }),
    audit("finding.1", { index: 1, verdict: "concern", finding: marker }),
    audit("adapt", { added: 1, approved: 1, reason: "concern", question: marker }),
    audit("contract.verify-candidate.0", {
      index: 0,
      elapsedMs: 25,
      outcome: "failed",
      coupling: "shared",
      stage: "verify-candidate",
      text: marker,
    }),
    audit("challenge.0", { index: 0, count: 4, cases: [marker] }),
    audit(
      "verification.verify-repair",
      { stage: "verify-repair", method: "pinned", verdict: "passed", commit, checks: 1, failed: 0 },
      280
    ),
  ];
  const candidate = {
    ...run,
    version: 13,
    status: "completed",
    result_json: JSON.stringify({
      candidate: { commit },
      verification: { reports: [{ commit, status: "passed" }] },
    }),
  };
  const r = summarize(candidate, rows, []);
  assert.equal(r.coordination.verifiedAfterPlanMs, 270);
  assert.equal(r.coordination.forecast.selected, 90);
  assert.equal(r.coordination.findings.length, 1);
  assert.equal(r.coordination.contracts[0].outcome, "failed");
  assert.equal(r.coordination.challenges[0].count, 4);
  assert.equal(r.coordination.adaptation.added, 1);
  assert.equal(r.coordination.context.writer, 1);
  const stopped = summarize({ ...candidate, status: "stopped" }, rows, []);
  const [totals] = overview([r, stopped]).coordination;
  assert.equal(totals.settled, 2);
  assert.equal(totals.verified, 1);
  assert.equal(totals.timedForecasts, 1);
  assert.equal(totals.meanAbsoluteErrorMs, 89730);
  assert.equal(totals.firstContractFailures, 2);
  assert.equal(overview([stopped]).coordination[0].meanAbsoluteErrorMs, null);
  assert.ok(!JSON.stringify(totals).includes(marker));
  assert.equal(summarize({ ...candidate, status: "stopped" }, rows, []).coordination.verifiedAfterPlanMs, null);
  assert.ok(!JSON.stringify(r).includes(marker));
});

test("Agent Ensemble and historical runs share one journal without counting drills", (t) => {
  const { file } = fixture(t);
  const db = new DatabaseSync(file);
  try {
    const add = db.prepare("INSERT INTO workflow_runs SELECT ?,?,13,status,started_at,updated_at,ended_at,result_json,input_json FROM workflow_runs WHERE run_id='run1'");
    add.run("current", "agent-ensemble");
    add.run("sample", "agent-ensemble-routing-drill");
    add.run("parent", "agent-ensemble-batch");
  } finally {
    db.close();
  }
  assert.deepEqual(report(file).map((r) => r.run).sort(), ["current", "run1"]);
  assert.deepEqual(report(file, { drills: true }).map((r) => r.run).sort(), ["current", "run1", "sample", "test"]);
  assert.equal(overview(report(file)).coordination[0].source, "manual");
});

test("v15 / separate requests, dispatches, accepted work and recovery without emitting private reports", () => {
  const steps = [
    audit("limits", { memory:true }),
    audit("accepted.worker-0", { kind:"commit", commit:marker }),
    audit("accepted.worker-1-checkpoint-0", { kind:"checkpoint", summary:marker }),
    audit("recovery.a", { kind:"format", fields:[marker] }),
    audit("recovery.b", { kind:"format" }),
    audit("recovery.c", { kind:"transport" }),
    audit("recovery.d", { kind:"timeout" }),
    audit("corrected.a", { text:marker }),
    audit("dispatch.a", { ...dispatch, trigger:"correction" }),
    audit("recovered.c", { status:"returned" }),
    audit("recovered.d", { status:"exhausted" }),
    audit("exhausted.b", { detail:marker }),
  ];
  const r = summarize({ ...run, version:15 }, steps, []);
  const old = summarize({ ...run, version:14 }, [steps[0]], []);
  assert.deepEqual(r.ensemble.recovery, {correctionRequests:2, timeoutRequests:1, transportRequests:1, dispatched:1,
    correctedReports:1, resumedTurns:1, exhaustedCorrections:1, exhaustedTurns:1, acceptedCheckpoints:1, acceptedCommits:1});
  assert.equal(r.counts.corrections, 0);
  assert.equal(old.ensemble.recovery, undefined);
  assert.deepEqual(overview([r, old]).ensemble.recovery, { measuredRuns:1, ...r.ensemble.recovery });
  assert.doesNotMatch(JSON.stringify(r), new RegExp(marker));
});

test("v16 / report separates rejected alternatives, verified repairs and inherited evidence",()=>{
  const prior = summarize({...run,version:15},[audit("limits",{})],[]);
  const current = summarize({...run,version:16},[
    audit("limits",{}), audit("repair.first",{repeated:true,replan:true,replacement:true,finding:marker}),
    audit("resolved.second",{evidence:marker}), audit("disqualified.0",{}), audit("inherited.worker-4",{}),
    audit("linked.parent",{parent:marker}), audit("delivery.final",{criteria:4}),audit("finalRepair.0",{}),
  ],[]);
  const r=current.ensemble.recovery;
  for(const key of ["repairAttempts","verifiedRepairs","disqualifiedCandidates","repeatedFailures",
    "scopedReplans","replacements","inheritedCommits","linkedRecoveries","finalRepairs"]) assert.equal(r[key],1);
  assert.equal(overview([prior,current]).ensemble.recovery.verifiedCriteria,4);
  assert.doesNotMatch(JSON.stringify(current),new RegExp(marker));
});

test("v17 / permission waits, productive work and capability changes stay separate in mixed-version reports", () => {
  const prior = summarize({ ...run, version: 16 }, [audit("limits", {})], []);
  const current = summarize({ ...run, version: 17 }, [
    audit("limits", {}), audit("diagnosis.a", { cause: "approval-expired", command: marker }),
    audit("diagnosis.b", { cause: "timeout", strategy: "extend" }),
    audit("preflight.draft", { missing: 1 }), audit("preflight.review", { missing: 0 }),
    audit("rerouted.a", { cause: "capability", evidence: marker }),
    audit("rerouted.b", { cause: "timeout" }), audit("subdivision.b", { advisor: true }),
    audit("advisory.a", { status: "fallback" }), audit("pending.outage", { remaining: 8 }),
  ], []);
  const recovery = current.ensemble.recovery;
  assert.equal(prior.ensemble.recovery.diagnoses, undefined);
  assert.equal(recovery.diagnoses, 2);
  assert.equal(recovery.freshAttempts, 2);
  for (const key of ["expiredPermissions", "productiveExtensions", "capabilityGaps", "capabilityHandoffs",
    "subdivisions", "advisoryFallbacks", "recoveryPending"]) assert.equal(recovery[key], 1, key);
  const aggregate = overview([prior, current]);
  assert.equal(aggregate.ensemble.recovery.capabilityHandoffs, 1);
  assert.doesNotMatch(JSON.stringify([current, aggregate]), new RegExp(marker));
});
