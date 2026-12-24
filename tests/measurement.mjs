// Local, deterministic checks with temporary stores. No workflow or provider calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, chmodSync, readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { measure } from "../pilot-time.mjs";
import { attention } from "../measurement/attention.mjs";
import { summary } from "../measurement/summary.mjs";
import { fieldPair } from "../measurement/field.mjs";

const assessment = { difficulty: "complex", confidence: "high", risk: "contained" };

const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), "timing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = "d".repeat(40);
  const runs = {};
  for (const route of ["solo", "team"]) {
    runs[route] = {
      run: route,
      route,
      workflow: "team-pilot",
      version: 12,
      approvedPlan: { assignments: [{ assessment: { ...assessment } }] },
      status: "completed",
      projectKey: "project",
      verified: true,
      ended: "2026-12-23",
      candidate,
      verification: [{ commit: candidate, verdict: "passed", method: "pinned" }],
      repairs: 0,
      elapsedMs: 92000,
      steps: [{ turns: [{ usage: { input: 7, output: 2, cachedInput: 5 }, note: "PRIVATE" }] }],
      private: "PRIVATE",
    };
  }
  let ts = 500;
  const call = (...args) => measure(args, { root, now: () => ts, lookup: (id) => runs[id] });
  const add = (n, amount, kind = "review") => {
    call("start", n, kind);
    ts += amount;
    return call("stop", n);
  };
  const pair = (a = 15, b = 32) => {
    for (const [k, time] of [
      ["solo", a],
      ["team", b],
    ]) {
      add(k, time);
      call("finish", k, k);
    }
  };
  return {
    root,
    runs,
    call,
    add,
    pair,
    set: (v) => {
      ts = v;
    },
  };
};

