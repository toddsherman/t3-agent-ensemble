// Run against a disposable checkout of T3 Code. No login, live server or model calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

// Keep test credit notices in the temporary database, never on the user's desktop.
import "./profile.mjs";
const src = resolve(process.argv[2] || process.env.T3_SOURCE || "t3");
const fromT3 = path => import(pathToFileURL(join(src, path)).href);
const { grade } = await fromT3("evals/workflow-authoring/grade.ts");
const { Effect, Option } = await fromT3("apps/server/src/workflows/api.ts");
const workflow = fileURLToPath(new URL("../agent-ensemble.ts", import.meta.url));

// Build real, isolated Git objects without creating agent checkouts or touching a user's Git config.
function fixture(dir, solo = false, config = undefined) {
  const git = (...args) => execFileSync("git", args, {
    cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git("init", "-q", "--initial-branch=main");
  if (config !== null) {
    const script = `import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
assert.equal(readFileSync(process.argv[2]+"/${solo ? "solo" : "implementation"}.js","utf8").trim(), "export const value = 1;");
console.log("verified actual bytes");
`;
    const { checks, scripts } = config ?? {
      checks: [{ script: "assert.mjs", files: [solo ? "solo.js" : "implementation.js"] }],
      scripts: { "assert.mjs": script },
    };
    mkdirSync(join(dir, ".t3"));
    writeFileSync(join(dir, ".t3/team-pilot.json"), JSON.stringify({ checks }));
    for (const [name, source] of Object.entries(scripts)) writeFileSync(join(dir, name), source);
    git("add", ".");
  }
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  function change(file) {
    writeFileSync(join(dir, file), "export const value = 1;\n");
    git("add", "--", file);
    const tree = git("write-tree");
    git("restore", "--staged", "--", file);
    rmSync(join(dir, file));
    return git("commit-tree", tree, "-p", base, "-m", file);
  }
  function combine(commits) {
    let head = commits[0];
    for (const other of commits.slice(1)) {
      const tree = git("merge-tree", "--write-tree", head, other);
      head = git("commit-tree", tree, "-p", head, "-p", other, "-m", "combine");
    }
    git("branch", "candidate", head);
    return head;
  }
  return { git, base, change, combine };
}

const routine = { difficulty: "routine", confidence: "high", risk: "contained", reason: "One helper and an existing test." };
const complex = { ...routine, difficulty: "complex", reason: "Preserve state across modules." };
const uncertain = { ...routine, confidence: "low", reason: "Caller behavior is not covered by tests." };
const risky = { ...routine, risk: "high", reason: "The change affects saved data." };

const cases = [
  ["two providers and one combined branch", "team", "completed"],
  ["three independent assignments", "three", "completed"],
  ["coupled work stays with the lead", "solo", "completed"],
  ["ask, restart, approve, then integrate once", "restart", "completed"],
  ["decline at plan review", "decline", "stopped", "Plan held"],
  ["dirty input is left alone", "dirty", "stopped", "clean Git"],
  ["unavailable provider prevents partial dispatch", "unavailable", "stopped", "provider unavailable"],
  ["conflicting file ownership", "overlap", "stopped", "Overlapping"],
  ["a worker is blocked", "blocked", "stopped", "No test fixture"],
  ["a worker edits outside its assignment", "scope", "stopped", "out-of-scope"],
  ["a worker reports no check", "unverified", "stopped", "Missing commit"],
  ["check evidence belongs to an older commit", "stale", "stopped", "stale check"],
  ["a failed test cannot be marked ready", "falsepass", "stopped", "Failed, skipped"],
  ["lead omits a worker commit", "partial", "stopped", "all required commits"],
  ["mixed checks get one same-thread recheck", "mix-ok", "completed"],
  ["recheck cannot drop a check", "mix-omit", "stopped", "omitted"],
  ["recheck cannot move the target", "mix-move", "stopped", "changed"],
  ["second mixed result stops", "mix-repeat", "stopped", "Recheck: Failed"],
  ["failed worker evidence never gets reclassified", "mix-failed", "stopped", "Integration: Failed"],
  ["unrelated SHA cannot trigger repair", "mix-unknown", "stopped", "Integration: Failed"],
  ["unknown check on a worker SHA stops", "mix-foreign", "stopped", "Integration: Failed"],
  ["no actual final check stops", "mix-missing", "stopped", "Integration: Failed"],
  ["integrated tests failed", "failed", "stopped", "Integration: suite failed"],
];

for (const [name, mode, status, reason] of cases) test(name, async t => {
  const project = mkdtempSync(join(tmpdir(), "team-git-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const { git, base, change, combine } = fixture(project, mode === "solo");
  const jobs = ["implementation", "component", "tests"].slice(0, mode === "three" ? 3 : 2)
    .map(role => ({ role, task: "Write " + role, files: [role + ".js"], verify: "check " + role, assessment: routine }));
  if (mode === "overlap") jobs[1].files = ["IMPLEMENTATION.js"];
  if (mode === "solo") jobs.length = 0;
  if (mode === "dirty") writeFileSync(join(project, "unsaved.txt"), "preserve");
  const commits = [];
  const plan = { route: jobs.length ? "team" : "solo", contract: "Export value", acceptance: "All files work", jobs, assessment: complex };
  const payload = { project, goal: "Build the requested exports", confirmPlan: ["restart","decline"].includes(mode) };
  if (mode === "unavailable") payload.unavailableProviders = ["antigravity"];
  const report = commit => ({ status: "ready", commit, summary: "Fixture", checks: [{ commit, command: "fixture-test", result: "passed", evidence: "simulated pass" }] });
  let launches;
  const countsAtReply = [];
  function agent(turn) {
    const step = turn.origin.step;
    if (step === "plan") return { output: plan };
    if (step === "integrate") {
      if (mode === "failed") return { output: { ...report(""), status: "blocked", summary: "suite failed" } };
      const inputs = mode === "solo" ? [change("solo.js")] : mode === "partial" ? commits.slice(0,1) : commits;
      const output = report(combine(inputs));
      if (mode.startsWith("mix-")) {
        output.checks[0].command = "combined-test";
        if (mode === "mix-missing") output.checks.length = 0;
        const extra = report(mode === "mix-unknown" ? base : commits[0]).checks[0];
        if (mode === "mix-failed") extra.result = "failed";
        if (mode === "mix-foreign") extra.command = "unknown";
        output.checks.push(extra);
      }
      return { output };
    }
    if (step === "recheck-integration") {
      const head = git("rev-parse", "candidate");
      const output = report(mode === "mix-move" ? base : head);
      if (mode !== "mix-omit") output.checks.push({ ...output.checks[0], command: "combined-test" });
      if (mode === "mix-repeat") output.checks[0].commit = commits[0];
      return { output };
    }
    countsAtReply.push(launches.filter(t => t.origin.step.startsWith("worker-")).length);
    const i = Number(step.split("-")[1]);
    if (i === 0 && mode === "blocked")
      return { output: { ...report(""), status: "blocked", summary: "No test fixture" } };
    commits[i] = change(i === 0 && mode === "scope" ? "unassigned.js" : jobs[i].files[0]);
    const output = report(commits[i]);
    if (mode === "unverified" && i === 0) output.checks = [];
    if (mode === "stale" && i === 0) output.checks[0].commit = base;
    if (mode === "falsepass" && i === 0) output.checks[0].result = "failed";
    return { output };
  }
  const check = Effect.fn(function* (world) {
    launches = world.turns;
    const start = w => w.start("agent-ensemble", payload, { idempotencyKey: "example" });
    let runId;
    if (payload.confirmPlan) {
      runId = yield* world.server(Effect.fn(function* (w) {
        const run = yield* start(w);
        const ask = yield* world.asks(w, run.runId);
        assert.equal(Option.getOrUndefined(ask), "approve-plan");
        assert.equal(world.turns.length, 1);
        return run.runId;
      }));
    }
    return yield* world.server(Effect.fn(function* (w) {
      if (runId) {
        yield* w.signal({ runId, wait: "approve-plan" },
          { choice: mode === "decline" ? "Stop" : "Proceed" }, { id: "reply" });
      } else runId = (yield* start(w)).runId;
      const end = yield* world.reaches(w, runId, "completed", "stopped", "paused");
      if (Option.isNone(end)) return ["Never settled"];
      const { status: actual, detail, result } = end.value;
      if (actual !== status || (reason && !detail?.includes(reason))) return [actual + " / " + detail];
      assert.equal((yield* start(w)).runId, runId);
      const turns = world.turns;
      assert.equal(turns.filter(t => t.origin.step === "plan").length, mode === "dirty" ? 0 : 1);
      const children = turns.filter(t => t.origin.step.startsWith("worker-"));
      assert.equal(children.length, ["dirty","overlap","decline","unavailable"].includes(mode) ? 0 : jobs.length);
      if (children.length) assert.equal(countsAtReply[0], children.length, "All workers launched before the first reply");
      assert.equal(new Set(children.map(t => t.model.instanceId)).size, children.length);
      for (const turn of turns.filter(t => !t.thread)) {
        assert.deepEqual(turn.launch.workspace, { type: "worktree", baseRef: base });
        assert.equal(turn.project, project);
        assert.ok(turn.prompt.includes(payload.goal));
      }
      const integrations = turns.filter(t => t.origin.step === "integrate");
      assert.equal(integrations.length, status === "completed" || mode.startsWith("mix-") || ["partial","failed"].includes(mode) ? 1 : 0);
      const rechecks = turns.filter(t => t.origin.step === "recheck-integration");
      assert.equal(rechecks.length, ["mix-ok","mix-move","mix-omit","mix-repeat"].includes(mode) ? 1 : 0);
      if (rechecks.length) {
        assert.equal(rechecks[0].thread, integrations[0].thread);
        assert.ok(rechecks[0].prompt.includes(git("rev-parse","candidate")));
        assert.ok(rechecks[0].prompt.includes("combined-test") && rechecks[0].prompt.includes("fixture-test"));
      }
      if (mode === "mix-ok") {
        assert.equal(result.candidate.checks.length, 2);
        assert.ok(result.candidate.checks.every(c => c.commit === result.candidate.commit));
      }
      if (integrations.length) {
        assert.equal(integrations[0].thread, "thread-" + turns[0].key);
        assert.ok(commits.every(c => integrations[0].prompt.includes(c)));
      }
      if (status === "completed") {
        assert.equal(result.verification.method, "pinned");
        assert.equal(result.verification.reports[0].checks[0].evidence, "verified actual bytes");
        assert.equal(result.repair, null);
        assert.deepEqual(result.switches, []);
        assert.equal(result.branch, "candidate");
        assert.equal(result.candidate.commit, git("rev-parse", "candidate"));
        assert.equal(result.workers.length, jobs.length);
        for (const j of jobs) assert.equal(git("show", "candidate:" + j.files[0]), "export const value = 1;");
      }
      assert.equal(git("rev-parse", "HEAD"), base);
      assert.equal(git("status", "--porcelain"), mode === "dirty" ? "?? unsaved.txt" : "");
      return [];
    }));
  });
  const issues = await grade(workflow, { id: mode, task: payload.goal, source: "agent-ensemble", scenarios: [{name,agent,check}] });
  assert.deepEqual(issues, []);
});

const codex = "gpt-6.3-astra", opus = "claude-opus-5-6", sonnet = "claude-sonnet-5-6";
const gemini = "gemini-4-neon", grok = "grok-4.7";
const qwen = "lmstudio/qwen4-35b-a3b";
const cloudLimit = { plan: "usage_limit_reached", "plan-backup-1": "You've hit your 5-hour limit",
  "plan-backup-2": "You have reached your Antigravity quota for this period.",
  "plan-backup-3": "Grok Build usage limit reached." };
const localLead = [["plan", codex, opus], ["plan", opus, gemini], ["plan", gemini, grok], ["plan", grok, qwen]];
const quota = "You’ve hit your usage limit. Try again at 3:37 PM.";
const scenarios = [
  { name: "plan on Opus after Codex runs out, restart at approval and keep Opus",
    failures: { plan: quota }, changes: [["plan", codex, opus]], restart: true },
  { name: "Claude session limit replaces just one worker",
    failures: { "worker-0": "You've hit your session limit · resets 5:20pm" },
    changes: [["worker-0", sonnet, gemini]] },
  { name: "Antigravity individual quota uses Sonnet",
    failures: { "worker-1": "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s." },
    changes: [["worker-1", gemini, sonnet]] },
  { name: "Grok test worker uses Antigravity", three: true,
    failures: { "worker-2": "PRO_USER_USAGE_LIMIT" }, changes: [["worker-2", grok, gemini]] },
  { name: "new integrator receives verified commits without repeating workers",
    failures: { integrate: "insufficient_quota" }, changes: [["integrate", codex, opus]] },
  { name: "solo execution can switch models too", solo: true,
    failures: { integrate: "You've run out of credits" }, changes: [["integrate", codex, opus]] },
  { name: "skip an excluded backup on credit failure", skip: ["claudeAgent"], solo: true,
    failures: { plan: "Your ChatGPT usage limit was reached" }, changes: [["plan", codex, gemini]] },
  { name: "integrator skips an account depleted by a worker",
    failures: { "worker-0": "Your credit balance is too low", integrate: quota },
    changes: [["worker-0", sonnet, gemini], ["integrate", codex, gemini]] },
  { name: "account depletion during planning carries into workers",
    failures: { plan: quota, "plan-backup-1": "Claude usage limit reached." },
    changes: [["plan", codex, opus], ["plan", opus, gemini], ["worker-0", sonnet, gemini]] },
  { name: "both workers independently switch and integrate only once",
    concurrentLimits: true,
    failures: { "worker-0": "You're out of extra usage", "worker-1": "QUOTA_EXHAUSTED" },
    changes: [["worker-0", sonnet, gemini], ["worker-1", gemini, sonnet]] },
  { name: "all cloud quotas spent, Qwen plans and integrates after restart",
    failures: cloudLimit, changes: localLead, restart: true, solo: true },
  { name: "every worker role and the lead can finish entirely on OpenCode",
    failures: cloudLimit, three: true,
    changes: [...localLead, ["worker-0", sonnet, qwen], ["worker-1", gemini, qwen], ["worker-2", grok, qwen]] },
  { name: "Qwen takes over integration with worker evidence on a fresh checkout",
    failures: { integrate: quota, "integrate-backup-1": quota, "integrate-backup-2": quota, "integrate-backup-3": quota },
    changes: localLead.map(([, from, to]) => ["integrate", from, to]) },
  { name: "missing local server stops with guidance without repeating cloud models",
    failures: { ...cloudLimit, "plan-backup-4": "Connection refused" }, changes: localLead,
    stop: "Check the local LM Studio server" },
  { name: "all eligible models exhausted with OpenCode excluded ends without a loop",
    failures: cloudLimit, skip: ["opencode"],
    changes: [...localLead.slice(0, 3), ["plan", grok, null]], stop: "all eligible providers" },
  { name: "a login failure in a backup stops the chain",
    failures: { plan: quota, "plan-backup-1": "Not signed in" }, changes: [["plan", codex, opus]],
    stop: "Not signed in" },
  { name: "a model report about credits cannot change providers",
    blocked: true, stop: "out of credits" },
  { name: "an interrupted turn stays interrupted", interrupted: true,
    failures: { plan: quota }, stop: "stopped" },
  ...["429 Too many requests", "Rate limit exceeded", "Network timeout", "Sign in required",
      "Quota exceeded for requests per minute", "Disk quota exceeded", "Storage quota exceeded", "403 Forbidden: quota exceeded",
      "rateLimitExceeded", "429 RESOURCE_EXHAUSTED", "Signed out. Usage limit reached.",
      "context length exceeded", "Usage limit reached; its turn could not be stopped"]
    .map(message => ({ name: "no switch for " + message, failures: { plan: message }, stop: message })),
];

for (const scenario of scenarios) test(scenario.name, async t => {
  const project = mkdtempSync(join(tmpdir(), "team-credits-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const { git, base, change, combine } = fixture(project, !!scenario.solo);
  const jobs = ["implementation", "component", "tests"].slice(0, scenario.solo ? 0 : scenario.three ? 3 : 2)
    .map(role => ({ role, task: "Build " + role, files: [role + ".js"], verify: "check " + role, assessment: routine }));
  const plan = { route: jobs.length ? "team" : "solo", contract: "Shared API", acceptance: "Exports work", jobs, assessment: complex };
  const payload = { project, goal: "Build exports", confirmPlan: !!scenario.restart, unavailableProviders: scenario.skip ?? [] };
  const reports = [];
  const changes = (scenario.changes ?? []).map(change => [...change]);
  const success = commit => ({ status: "ready", commit, summary: "Verified", checks: [
    { commit, command: "test", result: "passed", evidence: "ok" }] });
  let planner;
  function agent(turn) {
    const name = turn.origin.step;
    if (scenario.failures?.[name])
      return { ending: scenario.interrupted ? "stopped" : "failed", detail: "failed: " + scenario.failures[name] };
    if (name.startsWith("plan")) {
      planner = turn;
      return { output: plan };
    }
    if (name.startsWith("integrate")) {
      return { output: success(combine(jobs.length ? reports : [change("solo.js")])) };
    }
    const i = Number(name.split("-")[1]);
    if (i === 0 && scenario.blocked)
      return { output: { status: "blocked", summary: "out of credits", checks: [], commit: "" } };
    reports[i] = change(jobs[i].files[0]);
    return { output: success(reports[i]) };
  }
  const check = Effect.fn(function* (world) {
    const start = w => w.start("agent-ensemble", payload, { idempotencyKey: "recovery" });
    let runId;
    if (scenario.restart) runId = yield* world.server(Effect.fn(function* (w) {
      const run = yield* start(w);
      assert.equal(Option.getOrUndefined(yield* world.asks(w, run.runId)), "approve-plan");
      return run.runId;
    }));
    return yield* world.server(Effect.fn(function* (w) {
      if (runId) yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Proceed" }, { id: "yes" });
      else runId = (yield* start(w)).runId;
      const end = yield* world.reaches(w, runId, "completed", "stopped", "paused");
      if (Option.isNone(end)) return ["Never settled"];
      const { status, detail, result } = end.value;
      assert.equal(status, scenario.stop ? "stopped" : "completed", detail ?? scenario.name);
      if (scenario.stop) assert.ok(detail.includes(scenario.stop), detail);
      const { steps, questions } = yield* w.get(runId);
      assert.equal(questions.length, 0);
      const dispatches = steps.filter(step => step.name.startsWith("audit.dispatch."));
      assert.equal(dispatches.length, steps.filter(step => step.kind === "agent").length);
      assert.ok(dispatches.every(step => step.attempts === 1));
      for (const turn of world.turns) {
        const logged = dispatches.find(s => s.name === "audit.dispatch." + turn.origin.step).result;
        assert.equal(logged.mode, turn.thread ? "continue" : "new");
        assert.equal(logged.model, (turn.thread ? planner.model : turn.model).model);
        assert.equal(logged.provider, (turn.thread ? planner.model : turn.model).instanceId);
        if (turn.origin.step.includes("-backup-")) assert.ok(["quota","cooldown"].includes(logged.trigger));
      }
      const notices = steps.filter(step => step.kind === "step" && step.name.includes("reached a usage limit"));
      if (scenario.concurrentLimits) {
        // A sibling may already have marked the first backup exhausted by
        // the time the replacement gets a seat. Never send work back to it.
        for (const change of changes) {
          const decision = steps.find(s => s.name.startsWith("capacity." + change[0] + "-backup-1.") && s.result.slot);
          const other = change[0] === "worker-0" ? "antigravity" : "claudeAgent";
          if (decision.result.held.includes(other)) change[2] = codex;
          assert.ok(!decision.result.held.includes(decision.result.slot.provider));
        }
      }
      assert.equal(notices.length, changes.length);
      for (const [stage, from, to] of changes) {
        assert.ok(notices.some(s => s.name.startsWith(stage + " · " + from) &&
          s.name.endsWith(to || "no backup left") && s.result === "journal" && s.attempts === 1));
      }
      const turns = world.turns;
      for (const turn of turns) {
        const [stage, backup] = turn.origin.step.split("-backup-");
        if (turn.thread) {
          assert.equal(stage, "integrate");
          assert.equal(backup, undefined);
          assert.equal(turn.thread, "thread-" + planner.key);
        } else {
          assert.equal(turn.project, project);
          assert.deepEqual(turn.launch.workspace, { type: "worktree", baseRef: base });
          const primary = { plan: codex, "worker-0": sonnet, "worker-1": gemini, "worker-2": grok };
          const target = backup ? changes.filter(c => c[0] === stage)[Number(backup) - 1]?.[2] : primary[stage];
          assert.equal(turn.model.model, target);
          if (target === qwen) assert.equal(turn.model.instanceId, "opencode");
          assert.ok(!payload.unavailableProviders.includes(turn.model.instanceId));
        }
        assert.ok(turn.prompt.includes(payload.goal));
        // Continuations keep the original planner model without a new model selection.
        const onLocal = (turn.thread ? planner.model : turn.model).instanceId === "opencode";
        assert.equal(turn.prompt.includes("search for t3_submit_output first"), onLocal);
        assert.equal(turn.prompt.includes("Submit the plan only. End the turn without starting work."), onLocal && stage === "plan");
        assert.ok(!turn.prompt.includes("t3-code-"), "Never hard-code a session namespace");
        if (stage === "integrate") {
          assert.ok(turn.prompt.includes(JSON.stringify(plan)));
          assert.ok(reports.every(sha => turn.prompt.includes(sha)));
        }
        if (stage.startsWith("worker")) assert.ok(turn.prompt.includes(JSON.stringify(jobs[Number(stage.split("-")[1])])));
      }
      for (const name of Object.keys(scenario.failures ?? {})) {
        // The versioned T3 agent primitive retries a failed turn once, before reporting the error.
        assert.equal(turns.filter(t => t.origin.step === name).length, scenario.interrupted ? 1 : 2);
      }
      if (scenario.stop) {
        assert.equal(turns.filter(t => t.origin.step.startsWith("integrate")).length, 0);
      } else {
        assert.deepEqual(result.switches.map(s => [s.stage, s.from, s.to]), changes);
        assert.equal(result.candidate.commit, git("rev-parse", "candidate"));
        assert.deepEqual(result.workers.map(w => w.commit), reports);
        assert.equal(turns.filter(t => !scenario.failures?.[t.origin.step]).length, jobs.length + 2);
        for (const job of jobs) assert.equal(git("show", "candidate:" + job.files[0]), "export const value = 1;");
      }
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(git("rev-parse", "HEAD"), base);
      return [];
    }));
  });
  const issues = await grade(workflow, { id: scenario.name, task: payload.goal, source: "agent-ensemble",
    scenarios: [{ name: scenario.name, agent, check }] });
  assert.deepEqual(issues, []);
});

// Both agents claim all checks pass. Only the test from the starting commit
// actually looks at the bad bytes. Use real commits, including the repair.
const verifyCases = [
  ["return only the faulty path to its original worker", "owner"],
  ["narrow failure wins over a simultaneous broad failure", "narrow"],
  ["missing check input is not a test result", "missing-input", "Verification blocked"],
  ["cross-module check goes to the integrator", "cross"],
  ["solo candidate receives one repair", "solo-fix"],
  ["credit exhaustion on repair keeps the combined base", "fix-limit"],
  ["an underestimated repair hands off once on the combined commit", "fix-promote"],
  ["a promoted worker retains ownership for the single repair", "promoted-owner"],
  ["an earlier upgrade cannot escalate a second time on repair", "second-upgrade", "cannot escalate further"],
  ["unsuccessful repair stops after one attempt", "bad-fix", "still failed"],
  ["the full suite catches a new regression", "regression", "still failed"],
  ["repair cannot edit a sibling", "scope-fix", "out-of-scope"],
  ["repair cannot use an older parent", "parent-fix", "single child"],
  ["repair needs evidence on its own SHA", "stale-fix", "stale check"],
  ["syntax error in pinned checker blocks repair", "syntax", "Verification blocked"],
  ["filesystem access denial blocks repair", "denied", "Verification blocked"],
  ["broken checker is not a code defect", "infra", "Verification blocked"],
  ["integrator cannot replace a pinned script", "tamper", "protected verification"],
  ["policy cannot name a parent directory", "escape", "Invalid or duplicate"],
  ["a missing pinned script stops before planning", "missing", "Missing or oversized"],
  ["policy rejects an empty suite", "empty", "Expected 1"],
  ["a review branch cannot mask a moved candidate", "review-moved", "lost the candidate"],
  ["a clean fresh reviewer can accept the candidate", "review-pass"],
  ["fresh reviewer routes an issue to one owner", "review-fix"],
  ["review omitting a prior check cannot pass", "review-drop", "omitted"],
  ["a reviewer cannot report against the base", "review-stale", "another commit"],
  ["an ambiguous diagnostic stops without guessing", "review-unowned", "No safe repair scope"],
  ["a blocked reviewer cannot trigger a repair", "review-blocked", "Verification blocked"],
  ["a reviewer cannot pass with a failing check", "review-contradiction", "disagrees"],
  ["reviewer credit fallback has a fresh pinned worktree", "review-limit"],
];

for (const [name, mode, stop] of verifyCases) test(name, async t => {
  const project = mkdtempSync(join(tmpdir(), "team-repair-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const manual = mode.startsWith("review-");
  const lead = mode === "cross" || mode === "solo-fix";
  const whole = ["left.js", "right.js"];
  const jobs = (mode === "solo-fix" ? [] : whole).map((file, i) => ({
    role: i ? "component" : "implementation", task: file, files: [file], verify: "smoke", assessment: routine,
  }));
  const plan = { route: jobs.length ? "team" : "solo", jobs, contract: "Plain data", acceptance: "Correct values", assessment: complex };
  const scripts = {
    "both.mjs": `import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
assert.equal(process.env.TEAM_PILOT_TEST, undefined);
assert.throws(() => writeFileSync("forbidden", "no"), {code:"ERR_ACCESS_DENIED"});
assert.equal(readFileSync(process.argv[2]+"/right.js","utf8"), "sibling");
assert.notEqual(readFileSync(process.argv[2]+"/left.js","utf8"), "regression");
console.log("integrated pass")`,
    "left.mjs": mode === "infra" ? 'console.error("bad test setup"); process.exit(2)' :
      `import { readFileSync } from "node:fs";
const value = readFileSync(process.argv[2]+"/left.js","utf8");
if (value.startsWith("wrong")) {console.error("expected correct, got wrong"); process.exit(1)}
console.log("corrected")`,
  };
  if (mode === "narrow") scripts["both.mjs"] += '\nassert.equal(readFileSync(process.argv[2]+"/left.js","utf8"), "correct");';
  if (mode === "syntax") scripts["left.mjs"] = "invalid syntax ***";
  if (mode === "denied") scripts["left.mjs"] = 'import {readFileSync} from "node:fs"; readFileSync("/this-path-is-outside-the-check");';
  const checks = [
    { script: "both.mjs", files: whole },
    { script: "left.mjs", files: mode === "cross" ? whole : ["left.js"] },
  ];
  if (mode === "missing-input") checks[0].files = ["absent.js"];
  if (mode === "escape") checks[0].files = ["../leak"];
  if (mode === "missing") checks[0].script = "gone.mjs";
  if (mode === "empty") checks.length = 0;
  const { git, base, combine } = fixture(project, false, manual ? null : { checks, scripts });
  function commit(parent, changes) {
    git("read-tree", parent);
    try {
      for (const [file, value] of Object.entries(changes)) {
        writeFileSync(join(project, ".git/content"), value);
        const blob = git("hash-object", "-w", ".git/content");
        git("update-index", "--add", "--cacheinfo", "100644", blob, file);
      }
      return git("commit-tree", git("write-tree"), "-p", parent, "-m", "test");
    } finally {
      git("read-tree", base);
    }
  }
  const payload = { ...(["bad-fix","regression"].includes(mode) ? { recovery:{finalRepairs:1} } : {}), oversight: "off", project, goal: "Test automatic targeted repairs", confirmPlan: false };
  const claimedPass = head => ({ output: { status: "ready", summary: "Passed", commit: head, checks: [
    { commit: head, result: "passed", command: "touch should-never-run", evidence: "claimed" },
  ] } });
  const workers = [];
  let candidate, repaired, owner;
  const requestExpert = { output: { status: "escalate", summary: "left.js has an unexpected shared-state invariant",
    commit: "", checks: [] } };
  const reviewSteps = [];
  function agent(turn) {
    const stage = turn.origin.step;
    if (stage === "plan") {
      if (lead) owner = turn;
      return { output: plan };
    }
    if (stage.startsWith("worker-")) {
      if (stage === "worker-0" && ["promoted-owner","second-upgrade"].includes(mode)) return requestExpert;
      const i = Number(stage.split("-")[1]);
      if (!lead && !i) owner = turn;
      workers[i] = commit(base, { [whole[i]]: i ? "sibling" : "wrong" });
      return claimedPass(workers[i]);
    }
    if (stage === "integrate") {
      candidate = combine(workers.length ? workers : [commit(base, {"left.js":"wrong","right.js":"sibling"})]);
      if (mode === "tamper") {
        candidate = commit(candidate, { "left.mjs":"process.exit(0)" });
        git("branch", "tampered", candidate);
      }
      return claimedPass(candidate);
    }
    if (stage.startsWith("verify-")) {
      reviewSteps.push(turn);
      if (mode === "review-limit" && stage === "verify-candidate")
        return { ending: "failed", detail: "failed: usage_limit_reached" };
      git("branch", repaired ? "another-review" : "a-review", repaired || candidate);
      if (mode === "review-moved") git("branch", "-f", "candidate", base);
      const fail = !repaired && !["review-pass", "review-limit"].includes(mode);
      const observations = [
        { command:"left", files: mode === "review-unowned" ? [] : ["left.js"],
          result: fail ? "failed" : "passed", evidence: "expected correct, got wrong" },
        { command:"all", files:whole, result:"passed", evidence:"all check output" },
      ];
      if (repaired && mode === "review-drop") observations.pop();
      return {output: { commit: mode === "review-stale" ? base : repaired || candidate, summary: "reviewed",
        status: mode === "review-blocked" ? "blocked" : fail && mode !== "review-contradiction" ? "failed" : "passed",
        checks: observations }};
    }
    if (stage === "repair-implementation" && mode === "fix-limit")
      return { ending: "failed", detail: "failed: usage_limit_reached" };
    if (stage === "repair-implementation" && ["fix-promote","second-upgrade"].includes(mode)) return requestExpert;
    assert.ok(stage.startsWith("repair-"));
    const edits = { "left.js": mode === "bad-fix" ? "wrong" : mode === "regression" ? "regression" : "correct" };
    if (mode === "scope-fix") edits["right.js"] = "unauthorized";
    // The failed fix still changes bytes, without fixing the assertion.
    if (mode === "bad-fix") {
      edits["left.js"] = "wrong-again";
    }
    repaired = commit(mode === "parent-fix" ? base : candidate, edits);
    git("branch", "repaired", repaired);
    const output = claimedPass(repaired);
    if (mode === "stale-fix") output.output.checks[0].commit = candidate;
    return output;
  }
  const check = Effect.fn(function* (world) {
    return yield* world.server(Effect.fn(function* (w) {
      const start = () => w.start("agent-ensemble", payload, { idempotencyKey: "repair" });
      const run = yield* start();
      const end = yield* world.reaches(w, run.runId, "completed", "stopped", "paused");
      if (Option.isNone(end)) return ["Never settled"];
      const { status, detail, result } = end.value;
      assert.equal(status, stop ? "stopped" : "completed", detail || mode);
      if (stop) assert.ok(detail.includes(stop), detail);
      assert.equal((yield* start()).runId, run.runId);
      const turns = world.turns;
      if (["escape","missing","empty"].includes(mode)) assert.equal(turns.length, 0);
      const repairs = turns.filter(x => x.origin.step.startsWith("repair-"));
      const shouldRepair = ["owner","narrow","cross","solo-fix","fix-limit","fix-promote","promoted-owner","second-upgrade","bad-fix","regression","scope-fix",
        "parent-fix","stale-fix","review-fix","review-drop"].includes(mode);
      assert.equal(repairs.length, shouldRepair ? (mode === "fix-limit" ? 3 : mode === "fix-promote" ? 2 : 1) : 0);
      if (shouldRepair) {
        assert.equal(repairs[0].thread, "thread-" + owner.key);
        assert.equal(repairs[0].origin.step, lead ? "repair-integration" : "repair-implementation");
        assert.ok(repairs[0].prompt.includes(candidate));
        assert.ok(repairs[0].prompt.includes("expected correct, got wrong"));
        assert.equal(turns.filter(x => /^worker-\d+$/.test(x.origin.step)).length, jobs.length);
      }
      if (mode === "fix-promote") {
        const upgrade = repairs.at(-1);
        assert.equal(upgrade.thread, undefined);
        assert.equal(upgrade.model.model, opus);
        assert.equal(upgrade.launch.workspace.baseRef, candidate);
        assert.ok(upgrade.prompt.includes("unexpected shared-state invariant") && upgrade.prompt.includes("expected correct, got wrong"));
        assert.equal(result.escalations[0].stage, "repair-implementation");
      }
      if (mode === "promoted-owner") {
        assert.equal(owner.model.model, opus);
        assert.equal(result.escalations.length, 1);
        assert.equal(result.routing.find(r => r.stage === "repair-implementation").model.model, opus);
      }
      for (const review of reviewSteps) {
        assert.equal(review.thread, undefined);
        assert.equal(review.launch.workspace.baseRef, review.origin.step === "verify-repair" ? repaired : candidate);
        assert.ok(!review.prompt.includes("touch should-never-run"));
      }
      if (mode === "fix-limit") {
        assert.equal(repairs.at(-1).launch.workspace.baseRef, candidate);
        assert.equal(repairs.at(-1).model.instanceId, "antigravity");
        assert.equal(result.switches[0].stage, "repair-implementation");
      }
      if (mode === "review-limit") assert.equal(result.switches[0].stage, "verify-candidate");
      if (!stop) {
        assert.equal(result.verification.method, manual ? "independent-agent" : "pinned");
        assert.equal(result.candidate.commit, repaired || candidate);
        assert.equal(result.branch, repaired ? "repaired" : "candidate");
        const records = result.verification.reports;
        assert.deepEqual(records.map(r => r.commit), repaired ? [candidate, repaired] : [candidate]);
        assert.equal(records.at(-1).status, "passed");
        if (repaired) {
          assert.equal(result.repair.owner, lead ? "integration" : "implementation");
          assert.equal(git("rev-parse", repaired+"^"), candidate);
          assert.equal(git("show", repaired+":right.js"), "sibling");
          assert.equal(git("show", repaired+":left.js"), "correct");
          assert.equal(records[0].status, "failed");
          if (!manual) {
            assert.equal(records[0].checks[1].exitCode, 1);
            assert.deepEqual(records[1].checks.map(c => c.command), ["left.mjs", "both.mjs"]);
            assert.ok(records[1].checks.every(c => c.exitCode === 0 && c.commit === repaired));
          }
        }
      }
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(git("rev-parse", "HEAD"), base);
      return [];
    }));
  });
  assert.deepEqual(await grade(workflow, {id:mode, source:"agent-ensemble", task:payload.goal, scenarios:[{name,agent,check}]}), []);
});

// Both questions are durable boundaries. Run the planner, editor and dispatch
// in separate server lifetimes so an in-memory approval cannot pass these tests.
const edits = [
  ["revise the team, restart twice and dispatch only the new owners", "team"],
  ["revise a solo plan into a team", "expand"],
  ["revise a team into solo work", "solo"],
  ["decline a replacement without starting any workers", "stop", "Plan held"],
  ["withdraw a replacement without starting any workers", "withdraw", "Plan held"],
  ["reject blank feedback and keep the original question open", "blank", "Plan held"],
  ["reject overlapping ownership after revision", "overlap", "Overlapping"],
  ["protect a pinned script after revision even with changed case", "protected", "reserved path"],
  ["reject an unavailable new primary before dispatch", "missing", "provider unavailable"],
  ["stop when the new plan is blocked", "blocked", "Decision needed"],
  ["stop when the replacement goal is empty", "empty", "goal: missing revised goal"],
  ["leave an edit made during the first question alone", "dirty", "Checkout changed"],
  ["refuse a moved starting commit at the second question", "moved", "Checkout changed"],
  ["survive a credit switch in both planning turns", "switch"],
  ["carry a revision through worker and integration fallback", "backup"],
  ["give an independent reviewer only the revised scope", "reviewer"],
  ["preserve literal whitespace and Markdown fences in a worker check", "literal"],
];
for (const [name, mode, stopReason] of edits) test("edit / " + name, async t => {
  const project = mkdtempSync(join(tmpdir(), "edit-plan-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const { git, base, change, combine } = fixture(project, mode === "solo", mode === "reviewer" ? null : undefined);
  const payload = { project, goal: "Build CSV and JSON" };
  if (mode === "missing") payload.unavailableProviders = ["cursor"];
  const job = role => ({ role, task: "Write " + role, files: [role + ".js"], verify: "check " + role, assessment: routine });
  const initial = { route: mode === "expand" ? "solo" : "team", contract: "CSV and JSON exports",
    acceptance: "Both formats work", assessment: complex, jobs: mode === "expand" ? [] : [job("implementation"), job("component")] };
  if (mode === "literal") initial.jobs[0].verify = "assert.equal(label('   '), '!')\n```\n**example**";
  const note = mode === "solo" ? "Keep only JSON. Work solo." : "Keep only JSON. Split implementation and tests.";
  const replacement = { route: mode === "solo" ? "solo" : "team", contract: "JSON array export",
    acceptance: "Check an empty array", assessment: complex, jobs: mode === "solo" ? [] : [job("implementation"), job("tests")] };
  if (mode === "overlap") replacement.jobs[1].files = ["Implementation.js/nested"];
  if (mode === "protected") replacement.jobs[1].files = ["ASSERT.mjs"];
  if (mode === "blocked") Object.assign(replacement, { route: "blocked", contract: "Decision needed", jobs: [] });
  const goal = mode === "empty" ? " " : "Deliver JSON with empty result coverage";
  const failure = mode === "switch" ? ["plan", "revise-plan"] : mode === "backup" ? ["worker-1", "integrate"] : [];
  const commits = [];
  const report = commit => ({ status: "ready", commit, summary: "Done", checks: [
    { commit, command: "test", result: "passed", evidence: "ok" }] });
  function agent(turn) {
    const stage = turn.origin.step;
    if (failure.includes(stage)) return { ending: "failed", detail: "failed: " + quota };
    if (stage.startsWith("plan")) return { output: initial };
    if (stage.startsWith("revise-plan")) return { output: { goal, plan: replacement } };
    if (stage.startsWith("worker-")) {
      const index = Number(stage.split("-")[1]);
      commits[index] = change(replacement.jobs[index].files[0]);
      return { output: report(commits[index]) };
    }
    if (stage === "verify-candidate") return { output: { status: "passed", summary: "ok",
      commit: git("rev-parse", "candidate"), checks: [{ command: "test", result: "passed", evidence: "ok", files: [] }] } };
    assert.match(stage, /^integrate/);
    return { output: report(combine(mode === "solo" ? [change("solo.js")] : commits)) };
  }
  const check = Effect.fn(function* (world) {
    const start = w => w.start("agent-ensemble", payload, { idempotencyKey: "editable" });
    const first = "approve-plan", second = "approve-revised-plan";
    const seen = () => world.turns.map(t => t.origin.step);
    const runId = yield* world.server(Effect.fn(function* (w) {
      const { runId } = yield* start(w);
      assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), first);
      const [q] = yield* w.questions;
      assert.deepEqual(q.request.choices, ["Proceed", "Revise", "Stop"]);
      assert.equal(q.request.choiceDetails.find(c => c.value === "Revise").requireReason, true);
      const { data } = q.request;
      assert.deepEqual(data.plan, initial);
      if (mode === "literal") assert.ok(data.body.includes("````text\n" + initial.jobs[0].verify + "\n````"));
      for (const field of [payload.goal, initial.contract, initial.acceptance, data.lead.model,
        ...initial.jobs.flatMap(j => [j.task, j.verify, ...j.files]), ...data.assigned.map(m => m.model)])
        assert.ok(data.body.includes(field), field);
      assert.ok(seen().every(s => s.startsWith("plan")));
      return runId;
    }));
    const invalid = ["blocked","protected","overlap","missing","empty","dirty","blank"].includes(mode);
    yield* world.server(Effect.fn(function* (w) {
      const target = { runId, wait: first };
      if (mode === "blank") {
        yield* w.signal(target, { choice: "Revise", reason: " " }, { id: "empty" }).pipe(Effect.flip);
        assert.equal((yield* w.questions)[0].name, first);
        yield* w.signal(target, { choice: "Stop" }, { id: "stop" });
      } else {
        if (mode === "dirty") writeFileSync(join(project, "unsaved.txt"), "preserve");
        yield* w.signal(target, { choice: "Revise", reason: note }, { id: "edit" });
      }
      if (invalid) {
        assert.equal(Option.getOrUndefined(yield* world.reaches(w, runId, "stopped", "paused"))?.status, "stopped");
        return;
      }
      assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), second);
      const [q] = yield* w.questions;
      assert.deepEqual(q.request.choices, ["Proceed", "Stop"]);
      assert.deepEqual(q.request.data.plan, replacement);
      assert.equal(q.request.data.goal, goal);
      assert.equal(q.request.data.edit, note);
      for (const field of [note, goal, replacement.contract, replacement.acceptance])
        assert.ok(q.request.data.body.includes(field), field);
      if (mode === "team") assert.match(q.request.data.body, /removed component, added tests/);
      if (mode === "solo") assert.match(q.request.data.body, /team → solo/);
      assert.equal(q.request.data.lead.model, mode === "switch" ? gemini : codex);
      if (replacement.jobs.length) assert.deepEqual(q.request.data.assigned.map(m => m.model),
        [mode === "switch" ? gemini : sonnet, grok]);
      assert.ok(seen().every(s => /^(plan|revise-plan)/.test(s)));
      yield* w.signal({ runId, wait: second }, { choice: "Revise", reason: "again" }, { id: "extra" }).pipe(Effect.flip);
      assert.equal((yield* w.questions)[0].name, second);
    }));
    return yield* world.server(Effect.fn(function* (w) {
      assert.equal((yield* start(w)).runId, runId);
      if (!invalid) {
        assert.equal((yield* w.questions)[0].name, second);
        assert.ok(seen().every(s => /^(plan|revise-plan)/.test(s)));
        if (mode === "moved") git("commit", "--allow-empty", "-qm", "later work");
        if (mode === "withdraw") yield* w.withdraw(runId, second, { by: "test" });
        else yield* w.signal({ runId, wait: second }, { choice: mode === "stop" ? "Stop" : "Proceed" }, { id: "final" });
      }
      const end = Option.getOrUndefined(yield* world.reaches(w, runId, "completed", "stopped", "paused"));
      assert.equal(end?.status, stopReason ? "stopped" : "completed", end?.detail);
      const turns = world.turns;
      // T3 can retry a failed provider turn itself. Count successful planning turns.
      assert.equal(seen().filter(s => s.startsWith("plan") && !failure.includes(s)).length, 1);
      const revisions = turns.filter(t => t.origin.step.startsWith("revise-plan"));
      const corrections = revisions.filter(t => t.origin.step.startsWith("revise-plan-correct-"));
      assert.equal(corrections.length, mode === "empty" ? 2 : 0);
      for (const correction of corrections) {
        assert.equal(correction.thread, revisions[0].thread);
        assert.match(correction.prompt, /goal: missing revised goal/);
      }
      const proposals = revisions.filter(t => !corrections.includes(t));
      assert.equal(proposals.filter(t => !failure.includes(t.origin.step)).length, ["blank","dirty"].includes(mode) ? 0 : 1);
      for (const turn of proposals) {
        for (const field of [base, payload.goal, note]) assert.ok(turn.prompt.includes(field));
        const proposal = turn.prompt.match(/^Previous proposal: (.+)$/m);
        assert.ok(proposal);
        assert.deepEqual(JSON.parse(proposal[1]), initial);
      }
      const downstream = turns.filter(t => !/^(plan|revise-plan)/.test(t.origin.step));
      if (stopReason) {
        assert.ok(end.detail.includes(stopReason), end.detail);
        assert.equal(downstream.length, 0);
        if (mode === "dirty") assert.equal(git("status", "--porcelain"), "?? unsaved.txt");
        return [];
      }
      const { result } = end;
      assert.deepEqual(result.plan, replacement);
      assert.equal(result.edit, note);
      assert.equal(result.goal, goal);
      assert.equal(result.workers.length, replacement.jobs.length);
      assert.equal(result.verification.method, mode === "reviewer" ? "independent-agent" : "pinned");
      for (const turn of downstream) {
        for (const field of [goal, replacement.contract, replacement.acceptance]) assert.ok(turn.prompt.includes(field));
        assert.ok(!turn.prompt.includes("CSV"));
        if (turn.origin.step.startsWith("worker-"))
          assert.ok(turn.prompt.includes(JSON.stringify(replacement.jobs[Number(turn.origin.step.split("-")[1])])));
      }
      const initialLead = turns.find(t => t.origin.step === (mode === "switch" ? "plan-backup-1" : "plan"));
      assert.equal(revisions[0].thread, "thread-" + initialLead.key);
      if (mode === "switch") assert.equal(revisions.at(-1).launch.workspace.baseRef, base);
      const integration = turns.find(t => t.origin.step === "integrate");
      assert.equal(integration.thread, "thread-" + (mode === "switch" ? revisions.at(-1) : initialLead).key);
      assert.deepEqual(result.switches.map(s => s.stage), mode === "switch" ? ["plan","revise-plan","worker-0"] : failure);
      assert.equal(git("rev-parse","HEAD"), base);
      assert.equal(git("status","--porcelain"), "");
      return [];
    }));
  });
  assert.deepEqual(await grade(workflow, { id:mode, source:"agent-ensemble", task:payload.goal, scenarios:[{name,agent,check}] }), []);
});

// Difficulty is orthogonal to role. Verify the actual T3 model and starting
// commit, as well as the explanation and prediction shown before dispatch.
const routingCases = [
  ["complex implementation starts on Opus", "complex", [opus, gemini]],
  ["a low-confidence routine estimate starts on Opus", "uncertain", [opus, gemini]],
  ["a small but high-risk change starts on Opus", "risk", [opus, gemini]],
  ["an uncertain component starts on Astra", "component", [sonnet, codex]],
  ["a complex test assignment starts on Astra", "tests", [sonnet, codex]],
  ["a routine solo task starts on Sonnet", "solo", []],
  ["a low-confidence solo estimate keeps the lead", "solo-hard", []],
  ["reassess a job after an edit and restart", "edit", [opus, gemini]],
  ["reject a plan with a blank explanation", "blank", null, "difficulty rationale"],
  ["check the selected primary before starting siblings", "unavailable", null, "provider unavailable"],
  ["escalate just the underestimated implementation", "promote", [opus, gemini]],
  ["a solo handoff starts fresh on Opus", "solo-promote", []],
  ["a component can request an expert", "component-promote", [sonnet, codex]],
  ["expert handoff retains scope audit", "scope", null, "out-of-scope"],
  ["decline an escalation with an existing commit", "partial", null, "invalid handoff"],
  ["decline an escalation with checks", "checks", null, "invalid handoff"],
  ["decline an escalation without findings", "no-reason", null, "invalid handoff"],
  ["do not escalate a blocked task based on prose", "blocked", null, "needs expert help"],
  ["an expert cannot request another handoff", "repeat", null, "cannot escalate further"],
  ["credit fallback during an upgrade keeps the same finding", "upgrade-quota", [codex, gemini]],
  ["skip a depleted Claude account on reassessment", "spent", [codex, gemini]],
  ["no expert left after planning stops an explicit handoff", "none", null, "unavailable expert"],
  ["a complex worker falls back on quota, not difficulty", "quota", [codex, gemini]],
  ["a sign-out during upgrade stops instead of switching", "login", null, "Not signed in"],
  ["a new reviewer uses a different expert when available", "review", [sonnet, gemini]],
];
for (const [name, mode, expected, failure] of routingCases) test("routing / " + name, async t => {
  const project = mkdtempSync(join(tmpdir(), "route-test-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const solo = mode.startsWith("solo");
  const { git, base, change, combine } = fixture(project, solo, mode === "review" ? null : undefined);
  const jobs = (solo ? [] : ["implementation", mode === "tests" ? "tests" : "component"])
    .map(role => ({ role, task: "Create " + role, files: [role + ".js"], verify: "test " + role, assessment: routine }));
  if (["complex","quota","repeat"].includes(mode)) jobs[0].assessment = complex;
  if (mode === "uncertain") jobs[0].assessment = uncertain;
  if (mode === "risk") jobs[0].assessment = risky;
  if (mode === "blank") jobs[0].assessment = { ...routine, reason: "  " };
  if (["component","tests","unavailable"].includes(mode)) jobs[1].assessment = uncertain;
  if (mode === "unavailable") jobs[1].role = "tests";
  const plan = { route: solo ? "solo" : "team", contract: "Preserve the API", acceptance: "Run all tests", jobs,
    assessment: solo && mode !== "solo-hard" ? routine : uncertain };
  const payload = { oversight: "off", project, goal: "Add reporting", confirmPlan: !["blank","unavailable"].includes(mode) };
  // Exclude the complex implementation primary. The planner can still run on Codex.
  if (mode === "unavailable") { jobs[0].assessment = complex; payload.unavailableProviders = ["claudeAgent"]; }
  const revised = mode === "edit" ? { ...plan, jobs: [{ ...jobs[0], assessment: risky }, jobs[1]] } : plan;
  const obstacle = "implementation.js must maintain a state invariant during a nested update.";
  const promoteAt = mode === "solo-promote" ? "integrate" : mode === "component-promote" ? "worker-1" :
    ["promote","scope","partial","checks","no-reason","blocked","repeat","upgrade-quota","spent","none","login"].includes(mode)
      ? (mode === "spent" || mode === "none" ? "worker-0-backup-1" : "worker-0") : null;
  const outages = { "upgrade-quota": ["worker-0-expert"], spent: ["worker-0"], none: ["plan","plan-backup-1"],
    quota: ["worker-0"] }[mode] ?? [];
  const outputs = [];
  const ok = commit => ({ output: { status: "ready", summary: "completed", commit, checks: [
    { commit, result: "passed", command: "test", evidence: "passed" }] } });
  function agent(turn) {
    const stage = turn.origin.step;
    if (outages.includes(stage)) return { ending: "failed", detail: "failed: usage_limit_reached" };
    if (mode === "login" && stage === "worker-0-expert") return { ending: "failed", detail: "failed: Not signed in" };
    if (stage.startsWith("plan")) return { output: plan };
    if (stage === "revise-plan") return { output: { goal: payload.goal, plan: revised } };
    if (stage === promoteAt) return { output: {
      status: mode === "blocked" ? "blocked" : "escalate", commit: mode === "partial" ? base : "",
      summary: mode === "blocked" ? "needs expert help" : mode === "no-reason" ? " " : obstacle,
      checks: mode === "checks" ? ok(base).output.checks : [],
    } };
    if (stage.startsWith("worker-")) {
      const i = Number(stage.split("-")[1]);
      outputs[i] = change(mode === "scope" && i === 0 ? "outside.js" : jobs[i].files[0]);
      return ok(outputs[i]);
    }
    if (stage === "verify-candidate") return { output: { status: "passed", summary: "done",
      commit: git("rev-parse", "candidate"), checks: [{ command: "test", result: "passed", evidence: "ok", files: [] }] } };
    assert.match(stage, /^integrate/);
    return ok(combine(solo ? [change("solo.js")] : outputs));
  }
  const check = Effect.fn(function* (world) {
    const runId = yield* world.server(Effect.fn(function* (w) {
      const { runId } = yield* w.start("agent-ensemble", payload, { idempotencyKey: "route" });
      if (!payload.confirmPlan) {
        yield* world.reaches(w, runId, "stopped", "paused");
        return runId;
      }
      assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-plan");
      const card = (yield* w.questions)[0].request.data;
      for (const part of [plan, ...jobs]) {
        const a = part.assessment;
        for (const phrase of [a.difficulty, a.confidence + " confidence", a.risk + " risk", a.reason])
          assert.ok(card.body.includes(phrase), phrase);
      }
      if (solo) assert.equal(card.executor.model, mode === "solo-hard" ? codex : sonnet);
      if (expected && !promoteAt && !["quota","edit"].includes(mode))
        assert.deepEqual(card.assigned.map(x => x.model), expected);
      if (mode === "edit") {
        assert.equal(card.assigned[0].model, sonnet);
        yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Revise", reason: "Consider the impact on saved data." }, { id:"change" });
        assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-revised-plan");
        const updated = (yield* w.questions)[0].request.data;
        assert.equal(updated.assigned[0].model, opus);
        assert.ok(updated.body.includes("changed implementation model"));
      }
      assert.ok(world.turns.every(turn => /^(plan|revise-plan)/.test(turn.origin.step)));
      return runId;
    }));
    return yield* world.server(Effect.fn(function* (w) {
      if (payload.confirmPlan) yield* w.signal({ runId, wait: mode === "edit" ? "approve-revised-plan" : "approve-plan" },
        { choice:"Proceed" }, { id:"ok" });
      const end = Option.getOrUndefined(yield* world.reaches(w, runId, "completed","stopped","paused"));
      assert.equal(end?.status, failure ? "stopped" : "completed", end?.detail);
      const turns = world.turns;
      const experts = turns.filter(t => t.origin.step.includes("-expert"));
      if (failure) {
        assert.ok(end.detail.includes(failure), end.detail);
        if (!["login","scope"].includes(mode)) assert.equal(experts.length, 0);
        assert.ok(!turns.some(t => t.origin.step.startsWith("integrate")));
        if (!payload.confirmPlan) {
          assert.deepEqual(turns.map(t => t.origin.step), mode === "blank"
            ? ["plan", "plan-correct-1", "plan-correct-2"] : ["plan"]);
          for (const t of turns.slice(1)) {
            assert.equal(t.thread, "thread-" + turns[0].key);
            assert.match(t.prompt, /jobs.0.assessment.reason: missing difficulty rationale/);
          }
        }
        return [];
      }
      const { result } = end;
      assert.deepEqual(result.routing.filter(r => r.stage.startsWith("worker-")).map(r => r.model.model), expected);
      const successful = turns.filter(t => !outages.includes(t.origin.step) && t.origin.step !== promoteAt);
      const actual = successful.filter(t => t.origin.step.startsWith("worker-")).sort((a,b) => a.origin.step.localeCompare(b.origin.step));
      assert.deepEqual(actual.map(t => t.model.model), expected);
      assert.equal(result.escalations.length, promoteAt ? 1 : 0);
      assert.equal(result.switches.length, outages.length);
      assert.equal(result.verification.reports[0].status, "passed");
      if (promoteAt) {
        const upgrade = result.escalations[0];
        assert.equal(upgrade.reason, obstacle);
        assert.equal(upgrade.notice, "journal");
        assert.equal(upgrade.to, ["spent","component-promote"].includes(mode) ? codex : opus);
        assert.ok(experts.length);
        for (const turn of experts) {
          assert.equal(turn.thread, undefined);
          assert.equal(turn.launch.workspace.baseRef, base);
          for (const item of [obstacle, plan.contract, plan.acceptance, payload.goal]) assert.ok(turn.prompt.includes(item));
          if (!solo) assert.ok(turn.prompt.includes(JSON.stringify(jobs[mode === "component-promote" ? 1 : 0])));
        }
        if (mode === "upgrade-quota") assert.equal(result.switches[0].from, opus);
        if (mode === "spent") assert.equal(upgrade.from, gemini);
      } else assert.equal(experts.length, 0);
      if (solo) {
        const writer = successful.find(t => t.origin.step.startsWith("integrate"));
        if (mode === "solo-hard") assert.equal(writer.thread, "thread-" + turns[0].key);
        else assert.equal(writer.model.model, promoteAt ? opus : sonnet);
      }
      if (mode === "review") assert.equal(successful.find(t => t.origin.step === "verify-candidate").model.model, opus);
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(git("rev-parse","HEAD"), base);
      return [];
    }));
  });
  assert.deepEqual(await grade(workflow, { id: "route-" + mode, source: "agent-ensemble", task: payload.goal,
    scenarios: [{ name, agent, check }] }), []);
});
