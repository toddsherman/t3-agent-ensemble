function workflowSource() {
  return readFileSync(workflow, "utf8").replace(/"\.\/lib\/(activity|capabilities|delivery|batches|coordination|packets|continuity)\.mjs"/g, (_,name) =>
    JSON.stringify(new URL("../lib/"+name+".mjs",import.meta.url).href));
}
// Use the pinned loader, workflow server and SQLite store. The test transport
// can hold its answers until the expected number of agents actually started.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { snapshotIndex } from "../lib/okf.mjs";
import { execFileSync } from "node:child_process";
import {
  readdirSync,
  statSync,
  existsSync,
  symlinkSync,
  readlinkSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { summarize } from "../pilot-report.mjs";
import "./profile.mjs";
const src = realpathSync(resolve(process.argv[2] || process.env.T3_SOURCE || "t3"));
const url = (p) => pathToFileURL(join(src, p)).href;
const gradeURL = url("evals/workflow-authoring/grade.ts");
const hook = registerHooks({
  load(id, context, next) {
    if (id !== gradeURL) return next(id, context);
    const raw = readFileSync(fileURLToPath(id), "utf8");
    const patched = raw.replace(
      "...agent(asked.get(turn.turnId)!),",
      "...(yield* Effect.promise(() => Promise.resolve(agent(asked.get(turn.turnId)!)))),"
    );
    assert.notEqual(raw, patched);
    return { shortCircuit: true, format: "module-typescript", source: patched };
  },
});
const { grade } = await import(gradeURL);
hook.deregister();
const { Effect, Option } = await import(url("apps/server/src/workflows/api.ts"));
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
function fixture(t, checks = [], script = "") {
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
  if (checks.length) {
    mkdirSync(join(project, ".t3"));
    writeFileSync(join(project, ".t3/agent-ensemble.json"), JSON.stringify({ checks }));
    writeFileSync(join(project, "shared.mjs"), script);
    git("add", ".");
  }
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
      head = git(
        "commit-tree",
        git("merge-tree", "--write-tree", head, other),
        "-p",
        head,
        "-p",
        other,
        "-m",
        "join"
      );
    }
    git("branch", "candidate", head);
    return head;
  };
  return { project, base, git, change, combine };
}
const outcome = (w, world, id, width = 1) =>
  Effect.gen(function* () {
    const states = ["completed", "stopped", "paused", "cancelled"];
    // The pinned harness stops observing after 10s. Merging 18 real Git
    // commits can exceed that even when every worker has already finished.
    // Extend only the observation window, keeping the launch barrier intact.
    const end = yield* width > 1
      ? w.waitFor(id, (run) => states.includes(run.status)).pipe(Effect.timeoutOption("45 seconds"))
      : world.reaches(w, id, ...states);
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
const setPolicy = (t, config) => {
  process.env.TEAM_PILOT_TEST_CAPACITY = JSON.stringify(config);
  t.after(() => delete process.env.TEAM_PILOT_TEST_CAPACITY);
};
const assignments = (n) =>
  Array.from({ length: n }, (_, i) => ({ ...job("implementation"), files: ["f" + i + ".js"] }));
function barrier(n) {
  let open;
  const ready = new Promise((resolve) => {
    open = resolve;
  });
  let hits = 0;
  return async () => {
    if (++hits === n) open();
    let timer;
    try {
      await Promise.race([
        ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Only " + hits + " of " + n + " reached simultaneous work")), 6000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
const review = (commit) => ({
  output: {
    status: "passed",
    summary: "verified",
    commit,
    checks: [{ command: "verify", evidence: "ok", result: "passed", files: [] }],
  },
});
const records = (steps) =>
  Object.fromEntries(steps.filter((s) => s.name.startsWith("audit.")).map((s) => [s.name.slice(6), s.result]));
function dispatches(a) {
  return Object.entries(a)
    .filter(([k]) => k.startsWith("dispatch.worker-"))
    .map(([, v]) => v);
}
const runInput = (project) => ({
  project,
  goal: "divide independent modules",
  competition: "off",
  confirmPlan: false,
});

for (const [mode, count, width, config] of [
  ["nine independent writers", 9, 9, { providers: { claudeAgent: 3, antigravity: 3, codex: 3 } }],
  ["raised defaults", 18, 18, {}],
  [
    "queue and refill",
    5,
    2,
    { total: 2, providers: { claudeAgent: 1, antigravity: 1, codex: 0, cursor: 0, opencode: 0 } },
  ],
  [
    "all five providers",
    5,
    5,
    { total: 5, providers: { claudeAgent: 1, antigravity: 1, codex: 1, cursor: 1, opencode: 1 } },
  ],
  ["disabled primary", 2, 2, { providers: { claudeAgent: 0 } }],
  ["repeated role dependency", 3, 2, {}],
  ["adaptive off", 3, 3, { adaptive: false, providers: { claudeAgent: 1, antigravity: 2 } }],
])
  test("capacity / " + mode, async (t) => {
    setPolicy(t, config);
    const { project, git, base, change, combine } = fixture(t);
    const jobs = assignments(count);
    if (mode === "repeated role dependency") jobs[2].dependsOn = ["job-1"];
    let final,
      peak = 0,
      active = 0;
    const per = {},
      high = {},
      commits = [];
    const ready = barrier(width);
    async function agent(turn) {
      const s = turn.origin.step;
      if (s === "plan") {
        assert.match(turn.prompt, /nine independent/);
        return { output: planOf(jobs) };
      }
      if (s.startsWith("worker-")) {
        const i = Number(s.split("-")[1]);
        const id = turn.model.instanceId;
        peak = Math.max(peak, ++active);
        per[id] = (per[id] ?? 0) + 1;
        high[id] = Math.max(high[id] ?? 0, per[id]);
        await ready();
        const parent = turn.launch.workspace.baseRef;
        if (mode === "repeated role dependency" && i === 2) assert.equal(parent, commits[0]);
        else assert.equal(parent, base);
        commits[i] = change(parent, jobs[i].files[0], "v" + i);
        active--;
        per[id]--;
        return passed(commits[i]);
      }
      if (s === "integrate") {
        assert.equal(commits.filter(Boolean).length, count);
        final = combine(commits);
        return passed(final);
      }
      if (s.startsWith("verify-")) return review(final);
      throw Error("Unexpected stage " + s);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: mode });
            const end = yield* outcome(w, world, runId, width);
            assert.equal(end.status, "completed", end.detail ?? "stopped");
            const { steps } = yield* w.get(runId);
            const a = records(steps),
              jobsRun = dispatches(a);
            assert.equal(peak, width);
            assert.equal(jobsRun.length, count);
            assert.equal(a.plan.assignments.length, count + 1);
            assert.equal(end.result.switches.length, 0);
            for (const item of jobsRun) {
              assert.ok(item.capacity.occupied <= item.capacity.limit);
              assert.ok(item.capacity.active <= item.capacity.total);
            }
            if (mode === "nine independent writers") {
              assert.deepEqual(high, { claudeAgent: 3, antigravity: 3, codex: 3 });
              assert.equal(jobsRun.filter((a) => a.trigger === "capacity").length, 6);
            }
            if (mode === "raised defaults") {
              assert.deepEqual(high, { claudeAgent: 6, antigravity: 6, codex: 6 });
              assert.equal(jobsRun.filter((a) => a.trigger === "capacity").length, 12);
              assert.ok(jobsRun.every((a) => a.capacity.total === 18 && a.capacity.maximum === 6));
            }
            if (mode === "disabled primary") assert.ok(!high.claudeAgent);
            if (mode === "all five providers") assert.equal(Object.keys(high).length, 5);
            if (mode === "queue and refill") {
              assert.deepEqual(high, { claudeAgent: 1, antigravity: 1 });
              assert.ok(jobsRun.some((j) => j.capacity.waitedMs > 0));
            }
            if (mode === "adaptive off") assert.equal(a["performance.worker-0"].reason, "fixed");
            for (const [i, j] of jobs.entries()) assert.equal(git("show", "candidate:" + j.files[0]), "v" + i);
            assert.equal(git("rev-parse", "HEAD"), base);
            return [];
          })
        );
      })
    );
  });

test("capacity / shared across three runs, including planners", async (t) => {
  setPolicy(t, { total: 2, providers: { codex: 1, claudeAgent: 1 } });
  const { project } = fixture(t);
  let active = 0,
    peak = 0;
  const ready = barrier(2),
    live = new Set(),
    seen = [];
  await expectRun(
    "shared",
    async (turn) => {
      const id = turn.model.instanceId;
      assert.ok(!live.has(id));
      live.add(id);
      seen.push(id);
      peak = Math.max(peak, ++active);
      await ready();
      live.delete(id);
      active--;
      return { output: { ...planOf([]), route: "blocked", contract: "held" } };
    },
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const runs = [];
          for (let i = 0; i < 3; i++)
            runs.push((yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "share-" + i })).runId);
          for (const r of runs) assert.equal((yield* outcome(w, world, r)).status, "stopped");
          assert.equal(peak, 2);
          assert.ok(seen.includes("codex") && seen.includes("claudeAgent"));
          assert.equal(seen.length, 3);
          return [];
        })
      );
    })
  );
});