test("Both the pinned and the 15 withheld checks pass on the integrated implementation", () => {
  const run = (f) =>
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../benchmark/b23/" + f + ".mjs", import.meta.url)),
        fileURLToPath(new URL("../measurement/", import.meta.url)),
      ],
      { encoding: "utf8" },
    );
  run("check");
  const results = JSON.parse(run("holdout"));
  assert.equal(results.length, 15);
  assert.deepEqual(
    results.filter((r) => !r.pass),
    [],
  );
  run("specialist-probe");
});
test("Interval unions agree with a discrete clock across 500 reproducible sequences", () => {
  let seed = 23;
  const random = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i < 500; i++) {
    const spans = Array.from({ length: 1 + random(22) }, () => {
      const startMs = random(20);
      return { startMs, endMs: startMs + random(11), kind: random(3) ? "review" : "steering" };
    });
    const count = (kind) =>
      Array.from({ length: 30 }, (_, j) =>
        spans.some((s) => (!kind || s.kind === kind) && s.startMs <= j && j < s.endMs),
      ).filter(Boolean).length;
    assert.deepEqual(attention(spans), { steeringMs: count("steering"), reviewMs: count("review"), activeMs: count() });
  }
});
test("Periodic steering and review exclude the wait, preserve a real zero and keep storage private", (t) => {
  const { root, call, add, set } = fixture(t);
  assert.deepEqual(add("alpha", 5, "steering").recorded, { steeringMs: 5, reviewMs: 0, activeMs: 5 });
  set(10000);
  assert.deepEqual(add("alpha", 8).recorded, { steeringMs: 5, reviewMs: 8, activeMs: 13 });
  assert.equal(add("beta", 0).recorded.activeMs, 0);
  const dir = join(root, "team-pilot", "attention");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir), ["sessions.sqlite"]);
  assert.equal(statSync(join(dir, "sessions.sqlite")).mode & 0o777, 0o600);
  chmodSync(dir, 0o755);
  assert.throws(() => call("show", "alpha"), /private/);
});
test("Open intervals survive restart, cannot be double-booked and can be discarded", (t) => {
  const { call, set } = fixture(t);
  assert.equal(call("start", "alpha", "review").state, "review");
  assert.throws(() => call("finish", "alpha", "solo"), /Stop/);
  assert.throws(() => call("stop", "bravo"));
  assert.throws(() => call("start", "alpha", "steering"));
  assert.throws(() => call("start", "bravo", "review"));
  set(1);
  assert.throws(() => call("stop", "alpha"), /Clock/);
  assert.equal(call("show", "alpha").recorded.activeMs, null);
  assert.equal(call("discard", "alpha").recorded.activeMs, null);
  assert.throws(() => call("discard", "alpha"));
});
test("Verified matched runs retain negative savings, no raw fields, and no reuse", (t) => {
  const { call, pair, add } = fixture(t);
  pair();
  const result = call("compare", "solo", "team");
  assert.equal(result.team.savedMs, -17);
  assert.equal(result.solo.savedMs, null);
  assert.equal(result.team.delivery.elapsedMs, 92000);
  assert.equal(result.team.usage.input, 7);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|project|commit/);
  assert.throws(() => call("start", "team", "review"));
  add("second", 10);
  assert.throws(() => call("finish", "second", "team"), /linked/);
  assert.throws(() => call("compare", "team", "solo"));
});
test("No savings without two completed observations and verified matching commits", (t) => {
  const { call, pair, runs } = fixture(t);
  pair(12, 0);
  const saved = () => call("compare", "solo", "team").team.savedMs;
  assert.equal(saved(), 12);
  runs.solo.verification = [];
  assert.equal(saved(), null);
  runs.solo.verification = runs.team.verification;
  runs.team.status = "stopped";
  assert.equal(saved(), null);
  runs.team.status = "completed";
  runs.team.candidate = "f".repeat(40);
  assert.equal(saved(), null);
  runs.team.projectKey = "different";
  assert.throws(saved, /same project/);
});
test("Missing observations, incomplete runs, drills and invalid names fail safely", (t) => {
  const { call, runs, add } = fixture(t);
  assert.throws(() => call("start", "../invalid", "review"));
  assert.throws(() => call("start", "x", "idle"));
  call("start", "alpha", "review");
  call("discard", "alpha");
  assert.throws(() => call("finish", "alpha", "missing"));
  runs.solo.ended = null;
  assert.throws(() => call("finish", "alpha", "solo"));
  runs.solo.ended = "2026-12-23";
  runs.solo.workflow = "team-pilot-b23-drill";
  assert.throws(() => call("finish", "alpha", "solo"));
  runs.solo.workflow = "agent-ensemble";
  call("finish", "alpha", "solo");
  add("beta", 44);
  call("finish", "beta", "team");
  assert.equal(call("compare", "alpha", "beta").team.savedMs, null);
});
test("Overlapping reviews, failed verification and unknown tokens stay distinct", (t) => {
  const { runs } = fixture(t);
  runs.solo.steps[0].turns.push({});
  runs.solo.verification.push({ commit: runs.solo.candidate, verdict: "failed" });
  const result = summary(
    runs.solo,
    [
      { kind: "review", startMs: 5, endMs: 17 },
      { kind: "steering", startMs: 6, endMs: 10 },
    ],
    100,
  );
  assert.deepEqual(result.attention, { steeringMs: 4, reviewMs: 12, activeMs: 12 });
  assert.deepEqual(result.usage, { turns: 2, reported: 1, input: null, output: null, cachedInput: null });
  assert.equal(result.savedMs, null);
});
test("The CLI joins a private timer to real report rows without modifying the journal", (t) => {
  const { root } = fixture(t);
  mkdirSync(join(root, "userdata"));
  const path = join(root, "userdata", "statev2.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
 CREATE TABLE workflow_runs (run_id,workflow,version,status,started_at,updated_at,ended_at,result_json,input_json);
 CREATE TABLE workflow_steps (run_id,name,kind,attempts,status,thread_id,turn_id,started_at,ended_at,result_json);
 CREATE TABLE orchestration_v2_projection_runs (run_id,thread_id,ordinal,status,requested_at,completed_at,payload_json,provider_instance_id,provider);
 CREATE TABLE orchestration_v2_projection_run_attempts (run_id,thread_id,attempt_id,attempt_ordinal,status,provider_instance_id,provider);
 CREATE TABLE orchestration_v2_projection_provider_turns (run_attempt_id,thread_id,provider_turn_id,ordinal,started_at,completed_at,status,payload_json);`);
  const a = "2026-12-23T08:00:00Z",
    b = "2026-12-23T08:03:00Z";
  for (const route of ["solo", "team"]) {
    const commit = (route === "solo" ? "a" : "b").repeat(40);
    const value = JSON.stringify({
      route,
      candidate: { commit },
      verification: { reports: [{ commit, status: "passed" }] },
    });
    db.prepare("INSERT INTO workflow_runs VALUES(?,?,?,?,?,?,?,?,?)").run(
      route,
      route === "solo" ? "team-pilot" : "agent-ensemble",
      12,
      "completed",
      a,
      b,
      b,
      value,
      JSON.stringify({ project: "/PRIVATE", goal: "PRIVATE" }),
    );
    const audit = JSON.stringify({ schema: 1, method: "pinned", verdict: "passed", stage: "candidate", commit });
    db.prepare("INSERT INTO workflow_steps VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      route,
      "audit.plan",
      "step",
      1,
      "completed",
      null,
      null,
      a,
      a,
      JSON.stringify({
        schema: 1,
        route,
        assignments: [{ stage: "integrate", role: route, assessment, preferred: { provider: "test", model: "test" } }],
      }),
    );
    db.prepare("INSERT INTO workflow_steps VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      route,
      "audit.verification.candidate",
      "step",
      1,
      "completed",
      null,
      null,
      a,
      b,
      audit,
    );
  }
  db.close();
  const before = readFileSync(path);
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(new URL("../pilot-time.mjs", import.meta.url)), ...args], {
        env: { T3CODE_HOME: root },
        encoding: "utf8",
      }),
    );
  for (const n of ["solo", "team"]) {
    cli("start", n, "review");
    cli("stop", n);
    const result = cli("finish", n, n);
    assert.equal(result.delivery.verified, true);
    assert.equal(result.delivery.elapsedMs, 180000);
    assert.equal(result.savedMs, null);
  }
  const pair = cli("compare", "solo", "team");
  assert.equal(pair.team.savedMs, pair.solo.attention.activeMs - pair.team.attention.activeMs);
  assert.deepEqual(cli("pair", "example", "solo", "team", "--comparable"), pair);
  assert.deepEqual(cli("field", "example"), pair);
  assert.doesNotMatch(JSON.stringify(pair), /PRIVATE/);
  assert.deepEqual(readFileSync(path), before);
});

test("An untimed pair can be revisited after opt-in timing without touching the journal", (t) => {
  const { call, pair } = fixture(t);
  const initial = call("pair", "june", "solo", "team");
  assert.deepEqual(initial.reasons, ["scope-unconfirmed"]);
  assert.equal(initial.solo.attention.activeMs, null);
  assert.equal(initial.team.savedMs, null);
  assert.equal(initial.timed, false);
  assert.equal(initial.elapsedDifferenceMs, null);
  const confirmed = call("pair", "june", "solo", "team", "--comparable");
  assert.equal(confirmed.matched, true);
  assert.equal(confirmed.elapsedDifferenceMs, 0);
  assert.equal(confirmed.team.savedMs, null);
  assert.deepEqual(call("field", "june"), confirmed);
  pair(44, 0);
  const measured = call("field", "june");
  assert.equal(measured.team.savedMs, 44);
  assert.equal(measured.timed, true);
  assert.equal(measured.solo.attention.reviewMs, 44);
  assert.doesNotMatch(JSON.stringify(measured), /PRIVATE|candidate|\.sqlite/);
  assert.throws(() => call("pair", "july", "solo", "team", "--comparable"), /already enrolled/);
  assert.throws(() => call("pair", "june", "solo", "other"), /already in use/);
});
test("Unconfirmed scope, risk, difficulty, confidence, method, version or missing assessment block savings", (t) => {
  const { call, pair, runs } = fixture(t);
  pair();
  const baseline = call("pair", "a", "solo", "team");
  assert.equal(baseline.team.savedMs, null);
  const original = runs.team;
  for (const [key, value] of [
    ["risk", "high"],
    ["difficulty", "routine"],
    ["confidence", "low"],
  ]) {
    runs.team = { ...original, approvedPlan: { assignments: [{ assessment: { ...assessment, [key]: value } }] } };
    const result = call("compare", "solo", "team");
    assert.ok(result.reasons.includes(key + "-mismatch"));
    assert.equal(result.team.savedMs, null);
    assert.equal(result.elapsedDifferenceMs, null);
  }
  for (const delta of [
    { version: 11 },
    { approvedPlan: null },
    { verification: [{ ...original.verification[0], method: "independent-agent" }] },
  ]) {
    runs.team = { ...original, ...delta };
    assert.equal(call("compare", "solo", "team").team.savedMs, null);
  }
  runs.team = {
    ...original,
    approvedPlan: {
      assignments: [...original.approvedPlan.assignments, { assessment: { ...assessment, risk: "high" } }],
    },
  };
  assert.equal(call("compare", "solo", "team").team.assessment.risk, "high");
  assert.equal(call("compare", "solo", "team").matched, false);
});
test("Failed deliveries keep actual effort, unknown route and rework visible", (t) => {
  const { runs, call, pair } = fixture(t);
  pair(17, 39);
  Object.assign(runs.team, { status: "stopped", verified: false, route: "undecided", repairs: 1 });
  const result = call("pair", "failure", "solo", "team", "--comparable");
  assert.equal(result.team.status, "stopped");
  assert.equal(result.team.delivery.repairs, 1);
  assert.equal(result.team.attention.activeMs, 39);
  assert.equal(result.team.savedMs, null);
  assert.equal(result.elapsedDifferenceMs, null);
  assert.ok(result.reasons.includes("unverified-delivery"));
  assert.ok(result.reasons.includes("route-mismatch-or-missing"));
});
test("Wrong projects, duplicate runs, active work and named drills cannot be enrolled", (t) => {
  const { runs, call } = fixture(t);
  const original = runs.team;
  assert.throws(() => call("pair", "abc", "solo", "solo"));
  assert.throws(() => call("pair", "abc", "team", "solo"));
  for (const change of [{ ended: null }, { projectKey: "different" }, { workflow: "team-pilot-test-drill" }]) {
    runs.team = { ...original, ...change };
    assert.throws(() => call("pair", "abc", "solo", "team"));
    assert.throws(() => call("field", "abc"), /Unknown field/);
  }
  assert.throws(() => fieldPair(runs.solo, runs.solo));
  runs.team = original;
  assert.equal(call("pair", "abc", "solo", "team", "--comparable").matched, true);
});
