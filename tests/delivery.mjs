// Agent responses and turn clocks are controlled. The T3 engine, workflow store,
// approval gates, interpreter, Git histories, merges and verification probes are real.
import "./profile.mjs";
import { fixture as activity } from "./activity-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { inventory } from "../lib/capabilities.mjs";

const source = (name) => pathToFileURL(realpathSync(resolve(process.argv[2], name))).href;
const workflow = process.argv[3] ?? fileURLToPath(new URL("../agent-ensemble.ts", import.meta.url));
const transport = source("evals/workflow-authoring/grade.ts");
// Only the evaluator's fake transport is made asynchronous. The workflow under
// test is unchanged. A barrier proves actual overlap instead of relying on time.
const hook = registerHooks({
  load(url, context, next) {
    if (url !== transport) return next(url, context);
    const raw = readFileSync(new URL(url), "utf8");
    const patched = raw.replace(
      "...agent(asked.get(turn.turnId)!),",
      "...(yield* Effect.promise(() => Promise.resolve(agent(asked.get(turn.turnId)!)))),"
    );
    assert.notEqual(raw, patched);
    return { shortCircuit: true, format: "module-typescript", source: patched };
  },
});
const { grade } = await import(transport);
hook.deregister();
const { Effect, Option } = await import(source("apps/server/src/workflows/api.ts"));
const normal = { difficulty: "routine", risk: "contained", confidence: "high", reason: "one file" };
const hard = { ...normal, difficulty: "complex", confidence: "low", reason: "ambiguous labels" };
const job = (file, assessment = normal, dependsOn = []) => ({
  role: "implementation", files: [file], task: "implement " + file, verify: "probe boundaries", dependsOn, assessment,
});
const plan = (jobs) => ({ output: {
  route: "team", assessment: normal, jobs, contract: "Strict identity checks", acceptance: "All boundaries hold",
} });
const checkpoint = { output: { status: "checkpoint", summary: "Inspect edge cases", commit: "", checks: [] } };
const clear = { output: { verdict: "clear", finding: "", evidence: "Checked the submitted tree and samples" } };
const timedOut = { ending: "stopped", detail: "it was not done after 10m" };
function interrupt(turn, state, path) {
  const projection = activity({ runId: turn.origin.runId, stage: turn.origin.step,
    threadId: turn.thread ?? "thread-" + turn.key, turnId: turn.key, state });
  if (path) {
    const db = new DatabaseSync(projection.path);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads(thread_id, payload_json, deleted_at)");
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,?,NULL)")
        .run(projection.threadId, JSON.stringify({ worktreePath: path }));
    } finally { db.close(); }
  }
  return timedOut;
}
const ready = (commit, response) => ({ output: {
  status: "ready", summary: "Checked the fixture", commit, ...(response ? { response } : {}),
  checks: [{ command: "probe", commit, result: "passed", evidence: response ?? "fixture passed" }],
} });
const verified = (turn, commit, status = "passed") => {
  assert.equal(turn.thread, undefined, "the final check needs a fresh session");
  assert.equal(turn.launch.workspace.baseRef, commit, "review must inspect the integrated SHA");
  return { output: {
    status, commit, summary: "Checked the integration",
    checks: [{ command: "candidate probe", files: status === "passed" ? [] : ["format"], result: status,
      evidence: status === "passed" ? "all assertions passed" : "format must be one" }],
  } };
};

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "ensemble-delivery-"));
  const prior = process.env.T3CODE_HOME;
  // Identical request keys intentionally have identical run IDs. Never share a
  // projection with the previous independent engine, even in one test process.
  process.env.T3CODE_HOME = join(root, "profile");
  mkdirSync(process.env.T3CODE_HOME, { mode: 0o700 });
  t.after(() => {
    process.env.T3CODE_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, "repo");
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  execFileSync("git", ["init", "-q", "-b", "main", project], { env });
  const git = (...args) => execFileSync("git", args, { cwd: project, env, encoding: "utf8" }).trim();
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const write = (parent, file, content) => {
    const index = { ...env, GIT_INDEX_FILE: join(root, "fixture-index") };
    const run = (args, input) =>
      execFileSync("git", args, { cwd: project, env: index, input, encoding: "utf8" }).trim();
    run(["read-tree", parent]);
    const blob = run(["hash-object", "-w", "--stdin"], content);
    run(["update-index", "--add", "--cacheinfo", "100644", blob, file]);
    return git("commit-tree", run(["write-tree"]), "-p", parent, "-m", file);
  };
  const combine = (left, right) =>
    git("commit-tree", git("merge-tree", "--write-tree", left, right), "-p", left, "-p", right, "-m", "join");
  return { project, base, git, write, combine };
}
const end = (w, id) => w.waitFor(id, (r) =>
  ["paused", "cancelled", "stopped", "completed", "skipped"].includes(r.status)).pipe(Effect.timeout("45 seconds"));