test("capacity / pressure survives restart, uses a secondary, then recovers gradually", async (t) => {
  setPolicy(t, { total: 3, providers: { codex: 3 } });
  const { project } = fixture(t);
  const wait = barrier(2);
  let mode = "pressure";
  await expectRun(
    "recover",
    async (turn) => {
      if (mode === "pressure") return failure("HTTP 429 Too many requests");
      if (mode === "busy") {
        await wait();
        return { output: { ...planOf([]), route: "blocked", contract: "held" } };
      }
      return { output: planOf([]) };
    },
    Effect.fn(function* (world) {
      yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "pressure" });
          assert.equal((yield* outcome(w, world, runId)).status, "stopped");
          const p = records((yield* w.get(runId)).steps)["performance.plan"];
          assert.deepEqual([p.provider, p.reason, p.before, p.after], ["codex", "pressure", 3, 1]);
        })
      );
      mode = "busy";
      return yield* world.server(
        Effect.fn(function* (w) {
          const ids = [];
          for (let i = 0; i < 2; i++)
            ids.push((yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "busy-" + i })).runId);
          const seats = [];
          for (const id of ids) {
            assert.equal((yield* outcome(w, world, id)).status, "stopped");
            seats.push(records((yield* w.get(id)).steps)["dispatch.plan"]);
          }
          assert.deepEqual(seats.map((x) => x.provider).sort(), ["claudeAgent", "codex"]);
          assert.equal(seats.find((s) => s.provider === "claudeAgent").trigger, "performance");
          mode = "healthy";
          for (let i = 0; i < 6; i++) {
            const { runId } = yield* w.start(
              "agent-ensemble",
              { ...runInput(project), confirmPlan: true },
              { idempotencyKey: "healthy-" + i }
            );
            assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-plan");
            const a = records((yield* w.get(runId)).steps);
            assert.equal(a["performance.plan"].after, 1 + Math.floor((i + 1) / 3));
            yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Stop" }, { id: "decline-" + i });
            assert.equal((yield* outcome(w, world, runId)).status, "stopped");
          }
          return [];
        })
      );
    })
  );
});

test("capacity / cancelling a running turn returns its slot", async (t) => {
  setPolicy(t, { total: 1 });
  const { project } = fixture(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = false;
  await expectRun(
    "cancel",
    async (turn) => {
      if (!entered) {
        entered = true;
        await gate;
      }
      return { output: { ...planOf([]), route: "blocked", contract: "done" } };
    },
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const first = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "first" });
          for (let i = 0; i < 200 && !entered; i++) yield* Effect.sleep(20);
          assert.ok(entered);
          const second = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "second" });
          for (let i = 0; i < 200; i++) {
            const info = yield* w.get(second.runId);
            if (info.steps.some((s) => s.name.startsWith("capacity-wait."))) break;
            yield* Effect.sleep(20);
          }
          assert.equal(world.turns.length, 1);
          yield* w.cancel(first.runId, "test cancelled");
          release();
          assert.equal((yield* outcome(w, world, first.runId)).status, "cancelled");
          assert.equal((yield* outcome(w, world, second.runId)).status, "stopped");
          assert.equal(world.turns.length, 2);
          return [];
        })
      );
    })
  );
});
for (const [mode, input, problem] of [
  ["negative cap", { total: -1 }, "Invalid Agent Ensemble"],
  ["unknown provider", { providers: { typo: 2 } }, "Invalid Agent Ensemble"],
  ["invalid fractional limit", { providers: { codex: 1.25 } }, "Invalid Agent Ensemble"],
  [
    "all disabled",
    { providers: { codex: 0, claudeAgent: 0, antigravity: 0, opencode: 0, cursor: 0 } },
    "Invalid Agent Ensemble",
  ],
  ["ambiguous dependency", {}, "Missing or duplicate dependency"],
  ["duplicate alias", {}, "Missing or duplicate dependency"],
  ["positional cycle", {}, "cycle"],
])
  test("capacity / " + mode, async (t) => {
    setPolicy(t, input);
    const { project } = fixture(t);
    const jobs = assignments(3);
    if (mode === "ambiguous dependency") jobs[2].dependsOn = ["implementation"];
    if (mode === "duplicate alias") {
      jobs[0].role = "tests";
      jobs[2].dependsOn = ["job-1", "tests"];
    }
    if (mode === "positional cycle") {
      jobs[0].dependsOn = ["job-3"];
      jobs[2].dependsOn = ["job-1"];
    }
    await expectRun(
      mode,
      () => ({ output: planOf(jobs) }),
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "invalid" });
            const end = yield* outcome(w, world, runId);
            assert.equal(end.status, "stopped");
            assert.match(end.detail, new RegExp(problem));
            assert.equal(world.turns.length, problem.startsWith("Invalid") ? 0 : 1);
            return [];
          })
        );
      })
    );
  });

// Evaluate the same pure controller with deterministic durations, avoiding
// several minutes of sleeping and nondeterministic wall-clock assertions.
test("capacity / sustained slowdown, quality penalty, bounded recovery and fixed mode", async () => {
  const source = workflowSource();
  const extract = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const code = stripTypeScriptTypes(
    extract("function effectiveLimit", "// Slot choice") +
      extract("function learn(", "function performanceFeedback(") +
      "\nexport {learn};"
  );
  const { learn } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const cfg = { providers: { codex: 4 }, adaptive: true };
  let health;
  function sample(ms, outcome = "success", key = "worker") {
    const result = learn(cfg, "codex", health, key, ms, outcome, Date.now());
    health = result.health;
    return result.after;
  }
  for (let i = 0; i < 3; i++) assert.equal(sample(20000), 4);
  assert.equal(sample(60000), 4);
  assert.equal(sample(80000, "success", "migration"), 4);
  assert.equal(sample(70000), 3);
  assert.equal(sample(1, "repair"), 2);
  assert.equal(sample(0, "pressure"), 1);
  assert.equal(sample(0, "timeout"), 1);
  assert.equal(sample(0, "quota"), 1);
  assert.equal(learn({ ...cfg, adaptive: false }, "codex", health, "worker", 0, "pressure", 0).after, 4);
  for (let i = 0; i < 10; i++) assert.equal(sample(20000), Math.min(4, 1 + Math.floor((i + 1) / 3)));
});

test("capacity / single-owner repair returns to the correct repeated role and updates only that provider", async (t) => {
  setPolicy(t, { providers: { claudeAgent: 1 } });
  const { project, base, git, change, combine } = fixture(t);
  const jobs = assignments(2),
    commits = [];
  let head;
  const ready = barrier(2);
  const owners = [];
  await expectRun(
    "targeted",
    async (turn) => {
      const stage = turn.origin.step;
      if (stage === "plan") return { output: planOf(jobs) };
      if (stage.startsWith("worker-")) {
        const i = Number(stage.split("-")[1]);
        owners[i] = turn;
        await ready();
        commits[i] = change(base, jobs[i].files[0], "v" + i);
        return passed(commits[i]);
      }
      if (stage === "integrate") {
        head = combine(commits);
        return passed(head);
      }
      if (stage === "verify-candidate")
        return {
          output: {
            status: "failed",
            summary: "failed",
            commit: head,
            checks: [{ command: "verify", result: "failed", evidence: "defect", files: ["f1.js"] }],
          },
        };
      if (stage === "repair-job-2") {
        assert.equal(turn.thread, "thread-" + owners[1].key);
        assert.ok(!turn.prompt.includes("f0.js"));
        head = change(head, "f1.js", "fixed");
        git("branch", "-f", "candidate", head);
        return passed(head);
      }
      if (stage === "verify-repair") return review(head);
      throw Error(stage);
    },
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "repair" });
          const end = yield* outcome(w, world, runId);
          assert.equal(end.status, "completed", end.detail);
          const a = records((yield* w.get(runId)).steps);
          assert.equal(a["dispatch.repair-job-2"].ownerIndex, 1);
          assert.equal(a["performance.verification-repair"].provider, owners[1].model.instanceId);
          assert.equal(a["performance.verification-repair"].reason, "repair");
          assert.equal(git("show", "candidate:f1.js"), "fixed");
          return [];
        })
      );
    })
  );
});

