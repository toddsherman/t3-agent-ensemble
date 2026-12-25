import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { summarize } from "../pilot-report.mjs";
import "./profile.mjs";
const src = resolve(process.argv[2] || process.env.T3_SOURCE || "t3");
const fromT3 = (path) => import(pathToFileURL(join(src, path)).href);
const { grade } = await fromT3("evals/workflow-authoring/grade.ts");
const { Effect, Option } = await fromT3("apps/server/src/workflows/api.ts");
const workflow = fileURLToPath(new URL("../agent-ensemble.ts", import.meta.url));
const routine = { difficulty: "routine", confidence: "high", risk: "contained", reason: "fixture" };
const hard = { ...routine, difficulty: "complex", confidence: "low" };
const passed = (commit) => ({
  output: {
    status: "ready",
    commit,
    summary: "done",
    checks: [{ command: "verify", result: "passed", evidence: "ok", commit }],
  },
});
const failure = (detail) => ({ ending: "failed", detail: "failed: " + detail });
function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), "pilot-v9-"));
  t.after(() => rmSync(project, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: project,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_COMMITTER_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
  git("init", "-q", "--initial-branch=main");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  function change(parent, file, value) {
    git("read-tree", parent);
    writeFileSync(join(project, file), value);
    git("add", "--", file);
    const tree = git("write-tree");
    git("read-tree", base);
    rmSync(join(project, file));
    return git("commit-tree", tree, "-p", parent, "-m", file);
  }
  const combine = (heads) => {
    let head = heads[0];
    for (const other of heads.slice(1)) {
      const common = git("merge-base", head, other);
      if (common === other) continue;
      if (common === head) {
        head = other;
        continue;
      }
      head = git("commit-tree", git("merge-tree", "--write-tree", head, other), "-p", head, "-p", other, "-m", "join");
    }
    git("branch", "candidate", head);
    return head;
  };
  return { project, base, git, change, combine };
}
const outcome = (w, world, id) =>
  Effect.gen(function* () {
    // The observers can run on a busy workstation. Preserve the assertions on order, overlap and results.
    const end = yield* w.waitFor(id,r=>["completed","stopped","paused","cancelled"].includes(r.status))
      .pipe(Effect.timeoutOption("45 seconds"));
    assert.ok(Option.isSome(end), "run did not settle");
    return end.value;
  });
const expectRun = (name, agent, check, file = workflow) =>
  grade(file, { id: name, source: "agent-ensemble", task: name, scenarios: [{ name, agent, check }] }).then((issues) =>
    assert.deepEqual(issues, [])
  );
const job = (role, dependsOn = [], assessment = routine) => ({
  role,
  dependsOn,
  assessment,
  task: "build " + role,
  files: [role + ".js"],
  verify: "run local tests",
});
const planOf = (jobs, assessment = routine) => ({
  route: jobs.length ? "team" : "solo",
  jobs,
  assessment,
  contract: "fixture",
  acceptance: "verify",
});
for (const [mode, problem] of [
  ["graph"],
  ["diamond"],
  ["cycle", "cycle"],
  ["unknown", "Missing or duplicate"],
  ["failed-parent", "blocked parent"],
  ["wrong-base", "Unexpected parent"],
  ["race"],
  ["solo-race"],
  ["judge-invalid", "valid commit"],
  ["leak", "all required commits"],
  ["panel"],
  ["panel-veto", "No safe repair"],
  ["panel-stale", "another commit"],
  ["panel-duplicate", "two available"],
  ["off"],
  ["strategy", "requested strategy"],
  ["service"],
  ["signed-out", "signed out"],
])
  test("v9 / " + mode, async (t) => {
    const { project, base, git, change, combine } = fixture(t);
    const graph = ["graph", "diamond", "cycle", "unknown", "failed-parent", "wrong-base"].includes(mode);
    const race = ["race", "solo-race", "judge-invalid", "leak", "off"].includes(mode);
    const panel = mode.startsWith("panel") || (race && mode !== "off");
    const jobs = graph
      ? [job("implementation"), job("component", ["implementation"]), job("performance")]
      : mode === "solo-race"
        ? []
        : [job("implementation", [], race ? hard : routine), job("component")];
    if (mode === "diamond") jobs.push(job("documentation", ["component", "performance"]));
    if (mode === "cycle") jobs[0].dependsOn = ["component"];
    if (mode === "unknown") jobs[0].dependsOn = ["migration"];
    const payload = { oversight: "off", project, goal: "Test " + mode, confirmPlan: false };
    if (mode.startsWith("panel")) payload.reviewPanel = true;
    if (mode === "panel-duplicate") {
      payload.unavailableProviders = ["claudeAgent", "cursor", "opencode", "antigravity"];
      jobs.length = 0;
    }
    if (mode === "off") payload.competition = "off";
    if (mode === "strategy") payload.strategy = "solo";
    const plan = planOf(jobs, mode === "solo-race" || mode === "panel-duplicate" ? hard : routine);
    const commits = [],
      alternatives = [],
      reviewers = [];
    let final;
    function agent(turn) {
      const stage = turn.origin.step;
      if (stage === "plan" && mode === "service") return failure("HTTP 503 Service Unavailable");
      if (stage === "plan" && mode === "signed-out") return failure("503 signed out");
      if (stage.startsWith("plan")) return { output: plan };
      if (stage.endsWith("-judge")) {
        assert.equal(alternatives.length, 2);
        assert.ok(alternatives.every((sha) => turn.prompt.includes(sha)));
        commits[0] = alternatives[1];
        if (mode === "solo-race") {
          final = commits[0];
          git("branch", "candidate", final);
        }
        return { output: { winner: mode === "judge-invalid" ? base : commits[0], reason: "passes edge case" } };
      }
      if (stage.startsWith("worker-") || stage.startsWith("integrate-option")) {
        const i = stage.startsWith("integrate") ? 0 : Number(stage.split("-")[1]);
        const parent = turn.launch.workspace.baseRef;
        if (graph && i === 1) assert.equal(parent, commits[0]);
        if (i === 3) for (const c of commits.slice(0, 3)) assert.equal(git("merge-base", parent, c), c);
        if (mode === "failed-parent" && i === 0)
          return { output: { status: "blocked", commit: "", checks: [], summary: "blocked parent" } };
        const sha = change(i === 1 && mode === "wrong-base" ? base : parent, jobs[i]?.files[0] ?? "solo.js", stage);
        if (stage.includes("-option-")) alternatives[Number(stage.at(-1))] = sha;
        else commits[i] = sha;
        return passed(sha);
      }
      if (stage === "integrate") {
        if (mode === "leak") commits[0] = alternatives[0];
        final = combine(commits.length ? commits : [change(base, "solo.js", "x")]);
        return passed(final);
      }
      if (stage.startsWith("verify-candidate")) {
        reviewers.push(turn.model.instanceId);
        const veto = mode === "panel-veto" && stage.endsWith("1");
        return {
          output: {
            status: veto ? "failed" : "passed",
            summary: "checked",
            commit: mode === "panel-stale" ? base : final,
            checks: [{ command: "test", result: veto ? "failed" : "passed", files: [], evidence: "tested" }],
          },
        };
      }
      throw Error(stage);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start("agent-ensemble", payload, { idempotencyKey: mode });
            const { result, status, detail } = yield* outcome(w, world, runId);
            assert.equal(status, problem ? "stopped" : "completed", detail ?? mode);
            const { steps } = yield* w.get(runId);
            const records = steps.filter((s) => s.name.startsWith("audit."));
            const record = (name) => records.find((s) => s.name === "audit." + name)?.result;
            for (const step of steps.filter((s) => s.kind === "agent")) {
              const request = record("dispatch." + step.name);
              assert.equal(request.schema, 1);
              assert.equal(request.route.filter((m) => m.state === "selected").length, 1);
              assert.equal(request.model, request.route.find((m) => m.state === "selected").model);
              assert.equal(record("result." + step.name).outcome, step.status === "failed" ? "failed" : "done");
            }
            assert.ok(records.every((s) => s.attempts === 1));
            assert.doesNotMatch(JSON.stringify(records.map((s) => s.result)), /fixture|run local tests|\.js"|HTTP 503/);
            if (mode === "graph") {
              assert.deepEqual(record("plan").assignments[1].dependsOn, [jobs[0].role]);
              assert.equal(record("dispatch.integrate").mode, "continue");
              assert.equal(record("dispatch.worker-0").role, jobs[0].role);
            }
            if (mode === "service") {
              assert.equal(record("result.plan").failure, "service");
              assert.equal(record("dispatch.plan-backup-1").trigger, "service");
            }
            const replay = summarize(
              { run_id: runId, status, result_json: JSON.stringify(result) },
              steps.map((s) => ({
                name: s.name,
                kind: s.kind,
                status: s.status,
                attempts: s.attempts,
                audit: s.name.startsWith("audit.") ? JSON.stringify(s.result) : null,
                verdict: s.kind === "agent" ? s.result?.status : null,
                started_at: s.startedAt,
                ended_at: s.endedAt,
              })),
              []
            );
            assert.equal(replay.counts.dispatches, steps.filter((s) => s.kind === "agent").length);
            assert.equal(replay.counts.ran, 0, "fixture agents have no real provider turn");
            if (status === "completed") {
              assert.equal(replay.counts.plannedWorkers, jobs.length);
              assert.equal(replay.verification.at(-1).verdict, "passed");
              assert.equal(replay.verified, true);
              if (result.competitions.length) assert.equal(replay.selections[0].option, 1);
            }
            if (problem) assert.match(detail, new RegExp(problem));
            if (mode === "failed-parent") assert.ok(!world.turns.some((t) => t.origin.step === "worker-1"));
            if (!problem) {
              assert.equal(result.competitions.length, race && mode !== "off" ? 1 : 0);
              if (result.competitions.length) {
                assert.equal(result.competitions[0].winner, alternatives[1]);
                assert.notEqual(git("merge-base", final, alternatives[0]), alternatives[0]);
                assert.equal(new Set(result.competitions[0].alternatives.map((a) => a.model.instanceId)).size, 2);
              }
              assert.equal(new Set(reviewers).size, panel ? 2 : 1);
              assert.equal(result.candidate.commit, final);
              assert.equal(result.verification.reports[0].checks.length, panel ? 2 : 1);
              if (mode === "service") assert.equal(result.planner.instanceId, "claudeAgent");
            }
            assert.equal(git("rev-parse", "HEAD"), base);
            assert.equal(git("status", "--porcelain"), "");
            return [];
          })
        );
      })
    );
  });