const evaluate = async (name, agent, check) => {
  const result = await grade(workflow, {
    id: name, source: "agent-ensemble", task: "delivery regression",
    scenarios: [{ name, agent, check: Effect.fn(check) }],
  });
  assert.deepEqual(result, []);
};
function* approve(w, world, input) {
  const { runId } = yield* w.start("agent-ensemble", {
    goal: "validate the agreed format", memory: false, competition: "off", confirmPlan: true, ...input,
  }, { idempotencyKey: "one-approved-request" });
  assert.equal(Option.getOrThrow(yield* world.asks(w, runId)), "approve-plan");
  // This only answers the synthetic evaluator. No real run or provider is connected.
  yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Proceed" }, { id: "fixture" });
  return yield* end(w, runId);
}
function* reconcile(w, label) {
  const { runId } = yield* w.start("agent-ensemble-watch", { scheduledAt: new Date().toISOString() },
    { idempotencyKey: label });
  const scan = yield* end(w, runId);
  assert.ok(["completed", "skipped"].includes(scan.status), scan.detail);
  return (yield* w.list()).filter((r) => r.workflow === "agent-ensemble");
}

// One agent has to repair two independent defects. While the advisory planner
// is stuck, a sibling finishes and unlocks another assignment. The author's
// dependent must wait for the repaired code to pass an independent diff check.
for (const mode of ["fresh planner", "exhausted advisory", "expired approval"]) {
  test("v17 / interrupted repair planning / " + mode, async (t) => {
    const { base, project, git, write, combine } = repository(t);
    const jobs = [job("choose.cjs", hard), job("left"), job("right", normal, ["job-2"]),
      job("index", normal, ["job-1"])];
    const advisory = Promise.withResolvers(), independent = Promise.withResolvers();
    const steps = [], planners = [], checks = [];
    let head, previous, owner, sibling, downstream, index, merged;
    const probe = (commit) => {
      const code = git("show", commit + ":choose.cjs");
      // The only source evaluated here is a synthetic function below.
      return execFileSync(process.execPath, ["--permission", "-e",
        code + ";console.log([choose(true, false), choose(false, true), choose(false, false)].join(','))"],
      { encoding: "utf8" }).trim();
    };
    const agent = async (turn) => {
      const s = turn.origin.step;
      steps.push(s);
      if (s === "plan") return plan(jobs);
      if (s === "worker-0") {
        owner = turn.model.instanceId;
        return checkpoint;
      }
      if (s === "worker-0-check-base") return clear;
      if (s === "worker-0-continue-0")
        return ready(head = write(base, "choose.cjs", "const choose = (ambiguous, mixed) => true"));
      if (s === "worker-1") {
        await advisory.promise;
        return ready(sibling = write(base, "left", "checked"));
      }
      if (s === "worker-2") {
        assert.equal(turn.launch.workspace.baseRef, sibling);
        downstream = write(sibling, "right", "checked");
        independent.resolve();
        return ready(downstream);
      }
      if (s.endsWith("-check-diff")) {
        assert.equal(turn.thread, undefined);
        assert.equal(turn.launch.workspace.baseRef, head);
        const actual = probe(head);
        checks.push([head, actual]);
        if (actual === "false,false,true") return clear;
        return { output: {
          verdict: "block", category: "defect", files: ["choose.cjs"],
          finding: actual.startsWith("true") ? "ambiguous input accepted" : "two mixed samples corroborate each other",
          evidence: "probe output " + actual, regression: "reject ambiguous and mixed inputs",
        } };
      }
      if (s.startsWith("worker-0-fix-2-replan")) {
        planners.push(turn);
        if (planners.length === 1) {
          advisory.resolve();
          await independent.promise;
        }
        if (mode === "expired approval" && planners.length === 1) return interrupt(turn, "cancelled");
        if (mode !== "expired approval" && (planners.length <= 2 || mode === "exhausted advisory")) return timedOut;
        return { output: { answer: "Reject both sources independently", evidence: "mixed samples agree" } };
      }
      if (s === "worker-0-fix-1" || s === "worker-0-fix-2") {
        assert.ok(turn.prompt.includes(head));
        assert.match(turn.prompt, /reject ambiguous and mixed inputs/);
        const second = s.endsWith("2");
        if (second) {
          assert.equal(turn.launch.workspace.baseRef, head);
          assert.notEqual(turn.model.instanceId, owner);
          assert.match(turn.prompt, /two mixed samples corroborate/);
          assert.ok(downstream, "independent chain must progress before recovery finishes");
        }
        previous = head;
        return ready(head = write(head, "choose.cjs",
          "const choose = (ambiguous, mixed) => !ambiguous" + (second ? " && !mixed" : "")));
      }
      if (s === "worker-3") {
        assert.equal(checks.at(-1)[1], "false,false,true");
        assert.equal(turn.launch.workspace.baseRef, head);
        return ready(index = write(head, "index", "ready"));
      }
      if (s === "integrate") {
        merged = combine(index, downstream);
        git("branch", "delivery", merged);
        return ready(merged);
      }
      assert.equal(s, "verify-candidate");
      assert.equal(probe(merged), "false,false,true");
      assert.equal(git("show", merged + ":index"), "ready");
      assert.equal(git("show", merged + ":right"), "checked");
      return verified(turn, merged);
    };
    await evaluate(mode, agent, function* (world) {
      const run = yield* world.server(Effect.fn(function* (w) { return yield* approve(w, world, { project }); }));
      assert.equal(run.status, "completed", run.detail + " " + steps.join(","));
      if (mode === "expired approval") {
        assert.equal(planners.length, 1, "a command approval timeout is not a stall");
        assert.ok(!steps.includes("worker-0-fix-2-replan-recover"));
      } else assert.equal(planners[1].thread, "thread-" + planners[0].key);
      assert.ok(planners.length <= 4, "only two fresh advisers in the approved defaults");
      if (mode === "fresh planner") {
        assert.equal(planners.length, 3);
        assert.equal(planners[2].thread, undefined);
        assert.equal(planners[2].launch.workspace.baseRef, previous);
        assert.ok(planners[2].prompt.includes(previous));
      }
      assert.equal(checks.length, 3);
      assert.equal(new Set(checks.map(([sha]) => sha)).size, 3);
      assert.equal(git("rev-parse", head + "^"), previous);
      for (const sha of [sibling, downstream, ...checks.map(([sha]) => sha)]) git("merge-base", "--is-ancestor", sha, merged);
      assert.equal(steps.filter((s) => s === "worker-1").length, 1);
      assert.equal(run.result.verification.reports.at(-1).commit, merged);
      assert.equal(git("rev-parse", "HEAD"), base);
      return [];
    });
  });
}