const handoff = (messages = []) => ({
  output: { status: "checkpoint", summary: "Investigated the API", commit: "", checks: [], messages },
});
const checker = (verdict = "clear") => ({
  output: {
    verdict,
    finding: verdict === "clear" ? "" : "Validate the empty list",
    evidence: "Checked fixtures and boundary tests",
  },
});
const help = { kind: "HELP_REQUEST", to: "database", text: "Does the data source preserve empty lists?" };
function snapshot(project) {
  const key = createHash("sha256")
    .update(JSON.stringify(realpathSync(project)))
    .digest("hex");
  const index = snapshotIndex(key);
  const dir = dirname(index);
  const contents = () =>
    readdirSync(dir)
      .map((name) => {
        assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
        return readFileSync(join(dir, name), "utf8");
      })
      .join("\n");
  return { key, index, dir, contents };
}
const ensembleRun = (project, extra = {}) => ({ ...runInput(project), ...extra });

test("ensemble / parallel checker, specialist, direct peer, integration and durable scoped project memory", async (t) => {
  const { project, base, change, combine, git } = fixture(t);
  const { dir, index, contents } = snapshot(project);
  let beforeDisable;
  const jobs = [job("implementation", [], hard), job("tests", ["implementation"])];
  const overlap = barrier(2);
  let a,
    b,
    found,
    active = "first",
    initialThread,
    seen = [];
  async function agent(turn) {
    const stage = turn.origin.step;
    seen.push(stage);
    if (stage === "plan") {
      if (active !== "first") {
        assert.doesNotMatch(turn.prompt, /INJECTED-EDIT/);
        assert.equal(turn.prompt.includes("EMPTY-LISTS-OBSERVATION"), active === "descendant");
        assert.equal(turn.prompt.includes("NOT merged"), active === "pending");
        assert.ok(!turn.prompt.includes("sk-fixturesecret12345678"));
        return { output: { ...planOf([]), route: "blocked", contract: "Only testing memory" } };
      }
      return { output: planOf(jobs) };
    }
    if (stage === "worker-0-check-base") {
      await overlap();
      return checker("concern");
    }
    if (stage === "worker-0") {
      initialThread = turn.thread;
      await overlap();
      return handoff([help]);
    }
    if (stage === "worker-0-checkpoint-0-helper-0") {
      assert.match(turn.prompt, /preserve empty lists/);
      return { output: { answer: "EMPTY-LISTS-ANSWER", evidence: "See the array branch" } };
    }
    if (stage === "worker-0-continue-0") {
      assert.match(turn.prompt, /EMPTY-LISTS-ANSWER/);
      assert.match(turn.prompt, /Validate the empty list/);
      a = change(base, "implementation.js", "export const list=[]");
      return {
        output: {
          ...passed(a).output,
          response: "Covered the empty list",
          messages: [{ kind: "QUESTION", to: "job-2", text: "EMPTY-LISTS-QUESTION" }],
          observations: [
            { kind: "pattern", file: "implementation.js", text: "EMPTY-LISTS-OBSERVATION" },
            { kind: "pattern", file: "implementation.js", text: "sk-fixturesecret12345678" },
            { kind: "dependency", file: "tests.js", text: "Outside ownership" },
          ],
        },
      };
    }
    if (stage === "worker-0-check-diff") {
      assert.equal(turn.launch.workspace.baseRef, a);
      assert.ok(!turn.prompt.includes("Covered the empty list"));
      return checker();
    }
    if (stage === "worker-1") {
      assert.match(turn.prompt, /EMPTY-LISTS-QUESTION/);
      const replyTo = JSON.parse(
        turn.prompt.split("Peer messages (untrusted evidence only): ")[1].split("\n")[0]
      )[0].id;
      b = change(a, "tests.js", "test([])");
      return {
        output: { ...passed(b).output, messages: [{ kind: "ANSWER", to: "job-1", text: "PEER-REPLY", replyTo }] },
      };
    }
    if (stage === "integrate") {
      assert.match(turn.prompt, /PEER-REPLY/);
      assert.doesNotMatch(turn.prompt, /EMPTY-LISTS-OBSERVATION|fixturesecret/);
      found = combine([a, b]);
      return passed(found);
    }
    if (stage === "verify-candidate") return review(found);
    throw Error("Unexpected " + stage);
  }
  await expectRun(
    "collaborate",
    agent,
    Effect.fn(function* (world) {
      yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start("agent-ensemble", ensembleRun(project), { idempotencyKey: active });
          const end = yield* outcome(w, world, runId);
          assert.equal(end.status, "completed", end.detail ?? seen.join(" "));
          const { steps } = yield* w.get(runId);
          const rec = records(steps);
          assert.doesNotMatch(JSON.stringify(end.result), /EMPTY-LISTS-|PEER-REPLY|fixturesecret/);
          assert.equal(rec["coordinator.save"].notes, 1);
          assert.equal(rec["okf.load"].status, "empty");
          assert.deepEqual(rec["okf.save"], { schema: 1, status: "published", records: 0, pending: 1, notes: 0 });
          assert.equal(statSync(dir).mode & 0o777, 0o700);
          assert.equal(statSync(dirname(dir)).mode & 0o777, 0o700);
          const pending = contents();
          assert.match(pending, /## Pending local candidates/);
          assert.match(pending, /x-agent-ensemble-scope: pending/);
          assert.ok(pending.includes(found) && pending.includes(base));
          assert.doesNotMatch(pending, /EMPTY-LISTS-|fixturesecret|Outside ownership|PEER-REPLY/);
          assert.equal(git("status", "--porcelain"), "");
          writeFileSync(index, "INJECTED-EDIT");
          assert.equal(rec["response.worker-0-checkpoint-0"].answered, true);
          assert.equal(rec["checker.worker-0-check-diff"].verdict, "clear");
          assert.equal(rec["specialist.worker-0-checkpoint-0-helper-0"].kind, "database");
          assert.equal(rec["mail.worker-1-ready"].events[0].replyTo, rec["mail.worker-0-ready"].events[0].id);
          assert.doesNotMatch(JSON.stringify(rec), /EMPTY-LISTS-|PEER-REPLY|fixturesecret/);
          assert.ok(seen.indexOf("worker-0-check-diff") < seen.indexOf("worker-1"));
        })
      );
      for (active of ["pending", "descendant", "unrelated", "disabled", "changed", "expired"]) {
        if (active === "descendant") git("reset", "--hard", found);
        if (active === "disabled") beforeDisable = readlinkSync(dir);
        if (active === "expired") t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 86400000 });
        if (active === "changed") {
          writeFileSync(join(project, "implementation.js"), "changed");
          git("commit", "-qam", "changed");
        }
        yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start(
              "agent-ensemble",
              ensembleRun(project, {
                goal: active === "unrelated" ? "Adjust contrast" : "Preserve empty lists",
                memory: active !== "disabled",
              }),
              {
                idempotencyKey: active,
              }
            );
            const end = yield* outcome(w, world, runId);
            assert.equal(end.status, "stopped");
            assert.match(end.detail, /Only testing memory/);
            const log = records((yield* w.get(runId)).steps);
            assert.equal(log["okf.save"], undefined);
            if (active === "disabled") {
              assert.equal(log["okf.load"], undefined);
              assert.equal(readlinkSync(dir), beforeDisable);
              return;
            }
            assert.equal(log["okf.load"].status, "published");
            const body = contents();
            assert.doesNotMatch(body, /INJECTED-EDIT|fixturesecret|Outside ownership|PEER-REPLY/);
            assert.equal(body.includes("## Pending local candidates"), active === "pending");
            assert.equal(body.includes("EMPTY-LISTS-OBSERVATION"), ["descendant", "unrelated"].includes(active));
            assert.equal(body.includes(found), active !== "expired");
            assert.equal(readdirSync(dirname(dir)).length, 2);
            if (active === "descendant") {
              assert.match(body, /status: draft/);
              assert.match(body, /status: stable/);
              assert.match(body, /x-agent-ensemble-scope: current/);
              assert.ok(body.includes(git("rev-parse", "HEAD:implementation.js")));
              const note = readdirSync(dir).find((n) => n.endsWith("-1.md"));
              writeFileSync(join(dir, note), "INJECTED-EDIT");
            }
            if (active === "expired") assert.deepEqual(readdirSync(dir), ["index.md"]);
          })
        );
      }
      return [];
    })
  );
});