// Replace only T3's tracker transport. Exercise real T3 child starts, storage,
// subject links, queue reconciliation, sleep, cancellation and the pilot.
function tracker(t, state) {
  const dir = mkdtempSync(join(tmpdir(), "pilot-host-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const name = join(dir, "tracked.ts"),
    data = join(dir, "host.json");
  const save = () => writeFileSync(data, JSON.stringify(state));
  save();
  const prefix =
    'import {readFileSync} from "node:fs";\nconst host=()=>JSON.parse(readFileSync(' +
    JSON.stringify(data) +
    ',"utf8"));\n' +
    "const tracker={issues:{list:()=>Effect.sync(()=>host().issues),read:(v)=>Effect.sync(()=>host().issues.find(i=>i.url===v.url))}," +
    "pullRequests:{read:()=>Effect.sync(()=>host().pr)}};\n";
  const adapted = readFileSync(workflow, "utf8")
    .replaceAll("T3.issues.", "tracker.issues.")
    .replaceAll("T3.pullRequests.", "tracker.pullRequests.")
    .replace("() => reviewThreads(url, head)", "async()=>host().comments??[]");
  mkdirSync(join(dir, "lib"));
  for (const name of ["okf","activity","capabilities","delivery","batches","coordination","packets","continuity"]) copyFileSync(new URL("../lib/"+name+".mjs", import.meta.url), join(dir, "lib", name+".mjs"));
  writeFileSync(name, prefix + adapted);
  return { save, name };
}
for (const mode of [
  "queue",
  "unlabel",
  "edit-issue",
  "close",
  "pr",
  "comments",
  "stale",
  "approval",
  "conflict",
  "fork",
  "merge",
  "no-local",
  "observe",
  "draft",
  "watch",
  "queue-loop",
]) {
  test("tracker / " + mode, async (t) => {
    const { project, base, git, change, combine } = fixture(t);
    const queue = ["queue", "unlabel", "edit-issue", "close", "queue-loop"].includes(mode);
    const url = "https://github.com/example/fixture/pull/9";
    const issue = {
      url: "https://github.com/example/fixture/issues/4",
      state: { category: "open" },
      labels: [{ name: "agent-ensemble" }],
      title: "Add a value",
      body: "Keep the contract",
      createdAt: "2026-12-22T00:00:00Z",
    };
    const pr = {
      state: mode === "merge" ? "merged" : "open",
      url,
      headSha: mode === "no-local" ? "b".repeat(40) : base,
      repository: "example/fixture",
      headRepositoryNameWithOwner: mode === "fork" ? "other/fixture" : "example/fixture",
      reviewDecision: "approved",
      isDraft: mode === "draft",
      mergeability: mode === "conflict" ? "conflicting" : "mergeable",
      checks:
        mode === "comments"
          ? []
          : [
              {
                name: "build",
                description: "failing unit",
                status: mode === "approval" ? "action-required" : "failure",
              },
            ],
    };
    const state = {
      issues: [issue, { ...issue, url: issue.url + "5", labels: [] }],
      pr,
      comments: mode === "comments" ? [{ id: "1", path: "solo.js", body: "Fix this edge case" }] : [],
    };
    const { save, name } = tracker(t, state);
    const long = mode === "watch" || mode === "queue-loop";
    const waiting = ["close", "unlabel", "edit-issue", "stale"].includes(mode);
    const payload = {
      project,
      once: !long,
      confirmPlan: waiting,
      ...(queue ? {} : { url, repair: mode !== "observe" && !long }),
    };
    if (mode === "queue-loop") {
      issue.labels = [];
      save();
    }
    const runName = queue ? "agent-ensemble-queue" : "agent-ensemble-supervise";
    const proposes = !["observe", "merge", "conflict", "draft", "fork", "no-local", "approval"].includes(mode);
    let final;
    function agent(turn) {
      const stage = turn.origin.step;
      if (stage === "plan") return { output: planOf([]) };
      if (stage === "integrate") {
        assert.match(turn.prompt, queue ? /Keep the contract/ : mode === "comments" ? /edge case/ : /failing unit/);
        final = combine([change(base, "solo.js", "1")]);
        return passed(final);
      }
      if (stage === "verify-candidate")
        return {
          output: {
            status: "passed",
            commit: final,
            summary: "ok",
            checks: [{ result: "passed", files: [], command: "test", evidence: "ok" }],
          },
        };
      throw Error(stage);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const launch = (key) => w.start(runName, payload, { idempotencyKey: key });
            const first = yield* launch("one");
            if (long) {
              const end = yield* w
                .waitFor(
                  first.runId,
                  (row) => row.status === "paused" || row.status === "stopped" || row.detail?.startsWith("sleep ")
                )
                .pipe(Effect.timeoutOption("8 seconds"));
              assert.ok(Option.isSome(end));
              assert.equal(end.value.status, "waiting", end.value.detail);
              assert.match(end.value.detail, /sleep/);
              yield* w.cancel(first.runId, "test done");
              return [];
            }
            const one = yield* outcome(w, world, first.runId);
            assert.equal(one.status, "completed", one.detail);
            const child = queue ? one.result.started[0] : one.result.child;
            assert.equal(!!child, proposes, JSON.stringify(one.result));
            if (!child) {
              assert.equal(world.turns.length, 0);
              return [];
            }
            if (waiting) {
              assert.equal(Option.getOrUndefined(yield* world.asks(w, child)), "approve-plan");
              if (mode === "close") issue.state.category = "closed";
              if (mode === "unlabel") issue.labels = [];
              if (mode === "edit-issue") issue.body = "changed";
              if (mode === "stale") pr.headSha = "a".repeat(40);
              save();
            } else {
              const finished = yield* outcome(w, world, child);
              assert.equal(finished.status, "completed", finished.detail);
              assert.equal(finished.result.candidate.commit, final);
            }
            const second = yield* launch("two");
            const two = yield* outcome(w, world, second.runId);
            assert.equal(two.status, "completed", two.detail);
            if (waiting) assert.equal((yield* outcome(w, world, child)).status, "cancelled");
            if (mode !== "edit-issue") {
              assert.ok(queue ? !two.result.started.length : !two.result.child);
              assert.equal(world.turns.filter((t) => t.origin.step === "plan").length, 1);
            }
            if (mode === "pr" || mode === "comments") {
              const third = yield* launch("three");
              const three = yield* outcome(w, world, third.runId);
              assert.equal(three.result.changed, false);
            }
            return [];
          })
        );
      }),
      name
    );
  });
}

