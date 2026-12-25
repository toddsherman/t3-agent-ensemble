// Agent responses and turn clocks are controlled. The T3 engine, workflow store,
// approval gates, interpreter, Git histories, merges and verification probes are real.
import "./profile.mjs";
import { fixture as activity, decide } from "./activity-fixture.mjs";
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
// The fake transport is asynchronous so a barrier can prove actual overlap.
// Keep older definitions registered when testing upgrades across server lifetimes,
// as the normal T3 workflow directory does. The engine and store are unchanged.
const hook = registerHooks({
  load(url, context, next) {
    if (url !== transport) return next(url, context);
    const raw = readFileSync(new URL(url), "utf8");
    const patched = raw.replace(
      "...agent(asked.get(turn.turnId)!),",
      "...(yield* Effect.promise(() => Promise.resolve(agent(asked.get(turn.turnId)!)))),"
    );
    assert.notEqual(raw, patched);
    const multi=patched.replace("engine(loaded)", "engine([...definitions.filter(d=>!loaded.some(x=>x.name===d.name&&x.version===d.version)),...loaded])");
    assert.notEqual(patched,multi);
    return { shortCircuit: true, format: "module-typescript", source: multi };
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
    .replace(/"\.\/lib\/(delivery|batches|coordination|packets|continuity)\.mjs"/g,(_,n)=>JSON.stringify(new URL("../lib/"+n+".mjs",import.meta.url).href))
    .replaceAll('"./lib/okf.mjs"',JSON.stringify(new URL("../lib/okf.mjs",import.meta.url).href))
    .replaceAll('"./lib/activity.mjs"',JSON.stringify(new URL("../lib/activity.mjs",import.meta.url).href))
    .replace('"./lib/capabilities.mjs"','"./memory.mjs"');
  writeFileSync(file,code);
  writeFileSync(join(directory,"memory.mjs"),[
    'export * from '+JSON.stringify(new URL("../lib/capabilities.mjs",import.meta.url).href)+';',
    'export const memoryAvailableMiB=()=>12000;',
    'export const assess=()=>({ok:true,expiresAt:Date.now()+3600000,paths:["GPU fixture"],memoryMiB:8000});',
    'export const planningReport=()=>"synthetic GPU";',
    'export const inventory=async()=>({at:Date.now()});'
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

// The transport injects admission failures only. Real commits, T3's approval,
// scheduler, store, fences, restart, ancestry checks and verifier remain active.
for(const mode of ["mixed recovery","protected sibling"]) test("v18 / 13 assignments / "+mode,async t=>{
  const {base,project,git,write,combine}=repository(t);
  const sourcePin=write(base,"privacy.mjs","export const allowed=(code,body)=>code===404");
  const jobs=Array.from({length:13},(_,i)=>job("unit-"+i));
  jobs[4]={...job("privacy.mjs",hard),role:"migration",importCommit:sourcePin,staticGate:true,task:"Import unchanged. Apply a separate privacy correction if required."};
  jobs[5]={...job("inventory.mjs",hard),staticGate:true,task:"Implement safe output using an isolated fixture"};
  for(let i=8;i<12;i++)jobs[i]={...jobs[i],task:"Review shard "+(i-8)+" of 4. Emit gaps.json.",seconds:10500,assessment:i===8?hard:normal};
  jobs[12]=job("editorial",normal,["job-9","job-10","job-11","job-12"]);
  const dir=mkdtempSync(join(tmpdir(),"v18-injection-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const suite=join(dir,"injected.ts");
  const src=readFileSync(workflow,"utf8").replace(/"\.\/lib\/([a-z]+)\.mjs"/g,(_,n)=>JSON.stringify(new URL("../lib/"+n+".mjs",import.meta.url).href))
    .replace("    const parent = job.recoveryOf ?? stage;",`    if (!job.options.inherited) {
        if (["worker-9","worker-10"].includes(stage)) return {ok:false,recoverable:"resource",reason:"Temporary resource pressure"};
        if (stage==="worker-8-continue-0") return {ok:false,recoverable:"capability",reason:"Expired path"};
        if (/^worker-[45]-isolate-1$/.test(stage))return {ok:false,recoverable:"tool",reason:"Isolated test harness interrupted"};
      }
      const parent = job.recoveryOf ?? stage;`);
  assert.match(src,/Isolated test harness interrupted/);writeFileSync(suite,src);
  const accepted=new Map(),seen=[],cleared=new Set();let candidate,imported;
  const agent=turn=>{
    const s=turn.origin.step;seen.push(s);
    if(s==="plan")return plan(jobs);
    if(s==="worker-4-check-base"){
      imported=turn.launch.workspace.baseRef;
      assert.equal(git("show",imported+":privacy.mjs"),git("show",sourcePin+":privacy.mjs"));
      assert.ok(turn.prompt.includes("ONLY supplied evidence"));
      return {output:{verdict:"concern",category:"defect",finding:"Private body passes",evidence:"404 ignores body",files:["privacy.mjs"],regression:"reject 404 with body"}};
    }
    if(s==="worker-5-check-base")return {output:{verdict:"concern",category:mode==="protected sibling"?"authorization":"safety",kind:"unsafe-code",
      finding:"Predictable temporary name",evidence:"Link could redirect output",files:["inventory.mjs"],regression:"Ensure sentinel is unchanged"}};
    if(s==="worker-8-check-base"){
      assert.match(turn.prompt,/Do not emit gaps.json/);
      return {output:{verdict:"concern",category:"scope",kind:"ownership",artifact:"gaps.json",finding:"Two output owners",evidence:"Final union belongs to lead"}};
    }
    if(s==="worker-8")return checkpoint;
    if(s==="worker-8-continue-0"){
      assert.match(turn.prompt,/Do not emit gaps.json/);
      const head=write(base,"unit-8","8");accepted.set(8,head);return ready(head,"I emitted only shard 0");
    }
    if(s.endsWith("-check-diff")){
      if(s.includes("-isolate-"))cleared.add(s.split("-")[1]);
      return clear;
    }
    const m=/^worker-([45])-isolate-1(-release)?$/.exec(s);
    if(m){
      const i=+m[1];assert.ok(seen.includes("worker-"+i+"-check-base"));
      if(m[2]){
        assert.ok(cleared.has(m[1]));
        if(i===5)accepted.set(i,write(accepted.get(i),"inventory.mjs",'export const flags="wx", complete=true'));
        return ready(accepted.get(i));
      }
      assert.match(turn.prompt,/Never execute or import/);
      const parent=turn.launch.workspace.baseRef;
      if(i===4)assert.equal(parent,imported);
      const head=write(parent,jobs[i].files[0],i===4?'export const allowed=(code,body)=>code===404 && body===""':
        'export const flags="wx"');
      accepted.set(i,head);return ready(head);
    }
    if(/^worker-\d+$/.test(s)){
      const i=Number(s.slice(7));assert.ok(![4,5,8].includes(i));
      assert.ok(!accepted.has(i),"a successful writer was repeated");
      if(i===12) for(let n=8;n<12;n++)assert.ok(accepted.has(n));
      const head=write(turn.launch.workspace.baseRef,jobs[i].files[0],String(i));accepted.set(i,head);return ready(head);
    }
    if(s==="integrate"){
      assert.match(turn.prompt,/complete disjoint union/);
      assert.equal(accepted.size,13);candidate=[...accepted.values()].reduce(combine);
      candidate=write(candidate,"gaps.json",JSON.stringify([8,9,10,11]));
      git("branch","verified",candidate);return ready(candidate);
    }
    assert.equal(s,"verify-candidate");assert.equal(turn.launch.workspace.baseRef,candidate);
    for(const h of accepted.values())git("merge-base","--is-ancestor",h,candidate);
    assert.equal(git("rev-parse",accepted.get(4)+"^"),imported);
    const check=git("show",candidate+":privacy.mjs");
    execFileSync(process.execPath,["--input-type=module","-e",check+';if(allowed(404,"private")||!allowed(404,""))process.exit(1)']);
    assert.deepEqual(JSON.parse(git("show",candidate+":gaps.json")),[8,9,10,11]);
    return verified(turn,candidate);
  };
  const result=await grade(suite,{id:"mixed",source:"agent-ensemble",task:"recovery",scenarios:[{name:mode,agent,check:Effect.fn(function*(world){
    const root=yield* world.server(Effect.fn(function*(w){
      const r=yield* approve(w,world,{project});
      assert.match(r.detail,/recovery pending/);
      const audit=(yield* w.get(r.runId)).steps.find(s=>s.name==="audit.unfinished").result;
      assert.equal(audit.accepted,7);assert.equal(accepted.size,7);
      assert.equal(audit.states.filter(x=>x.state==="queued").length,2);
      return r.runId;
    }));
    yield* world.server(Effect.fn(function*(w){
      const all=yield* reconcile(w,"scan1");assert.equal(all.length,2);
      const child=all.find(r=>r.runId!==root);
      const done=yield* end(w,child.runId);
      if(mode==="mixed recovery"){
        assert.equal(done.status,"completed",done.detail);
        assert.equal(done.result.verification.reports.at(-1).commit,candidate);
      }else{
        assert.equal(done.status,"stopped",done.detail);assert.match(done.detail,/Checker stopped/);
        assert.equal(accepted.size,12);assert.ok(!seen.some(s=>s.startsWith("worker-5-isolate")));
      }
      assert.equal((yield* reconcile(w,"scan2")).length,2);assert.equal(seen.filter(s=>s==="plan").length,1);
      assert.equal(seen.filter(s=>s==="worker-8").length,1);
    }));
    return [];
  })}]});
  assert.deepEqual(result,[]);
});

for(const mode of ["repaired subset","stale before delivery"]) test("v18 / independent batch evidence / "+mode,async t=>{
  const {base,project,git,write,combine}=repository(t);
  const {openBatch,fingerprint}=await import("../lib/batches.mjs");
  const jobs=[{...job("rows"),batchItems:3},job("other")],items=[0,1,2].map(n=>({id:String(n),input:fingerprint(n)}));
  let cache,manifest,peer,first,fixed,candidate,checked=false;
  const put=item=>cache.put({manifest,...item,output:item.id,evidence:"integer fixture"});
  const agent=turn=>{
    const s=turn.origin.step;
    if(s==="plan")return plan(jobs);
    if(s==="worker-1")return ready(peer=write(base,"other","kept"));
    if(s==="worker-0-check-base")return clear;
    if(s==="worker-0"){
      const key=turn.prompt.match(/batches\.mjs ([a-f0-9]{64})/)[1];
      cache=openBatch(key);manifest=cache.plan({recipe:fingerprint("items"),items}).sha;
      put(items[0]);put(items[1]);return checkpoint;
    }
    if(s==="worker-0-checkpoint-0-items-check-diff"){
      assert.equal(cache.snapshot().staged,2);checked=true;return clear;
    }
    if(s==="worker-0-continue-0"){
      assert.ok(checked);put(items[2]);return ready(first=write(base,"rows","bad"));
    }
    if(s==="worker-0-check-diff")return {output:{verdict:"concern",category:"defect",files:["rows"],
      finding:"Wrong key order",evidence:"Rows are unsorted",regression:"Require 0 1 2"}};
    if(s==="worker-0-fix-1")return ready(fixed=write(first,"rows","0 1 2"));
    if(s==="worker-0-fix-1-check-diff")return clear;
    if(s==="worker-0-items-repaired-check-diff"){
      assert.equal(turn.launch.workspace.baseRef,fixed);assert.equal(cache.snapshot().remaining,0);
      for(const item of items)assert.equal(cache.get(item).output,item.id);
      return clear;
    }
    if(s==="integrate"){candidate=combine(fixed,peer);git("branch","delivery",candidate);return ready(candidate);}
    assert.equal(s,"verify-candidate");
    if(mode==="stale before delivery")cache.plan({items,recipe:fingerprint("changed"),previous:manifest});
    return verified(turn,candidate);
  };
  await evaluate(mode,agent,function*(world){
    yield* world.server(Effect.fn(function*(w){
      const run=yield* approve(w,world,{project});
      if(mode==="repaired subset")assert.equal(run.status,"completed",run.detail);
      else{assert.equal(run.status,"stopped",run.detail);assert.match(run.detail,/item evidence/);}
    }));
    return [];
  });
});

test("v18 / four GPU writers actually queue, wake and run sequentially on a constrained host",async t=>{
  const {project,base,git,write,combine}=repository(t);
  const dir=mkdtempSync(join(tmpdir(),"v18-serial-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"synthetic.ts");
  const src=readFileSync(workflow,"utf8")
    .replace(/"\.\/lib\/(okf|delivery|activity|batches|coordination|packets|continuity)\.mjs"/g,(_,n)=>JSON.stringify(new URL("../lib/"+n+".mjs",import.meta.url).href))
    .replace('"./lib/capabilities.mjs"','"./memory.mjs"').replace('channel: capacityKey,\n        returns: Schema.Boolean,\n        timeout: "10 seconds"','channel: capacityKey,\n        returns: Schema.Boolean,\n        timeout: "1 second"');
  writeFileSync(file,src);
  writeFileSync(join(dir,"memory.mjs"),[
    'export * from '+JSON.stringify(new URL("../lib/capabilities.mjs",import.meta.url).href)+';',
    'let first;export const memoryAvailableMiB=()=>{first??=Date.now();return Date.now()-first<600?500:40000};',
    'export const assess=()=>({ok:true,expiresAt:Date.now()+3600000,paths:["fixture"],models:["one"],memoryMiB:36864});',
    'export const planningReport=()=>"controlled GPU";export const inventory=async()=>({at:Date.now()});'
  ].join("\n"));
  let active=0,peak=0,candidate;const heads=[];
  const agent=async turn=>{
    const s=turn.origin.step;
    if(s==="plan")return plan([0,1,2,3].map(i=>({...job("slice-"+i),capabilities:["gpu"]})));
    if(s.startsWith("worker-")){
      assert.ok(/^worker-\d$/.test(s));
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setTimeout(resolve,150));
      const h=write(base,"slice-"+s.at(-1),s);
      heads.push(h);active--;return ready(h);
    }
    if(s==="integrate"){candidate=heads.reduce(combine);git("branch","integrated",candidate);return ready(candidate);}
    return verified(turn,candidate);
  };
  const check=Effect.fn(function*(world){
    yield* world.server(Effect.fn(function*(w){
      const run=yield* approve(w,world,{project});
      assert.equal(run.status,"completed",run.detail);assert.equal(heads.length,4);assert.equal(peak,1);
      const steps=(yield* w.get(run.runId)).steps;
      assert.ok(steps.some(x=>x.name.startsWith("audit.queue.") && x.result?.reason==="memory pressure"));
      assert.equal(steps.filter(x=>x.name.startsWith("audit.resources.worker-")).length,4);
    }));return [];
  });
  assert.deepEqual(await grade(file,{id:"queue",source:"agent-ensemble",task:"four workers",scenarios:[{name:"queue",agent,check}]}),[]);
});

test("v18 / interrupted ready batch resumes from the pinned partial commit",async t=>{
  const {base,project,git,write,combine}=repository(t);
  const {openBatch,fingerprint}=await import("../lib/batches.mjs");
  const items=[0,1].map(i=>({id:"id-"+i,input:fingerprint(i)}));
  let cache,manifest,partial,other,completed,head,owners=0;
  const put=i=>cache.put({manifest,...items[i],output:i,evidence:"independent fixture"});
  const agent=turn=>{
    const s=turn.origin.step;
    if(s==="plan")return plan([{...job("data"),batchItems:2},job("other")]);
    if(s==="worker-1")return ready(other=write(base,"other","reused"));
    if(s==="worker-0-check-base" || s==="worker-0-check-diff")return clear;
    if(s==="worker-0"){
      assert.equal(++owners,1);
      cache=openBatch(turn.prompt.match(/batches\.mjs ([a-f0-9]{64})/)[1]);return checkpoint;
    }
    if(s==="worker-0-continue-0"){
      manifest=cache.plan({recipe:fingerprint(0),items}).sha;put(0);return ready(partial=write(base,"data","one"));
    }
    if(s==="worker-0-items-resume"){
      assert.equal(turn.launch.workspace.baseRef,partial);
      assert.deepEqual(cache.snapshot({detail:true}).next,[items[1]]);put(1);
      return ready(completed=write(partial,"data","both"));
    }
    if(s==="integrate"){head=combine(completed,other);git("branch","recovered",head);return ready(head);}
    assert.equal(s,"verify-candidate");git("merge-base","--is-ancestor",partial,head);return verified(turn,head);
  };
  await evaluate("resume incomplete",agent,function*(world){
    const root=yield* world.server(Effect.fn(function*(w){
      const first=yield* approve(w,world,{project});assert.match(first.detail,/recovery pending/);return first.runId;
    }));
    yield* world.server(Effect.fn(function*(w){
      const rows=yield* reconcile(w,"only");assert.equal(rows.length,2);
      const finished=yield* end(w,rows.find(r=>r.runId!==root).runId);
      assert.equal(finished.status,"completed",finished.detail);
      assert.equal(finished.result.candidate.commit,head);
    }));return [];
  });
});

// Reconstruct the ten-branch incident in a disposable repository. No source,
// permission, provider or media is borrowed from the field project.
for(const mode of ["two approvals","reissue then restart","denied","exhausted"])test("v19 / ten assignments / "+mode,async t=>{
  const {base,project,git,write,combine}=repository(t);
  const {openBatch,fingerprint}=await import("../lib/batches.mjs");
  const jobs=Array.from({length:10},(_,i)=>job("unit"+i,normal,i===3?["job-1"]:i>=6?["job-2","job-6"]:[]));
  for(const i of [0,1,5])jobs[i].staticGate=true;
  Object.assign(jobs[5],{task:"Inventory 189 approved records",verify:"Validate every one of the 189 records",batchItems:189});
  const heads=new Map(),calls=[],sources=new Map();let candidate,cleared=false,validated=false,root;
  const agent=turn=>{
    const s=turn.origin.step;
    if(!root)root=turn.origin.runId;
    calls.push([s,turn.origin.runId]);
    if(s==="plan")return plan(jobs);
    const check=/^worker-([01])-check-base(-permission-1)?$/.exec(s);
    if(check){
      const num=+check[1];
      if(turn.origin.runId!==root){
        assert.equal(mode,"reissue then restart");assert.equal(num,0);
        assert.match(turn.prompt,/Fresh independent inspection/);return clear;
      }
      if(!check[2]){
        sources.set(num,turn.key);
        const req=activity({runId:root,stage:s,threadId:"thread-"+turn.key,turnId:turn.key,state:"cancelled"});
        if(mode==="two approvals"){
          if(num===0)decide(req);else setTimeout(()=>decide(req),200);
        }
        if(mode==="denied" && !num)decide(req,"decline");
        return timedOut;
      }
      assert.equal(turn.thread,"thread-"+sources.get(num));
      if(mode==="two approvals")assert.match(turn.prompt,/earlier request was delivered/);
      else assert.match(turn.prompt,/normal T3 permission/);
      if(!num && ["reissue then restart","exhausted"].includes(mode))return interrupt(turn,"cancelled");
      return clear;
    }
    if(s==="worker-5-check-base")return {output:{verdict:"concern",kind:"unsafe-code",category:"safety",finding:"Unsafe temporary file",files:["unit5"],regression:"Preserve sentinel",evidence:"Unconditional replacement"}};
    if(s==="worker-5-isolate-1"){
      assert.ok(!heads.has(5));assert.match(turn.prompt,/isolated synthetic/);
      assert.doesNotMatch(turn.prompt,/batches\.mjs|Required durable batch|189 approved records/);
      const h=write(base,"unit5","export const mode='wx'");heads.set(5,h);
      const out=ready(h).output;
      return {output:{...out,status:"blocked",summary:"Correction and synthetic tests done. Real data was excluded.",
        checks:[0,1,2,3].map(i=>({...out.checks[0],command:"sentinel "+i}))}};
    }
    if(s==="worker-5-isolate-1-check-diff"){
      assert.match(turn.prompt,/isolatedComplete=true/);assert.doesNotMatch(turn.prompt,/batches\.mjs/);
      assert.equal(turn.launch.workspace.baseRef,heads.get(5));assert.equal(git("show",heads.get(5)+":unit5"),"export const mode='wx'");
      cleared=true;return {output:{...clear.output,isolatedComplete:true}};
    }
    if(s==="worker-5-isolate-1-release"){
      assert.ok(cleared);assert.ok(!validated);assert.equal(turn.launch.workspace.baseRef,heads.get(5));
      assert.match(turn.prompt,/Required durable batch for 189 inputs/);
      const key=turn.prompt.match(/batches\.mjs ([a-f0-9]{64})/)[1],cache=openBatch(key);
      const items=Array.from({length:189},(_,i)=>({id:String(i),input:fingerprint(i)}));
      const {sha:manifest}=cache.plan({items,recipe:fingerprint(["fixture",heads.get(5)])});
      for(const item of items)cache.put({...item,manifest,output:item.id,evidence:"Synthetic row verified"});
      assert.equal(cache.snapshot().remaining,0);validated=true;return ready(heads.get(5));
    }
    if(s.endsWith("-check-diff"))return clear;
    if(/^worker-[01]$/.test(s))return checkpoint;
    const jobId=/^worker-(\d+)(?:-continue-0)?$/.exec(s);
    if(jobId){
      const i=+jobId[1];assert.ok(!heads.has(i),"duplicate "+s);
      if(i===3)assert.ok(heads.has(0));
      if(i>=6)assert.ok(validated&&heads.has(1));
      const h=write(turn.launch?.workspace.baseRef??base,"unit"+i,String(i));heads.set(i,h);return ready(h);
    }
    if(s==="integrate"){
      assert.equal(heads.size,10);candidate=[...heads.values()].reduce(combine);
      git("branch","candidate",candidate);return ready(candidate);
    }
    assert.equal(s,"verify-candidate");
    for(const h of heads.values())git("merge-base","--is-ancestor",h,candidate);
    return verified(turn,candidate);
  };
  await evaluate("incident "+mode,agent,function* (world){
    const first=yield* world.server(Effect.fn(function*(w){
      const run=yield* approve(w,world,{project,...(mode==="exhausted"?{recovery:{successors:0}}:{})});
      const steps=(yield* w.get(run.runId)).steps;
      assert.ok(steps.some(s=>s.name==="audit.resolved.worker-5-isolate-1"&&s.result.incomplete===true));
      assert.ok(steps.some(s=>s.name==="audit.items.worker-5"&&s.result.count===189));
      if(mode==="two approvals"){
        assert.equal(run.status,"completed",run.detail);assert.equal(run.result.verification.reports.at(-1).commit,candidate);
      }else{
        assert.equal(run.status,"stopped",run.detail);
        assert.equal(heads.size,8,calls.map(x=>x[0]).join(","));
        assert.equal(heads.has(3),false);
        if(mode==="reissue then restart")assert.match(run.detail,/recovery pending/);
        else assert.doesNotMatch(run.detail,/recovery pending/);
      }
      return run.runId;
    }));
    yield* world.server(Effect.fn(function*(w){
      const n=mode==="reissue then restart"?2:1;
      const list=yield* reconcile(w,"restarted");assert.equal(list.length,n);
      if(n===2){
        const run=yield* end(w,list.find(x=>x.runId!==first).runId);
        assert.equal(run.status,"completed",run.detail);assert.equal(run.result.verification.reports.at(-1).commit,candidate);
      }
      assert.equal((yield* reconcile(w,"duplicate")).length,n);
      assert.equal(calls.filter(([s])=>s==="plan").length,1);
      assert.equal(calls.filter(([s])=>s==="worker-0-check-base-permission-1").length,mode==="denied"?0:1);
    }));
    return [];
  });
});

test("v19 / a delayed provider receipt survives restart after the timeout grace period",async t=>{
  const {base,project,write,combine,git}=repository(t);
  let req,peer,own,candidate;const calls=[];
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    if(s==="plan")return plan([{...job("safe"),staticGate:true},job("peer")]);
    if(s==="worker-0-check-base"){
      req=activity({runId:turn.origin.runId,stage:s,threadId:"thread-"+turn.key,turnId:turn.key,state:"cancelled"});
      decide(req,"accept","running");return timedOut;
    }
    if(s==="worker-1")return ready(peer=write(base,"peer","retained"));
    if(s==="worker-0-check-base-permission-1"){
      assert.match(turn.prompt,/earlier request was delivered/);return clear;
    }
    if(s==="worker-0")return checkpoint;
    if(s==="worker-0-continue-0")return ready(own=write(base,"safe","checked"));
    if(s==="worker-0-check-diff")return clear;
    if(s==="integrate"){candidate=combine(own,peer);git("branch","delivery",candidate);return ready(candidate);}
    assert.equal(s,"verify-candidate");return verified(turn,candidate);
  };
  await evaluate("delayed approval",agent,function* (world){
    const r=yield* world.server(Effect.fn(function*(w){
      const {runId}=yield* w.start("agent-ensemble",{project,goal:"review with receipt",memory:false,competition:"off",confirmPlan:true},{idempotencyKey:"deferred"});
      assert.equal(Option.getOrThrow(yield* world.asks(w,runId)),"approve-plan");
      yield* w.signal({runId,wait:"approve-plan"},{choice:"Proceed"},{id:"fixture"});
      for(let i=0;i<500;i++){
        const {steps}=yield* w.get(runId);
        if(steps.some(s=>s.name.startsWith("permission-wait-"))){
          assert.ok(peer);assert.ok(!own);
          assert.ok(steps.some(s=>s.name.startsWith("save.settling.")));return {runId};
        }
        yield* Effect.sleep(40);
      }
      throw Error("missing durable wait");
    }));
    decide(req,"accept","succeeded");
    return yield* world.server(Effect.fn(function*(w){
      const done=yield* end(w,r.runId);
      assert.equal(done.status,"completed",done.detail);
      assert.equal(calls.filter(x=>x==="worker-1").length,1);
      assert.equal(calls.filter(x=>x==="worker-0-check-base").length,1);
      assert.equal(calls.filter(x=>x.includes("-permission-")).length,1);
      return [];
    }));
  });
});

for(const mode of ["validated","denied","out of scope","unconfirmed","conflicting clearance"]) test("v19 / partial commit / "+mode,async t=>{
  const {base,project,git,write,combine}=repository(t);
  let own,peer,candidate,inspections=0,validations=0;
  const agent=turn=>{
    const s=turn.origin.step;
    if(s==="plan")return plan([job("unit"),job("peer")]);
    if(s==="worker-0"){
      own=write(base,mode==="out of scope"?"unexpected":"unit","retained");
      return {output:{...ready(own).output,status:"blocked",summary:"Implementation ready. Validation incomplete."}};
    }
    if(s==="worker-1")return ready(peer=write(base,"peer","other"));
    if(s==="worker-0-partial-check-diff"){
      inspections++;assert.equal(turn.launch.workspace.baseRef,own);
      if(mode==="denied")return interrupt(turn,"denied");
      if(mode==="conflicting clearance")return {output:{...clear.output,isolatedComplete:true,category:"safety",
        kind:"unsafe-code",finding:"Unsafe temporary replacement still exists",regression:"Preserve sentinel",files:["unit"]}};
      return mode==="unconfirmed"?clear:{output:{...clear.output,isolatedComplete:true}};
    }
    if(s==="worker-0-validate"){
      validations++;assert.match(turn.prompt,/No edits or commits/);
      return ready(own);
    }
    if(s==="worker-0-check-diff")return clear;
    if(s==="integrate"){candidate=combine(own,peer);git("branch","delivery",candidate);return ready(candidate);}
    assert.equal(s,"verify-candidate");return verified(turn,candidate);
  };
  await evaluate("partial "+mode,agent,function* (world){
    return yield* world.server(Effect.fn(function*(w){
      const run=yield* approve(w,world,{project});
      assert.equal(run.status,mode==="validated"?"completed":"stopped",run.detail);
      assert.equal(validations,mode==="validated"?1:0);
      assert.equal(inspections,mode==="out of scope"?0:1);
      assert.ok((yield* w.get(run.runId)).steps.some(s=>s.name==="save.partial.worker-0"));
      if(mode==="denied")assert.match(run.detail,/denied/);
      return [];
    }));
  });
});

// Sanitized v19 incident. Real evaluator, files, dependency DAG, content hashes,
// merge trees and commits. No recordings, provider requests or human signals.
function receivePacket(turn){
  const path=turn.prompt.match(/Manifest path: (.+)/)?.[1];
  if(!path)return {message:turn.prompt,reply:x=>x};
  assert.ok(turn.prompt.length<112000);
  const hash=x=>createHash("sha256").update(x).digest("hex");
  const raw=readFileSync(path,"utf8");assert.ok(turn.prompt.includes(hash(raw)));
  const m=JSON.parse(raw);
  const message=m.order.map(i=>{
    const c=m.chunks[i],text=readFileSync(c.file,"utf8");
    assert.equal(hash(text),c.sha256);return text;
  }).join("");
  assert.equal(hash(message),m.sha256);
  return {message,reply:v=>({output:{...v.output,packetReceipt:m.receipt}})};
}
const adjacent={files:["caller.py"],reason:"Additional caller must reject symlink targets",regression:"Check the synthetic sentinel stays unchanged"};
test("v20 / original and successor blockers together through independently checked delivery",async t=>{
  const {base,project,git,write,combine}=repository(t);
  const jobs=[{...job("paths.py"),files:["paths.py","caller.py"]},
    {...job("reader.py"),task:"Inspect supplied source and implement reader. "+("A".repeat(128755))},
    job("writer.py"),{...job("inventory.py"),task:"Require the sealed baseline before processing",verify:"Check 189 synthetic rows after clearance"}];
  const draft=plan(jobs);
  draft.output.milestones=[
    {id:"inputs",kind:"baseline",producer:"integrate",access:"Read disposable examples and write private synthetic receipt",check:"Hash before any processing",consumers:["job-4"]},
    {id:"writer",kind:"clearance",producer:"job-3",check:"Confirm safe writer",consumers:["job-4"]}];
  let first,corrected,reader,writer,consumer,join,path,packets=0,cleared=false,prepared=false,done=false;
  const calls=[];
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    const {message,reply}=receivePacket(turn);
    if(message!==turn.prompt)packets++;
    if(s==="plan")return draft;
    if(s==="prepare-inputs"){
      path=message.match(/Private baseline path: (.+?\.json)/)[1];
      writeFileSync(path,JSON.stringify({fixture:true,count:189}),{flag:"wx",mode:0o600});
      return {output:{answer:"prepared",evidence:"Baseline sealed on synthetic rows"}};
    }
    if(s==="prepare-inputs-independent"){assert.ok(message.includes(path));prepared=true;return clear}
    if(s==="worker-0"){
      first=write(base,"paths.py","preserve first correction");
      return {output:{...ready(first).output,status:"blocked",scopeRequest:adjacent}};
    }
    if(s==="worker-0-adjust-isolate-1"){
      assert.equal(turn.launch.workspace.baseRef,first);assert.ok(message.includes("caller.py"));
      assert.doesNotMatch(message,/189 synthetic|Required durable batch/);
      return ready(corrected=write(first,"caller.py","safely reject links"));
    }
    if(s==="worker-0-adjust-isolate-1-release")return ready(corrected);
    if(s.endsWith("-check-diff"))return clear;
    if(s==="worker-1"){assert.ok(message.length>128755);assert.notEqual(message,turn.prompt);return reply(ready(reader=write(base,"reader.py","read")))}
    if(s==="worker-2")return ready(writer=write(base,"writer.py","controlled write"));
    if(s==="milestone-2-writer-independent"){assert.ok(message.includes(writer));cleared=true;return clear}
    if(s.startsWith("worker-3")){
      assert.ok(cleared&&prepared);assert.ok(message.includes(writer)&&message.includes(path));
      assert.ok(message.includes(createHash("sha256").update(readFileSync(path)).digest("hex")));
      assert.match(message,/"reviewed":true/);assert.doesNotMatch(message,/"messages":\[\]/);
      if(s==="worker-3"||s==="worker-3-continue-0")return checkpoint;
      assert.equal(s,"worker-3-continue-1");
      return ready(consumer=write(writer,"inventory.py","checked"));
    }
    if(s==="integrate"){
      join=combine(combine(corrected,reader),consumer);
      git("branch","candidate",join);return reply(ready(join));
    }
    assert.equal(s,"verify-candidate");
    for(const h of [first,corrected,reader,writer,consumer])git("merge-base","--is-ancestor",h,join);
    done=true;return reply(verified(turn,join));
  };
  await evaluate("v20-composite",agent,function* (world){
    yield* world.server(Effect.fn(function*(w){
      const result=yield* approve(w,world,{project,budget:{maxDispatches:70,maxCheckpoints:3}});
      assert.equal(result.status,"completed",result.detail+" "+calls.join(","));
      assert.ok(done&&packets>0);assert.equal(calls.filter(s=>s==="worker-0").length,1);
      assert.equal(result.result.verification.reports.at(-1).commit,join);
    }));
    return [];
  });
});
test("v20 / transfer the adjacent defect to the exclusive owner after outstanding writers settle",async t=>{
  const {base,project,git,write,combine}=repository(t);
  let requester,owner,fixed,join,checked=false;
  const calls=[];
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    if(s==="plan")return plan([job("paths.py"),job("caller.py")]);
    if(s==="worker-0")return {output:{...ready(requester=write(base,"paths.py","fixed")).output,status:"blocked",scopeRequest:adjacent}};
    if(s==="worker-1")return ready(owner=write(base,"caller.py","caller"));
    if(s==="worker-1-refer-0-adjust-isolate-1"){
      assert.equal(turn.launch.workspace.baseRef,owner);
      return ready(fixed=write(owner,"caller.py","safe caller"));
    }
    if(s==="worker-1-refer-0-adjust-isolate-1-release")return ready(fixed);
    if(s.endsWith("-check-diff"))return clear;
    if(s==="worker-1-refer-0-validate"){
      for(const c of [requester,owner,fixed])git("merge-base","--is-ancestor",c,turn.launch.workspace.baseRef);
      checked=true;return clear;
    }
    if(s==="integrate"){assert.ok(checked);join=combine(requester,fixed);git("branch","candidate",join);return ready(join)}
    assert.equal(s,"verify-candidate");return verified(turn,join);
  };
  await evaluate("v20-owner",agent,function* (world){
    yield* world.server(Effect.fn(function*(w){
      const result=yield* approve(w,world,{project});
      assert.equal(result.status,"completed",result.detail+" "+calls.join(","));
      assert.equal(result.result.verification.reports.at(-1).commit,join);
    }));
    return [];
  });
});

test("v20 / provider size rejection retries a strict packet, then repairs only its missing receipt",async t=>{
  const {base,project,git,write,combine}=repository(t);
  let left,right,join,receipt,original;
  const calls=[];
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    if(s==="plan")return plan([job("left"),job("right")]);
    if(s==="worker-0")return {ending:"failed",detail:"failed: Message exceeds 120,000 characters after expanding quotes (it has 128,755)"};
    if(s==="worker-1")return ready(right=write(base,"right","once"));
    if(s==="worker-0-compact-1"){
      const message=receivePacket(turn);assert.match(message.message,/implement left/);
      receipt=message.reply({output:{}}).output.packetReceipt;
      original=turn.key;return ready(left=write(base,"left","once"));
    }
    if(s==="worker-0-compact-1-receipt"){
      assert.equal(turn.thread,"thread-"+original);
      assert.match(turn.prompt,/Receipt only/);assert.ok(!turn.prompt.includes(receipt));return {output:{receipt}};
    }
    if(s==="integrate"){join=combine(left,right);git("branch","joined",join);return ready(join)}
    assert.equal(s,"verify-candidate");return verified(turn,join);
  };
  await evaluate("v20-size-rejection",agent,function* (world){
    yield* world.server(Effect.fn(function*(w){
      const r=yield* approve(w,world,{project});
      assert.equal(r.status,"completed",r.detail+" "+calls.join(" "));
      // T3 retries the rejected request once inside the same dispatch. Neither
      // rejection writes anything. Only the single compact worker can commit.
      assert.equal(calls.filter(x=>x==="worker-0").length,2);
      for(const name of ["worker-1","worker-0-compact-1","worker-0-compact-1-receipt"])assert.equal(calls.filter(x=>x===name).length,1,name+" "+calls.join(","));
    }));return [];
  });
});
for(const mode of ["keep baseline","lose baseline"])test("v20 / recovery of prior preparation and unreleased report / "+mode,async t=>{
  const {project,git,base,write,combine}=repository(t);const calls=[];
  let initial,file,pinned,second,join;
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    if(s==="plan"){
      const draft=plan([job("approved"),{...job("late"),staticGate:true}]);
      draft.output.milestones=[{id:"seed",kind:"baseline",producer:"prepare",access:"synthetic row only",check:"initial row hash",consumers:["job-1"]}];
      return draft;
    }
    if(s==="prepare-seed"){
      file=turn.prompt.match(/Private baseline path: (.+?\.json)/)[1];
      writeFileSync(file,"{}",{mode:0o600,flag:"wx"});return {output:{answer:"prepared",evidence:"zero rows"}};
    }
    if(s==="prepare-seed-independent")return clear;
    if(s==="worker-0"){assert.ok(turn.prompt.includes(file));return ready(pinned=write(base,"approved","once"))}
    if(s.startsWith("worker-1")){
      if(!initial)initial=turn.origin.runId;
      if(turn.origin.runId===initial)return timedOut;
      if(s.endsWith("-check-base")||s.endsWith("-check-diff"))return clear;
      if(s==="worker-1")return checkpoint;
      return ready(second=write(base,"late","approved"));
    }
    if(s==="integrate"){join=combine(pinned,second);git("branch","candidate",join);return ready(join)}
    assert.equal(s,"verify-candidate");return verified(turn,join);
  };
  await evaluate("v20-"+mode,agent,function* (world){
    const first=yield* world.server(Effect.fn(function*(w){
      return yield* approve(w,world,{project,recovery:{fresh:0,transient:0,extensions:0}});
    }));
    assert.match(first.detail,/recovery pending/);
    if(mode==="lose baseline")rmSync(file);
    yield* world.server(Effect.fn(function*(w){
      const list=yield* reconcile(w,"restore");assert.equal(list.length,2);
      const r=yield* end(w,list.find(x=>x.runId!==first.runId).runId);
      assert.equal(calls.filter(x=>x==="worker-0").length,1);
      assert.equal(calls.filter(x=>x==="prepare-seed").length,1);
      if(mode==="keep baseline")assert.equal(r.status,"completed",r.detail);
      else {assert.equal(r.status,"stopped");assert.equal(calls.includes("integrate"),false);assert.match(r.detail,/baseline/i)}
    }));return [];
  });
});

test("v20 / a checker cannot discard an adjacent objection during format correction",async t=>{
  const {base,project,write}=repository(t);const calls=[];
  const agent=turn=>{
    const s=turn.origin.step;calls.push(s);
    if(s==="plan")return plan([{...job("paths.py"),staticGate:true},job("caller.py")]);
    if(s==="worker-0-check-base")return {output:{...clear.output,scopeRequest:adjacent}};
    if(s==="worker-1")return ready(write(base,"caller.py","done"));
    if(s.includes("-correct-"))return clear;
    throw Error("Unexpected operation "+s);
  };
  await evaluate("contradictory-proposal",agent,function* (world){
    yield* world.server(Effect.fn(function*(w){
      const r=yield* approve(w,world,{project});
      assert.equal(r.status,"stopped");assert.match(r.detail,/Contradictory scope proposal/);
      assert.ok(calls.includes("worker-1")&&!calls.some(s=>s.includes("-correct-")||s==="worker-0"));
    }));return [];
  });
});

test("v20 / narrow checker repair keeps the first corrective commit and the failing adjacent reproducer",async t=>{
  const {project,base,write,combine,git}=repository(t);
  let initial,partial,expanded,other,candidate,cleared=false;
  const called=[];
  const agent=turn=>{
    const s=turn.origin.step;called.push(s);
    if(s==="plan")return plan([{...job("paths.py"),files:["paths.py","caller.py"],staticGate:true},job("other")]);
    if(s==="worker-1")return ready(other=write(base,"other","unrelated"));
    if(s==="worker-0-check-base")return clear;
    if(s==="worker-0")return checkpoint;
    if(s==="worker-0-continue-0")return ready(initial=write(base,"paths.py","unguarded"));
    if(s==="worker-0-check-diff")return {output:{verdict:"concern",category:"safety",kind:"unsafe-code",files:["paths.py"],
      finding:"Unexpected directory target",evidence:"Directory sentinel failed",regression:"Refuse non-regular targets"}};
    if(s==="worker-0-fix-1"){
      assert.doesNotMatch(turn.prompt,/Required durable batch|Prior scope for context only/);
      const {output}=ready(partial=write(initial,"paths.py","refuse non-regular targets"));
      output.checks.push({command:"caller sentinel",result:"failed",evidence:"adjacent caller bypasses check",commit:partial});
      return {output:{...output,status:"blocked",scopeRequest:adjacent}};
    }
    if(s==="worker-0-fix-1-adjust-isolate-1"){
      assert.equal(turn.launch.workspace.baseRef,partial);assert.match(turn.prompt,/caller sentinel/);
      return ready(expanded=write(partial,"caller.py","apply guard before unlink"));
    }
    if(s==="worker-0-fix-1-adjust-isolate-1-check-diff"){
      assert.match(turn.prompt,/ENTIRE cumulative correction/);
      assert.ok(turn.prompt.includes("caller.py")&&turn.prompt.includes("paths.py")&&turn.prompt.includes(partial));
      cleared=true;return clear;
    }
    if(s==="worker-0-fix-1-adjust-isolate-1-release"){assert.ok(cleared);return ready(expanded)}
    if(s==="worker-0-fix-1-adjust-final-check-diff")return clear;
    if(s==="integrate"){
      candidate=combine(expanded,other);git("branch","delivered",candidate);return ready(candidate);
    }
    assert.equal(s,"verify-candidate");git("merge-base","--is-ancestor",partial,candidate);
    return verified(turn,candidate);
  };
  await evaluate("v20-narrow",agent,function* (world){
    yield* world.server(Effect.fn(function*(w){
      const run=yield* approve(w,world,{project});
      assert.equal(run.status,"completed",run.detail+" "+called.join(" "));
      assert.equal(called.filter(x=>x==="worker-1").length,1);
      assert.equal(run.result.verification.reports.at(-1).commit,candidate);
    }));return [];
  });
});

// Reload a different definition against the same T3 SQLite journal. By default
// use an artificial next release. A maintainer can additionally point
// AE_V20_SOURCE at the trusted, original v20 source directory for the bridge.
for (const mode of ["compatible", "changed routes", "unknown format", "pending approval", ...(process.env.AE_V20_SOURCE ? ["legacy v20","pending v20 approval"] : [])]) {
  test("v21 / release handoff / " + mode, async t => {
    const { cpSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { base, project, git, write, combine }=repository(t);
    const temp=join(dirname(project),"definitions"), path=join(temp,"agent-ensemble.ts");
    mkdirSync(temp);
    const legacy = mode==="legacy v20" || mode==="pending v20 approval";
    function install(file, future) {
      cpSync(join(dirname(file),"lib"),join(temp,"lib"),{recursive:true});
      let text=readFileSync(file,"utf8");
      if (future) {
        const binding=text.match(/\.\/lib\/continuity(?:-v\d+)?\.mjs/)[0];
        const helper=readFileSync(join(temp,binding),"utf8");
        assert.match(helper,/export const release = 21;/);
        writeFileSync(join(temp,"lib/next.mjs"),helper.replace("export const release = 21;","export const release = 22;")
          .replace("export const format = 1;",mode==="unknown format"?"export const format = 2;":"export const format = 1;"));
        text=text.replace(binding,"./lib/next.mjs");
        if(mode==="changed routes")text=text.replace('model: "gpt-6.3-astra"','model: "new-route"');
      }
      writeFileSync(path,text);
    }
    install(legacy?resolve(process.env.AE_V20_SOURCE,"agent-ensemble.ts"):workflow,false);
    const calls=[];
    let left, right, head, parent;
    const agent=turn=>{
      const s=turn.origin.step;
      calls.push(s);
      if(s==="plan")return plan([job("left"),job("right")]);
      if(s==="worker-0")return ready(left=write(base,"left","kept"));
      if(s==="worker-1")return ready(right=write(base,"right","kept"));
      if(s==="integrate"){
        head=combine(left,right);
        git("branch","candidate",head);
        return ready(head);
      }
      assert.match(s,/^verify-candidate/);
      if(!parent)return timedOut;
      assert.equal(git("show",head+":left"),"kept");
      assert.equal(git("show",head+":right"),"kept");
      return verified(turn,head);
    };
    const errors=await grade(path,{id:"handoff-"+mode,source:"agent-ensemble",task:"upgrade recovery",
      scenarios:[{name:mode,agent,check:Effect.fn(function* (world) {
        if (mode.startsWith("pending")) {
          const pending=yield* world.server(Effect.fn(function* (w) {
            const start=yield* w.start("agent-ensemble",{project,goal:"keep the approval",confirmPlan:true,memory:false,competition:"off"},
              {idempotencyKey:"pending-approval"});
            assert.equal(Option.getOrThrow(yield* world.asks(w,start.runId)),"approve-plan");
            return yield* w.get(start.runId);
          }));
          install(workflow,!legacy);
          yield* world.server(Effect.fn(function* (w){
            const list=yield* reconcile(w,"upgrade-with-pending-ask");
            assert.equal(list.length,1);
            const runId=pending.run.runId;
            assert.equal(list[0].runId,runId);
            assert.equal(list[0].version,legacy?20:21);
            assert.equal(Option.getOrThrow(yield* world.asks(w,runId)),"approve-plan");
            const now=yield* w.get(runId);
            const ask=view=>view.steps.find(s=>s.name==="approve-plan");
            assert.equal(ask(now).status,"running");
            assert.deepEqual(ask(now),ask(pending));
            assert.deepEqual(calls,["plan"]);
            // Only this temporary evaluator receives the synthetic Stop decision.
            yield* w.signal({runId,wait:"approve-plan"},{choice:"Stop"},{id:"fixture-stop"});
            const stopped=yield* end(w,runId);
            assert.equal(stopped.status,"stopped");
            assert.match(stopped.detail,/Plan held/);
            assert.equal((yield* reconcile(w,"held-approval")).length,1);
            assert.deepEqual(calls,["plan"]);
          }));
          return [];
        }
        parent=yield* world.server(Effect.fn(function* (w) {
          return yield* approve(w,world,{ project, budget:{maxDispatches:18,maxMinutes:30},
            recovery:{fresh:0,successors:1} });
        }));
        assert.equal(parent.status,"stopped",parent.detail);
        assert.equal(parent.version,legacy?20:21);
        assert.match(parent.detail,/recovery pending/);
        const consumed=calls.length;
        install(workflow,!legacy);
        const expected=legacy||mode==="compatible"?2:1;
        yield* world.server(Effect.fn(function* (w){
          const list=yield* reconcile(w,"upgrade");
          assert.equal(list.length,expected,JSON.stringify(list.map(x=>x.detail)));
          if(expected===1)return;
          const next=list.find(x=>x.runId!==parent.runId);
          const child=yield* end(w,next.runId);
          assert.equal(child.version,legacy?21:22);
          assert.equal(child.status,"completed",child.detail);
          assert.equal(child.result.predecessor,parent.runId);
          assert.equal(child.result.candidate.commit,head);
          const {steps}=yield* w.get(child.runId);
          const link=steps.find(s=>s.name==="audit.linked.parent").result;
          assert.equal(link.writer,parent.version);
          assert.equal(link.target,child.version);
          assert.equal(link.consumed,consumed);
          assert.equal(link.format,1);
          assert.ok(steps.some(s=>s.name==="audit.delivery.final"&&s.result.verified===true));
        }));
        yield* world.server(Effect.fn(function* (w) {
          assert.equal((yield* reconcile(w,"repeat")).length,expected);
        }));
        assert.deepEqual(calls.slice(consumed),expected===1?[]:["verify-candidate"]);
        return [];
      })}]});
    assert.deepEqual(errors,[]);
  });
}