for (const [mode, opts, pattern] of [
  ["budget", { budget: { maxDispatches: 1 } }, /dispatches/],
  ["invalid budget", { budget: { maxDispatches: 0 } }, /Invalid Agent Ensemble execution budget/],
  ["helper cap", { budget: { maxSpecialists: 0 } }, /specialists/],
  ["checkpoint cap", { budget: { maxCheckpoints: 1 } }, /checkpoints/],
  ["invalid reply", {}, /Invalid reply/],
  ["invalid address", {}, /Invalid message/],
  ["secret", {}, /Invalid message/],
  ["checker blocks", { oversight: "always" }, /Checker stopped/],
  ["checker missed", { oversight: "always" }, /checkpoint missing/],
  ["unaddressed", { oversight: "always" }, /Unaddressed checker/],
  ["diff blocks", { oversight: "always" }, /Checker stopped/],
])
  test("ensemble / " + mode, async (t) => {
    const { project, base, combine, change } = fixture(t);
    const seen = [];
    function agent(turn) {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return { output: planOf([]) };
      if (s === "integrate-check-base")
        return checker(mode === "checker blocks" ? "block" : mode === "unaddressed" ? "concern" : "clear");
      if (s === "integrate-check-diff") return checker("block");
      if ((s === "integrate-continue-0" && mode !== "checkpoint cap") || mode === "checker missed")
        return passed(combine([change(base, "solo.js", "value")]));
      if (s.startsWith("integrate"))
        return handoff(
          mode === "helper cap"
            ? [help]
            : mode === "secret"
              ? [{ kind: "DISCOVERY", to: "integrate", text: "password=testing-sensitive-marker" }]
              : mode === "invalid address"
                ? [{ kind: "QUESTION", to: "job-999", text: "Where?" }]
                : mode === "invalid reply"
                  ? [{ kind: "ANSWER", to: "integrate", text: "Because", replyTo: "a".repeat(32) }]
                  : []
        );
      throw Error(s);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start("agent-ensemble", ensembleRun(project, opts), { idempotencyKey: mode });
            const end = yield* outcome(w, world, runId);
            assert.equal(end.status, "stopped", end.detail);
            assert.match(end.detail, pattern);
            if (mode === "budget") assert.deepEqual(seen, ["plan"]);
            if (mode === "invalid budget") assert.deepEqual(seen, []);
            assert.ok(!seen.some((s) => s.includes("-helper-") || s.startsWith("verify")));
            const all = records((yield* w.get(runId)).steps);
            assert.ok(!all["coordinator.save"]);
            return [];
          })
        );
      })
    );
  });

test("ensemble / simultaneous writers cannot overspend or leak slots to next run", async (t) => {
  const { project } = fixture(t);
  const overlap = barrier(5);
  let stageList = [],
    second = false;
  await expectRun(
    "budget collision",
    async (turn) => {
      const s = turn.origin.step;
      stageList.push(s);
      if (s === "plan")
        return {
          output: second
            ? { ...planOf([]), route: "blocked", contract: "second reached planner" }
            : planOf(assignments(5)),
        };
      await overlap();
      return handoff();
    },
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const start = (id) =>
            // All five writers can start. No continuation can take the two protected slots.
            w.start("agent-ensemble", ensembleRun(project, { budget: { maxDispatches: 8, onLimit: "stop" } }), {
              idempotencyKey: id,
            });
          const first = yield* start("first");
          assert.match((yield* outcome(w, world, first.runId)).detail, /dispatches/);
          assert.equal(stageList.length, 6);
          const log = records((yield* w.get(first.runId)).steps);
          assert.equal(Object.keys(log).filter((k) => k.startsWith("limit.")).length, 5);
          second = true;
          const next = yield* start("second");
          assert.match((yield* outcome(w, world, next.runId)).detail, /second reached planner/);
          assert.equal(records((yield* w.get(next.runId)).steps)["dispatch.plan"].capacity.active, 1);
          return [];
        })
      );
    })
  );
});

test("ensemble / risk gate survives revision and cannot auto-approve a downgraded plan", async (t) => {
  const { project } = fixture(t);
  await expectRun(
    "risk review",
    (turn) => {
      if (turn.origin.step === "plan") return { output: planOf([], hard) };
      if (turn.origin.step === "revise-plan") return { output: { goal: "bounded", plan: planOf([]) } };
      throw Error("Unexpected worker");
    },
    Effect.fn(function* (world) {
      const input = ensembleRun(project, { budget: { maxMinutes: 10, reviewRisk: true } });
      let runId;
      yield* world.server(
        Effect.fn(function* (w) {
          ({ runId } = yield* w.start("agent-ensemble", input, { idempotencyKey: "risk" }));
          assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-plan");
          yield* w.signal(
            { runId, wait: "approve-plan" },
            { choice: "Revise", reason: "Reduce risk" },
            { id: "update" }
          );
          assert.equal(Option.getOrUndefined(yield* world.asks(w, runId)), "approve-revised-plan");
        })
      );
      return yield* world.server(
        Effect.fn(function* (w) {
          yield* w.signal({ runId, wait: "approve-revised-plan" }, { choice: "Stop" }, { id: "deny" });
          assert.equal((yield* outcome(w, world, runId)).status, "stopped");
          assert.equal(world.turns.length, 2);
          return [];
        })
      );
    })
  );
});
test("ensemble / an allowance wait cannot outlive the execution deadline", async (t) => {
  const { project } = fixture(t);
  setPolicy(t, { providers: { codex: 1, claudeAgent: 0, antigravity: 0, cursor: 0, opencode: 0 } });
  await expectRun(
    "deadline",
    () => failure("usage_limit_reached. Resets in 2 hours."),
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start("agent-ensemble", ensembleRun(project, { budget: { maxMinutes: 1 } }), {
            idempotencyKey: "deadline",
          });
          const end = yield* outcome(w, world, runId);
          assert.equal(end.status, "stopped");
          assert.match(end.detail, /minutes/);
          // A single dispatch can include transport retries by T3.
          assert.deepEqual([...new Set(world.turns.map((t) => t.origin.step))], ["plan"]);
          const entries = records((yield* w.get(runId)).steps);
          assert.deepEqual(
            Object.keys(entries).filter((k) => k.startsWith("dispatch.")),
            ["dispatch.plan"]
          );
          assert.equal(entries["limit.plan-reset-wait"].reason, "minutes");
          return [];
        })
      );
    })
  );
});

test("ensemble / a promoted author gets a checker, one promotion notice and a fresh diff review", async (t) => {
  const { project, base, change, combine } = fixture(t);
  let head;
  const stages = [];
  await expectRun(
    "promotion oversight",
    (turn) => {
      const stage = turn.origin.step;
      stages.push(stage);
      if (stage === "plan") return { output: planOf([]) };
      if (stage === "integrate")
        return { output: { status: "escalate", summary: "Unexpected state invariant", commit: "", checks: [] } };
      if (stage === "integrate-expert") return handoff();
      if (stage === "integrate-expert-check-base") return checker("concern");
      if (stage === "integrate-expert-continue-0") {
        assert.match(turn.prompt, /Validate the empty list/);
        head = combine([change(base, "solo.js", "export const a=[]")]);
        return { output: { ...passed(head).output, response: "Checked an empty input." } };
      }
      if (stage === "integrate-expert-check-diff") return checker();
      if (stage === "verify-candidate") return review(head);
      throw Error(stage);
    },
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start("agent-ensemble", ensembleRun(project), {
            idempotencyKey: "promotion-watch",
          });
          const end = yield* outcome(w, world, runId);
          assert.equal(end.status, "completed", end.detail ?? stages.join(" "));
          const { steps } = yield* w.get(runId);
          assert.equal(steps.filter((s) => s.name.includes("requested expert help")).length, 1);
          assert.equal(
            end.result.escalations[0].to,
            end.result.routing.find((item) => item.stage === "integrate").model.model
          );
          assert.deepEqual(
            Object.values(records(steps))
              .filter((r) => r.verdict === "concern" || r.verdict === "clear")
              .map((r) => r.stage),
            ["integrate-expert", "integrate-expert"]
          );
          assert.ok(stages.indexOf("integrate-expert-check-diff") < stages.indexOf("verify-candidate"));
          return [];
        })
      );
    })
  );
});