test("metrics / overlapping turns and incomplete token coverage", () => {
  const at = (ms) => new Date(1800000000000 + ms).toISOString();
  const step = (a, b, kind = "agent") => ({ name: "worker", kind, started_at: at(a), ended_at: at(b) });
  const r = summarize(
    { started_at: at(0), ended_at: at(200), status: "stopped" },
    [step(0, 90), step(20, 120), step(130, 160, "ask")],
    [
      { model: "one", usage: JSON.stringify({ usageStatus: "complete", inputTokens: 120, outputTokens: 5 }) },
      { model: "two" },
    ]
  );
  assert.equal(r.busyMs, 120);
  assert.equal(r.overlapMs, 70);
  assert.equal(r.approvalMs, 30);
  assert.equal(r.elapsedMs, 200);
  assert.equal(r.providers[0].input, 120);
  assert.equal(r.providers[1].input, null);
  assert.equal(r.verified, false);
});

for (const mode of ["cross-run", "reset", "unknown-reset", "service-reset", "stop-reset", "dirty-reset"]) {
  test("recovery / " + mode, async (t) => {
    const { project, base, change, combine } = fixture(t);
    let final;
    const payload = {
      project,
      goal: mode,
      oversight: "off",
      competition: "off",
      confirmPlan: false,
      unavailableProviders: mode === "cross-run" ? [] : ["claudeAgent", "antigravity", "cursor", "opencode"],
    };
    function agent(turn) {
      const stage = turn.origin.step;
      if (stage === "plan" || (stage === "plan-reset" && mode === "stop-reset")) {
        if (mode === "dirty-reset") writeFileSync(join(project, "mine.txt"), "keep");
        return failure(
          mode === "service-reset"
            ? "503 Service Unavailable"
            : mode === "unknown-reset"
              ? "out of credits"
              : mode === "cross-run"
                ? "quota_exhausted"
                : "usage_limit_reached. Resets in 1s."
        );
      }
      if (stage.startsWith("plan")) return { output: planOf([], hard) };
      if (stage === "integrate") {
        final = combine([change(base, "solo.js", "1")]);
        return passed(final);
      }
      if (stage.startsWith("verify"))
        return {
          output: {
            status: "passed",
            summary: "ok",
            commit: final,
            checks: [{ command: "test", evidence: "ok", result: "passed", files: [] }],
          },
        };
      throw Error(stage);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        const first = yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start("agent-ensemble", payload, { idempotencyKey: "one" });
            const settled = yield* w
              .waitFor(runId, (row) => ["completed", "stopped", "paused"].includes(row.status))
              .pipe(Effect.timeoutOption("40 seconds"));
            if (Option.isNone(settled)) {
              const info = yield* w.get(runId);
              assert.fail(JSON.stringify([info.run.detail, info.steps.map((s) => [s.name, s.status, s.detail])]));
            }
            const result = settled.value;
            if (mode === "cross-run" || mode === "reset") assert.equal(result.status, "completed", result.detail);
            else assert.equal(result.status, "stopped", result.detail);
            return result;
          })
        );
        if (mode === "cross-run") {
          assert.equal(first.result.planner.instanceId, "claudeAgent");
          const count = world.turns.length;
          yield* world.server(
            Effect.fn(function* (w) {
              const { runId } = yield* w.start(
                "agent-ensemble",
                { ...payload, confirmPlan: true },
                { idempotencyKey: "two" }
              );
              assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-plan");
              assert.equal(world.turns[count].model.instanceId, "claudeAgent");
              assert.equal(world.turns[count].origin.step, "plan-backup-1");
            })
          );
        } else {
          const count = world.turns.filter((t) => t.origin.step === "plan-reset").length;
          assert.equal(count, mode === "reset" ? 1 : mode === "stop-reset" ? 2 : 0);
          if (mode === "dirty-reset") assert.match(first.detail, /Project changed/);
        }
        return [];
      })
    );
  });
}