for (const mode of ["preventive safety", "preventive scope", "missing response", "block", "authorization", "unclassified"]) {
  test("v17 / base concern / " + mode, async (t) => {
    const { base, project, git, write, combine } = repository(t);
    const jobs = [job("rules", hard), job("peer")];
    const regression = "exercise the missing-record boundary";
    let rules, peer, candidate;
    const steps = [];
    const agent = (turn) => {
      const s = turn.origin.step;
      steps.push(s);
      if (s === "plan") return plan(jobs);
      if (s === "worker-0") return checkpoint;
      if (s === "worker-1") return ready(peer = write(base, "peer", "independent"));
      if (s === "worker-0-check-base") return { output: {
        category: mode === "authorization" ? "authorization" : mode.endsWith("scope") ? "scope" : "safety",
        verdict: mode === "block" ? "block" : "concern", preventive: mode !== "unclassified",
        files: ["rules"], finding: "Missing entries could be silently accepted",
        evidence: "The base has no validator", regression,
      } };
      if (s.startsWith("worker-0-continue-0")) {
        if (!s.includes("-correct")) assert.ok(turn.prompt.includes(regression));
        if (!rules) rules = write(base, "rules", "reject missing");
        return ready(rules, mode === "missing response" ? "" : "The missing record is rejected in the regression test");
      }
      if (s === "worker-0-check-diff") {
        assert.equal(turn.launch.workspace.baseRef, rules);
        assert.ok(turn.prompt.includes(regression), "forward the preventive check to independent diff review");
        assert.equal(git("show", rules + ":rules"), "reject missing");
        return clear;
      }
      if (s === "integrate") {
        candidate = combine(peer, rules);
        git("branch", "delivery", candidate);
        return ready(candidate);
      }
      assert.equal(s, "verify-candidate");
      return verified(turn, candidate);
    };
    await evaluate(mode, agent, function* (world) {
      yield* world.server(Effect.fn(function* (w) {
        const run = yield* approve(w, world, { project });
        assert.ok(peer, "the independent assignment must survive");
        if (mode.startsWith("preventive")) {
          assert.equal(run.status, "completed", run.detail);
          assert.ok(steps.includes("worker-0-check-diff"));
          assert.equal(run.result.verification.reports.at(-1).commit, candidate);
        } else {
          assert.equal(run.status, "stopped", run.detail);
          assert.doesNotMatch(run.detail, /recovery pending/);
          assert.equal((yield* reconcile(w, "boundary")).length, 1);
          if (mode === "missing response") assert.ok(rules);
          else assert.equal(rules, undefined, "a hard stop cannot be overridden by preventive=true");
          assert.equal(candidate, undefined);
        }
      }));
      return [];
    });
  });
}