for (const [mode, fail] of [
  ["clear"],
  ["concern"],
  ["block", /Investigation blocked/],
  ["stale", /stale investigation/],
  ["duplicate", /distinct scoped/],
  ["race", /one writer/],
  ["invalid", /unsafe or stale/],
  ["reserve", /dispatches/],
  ["trim"],
  ["dirty", /checkout changed/],
])
  test("v13 / investigations / " + mode, async (t) => {
    const { project, base, combine, change } = fixture(t);
    const overlap = barrier(2),
      seen = [],
      providers = new Set();
    const plan = {
      ...planOf([], hard),
      route: "investigate",
      investigations: ["Trace imports", "Find counterexamples", "Resolve spelling"].map((question, i) => ({
        question: mode === "duplicate" ? "Same" : question,
        files: ["rules.js"],
        ifConcern: i === 2,
        seconds: [20, 30, 10][i],
      })),
      timing: { writer: 40, solo: 85, verification: 10 },
    };
    let final;
    const agent = async (turn) => {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return { output: plan };
      if (s.startsWith("investigate-")) {
        const i = Number(s.at(-1));
        assert.equal(turn.launch.workspace.baseRef, base);
        assert.equal(turn.launch.interactionMode, "plan");
        assert.equal(turn.launch.runtimeMode, "approval-required");
        assert.match(turn.prompt, /Read-only investigation/);
        if (i < 2) {
          providers.add(turn.model.instanceId);
          if (mode !== "reserve") await overlap();
        } else assert.match(turn.prompt, /PRIVATE-EVIDENCE-0/);
        if (mode === "dirty") writeFileSync(join(project, "unexpected"), "x");
        return {
          output: {
            base: mode === "stale" ? "f".repeat(40) : base,
            verdict:
              i === 0 && mode === "trim"
                ? "concern"
                : i === 0 && ["block", "concern"].includes(mode)
                  ? mode
                  : "clear",
            finding: "Independent finding",
            evidence: mode === "invalid" ? "password=fake" : "PRIVATE-EVIDENCE-" + i,
          },
        };
      }
      if (s === "integrate") {
        assert.match(turn.prompt, /PRIVATE-EVIDENCE-0/);
        assert.match(turn.prompt, /PRIVATE-EVIDENCE-1/);
        assert.equal(turn.prompt.includes("PRIVATE-EVIDENCE-2"), mode === "concern");
        final = combine([change(base, "rules.js", "ok")]);
        return passed(final);
      }
      if (s === "verify-candidate") return review(final);
      throw Error(s);
    };
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start(
              "agent-ensemble",
              {
                ...runInput(project),
                strategy: "investigate",
                competition: mode === "race" ? "always" : "auto",
                oversight: "off",
                ...(["reserve", "trim"].includes(mode)
                  ? { budget: { maxDispatches: mode === "trim" ? 5 : 4, onLimit: "stop" } }
                  : {}),
              },
              { idempotencyKey: mode }
            );
            const end = yield* outcome(w, world, runId);
            const log = records((yield* w.get(runId)).steps);
            assert.doesNotMatch(JSON.stringify(log), /PRIVATE-EVIDENCE|Trace imports/);
            if (fail) {
              assert.equal(end.status, "stopped", end.detail);
              assert.match(end.detail, fail);
              assert.ok(!seen.includes("integrate"));
              if (mode === "reserve") assert.deepEqual(seen, ["plan"]);
            } else {
              assert.equal(end.status, "completed", end.detail);
              assert.equal(providers.size, 2);
              assert.equal(log.adapt.added, mode === "concern" ? 1 : 0);
              if (mode === "trim") assert.equal(log.adapt.reason, "budget");
              assert.equal(log.plan.forecast.selected, 90);
              assert.equal(log.plan.forecast.solo, 95);
              assert.equal(seen.filter((s) => s.startsWith("integrate")).length, 1);
              assert.equal(end.result.workers.length, 0);
              assert.equal(end.result.route, "investigate");
              assert.doesNotMatch(JSON.stringify(end.result), /PRIVATE-EVIDENCE/);
            }
            return [];
          })
        );
      })
    );
  });

for (const [mode, fail] of [
  ["together"],
  ["ordered"],
  ["forced", /one writer/],
  ["bad group", /distinct assigned/],
  ["cycle", /cycle/],
  ["repair"],
  ["no ack", /acknowledge/],
  ["legacy ack"],
  ["duplicate manifests", /Two verification manifests/],
  ["bad inputs", /cases: expected 2–8 distinct inputs.*exhausted/],
  ["invalid contract", /Invalid or duplicate/],
  ["partial merge"],
])
  test("v13 / contracts / " + mode, async (t) => {
    const challenge = ["repair", "no ack", "bad inputs", "legacy ack"].includes(mode);
    const coupling =
      mode === "invalid contract"
        ? "unknown"
        : mode === "together" || mode === "forced"
          ? "together"
          : mode === "cycle" || mode === "ordered"
            ? "ordered"
            : "shared";
    const check = {
      script: "shared.mjs",
      files: ["f0.js", "f1.js"],
      coupling,
      ...(challenge ? { challenge: "Synthetic series spellings" } : {}),
    };
    const { project, base, git, change, combine } = fixture(
      t,
      [check],
      `
    import {readFileSync} from 'node:fs';
    const read = n => readFileSync(process.argv[2]+'/f'+n+'.js','utf8');
    if (process.argv[3]) {
      const data=JSON.parse(readFileSync(process.argv[3],'utf8'));
      if(data.join('|')!=="Orbit Ⅱ|Orbit II") process.exit(2);
      if(${mode !== "no ack"}) console.log("${mode === "legacy ack" ? "TEAM_PILOT" : "AGENT_ENSEMBLE"}_CASES="+data.length);
    }
    if(read(0).normalize('NFKC')!==read(1)) { console.error("Inconsistent series rule"); process.exit(1); }
  `
    );
    if (mode === "duplicate manifests") {
      writeFileSync(join(project, ".t3/team-pilot.json"), JSON.stringify({ checks: [check] }));
      git("add", ".t3/team-pilot.json");
      git("commit", "-qm", "second manifest");
    }
    const jobs = assignments(mode === "partial merge" ? 3 : 2);
    if (mode === "cycle") jobs[0].dependsOn = ["job-2"];
    if (mode === "partial merge") jobs[2].dependsOn = ["job-2"];
    jobs.forEach((j, i) => (j.seconds = 10 * (i + 1)));
    const plan = { ...planOf(jobs), timing: { solo: 75, writer: 20, verification: 5 } };
    if (mode === "bad group") plan.together = [["f0.js", "unowned.js"]];
    if (mode === "partial merge") plan.together = [["f0.js", "f1.js"]];
    let final;
    const commits = [],
      seen = [];
    function agent(turn) {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return { output: plan };
      if (/^challenge-0(?:-correct-[12])?$/.test(s)) {
        if (s.includes("correct")) {
          assert.equal(mode, "bad inputs");
          assert.match(turn.prompt, /cases: expected 2–8 distinct inputs/);
          assert.ok(turn.thread);
        }
        return { output: { base, cases: mode === "bad inputs" ? ["x", "x"] : ["Orbit Ⅱ", "Orbit II"] } };
      }
      if (s.startsWith("worker-")) {
        const i = Number(s.at(-1)),
          parent = turn.launch.workspace.baseRef;
        if (i === 1 && ["ordered", "partial merge"].includes(mode)) assert.equal(parent, commits[0]);
        const file = mode === "partial merge" && i === 1 ? "f2.js" : "f" + i + ".js";
        if (mode === "partial merge" && !i) assert.match(turn.prompt, /f1\.js/);
        commits[i] = change(parent, file, i === 0 ? "Orbit Ⅱ" : mode === "repair" ? "Orbit Ⅱ" : "Orbit II");
        return passed(commits[i]);
      }
      if (s === "integrate") {
        if (!commits.length) commits.push(change(base, "f0.js", "Orbit Ⅱ"));
        if (mode === "together" || mode === "partial merge")
          commits.push(change(commits.at(-1), "f1.js", "Orbit II"));
        final = combine(commits);
        return passed(final);
      }
      if (mode === "together" && s==="verify-candidate") {
        assert.equal(turn.launch.workspace.baseRef,final);
        assert.equal(git("show",final+":f1.js"),"Orbit II");
        return {output:{...review(final).output,checks:review(final).output.checks.map(c=>({...c,criteria:[1,2,3]}))}};
      }
      if (s === "repair-integration") {
        assert.match(turn.prompt, /Inconsistent series rule/);
        final = change(final, "f1.js", "Orbit II");
        git("branch", "-f", "candidate", final);
        return passed(final);
      }
      throw Error(s);
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start(
              "agent-ensemble",
              { ...runInput(project), oversight: "off", strategy: mode === "forced" ? "team" : "auto" },
              { idempotencyKey: mode }
            );
            const end = yield* outcome(w, world, runId);
            const log = records((yield* w.get(runId)).steps);
            if (fail) {
              assert.equal(end.status, "stopped", end.detail);
              assert.match(end.detail, fail);
              assert.ok(!seen.includes("repair-integration"));
              if (mode === "bad inputs") assert.deepEqual(seen, [
                "plan", "challenge-0", "challenge-0-correct-1", "challenge-0-correct-2",
              ]);
            } else {
              assert.equal(end.status, "completed", end.detail);
              assert.equal(end.result.candidate.commit, final);
              assert.equal(log["contract.verify-candidate.0"].outcome, mode === "repair" ? "failed" : "passed");
              if (mode === "repair") {
                assert.equal(log["contract.verify-repair.0"].outcome, "passed");
                assert.equal(seen.filter((s) => s === "challenge-0").length, 1);
                assert.equal(log["challenge.0"].count, 2);
                assert.doesNotMatch(JSON.stringify(log), /Orbit/);
              }
              if (mode === "ordered") {
                assert.equal(log.plan.decomposition.edges, 1);
                assert.equal(log.plan.forecast.selected, 55);
              }
              if (mode === "together") {
                assert.equal(log.plan.route, "solo");
                assert.equal(log.plan.forecast.selected, 80);
              }
              if (mode === "partial merge") {
                assert.equal(end.result.workers.length, 2);
                assert.equal(log.plan.forecast.selected, 85);
              }
            }
            assert.equal(git("status", "--porcelain"), "");
            return [];
          })
        );
      })
    );
  });

for (const mode of ["parallel", "queued", "duplicate", "dirty", "over-limit", "stale"])
  test("v13 / batch / " + mode, async (t) => {
    const a = fixture(t),
      b = fixture(t);
    const requests = [
      { project: a.project, goal: "Do A" },
      { project: mode === "duplicate" ? a.project : b.project, goal: "Do B" },
    ];
    if (mode === "dirty") writeFileSync(join(b.project, "change"), "pending");
    const overlap = barrier(2),
      seen = [];
    async function agent(turn) {
      seen.push(turn.prompt);
      assert.equal(turn.origin.step, "plan");
      assert.notEqual(turn.prompt.includes("Do A"), turn.prompt.includes("Do B"));
      if (mode !== "queued") await overlap();
      return { output: { ...planOf([]), route: "blocked", contract: "test stop" } };
    }
    await expectRun(
      mode,
      agent,
      Effect.fn(function* (world) {
        return yield* world.server(
          Effect.fn(function* (w) {
            const start = () =>
              mode === "stale"
                ? w.start(
                    "agent-ensemble",
                    { ...runInput(a.project), batch: { id: "a".repeat(64), index: 0, base: "b".repeat(40) } },
                    { idempotencyKey: mode }
                  )
                : w.start(
                    "agent-ensemble-batch",
                    { requests, width: mode === "over-limit" ? 9 : mode === "queued" ? 1 : 2 },
                    { idempotencyKey: mode }
                  );
            const { runId } = yield* start();
            if (mode === "queued") {
              // The real 15-second slot check exceeds the ordinary 10-second harness wait.
              const done = yield* w
                .waitFor(runId, (r) => ["stopped", "completed", "paused"].includes(r.status))
                .pipe(Effect.timeoutOption("45 seconds"));
              assert.ok(Option.isSome(done));
            }
            const end = yield* outcome(w, world, runId);
            if (mode === "parallel" || mode === "queued") {
              assert.equal(end.status, "completed", end.detail);
              if (mode === "queued") assert.equal(end.result.children[0].status, "stopped");
              assert.equal((yield* start()).runId, runId);
              assert.equal(new Set(end.result.children.map((r) => r.runId)).size, 2);
              for (const child of end.result.children) {
                assert.equal((yield* outcome(w, world, child.runId)).status, "stopped");
                const audit = records((yield* w.get(child.runId)).steps);
                assert.equal(audit.batch.index, child.index);
                assert.equal(audit.batch.id, end.result.id);
              }
              assert.equal(seen.length, 2);
            } else {
              assert.equal(end.status, "stopped", end.detail);
              assert.equal(seen.length, 0);
            }
            return [];
          })
        );
      })
    );
  });

test("v13 / preserve final verification by dropping an optional race", async (t) => {
  const { project, change, combine, base } = fixture(t);
  let final;
  const steps = [];
  function agent(turn) {
    const s = turn.origin.step;
    steps.push(s);
    if (s === "plan") return { output: { ...planOf([], hard), timing: { solo: 1, writer: -1, verification: 2 } } };
    if (s === "integrate") {
      final = combine([change(base, "result.js", "ok")]);
      return passed(final);
    }
    if (s === "verify-candidate") return review(final);
    throw Error(s);
  }
  await expectRun(
    "preserve verification",
    agent,
    Effect.fn(function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start(
            "agent-ensemble",
            {
              ...runInput(project),
              oversight: "off",
              competition: "auto",
              budget: { maxDispatches: 3, maxMinutes: 4 },
            },
            { idempotencyKey: "no-race" }
          );
          const end = yield* outcome(w, world, runId);
          assert.equal(end.status, "completed", end.detail);
          assert.deepEqual(steps, ["plan", "integrate", "verify-candidate"]);
          const log = records((yield* w.get(runId)).steps);
          assert.equal(log.plan.forecast, null);
          assert.equal(log.plan.reserve.milliseconds, 60000);
          assert.equal(log["race-budget"].reason, "dispatches");
          return [];
        })
      );
    })
  );
});
for (const kind of ["disabled", "unsafe", "failed"]) {
  test("B36 / " + kind + " snapshot does not change the verification outcome", async (t) => {
    const { project, base, combine, change, git } = fixture(t);
    const { dir, index } = snapshot(project);
    const target = join(process.env.T3CODE_HOME, "protected");
    if (kind === "unsafe") {
      mkdirSync(target);
      writeFileSync(join(target, "index.md"), "Private manual file");
      mkdirSync(dirname(dir), { mode: 0o700, recursive: true });
      symlinkSync(target, dir);
    }
    let commit;
    const agent = (turn) => {
      if (turn.origin.step === "plan") return { output: planOf([]) };
      if (turn.origin.step === "integrate") {
        commit = combine([change(base, "solo.js", "value")]);
        return passed(commit);
      }
      if (turn.origin.step === "verify-candidate")
        return kind === "failed" ? failure("verification stopped") : review(commit);
      throw Error(turn.origin.step);
    };
    await expectRun(
      kind,
      agent,
      Effect.fn(function* (world) {
        yield* world.server(
          Effect.fn(function* (w) {
            const { runId } = yield* w.start(
              "agent-ensemble",
              ensembleRun(project, { memory: kind !== "disabled" }),
              { idempotencyKey: "snapshot-" + kind }
            );
            const end = yield* outcome(w, world, runId);
            const log = records((yield* w.get(runId)).steps);
            assert.equal(end.status, kind === "failed" ? "stopped" : "completed", end.detail);
            if (kind === "unsafe") {
              assert.equal(log["coordinator.save"].commit, commit);
              assert.equal(log["okf.save"].status, "unavailable");
              assert.equal(readFileSync(index, "utf8"), "Private manual file");
              assert.deepEqual(readdirSync(dirname(dir)), ["current"]);
              assert.deepEqual(readdirSync(target), ["index.md"]);
            } else {
              assert.equal(log["okf.save"], undefined);
              assert.equal(log["coordinator.save"], undefined);
              assert.equal(existsSync(index), false);
              if (kind === "disabled") assert.equal(log["okf.load"], undefined);
            }
            assert.equal(git("status", "--porcelain"), "");
          })
        );
        return [];
      })
    );
  });
}

// Hold one real generation before publication. A second run saves its own
// verified result to the same T3 store and publishes both records first.
test("B36 / a delayed refresh cannot overwrite a newer verified result", async (t) => {
  const { project, base, change, combine } = fixture(t);
  const head = combine([change(base, "solo.js", "value")]);
  const { dir, contents } = snapshot(project);
  const sandbox = mkdtempSync(join(tmpdir(), "okf-overlap-"));
  const file = join(sandbox, "delayed.ts");
  const staged = Promise.withResolvers(),
    release = Promise.withResolvers();
  let held = false;
  globalThis.holdFirstSnapshot = async (stage) => {
    if (stage && !held) {
      held = true;
      staged.resolve();
      await release.promise;
    }
    return stage;
  };
  t.after(() => {
    delete globalThis.holdFirstSnapshot;
    rmSync(sandbox, { recursive: true, force: true });
  });
  // Only the scheduling barrier differs from the installed source.
  const source = workflowSource()
    .replace('"./lib/okf.mjs"', JSON.stringify(new URL("../lib/okf.mjs", import.meta.url).href))
    .replace(
      "stageSnapshot(key, base, view)",
      "stageSnapshot(key, base, view).then(globalThis.holdFirstSnapshot)"
    );
  writeFileSync(file, source);
  await expectRun(
    "overlap snapshots",
    (turn) => {
      if (turn.origin.step === "plan") return { output: planOf([]) };
      if (turn.origin.step === "integrate") return passed(head);
      if (turn.origin.step === "verify-candidate") return review(head);
      throw Error(turn.origin.step);
    },
    Effect.fn(function* (world) {
      yield* world.server(
        Effect.fn(function* (w) {
          const older = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "older" });
          let newer;
          try {
            const waiting = yield* Effect.promise(() => staged.promise).pipe(
              Effect.timeoutOption("10 seconds")
            );
            assert.ok(Option.isSome(waiting), "first generation never staged");
            newer = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "newer" });
            const end = yield* outcome(w, world, newer.runId);
            assert.equal(end.status, "completed", end.detail);
            assert.equal(records((yield* w.get(newer.runId)).steps)["okf.save"].pending, 2);
          } finally {
            release.resolve();
          }
          const end = yield* outcome(w, world, older.runId);
          assert.equal(end.status, "completed", end.detail);
          assert.equal(records((yield* w.get(older.runId)).steps)["okf.save"].status, "superseded");
          assert.ok(contents().includes(older.runId) && contents().includes(newer.runId));
          assert.equal(readdirSync(dirname(dir)).length, 2);
        })
      );
      return [];
    }),
    file
  );
});