for (const mode of ["two successors", "recheck after repair", "exhausted chain", "shared limit", "changed base"]) {
  test("v17 / stopped verifier / " + mode, async (t) => {
    const { base, project, git, write, combine } = repository(t);
    const jobs = [job("left"), job("right")];
    const recheck = mode === "recheck after repair";
    const steps = [], verifications = new Set(), runs = [];
    let left, right, head, delivered;
    const agent = (turn) => {
      const s = turn.origin.step;
      steps.push(s);
      if (s === "plan") return plan(jobs);
      if (s === "worker-0") return ready(left = write(base, "left", "preserved"));
      if (s === "worker-1") return ready(right = write(base, "right", "stable"));
      if (s === "integrate") {
        head = write(combine(left, right), "format", "zero");
        git("branch", "candidate", head);
        return ready(head);
      }
      if (s.startsWith("verify-candidate")) {
        verifications.add(turn.origin.runId);
        if (!recheck && (mode !== "two successors" || verifications.size < 3)) return timedOut;
        assert.equal(git("show", head + ":format"), "zero");
        return verified(turn, head, "failed");
      }
      if (s === "repair-integration") {
        assert.ok(turn.prompt.includes(head));
        assert.match(turn.prompt, /format must be one/);
        delivered = write(head, "format", "one");
        git("branch", "corrected", delivered);
        return ready(delivered);
      }
      if (recheck && !runs.length && s.startsWith("verify-repair")) return timedOut;
      assert.equal(s, "verify-repair");
      assert.equal(git("show", delivered + ":format"), "one");
      assert.equal(git("show", delivered + ":left"), "preserved");
      assert.equal(git("show", delivered + ":right"), "stable");
      return verified(turn, delivered);
    };
    await evaluate(mode, agent, function* (world) {
      const maxDispatches = mode === "shared limit" ? 6 : 36;
      const first = yield* world.server(Effect.fn(function* (w) {
        return yield* approve(w, world, { project, budget: { maxDispatches },
          recovery: { fresh: 0, successors: recheck ? 1 : 2 } });
      }));
      assert.equal(first.status, "stopped", first.detail);
      runs.push(first.runId);
      if (mode === "changed base") git("commit", "--allow-empty", "-qm", "scope changed");
      let last = first;
      // Restart T3 between every handoff. A second scan must not create another
      // child for this parent, even when the first child also timed out.
      for (let pass = 1; pass <= 3; pass++) {
        const observed = yield* world.server(Effect.fn(function* (w) {
          const list = yield* reconcile(w, "scan" + pass);
          const unseen = list.filter((r) => !runs.includes(r.runId));
          assert.ok(unseen.length <= 1, "overlapping successors");
          if (!unseen.length) return null;
          return yield* end(w, unseen[0].runId);
        }));
        if (!observed) break;
        runs.push(observed.runId);
        last = observed;
      }
      const all = yield* world.server(Effect.fn(function* (w) { return yield* reconcile(w, "rescan"); }));
      assert.equal(all.length, runs.length, "reconciling settled work is idempotent");
      assert.ok(steps.length <= maxDispatches, "recovery must preserve prior dispatch spending");
      for (const name of ["plan", "worker-0", "worker-1", "integrate"])
        assert.equal(steps.filter((s) => s === name).length, 1, "replayed " + name);
      if (mode === "two successors" || recheck) {
        assert.equal(runs.length, recheck ? 2 : 3, last.detail);
        assert.equal(last.status, "completed", last.detail);
        assert.equal(last.result.predecessor, runs.at(-2));
        if (recheck) {
          assert.equal(steps.filter((s) => s === "verify-candidate").length, 1);
          assert.equal(steps.filter((s) => s === "repair-integration").length, 1);
          assert.equal(steps.filter((s) => s === "verify-repair").length, 2);
          assert.equal(last.result.candidate.commit, delivered);
          assert.equal(last.result.repairs.length, 1);
        }
        assert.equal(last.result.goal, "validate the agreed format");
        assert.equal(last.result.base, base);
        assert.deepEqual(last.result.workers.map((w) => w.commit), [left, right]);
        assert.deepEqual(last.result.verification.reports.map((r) => [r.commit, r.status]),
          [[head, "failed"], [delivered, "passed"]]);
        for (const prior of [left, right, head]) git("merge-base", "--is-ancestor", prior, delivered);
      } else {
        assert.equal(last.status, "stopped", last.detail);
        assert.doesNotMatch(last.detail, /recovery pending/);
        assert.equal(delivered, undefined);
        if (mode === "exhausted chain") assert.equal(runs.length, 3);
        if (mode === "changed base") {
          assert.equal(verifications.size, 1);
          assert.match(last.detail, /boundar|scope|checkout|base/i);
        }
        if (mode === "shared limit") assert.match(last.detail, /budget|dispatch/i);
      }
      return [];
    });
  });
}

for (const mode of ["productive", "stalled", "repeated", "saved commit", "replacement SHA", "dirty", "denied", "pending", "cancelled"]) {
  test("v17 / diagnosis / " + mode, async (t) => {
    const { base, project, git, write, combine } = repository(t);
    const jobs = [{ ...job("primary"), seconds: 12500 }, job("other")];
    let primary, other, candidate, initial;
    const seen = [];
    // Synthetic repository only. No real T3 child or project checkout is used.
    const tree = join(project, "..", "projection-tree");
    const saved = mode === "saved commit" || mode === "replacement SHA";
    const recordedTree = saved || ["repeated", "dirty"].includes(mode);
    if (recordedTree) {
      if (saved) primary = write(base, "primary", "retained");
      git("worktree", "add", "--quiet", "--detach", tree, primary ?? base);
      if (mode === "dirty") writeFileSync(join(tree, "scratch"), "incomplete");
    }
    const agent = (turn) => {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return plan(jobs);
      if (s === "worker-0") {
        initial = turn;
        if (mode === "productive") primary = write(base, "primary", "retained");
        if (recordedTree) return interrupt(turn, "repeated", tree);
        return interrupt(turn, mode);
      }
      if (s === "worker-1") return ready(other = write(base, "other", "independent"));
      if (s.startsWith("worker-0-extend-")) {
        assert.equal(turn.thread, "thread-" + initial.key);
        return s.endsWith("-1") ? interrupt(turn, "productive") : ready(primary);
      }
      if (s === "worker-0-diagnose") {
        assert.notEqual(turn.model.instanceId, initial.model.instanceId);
        assert.match(turn.prompt, /independent reproduction/i);
        return { output: { answer: "Batch by stable record ID", evidence: "single-record probe succeeds" } };
      }
      if (s === "worker-0-fresh-1") {
        assert.equal(turn.thread, undefined);
        assert.notEqual(turn.model.instanceId, initial.model.instanceId);
        if (saved) {
          assert.equal(turn.launch.workspace.baseRef, primary);
          assert.ok(turn.prompt.includes(primary));
          assert.match(turn.prompt, /do not edit or recommit/i);
          // A different, otherwise plausible direct child would satisfy ordinary
          // Git ancestry and path checks. Report-only recovery must reject it.
          if (mode === "replacement SHA") return ready(write(base, "primary", "invented"));
        } else {
          assert.equal(turn.launch.workspace.baseRef, base);
          assert.match(turn.prompt, /Batch by stable record ID/);
          primary = write(base, "primary", "retained");
        }
        return ready(primary);
      }
      if (s === "integrate") {
        candidate = combine(primary, other);
        git("branch", "delivery", candidate);
        return ready(candidate);
      }
      assert.equal(s, "verify-candidate");
      assert.equal(git("show", candidate + ":primary"), "retained");
      return verified(turn, candidate);
    };
    await evaluate(mode, agent, function* (world) {
      yield* world.server(Effect.fn(function* (w) {
        const run = yield* approve(w, world, { project });
        assert.ok(other);
        assert.equal(seen.filter((s) => s === "worker-1").length, 1);
        assert.ok(!seen.includes("worker-0-recover"), "do not blindly replay the same failed action");
        if (["productive", "repeated", "saved commit"].includes(mode)) {
          assert.equal(run.status, "completed", run.detail);
          assert.equal(run.result.verification.reports.at(-1).commit, candidate);
          assert.equal(seen.filter((s) => s.startsWith("worker-0-extend-")).length, mode === "productive" ? 2 : 0);
          assert.equal(seen.includes("worker-0-diagnose"), mode === "repeated");
          assert.equal(seen.includes("worker-0-fresh-1"), mode !== "productive");
          git("merge-base", "--is-ancestor", primary, candidate);
        } else {
          assert.equal(run.status, "stopped", run.detail);
          assert.doesNotMatch(run.detail, /recovery pending/);
          assert.equal((yield* reconcile(w, "boundary")).length, 1);
          assert.equal(candidate, undefined);
          assert.equal(seen.filter((s) => s.startsWith("worker-0")).length, mode === "replacement SHA" ? 2 : 1);
          if (mode === "replacement SHA") assert.match(run.detail, /commit|candidate|report|SHA/i);
          if (mode === "dirty") assert.equal(readFileSync(join(tree, "scratch"), "utf8"), "incomplete");
        }
      }));
      return [];
    });
  });
}