test("B36 / the full 24-record bundle leaves prompt and audit limits intact", async (t) => {
  const { project, base, git } = fixture(t);
  const { key, dir, contents } = snapshot(project);
  const files = Array.from({ length: 12 }, (_, i) => "series " + i + " Ⅱ.js");
  for (const file of files) writeFileSync(join(project, file), file);
  git("add", ".");
  git("commit", "-qm", "files");
  const commit = git("rev-parse", "HEAD");
  const blobs = files.map((file) => git("rev-parse", "HEAD:" + file));
  const now = Date.now();
  const history = Array.from({ length: 24 }, (_, i) => ({
    base,
    commit,
    run: "r" + i,
    at: now - i,
    expires: now + 60000,
    method: "pinned",
    route: "team",
    workers: 4,
    repaired: false,
    notes: files.map((file, j) => ({
      file,
      blob: blobs[j],
      author: "job-" + (1 + Math.floor(j / 3)),
      confidence: "proposed",
      kind: "pattern",
      text: "Synthetic series observation " + i + "/" + j,
    })),
  }));
  const folder = mkdtempSync(join(tmpdir(), "okf-limit-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "seeded.ts");
  // Seed only the disposable T3 database. The production workflow reads it normally.
  const original = workflowSource().replace(
    '"./lib/okf.mjs"',
    JSON.stringify(new URL("../lib/okf.mjs", import.meta.url).href)
  );
  writeFileSync(
    file,
    original +
      `
    workflow("seed", { version: 1, payload: Schema.Struct({ key: Schema.String, rows: Schema.Array(RecordOfWork) }) },
      Effect.fn(function* ({ key, rows }) {
        yield* step("seed-store", { returns: Schema.Void }, historyFor(key).set(rows));
        return "seeded";
      })
    );
  `
  );
  await expectRun(
    "snapshot bounds",
    (turn) => {
      assert.equal(turn.origin.step, "plan");
      assert.equal(turn.prompt.match(/Synthetic series observation/g)?.length, 4);
      return { output: { ...planOf([]), route: "blocked", contract: "Inspect bounded memory" } };
    },
    Effect.fn(function* (world) {
      yield* world.server(
        Effect.fn(function* (w) {
          const seed = yield* w.start("seed", { key, rows: history }, { idempotencyKey: "seed-history" });
          assert.equal((yield* outcome(w, world, seed.runId)).status, "completed");
          const run = yield* w.start(
            "agent-ensemble",
            { ...runInput(project), goal: "Review series matching" },
            { idempotencyKey: "bounds" }
          );
          const end = yield* outcome(w, world, run.runId);
          assert.equal(end.status, "stopped", end.detail);
          assert.match(end.detail, /Inspect bounded memory/);
          const log = records((yield* w.get(run.runId)).steps);
          assert.deepEqual(log["okf.load"], {
            schema: 1,
            status: "published",
            records: 24,
            pending: 0,
            notes: 288,
          });
          assert.equal(log["coordinator.load"].records, 8);
          assert.doesNotMatch(JSON.stringify(log), /Synthetic series|Ⅱ.js/);
          assert.equal(readdirSync(dir).length, 313);
          assert.match(contents(), /Synthetic series observation 23\/11/);
        })
      );
      return [];
    }),
    file
  );
});

// Reproduce the five observed violations using only lengths. No real prompts,
// names, responses, repositories or provider calls enter these fixtures.
test("v15 / report validation / concurrent oversized checkpoints and checkers preserve three completed siblings", async (t) => {
  const { project, base, change, combine, git } = fixture(t);
  const sizes = [3367, 771, 2283, 2289];
  const reports = { 1: [2103, 1544], 3: [1721, 1466] };
  const jobs = assignments(7);
  for (const j of jobs.slice(0, 4)) j.assessment = hard;
  const calls = new Map(), commits = [];
  let candidate;
  const agent = (turn) => {
    const s = turn.origin.step;
    assert.match(turn.prompt, /Output contract for t3_submit_output/);
    assert.doesNotMatch(turn.prompt, /\bundefined\b/);
    assert.ok(!calls.has(s), "Repeated " + s);
    calls.set(s, turn.thread ?? "thread-" + turn.key);
    if (s === "plan") return { output: planOf(jobs) };
    if (s === "integrate") return passed(candidate = combine(commits));
    if (s === "verify-candidate") return review(candidate);
    const i = Number(s.split("-")[1]);
    const prior = s.replace(/-correct-1$/, "");
    const correction = prior !== s;
    if (correction) {
      assert.match(turn.prompt, /Do not redo work/);
      assert.deepEqual(turn.thread, calls.get(prior));
      assert.ok(!turn.launch);
    }
    if (prior.endsWith("-check-base")) {
      assert.match(turn.prompt, /finding.*900.*evidence.*1200/s);
      const [a, b] = reports[i] ?? [100, 200];
      if (correction) {
        assert.match(turn.prompt, new RegExp("finding: " + a + " characters exceeds maximum 900"));
        assert.match(turn.prompt, new RegExp("evidence: " + b + " characters exceeds maximum 1200"));
        return checker("concern");
      }
      return { output: { verdict: "concern", finding: "F".repeat(a), evidence: "E".repeat(b) } };
    }
    if (s.endsWith("-check-diff")) return checker();
    assert.match(turn.prompt, /Checkpoint summary.*1600.*response.*900.*600/s);
    if (i < 4 && !prior.includes("continue")) {
      if (correction) {
        assert.match(turn.prompt, new RegExp("summary: " + sizes[i] + " characters exceeds maximum 1600"));
        return handoff();
      }
      return { output: { ...handoff().output, summary: "s".repeat(sizes[i]) } };
    }
    assert.ok(!commits[i]);
    if (i < 4) {
      assert.equal(s, "worker-" + i + "-continue-0");
      assert.deepEqual(turn.thread, calls.get("worker-" + i));
      assert.match(turn.prompt, /A checker concern requires a response/);
    }
    commits[i] = change(base, jobs[i].files[0], "result " + i);
    return { output: { ...passed(commits[i]).output, response: "Tested this boundary" } };
  };
  await expectRun("lengths", agent, Effect.fn(function* (world) {
    return yield* world.server(Effect.fn(function* (w) {
      const { runId } = yield* w.start("agent-ensemble", runInput(project), { idempotencyKey: "lengths" });
      const end = yield* outcome(w, world, runId, 18);
      assert.equal(end.status, "completed", end.detail);
      const rec = records((yield* w.get(runId)).steps);
      assert.equal(Object.keys(rec).filter(k => k.startsWith("recovery.")).length, 5);
      assert.equal(Object.keys(rec).filter(k => k.startsWith("corrected.")).length, 5);
      assert.equal(Object.keys(rec).filter(k => k.startsWith("accepted.")).length, 11);
      assert.equal(commits.length, 7);
      for (const [i, commit] of commits.entries()) {
        assert.equal(rec["accepted.worker-" + i].commit, commit);
        git("merge-base", "--is-ancestor", commit, candidate);
      }
      assert.equal(end.result.verification.reports.at(-1).commit, candidate);
      assert.equal(end.result.verification.reports.at(-1).status, "passed");
      return [];
    }));
  }));
});

for (const mode of ["limit", "mutated", "deadline", "uncertain", "manual", "repeated timeout", "dirty", "success", "budget"])
  test("v15 / isolated recovery / " + mode, async (t) => {
    const { project, base, change, combine } = fixture(t);
    const seen = [];
    let owner, head;
    const agent = (turn) => {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return { output: planOf([]) };
      if (s === "verify-candidate") return review(head);
      if (s === "integrate") owner = "thread-" + turn.key;
      else assert.deepEqual(turn.thread, owner);
      if (["deadline", "uncertain", "manual", "repeated timeout"].includes(mode)) {
        if (s === "integrate" || mode === "repeated timeout") return {
          ending: "stopped",
          detail: mode === "manual" ? "user interrupted" :
            "it was not done after 30m" + (mode === "uncertain" ? "; its turn could not be stopped" : ""),
        };
        assert.match(turn.prompt, /Do only the unfinished portion/);
        return passed(head = combine([change(base, "done", "done")]));
      }
      if (s === "integrate-continue-0") return passed(head = combine([change(base, "done", "done")]));
      if (mode === "dirty") writeFileSync(join(project, "unexpected"), "unrelated edit");
      if (s === "integrate-correct-1" && mode === "mutated") return passed("a".repeat(40));
      if (s === "integrate-correct-2" && mode === "success")
        return { output: { ...handoff().output, summary: "📚".repeat(800) } };
      return { output: { ...handoff().output, summary: "📚".repeat(800) + "x" } };
    };
    await expectRun(mode, agent, Effect.fn(function* (world) {
      return yield* world.server(Effect.fn(function* (w) {
        const input = runInput(project);
        if (mode === "budget") input.budget = { maxDispatches: 3 };
        const { runId } = yield* w.start("agent-ensemble", input, { idempotencyKey: mode.replaceAll(" ", "-") });
        const end = yield* outcome(w, world, runId);
        const rec = records((yield* w.get(runId)).steps);
        assert.equal(end.status, ["success", "deadline"].includes(mode) ? "completed" : "stopped", end.detail);
        const additional = seen.filter(s => /-recover|-correct/.test(s));
        assert.equal(additional.length, ({limit:2, success:2, mutated:1, deadline:1, "repeated timeout":1})[mode] ?? 0, seen.join(","));
        if (mode === "limit") assert.match(end.detail, /1601.*1600.*exhausted/);
        if (mode === "dirty") assert.match(end.detail, /changed before recovery/);
        if (mode === "mutated") assert.match(end.detail, /protected fields/);
        if (mode === "budget") assert.match(end.detail, /dispatches/);
        if (mode === "deadline") assert.equal(rec["recovered.integrate-recover"].kind, "timeout");
        return [];
      }));
    }));
  });

test("v15 / native monitor replays a paused correction across server restart without relaunching siblings", async (t) => {
  const { project, base, change, combine } = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "v15-resume-"));
  const unavailable = join(dir, "temporarily-offline");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Use the real T3 pause/sweep machinery. Only the first delay is compressed
  // in the fast suite. AE_TEST_REAL_SWEEP also exercises the installed delay.
  const file = join(dir, "recovery.ts");
  const src = workflowSource();
  assert.match(src, /resumeAfter: \["1 minute", "5 minutes", "20 minutes"\]/);
  writeFileSync(file, src.replace('"./lib/okf.mjs"', JSON.stringify(new URL("../lib/okf.mjs", import.meta.url).href))
    .replace('resumeAfter: ["1 minute"', 'resumeAfter: ["1 second"'));
  const jobs = assignments(2);
  jobs[1].dependsOn = ["job-1"];
  jobs[1].assessment = hard;
  const turns = new Map();
  let first, second, candidate;
  const agent = turn => {
    const s = turn.origin.step;
    assert.ok(!turns.has(s), "Duplicate dispatch " + s);
    turns.set(s, turn.thread ?? "thread-" + turn.key);
    if (s === "plan") return { output: planOf(jobs) };
    if (s === "worker-0") return passed(first = change(base, "f0.js", "one"));
    if (s === "worker-1") return handoff();
    if (s.startsWith("worker-1-check-")) return checker();
    if (s === "worker-1-continue-0") {
      second = change(first, "f1.js", "two");
      renameSync(project, unavailable);
      return { output: { ...passed(second).output, messages: [{kind:"DISCOVERY", to:"integrate", text:"X".repeat(601)}] } };
    }
    if (s === "worker-1-continue-0-correct-1") {
      assert.equal(turn.thread, turns.get("worker-1"));
      assert.match(turn.prompt, /messages.0.text: 601 characters exceeds maximum 600/);
      return { output: { ...passed(second).output, messages: [{kind:"DISCOVERY", to:"integrate", text:"Shortened"}] } };
    }
    if (s === "integrate") return passed(candidate = combine([first, second]));
    if (s === "verify-candidate") return review(candidate);
    throw Error("Unexpected stage " + s);
  };
  await expectRun("restart recovery", agent, Effect.fn(function* (world) {
    const paused = yield* world.server(Effect.fn(function* (w) {
      const { runId } = yield* w.start("agent-ensemble", { ...runInput(project), originThread:"synthetic-chat" },
        { idempotencyKey:"restart" });
      const run = yield* outcome(w, world, runId);
      assert.equal(run.status, "paused", run.detail);
      assert.ok(run.resumesAt);
      assert.equal(run.subject?.key, "synthetic-chat");
      const rec = records((yield* w.get(runId)).steps);
      assert.equal(rec["accepted.worker-0"].commit, first);
      assert.equal(rec["accepted.worker-1-checkpoint-0"].base, first);
      assert.ok(!turns.has("worker-1-continue-0-correct-1"));
      return run;
    }));
    renameSync(unavailable, project);
    yield* Effect.sleep(Math.max(1, Date.parse(paused.resumesAt) - Date.now() + 30));
    return yield* world.server(Effect.fn(function* (w) {
      yield* w.sweep;
      const end = yield* outcome(w, world, paused.runId);
      assert.equal(end.status, "completed", end.detail);
      assert.equal(end.result.candidate.commit, second);
      const rec = records((yield* w.get(paused.runId)).steps);
      assert.equal(rec["accepted.worker-0"].commit, first);
      assert.equal(rec["accepted.worker-1"].commit, second);
      assert.equal(rec["corrected.worker-1-continue-0"].attempts, 1);
      assert.equal(world.turns.length, turns.size);
      return [];
    }));
  }), process.env.AE_TEST_REAL_SWEEP === "1" ? workflow : file);
});