// Receipts describe laboratory capabilities in the ephemeral profile. An agent
// response is deliberately insufficient to grant a capability or human review.
for (const mode of ["unavailable", "late mismatch", "successor exclusion", "wrong evidence", "cancel"]) {
  test("v17 / capability preflight / " + mode, async (t) => {
    const { base, project, git, write, combine } = repository(t);
    const folder = join(process.env.T3CODE_HOME, "agent-ensemble");
    mkdirSync(folder, { mode: 0o700 });
    const { host, at } = await inventory();
    const targets = [
      ["antigravity", "gemini-4-neon"], ["codex", "gpt-6.3-astra"],
    ];
    const capability = "audio-understanding";
    const receipts = targets.map(([instanceId, model]) => ({
      instanceId, model, capability: mode === "unavailable" ? "transcription" : capability,
      via: "tool", tool: "fixture-evaluator", probe: "fixture-v1", checkedAt: at, expiresAt: at + 600000,
      sha256: createHash("sha256").update("synthetic audio receipt").digest("hex"),
    }));
    const configure = (available) => writeFileSync(join(folder, "capabilities.json"),
      JSON.stringify({ version: 1, host, receipts: available }), { mode: 0o600 });
    const linked = mode === "successor exclusion";
    const clean = join(project, "..", "clean-capability-checkout");
    if (linked || mode==="late mismatch") git("worktree","add","--quiet","--detach",clean,base);
    configure(linked ? receipts.slice(0, 1) : receipts);
    const jobs = [{ ...job("intervals"), capabilities: [capability] }, job("census")];
    const turns = [], owners = [];
    let intervals, census, head;
    const agent = (turn) => {
      const s = turn.origin.step;
      turns.push(s);
      if (s === "plan") {
        const result = plan(jobs);
        result.output.acceptance = "Direct listening covers every interval";
        return result;
      }
      if (s === "worker-1") return ready(census = write(base, "census", "two records"));
      if (s.startsWith("worker-0")) {
        assert.ok(turn.prompt.includes("fixture-evaluator"));
        owners.push(turn.model.instanceId);
        if ((mode === "late mismatch" || linked) && owners.length === 1) interrupt(turn,"submitted",clean);
        if ((mode === "late mismatch" || linked) && owners.length === 1) return { output: {
          status: "blocked", commit: "", checks: [], unavailableCapability: capability, untouched: true,
          summary: "No compatible input in the current session",
        } };
        const result = ready(intervals = write(base, "intervals", "two records"));
        result.output.checks[0].methods = [capability];
        return result;
      }
      if (s === "integrate") {
        head = combine(intervals, census);
        git("branch", "delivery", head);
        return ready(head);
      }
      assert.ok(s.startsWith("verify-candidate"), s);
      if (!s.includes("correct")) {
        assert.equal(turn.launch.workspace.baseRef, head);
        assert.ok(targets.some(([id, m]) => id === turn.model.instanceId && m === turn.model.model));
      }
      return { output: {
        status: "passed", summary: "verified both", commit: head,
        checks: [{ command: "review", result: "passed", evidence: "two fixture records", files: [],
          methods: mode === "wrong evidence" ? ["transcription"] : [capability] }],
      } };
    };
    await evaluate(mode, agent, function* (world) {
      return yield* world.server(Effect.fn(function* (w) {
        const { runId } = yield* w.start("agent-ensemble", {
          goal: "Review every interval", competition: "off", project, memory: false,
          confirmPlan: true, recovery: { successors: linked ? 1 : 0 },
        }, { idempotencyKey: "capabilities" });
        assert.equal(Option.getOrThrow(yield* world.asks(w, runId)), "approve-plan");
        const card = (yield* w.questions)[0].request.data;
        assert.deepEqual(turns, ["plan"]);
        assert.ok(card.body.includes(capability));
        if (mode === "unavailable") assert.match(card.body, /unavailable|blocked/i);
        else assert.equal(card.assigned[0].instanceId, "antigravity");
        if (mode === "cancel") yield* w.cancel(runId);
        else yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Proceed" }, { id: "synthetic" });
        let run = yield* end(w, runId);
        if (linked) {
          assert.equal(run.status, "stopped", run.detail);
          assert.match(run.detail, /recovery pending/);
          // A second model has just gained a tool. The first model's positive
          // probe is still present, but it reported missing access in this job.
          configure(receipts);
          const list = yield* reconcile(w, "new-route");
          assert.equal(list.length, 2);
          run = yield* end(w, list.find((r) => r.runId !== runId).runId);
          assert.equal(turns.filter((s) => s === "worker-1").length, 1);
        }
        if (mode === "cancel") {
          assert.equal(run.status, "cancelled");
          assert.equal((yield* reconcile(w, "cancelled")).length, 1);
          assert.deepEqual(turns, ["plan"]);
        } else if (mode === "late mismatch" || linked) {
          assert.equal(run.status, "completed", run.detail);
          assert.deepEqual(owners, ["antigravity", "codex"]);
          assert.equal(run.result.verification.reports.at(-1).commit, head);
        } else {
          assert.equal(run.status, "stopped", run.detail);
          assert.ok(census, "independent assignments should continue");
          if (mode === "unavailable") {
            assert.equal(owners.length, 0);
            assert.equal(head, undefined);
          } else {
            assert.ok(turns.includes("verify-candidate"));
            assert.match(run.detail, /method|modalit|evidence|coverage/i);
          }
        }
        return [];
      }));
    });
  });
}