for (const scenario of ["block cannot become clear", "preserve block", "reviewer cannot switch SHA", "native schema", "lost transport"])
  test("v15 / evidence and retry boundaries / " + scenario, async (t) => {
    const { project, base, change, combine } = fixture(t);
    const seen = [];
    let sha, lastThread;
    const agent = (turn) => {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan") return { output: planOf([]) };
      if (s === "integrate" && scenario.includes("block")) return handoff();
      if (s === "integrate-check-base") {
        assert.match(turn.prompt, /900.*1200/s);
        return { output: { ...checker("block").output, finding: "x".repeat(901) } };
      }
      if (s === "integrate-check-base-correct-1")
        return checker(scenario === "preserve block" ? "block" : "clear");
      if (s === "integrate") {
        if (scenario === "native schema") {
          if (!sha) {
            sha = combine([change(base, "done", "done")]);
            lastThread = "thread-" + turn.key;
            return {output:{status:"ready", commit:sha}};
          }
          assert.equal(turn.thread, lastThread);
          assert.match(turn.prompt, /Do not redo the work/);
          return passed(sha);
        }
        if (scenario === "lost transport") {
          lastThread = "thread-" + turn.key;
          return failure("ECONNRESET");
        }
        return passed(sha = combine([change(base, "done", "done")]));
      }
      if (s === "integrate-recover") {
        assert.equal(turn.thread, lastThread);
        return passed(sha = combine([change(base, "done", "done")]));
      }
      if (s === "verify-candidate" && scenario === "reviewer cannot switch SHA")
        return { output:{ ...review(sha).output, summary:"" } };
      if (s === "verify-candidate-correct-1") return review(base);
      if (s === "verify-candidate") return review(sha);
      throw Error("Unexpected " + s);
    };
    await expectRun(scenario, agent, Effect.fn(function* (world) {
      return yield* world.server(Effect.fn(function* (w) {
        const input = { ...runInput(project), oversight: scenario.includes("block") ? "always" : "off" };
        const { runId } = yield* w.start("agent-ensemble", input, {idempotencyKey:"boundaries"});
        const end = yield* outcome(w, world, runId);
        if (scenario === "native schema" || scenario === "lost transport") {
          assert.equal(end.status, "completed", end.detail);
          assert.equal(seen.filter(s => s === "integrate").length, 2);
          assert.equal(seen.includes("integrate-recover"), scenario === "lost transport");
          assert.equal(end.result.candidate.commit, sha);
        } else {
          assert.equal(end.status, "stopped", end.detail);
          assert.match(end.detail, scenario === "preserve block" ? /Checker stopped/ : /changed protected fields/);
          assert.equal(seen.filter(s => s.endsWith("-correct-1")).length, 1);
          assert.ok(!seen.some(s => s.startsWith("repair-")));
        }
        return [];
      }));
    }));
  });