test("v17 / supervisor reports an active nested permission once without starting agents", async (t) => {
  const { base, project, write } = repository(t);
  const waiting = Promise.withResolvers(), release = Promise.withResolvers(), other = Promise.withResolvers();
  const seen = [];
  const agent = async (turn) => {
    const s = turn.origin.step;
    seen.push(s);
    if (s === "plan") return plan([job("owner"), job("sibling")]);
    if (s === "worker-1") {
      const result = ready(write(base, "sibling", "independent"));
      other.resolve();
      return result;
    }
    assert.equal(s, "worker-0");
    const result = interrupt(turn, "pending");
    waiting.resolve();
    await release.promise;
    return result;
  };
  await evaluate("active approval monitor", agent, function* (world) {
    return yield* world.server(Effect.fn(function* (w) {
      const { runId } = yield* w.start("agent-ensemble", {
        project, goal: "build two files", memory: false, competition: "off", confirmPlan: false,
      }, { idempotencyKey: "permission" });
      try {
        yield* Effect.promise(() => Promise.all([waiting.promise, other.promise])).pipe(Effect.timeout("30 seconds"));
        for (const key of ["first", "again"]) {
          const scan = yield* w.start("agent-ensemble-watch", { scheduledAt: new Date().toISOString() },
            { idempotencyKey: key });
          const result = yield* end(w, scan.runId);
          if (key === "first") {
            assert.equal(result.status, "completed", result.detail);
            const requests = result.result.filter((event) => event.action === "permission");
            assert.equal(requests.length, 1);
            assert.equal(requests[0].id, runId);
            assert.equal(requests[0].stage, "worker-0");
            assert.ok(!JSON.stringify(result.result).includes("secret"), "no command or output text in the notice");
          } else assert.equal(result.status, "skipped", "pending approval must not trigger a second notice");
        }
      } finally {
        release.resolve();
      }
      const run = yield* end(w, runId);
      assert.equal(run.status, "stopped", run.detail);
      assert.deepEqual(seen.sort(), ["plan", "worker-0", "worker-1"]);
      return [];
    }));
  });
});

// Substitute only the inventory's memory facts. Real provider reservations,
// T3 store transactions, wakeups, handoff and Git verification run unchanged.
test("v17 / memory leases serialize two otherwise independent GPU jobs",async t=>{
  const {project,base,git,write,combine}=repository(t);
  const directory=mkdtempSync(join(tmpdir(),"ensemble-memory-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file=join(directory,"memory.ts");
  const code=readFileSync(workflow,"utf8")
    .replaceAll('"./lib/okf.mjs"',JSON.stringify(new URL("../lib/okf.mjs",import.meta.url).href))
    .replaceAll('"./lib/activity.mjs"',JSON.stringify(new URL("../lib/activity.mjs",import.meta.url).href))
    .replace('"./lib/capabilities.mjs"','"./memory.mjs"');
  writeFileSync(file,code);
  writeFileSync(join(directory,"memory.mjs"),[
    'export * from '+JSON.stringify(new URL("../lib/capabilities.mjs",import.meta.url).href)+';',
    'export const memoryAvailableMiB=()=>12000;',
    'export const assess=()=>({ok:true,paths:["GPU fixture"],memoryMiB:8000});',
    'export const planningReport=()=>"synthetic GPU";',
    'export const inventory=async()=>({});'
  ].join("\n"));
  const outputs=[];
  let active=0,peak=0,candidate;
  const agent=async turn=>{
    const stage=turn.origin.step;
    if(stage==="plan") return plan(["one","two"].map(f=>({...job(f),capabilities:["gpu"]})));
    if(stage.startsWith("worker-")){
      const file=stage.endsWith("-0")?"one":"two";
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setTimeout(resolve,500));
      const result=write(base,file,"verified");
      outputs.push(result);
      active--;
      return ready(result);
    }
    if(stage==="integrate"){
      candidate=combine(...outputs);
      git("branch","assembled",candidate);
      return ready(candidate);
    }
    return verified(turn,candidate);
  };
  const check=Effect.fn(function* (world){
    return yield* world.server(Effect.fn(function* (w){
      const {runId}=yield* w.start("agent-ensemble",{project,goal:"Two independent files",competition:"off",
        confirmPlan:false,memory:false},{idempotencyKey:"memory"});
      const run=yield* end(w,runId);
      assert.equal(run.status,"completed",run.detail);
      assert.equal(outputs.length,2);
      assert.equal(peak,1);
      const steps=(yield* w.get(runId)).steps;
      assert.ok(steps.some(s=>s.name.startsWith('capacity-wait.worker-')));
      assert.equal(steps.filter(s=>s.name.startsWith("audit.dispatch.worker-") && s.result.reservedMiB===8000).length,2);
      return [];
    }));
  });
  assert.deepEqual(await grade(file,{id:"gpu",source:"agent-ensemble",task:"two jobs",scenarios:[{name:"reservations",agent,check}]}),[]);
});

for (const mode of ["quota after refusal","refusal on backup"]) {
  test("v17 / provider fallback / "+mode,async t=>{
    const {project,base,write}=repository(t);
    const seen=[];
    const agent=turn=>{
      const s=turn.origin.step;
      seen.push(s);
      if(s==="plan")return plan([job("a"),job("b")]);
      if(s==="worker-1")return ready(write(base,"b","independent"));
      if(s==="worker-0"){
        if(mode==="quota after refusal")interrupt(turn,"denied");
        return {ending:"failed",detail:"failed: quota_exhausted"};
      }
      if(s==="worker-0-backup-1")return interrupt(turn,"denied");
      throw Error("Unexpected continuation after refusal "+s);
    };
    await evaluate(mode,agent,function*(world){
      yield* world.server(Effect.fn(function*(w){
        const result=yield* approve(w,world,{project});
        assert.equal(result.status,"stopped");
        assert.match(result.detail,/permission/i);
        assert.equal(seen.includes("worker-0-backup-1"),mode==="refusal on backup");
        assert.ok(!seen.includes("worker-0-recover"));
        assert.equal((yield* reconcile(w,"refusal")).length,1);
      }));
      return [];
    });
  });
}
