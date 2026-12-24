// Real T3 engine, SQLite journal, isolated Git history, deterministic turn
// boundaries. No customer repository, production journal or network required.
import "./profile.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const load = (name) => import(pathToFileURL(resolve(process.argv[2], name)).href);
const { grade } = await load("evals/workflow-authoring/grade.ts");
const { Effect, Option } = await load("apps/server/src/workflows/api.ts");
const workflow = process.argv[3] ?? fileURLToPath(new URL("../agent-ensemble.ts", import.meta.url));
const easy = { difficulty: "routine", risk: "contained", confidence: "high", reason: "isolated" };
const hard = { ...easy, difficulty: "complex", confidence: "low", reason: "ambiguous input" };
const ready = (commit) => ({
  output: {
    commit,
    status: "ready",
    summary: "regression probe passed",
    checks: [{ command: "probe", result: "passed", evidence: "correct", commit }],
  },
});
const clear = { output: { verdict: "clear", finding: "", evidence: "examined exact diff and regression" } };
const failure = (detail) => ({ ending: "failed", detail: "failed: " + detail });
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "ensemble-v16-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const project = join(home, "repo");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Evaluator",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Evaluator",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { env, cwd: project, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", project], { env });
  git("commit", "--allow-empty", "-qm", "start");
  const base = git("rev-parse", "HEAD");
  function write(parent, file, data) {
    const index = { ...env, GIT_INDEX_FILE: join(home, "index") };
    const run = (args, input) =>
      execFileSync("git", args, { env: index, cwd: project, input, encoding: "utf8" }).trim();
    run(["read-tree", parent]);
    const blob = run(["hash-object", "-w", "--stdin"], data);
    run(["update-index", "--add", "--cacheinfo", "100644", blob, file]);
    return git("commit-tree", run(["write-tree"]), "-p", parent, "-m", file + " " + data);
  }
  const combine = (a, b) =>
    git("commit-tree", git("merge-tree", "--write-tree", a, b), "-p", a, "-p", b, "-m", "combine");
  return { home, project, git, base, write, combine };
}
const end = (w, id) =>
  w
    .waitFor(id, (r) => ["paused", "cancelled", "stopped", "completed", "skipped"].includes(r.status))
    .pipe(Effect.timeout("50 seconds"));
async function evaluate(name, agent, check) {
  assert.deepEqual(
    await grade(workflow, {
      id: name,
      source: "agent-ensemble",
      task: "regression",
      scenarios: [{ name, agent, check: Effect.fn(check) }],
    }),
    []
  );
}
for (const mode of [
  "v15 competition and repair",
  "both defective",
  "repeated",
  "exhausted",
  "safety",
  "quota in repair",
  "technical handoff",
  "restart",
]) {
  test("v16 / " + mode, async (t) => {
    const { home, project, base, git, write, combine } = fixture(t);
    const jobs = ["clip", "speaker", "index", "metadata", "smoke", "site"].map((file, i) => ({
      files: [file],
      role: "implementation",
      assessment: i < 2 ? hard : easy,
      task: "build " + file,
      verify: "probe",
      dependsOn: [[], [], ["job-1", "job-2"], [], ["job-4"], ["job-3", "job-4"]][i],
    }));
    const accepted = {},
      threads = {},
      seen = [],
      owners = {},
      heads = {};
    let merged;
    const all = mode === "both defective";
    const winner = all ? "worker-0-option-0" : "worker-0-option-1";
    function agent(turn) {
      const raw = turn.origin.step,
        s = raw.replace(/-backup-\d+$/, "");
      seen.push(raw);
      if (process.env.AE_DEBUG) console.log(s, turn.model?.instanceId, turn.thread);
      if (s === "plan")
        return {
          output: {
            route: "team",
            contract: "safe ties",
            acceptance: "six correct files",
            jobs,
            assessment: easy,
          },
        };
      if (s.endsWith("-check-base")) return clear;
      if (s.endsWith("-replan"))
        return { output: { answer: "try different comparator", evidence: "equal weights" } };
      if (s.endsWith("-check-diff")) {
        const name = s.slice(0, -11);
        const bad =
          (name.includes("option") && !name.includes("-fix-") && (all || name.includes("option-0"))) ||
          name === "worker-1" ||
          (["exhausted", "repeated"].includes(mode) && name === "worker-1-fix-1");
        if (!bad) return clear;
        const file = name.includes("option") ? "clip" : "speaker";
        return {
          output: {
            verdict: file === "clip" ? "concern" : "block",
            category: mode === "safety" ? "safety" : "defect",
            files: [file],
            finding: "ambiguous " + file,
            evidence: "probe reproduced " + file,
            regression: "reject the ambiguous case",
          },
        };
      }
      if (s === "worker-0-judge") {
        assert.ok(turn.prompt.includes(heads[winner]));
        assert.ok(!turn.prompt.includes(heads[all ? "worker-0-option-1" : "worker-0-option-0"]));
        accepted[0] = heads[winner];
        return { output: { winner: accepted[0], reason: "checked winner" } };
      }
      if (/^worker-/.test(s)) {
        const i = Number(s.split("-")[1]),
          file = jobs[i].files[0];
        if (i < 2 && !s.includes("-continue-") && !s.includes("-fix-")) {
          threads[s] = "thread-" + turn.key;
          owners[s] = turn.model.instanceId;
          return { output: { status: "checkpoint", summary: "test boundaries", commit: "", checks: [] } };
        }
        const name = s.split(/-continue-|-fix-/)[0];
        if (s.includes("-fix-")) {
          assert.match(turn.prompt, /probe reproduced/);
          assert.match(turn.prompt, /regression test/);
          if (raw.endsWith("-fix-1")) {
            assert.equal(turn.thread, threads[name]);
            if (mode === "quota in repair") return failure("quota_exhausted");
            if (mode === "technical handoff")
              return {
                output: {
                  status: "escalate",
                  commit: "",
                  checks: [],
                  summary: "need different comparator expertise",
                },
              };
          } else assert.notEqual(turn.model.instanceId, owners[name]);
          assert.ok(turn.prompt.includes(heads[name]));
          heads[name] = write(
            heads[name],
            file,
            mode === "repeated" && s.endsWith("-fix-1") ? "again" : "correct"
          );
          if (i === 1) accepted[1] = heads[name];
          if (mode === "restart") renameSync(project, join(home, "offline"));
          return ready(heads[name]);
        }
        const parent = turn.launch?.workspace?.baseRef ?? base;
        if (i === 2) assert.equal(git("show", parent + ":speaker"), "correct");
        if (i === 4) assert.equal(parent, accepted[3]);
        heads[name] = write(
          parent,
          file,
          i === 1 || (!i && (all || name !== winner)) ? "broken-" + name : "correct"
        );
        if (i > 1) accepted[i] = heads[name];
        return ready(heads[name]);
      }
      if (s === "integrate") {
        assert.equal(Object.keys(accepted).length, 6);
        merged = combine(accepted[4], accepted[5]);
        git("branch", "integrated", merged);
        return ready(merged);
      }
      assert.match(s, /^verify-candidate-panel-[01]$/);
      assert.equal(turn.launch.workspace.baseRef, merged);
      for (const j of jobs) assert.equal(git("show", merged + ":" + j.files[0]), "correct");
      return {
        output: {
          status: "passed",
          summary: "all checked",
          commit: merged,
          checks: [{ command: "inspect", files: [], evidence: "six files", result: "passed" }],
        },
      };
    }
    await evaluate(mode, agent, function* (world) {
      const run = yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start(
            "agent-ensemble",
            {
              project,
              goal: "six tasks",
              confirmPlan: false,
              memory: false,
              competition: "always",
              recovery: mode === "exhausted" ? { repairs: 1 } : {},
            },
            { idempotencyKey: "one" }
          );
          return yield* end(w, runId);
        })
      );
      let last = run;
      if (mode === "restart") {
        assert.equal(run.status, "paused", run.detail);
        renameSync(join(home, "offline"), project);
        last = yield* world.server(
          Effect.fn(function* (w) {
            yield* w.resume(run.runId);
            return yield* end(w, run.runId);
          })
        );
      }
      if (mode === "exhausted" || mode === "safety") {
        assert.equal(last.status, "stopped", last.detail);
        assert.ok(accepted[4] && !accepted[2] && !merged);
        assert.equal(seen.includes("worker-1-fix-1"), mode === "exhausted");
      } else {
        assert.equal(last.status, "completed", last.detail);
        assert.equal(last.result.candidate.commit, merged);
        assert.equal(seen.filter((x) => x === "worker-0-option-0-fix-1").length, all ? 1 : 0);
        assert.equal(seen.filter((x) => x === "worker-1-fix-1").length, mode === "quota in repair" ? 2 : 1);
        assert.ok(
          seen.some((x) =>
            x.startsWith(mode === "technical handoff" ? "worker-1-fix-2-check-diff" : "worker-1-fix-1-check-diff")
          )
        );
        assert.equal(seen.includes("worker-1-fix-2-replan"), ["repeated", "technical handoff"].includes(mode));
        if (mode === "quota in repair") assert.ok(seen.some((x) => x.includes("fix-1-backup")));
        assert.equal(git("merge-base", heads[all ? "worker-0-option-1" : "worker-0-option-0"], merged), base);
        for (const ref of Object.values(accepted)) git("merge-base", "--is-ancestor", ref, merged);
      }
      assert.equal(seen.filter((s) => s === "worker-3").length, 1);
      assert.equal(git("rev-parse", "HEAD"), base);
      return [];
    });
  });
}

for (const mode of [
  "successor",
  "reapproval",
  "cancel",
  "forged",
  "deadline",
  "denial",
  "checkpoint",
  "checker outage",
  "recheck outage",
]) {
  test("v16 / supervisor / " + mode, async (t) => {
    const { project, base, git, write, combine } = fixture(t);
    process.env.TEAM_PILOT_TEST_CAPACITY = JSON.stringify({
      providers: { codex: 0, claudeAgent: 0, antigravity: 0, cursor: 0, opencode: 2 },
    });
    t.after(() => delete process.env.TEAM_PILOT_TEST_CAPACITY);
    const jobs = ["left", "right"].map((f) => ({
      task: f,
      files: [f],
      assessment: easy,
      role: "implementation",
      verify: "read",
    }));
    const watched = ["checkpoint", "checker outage", "recheck outage"].includes(mode);
    if (watched) jobs[1].assessment = hard;
    let first,
      offline = true,
      merged,
      second;
    const seen = [];
    const agent = (turn) => {
      const s = turn.origin.step;
      seen.push(s);
      if (s === "plan")
        return {
          output: { route: "team", assessment: easy, jobs, contract: "two paths", acceptance: "both files" },
        };
      if (s === "worker-0") return ready((first = write(base, "left", "kept")));
      if (watched) {
        if (s === "worker-1-check-base") return clear;
        if (s === "worker-1")
          return { output: { status: "checkpoint", summary: "saved position", commit: "", checks: [] } };
        if (s === "worker-1-continue-0") {
          if (offline && mode === "checkpoint") return failure("503 Service Unavailable");
          assert.match(turn.prompt, /saved position/);
          return ready((second = write(base, "right", mode === "recheck outage" ? "wrong" : "finished")));
        }
        if (s === "worker-1-check-diff") {
          if (offline && mode === "checker outage") return failure("503 Service Unavailable");
          return mode === "recheck outage"
            ? {
                output: {
                  verdict: "block",
                  category: "defect",
                  finding: "mismatch",
                  files: ["right"],
                  evidence: "observed wrong",
                  regression: "expect finished",
                },
              }
            : clear;
        }
        if (s === "worker-1-fix-1") return ready((second = write(second, "right", "finished")));
        if (s === "worker-1-fix-1-check-diff") return failure("503 Service Unavailable");
        if (s === "worker-1-recheck-check-diff") return clear;
      }
      if (s === "worker-1")
        return offline ? failure("503 Service Unavailable") : ready((second = write(base, "right", "finished")));
      if (s === "integrate") {
        merged = combine(first, second);
        git("branch", "delivery", merged);
        return ready(merged);
      }
      assert.equal(s, "verify-candidate");
      assert.equal(turn.launch.workspace.baseRef, merged);
      return {
        output: {
          status: "passed",
          summary: "examined contents",
          commit: merged,
          checks: [{ command: "both", files: [], evidence: "kept and finished", result: "passed" }],
        },
      };
    };
    await evaluate(mode, agent, function* (world) {
      const input = {
        project,
        goal: "test continuity",
        confirmPlan: ["denial", "cancel"].includes(mode),
        memory: false,
        competition: "off",
        budget: { maxDispatches: watched ? 22 : mode === "deadline" ? 5 : 8 },
        recovery: { allowSuccessor: mode !== "reapproval" },
      };
      const root = yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start(
            "agent-ensemble",
            mode === "forged" ? { ...input, resumeFrom: "a".repeat(32) } : input,
            { idempotencyKey: "once" }
          );
          if (input.confirmPlan) {
            assert.equal(Option.getOrThrow(yield* world.asks(w, runId)), "approve-plan");
            if (mode === "denial")
              yield* w.signal({ runId, wait: "approve-plan" }, { choice: "Stop" }, { id: "hold" });
            else yield* w.cancel(runId);
          }
          const run = yield* end(w, runId);
          assert.equal(run.status, mode === "cancel" ? "cancelled" : "stopped", run.detail);
          if (!input.confirmPlan && mode !== "forged") assert.match(run.detail, /recovery pending/);
          return runId;
        })
      );
      offline = false;
      yield* world.server(
        Effect.fn(function* (w) {
          for (const key of ["scan1", "scan2"]) {
            const { runId } = yield* w.start(
              "agent-ensemble-watch",
              { scheduledAt: new Date().toISOString() },
              { idempotencyKey: key }
            );
            const watcher = yield* end(w, runId);
            assert.ok(["completed", "skipped"].includes(watcher.status), watcher.detail);
          }
          if (mode === "forged" || input.confirmPlan) {
            assert.equal((yield* w.list()).filter((x) => x.workflow === "agent-ensemble").length, 1);
            assert.equal(seen.length, mode === "forged" ? 0 : 1);
            return;
          }
          const children = (yield* w.list()).filter((x) => x.workflow === "agent-ensemble" && x.runId !== root);
          assert.equal(
            children.length,
            1,
            JSON.stringify((yield* w.list()).map((x) => [x.workflow, x.status, x.detail]))
          );
          const id = children[0].runId;
          if (mode === "reapproval") {
            const request = yield* world.asks(w, id);
            assert.equal(Option.getOrUndefined(request), "approve-plan", JSON.stringify((yield* w.get(id)).run));
            yield* w.signal({ runId: id, wait: "approve-plan" }, { choice: "Stop" }, { id: "no" });
          }
          const final = yield* end(w, id);
          if (mode === "reapproval" || mode === "deadline") {
            assert.equal(final.status, "stopped");
            assert.match(final.detail, mode === "deadline" ? /dispatches/ : /Plan held/);
            assert.ok(!merged);
          } else {
            assert.equal(final.status, "completed", final.detail);
            assert.equal(final.result.predecessor, root);
            if (watched) {
              assert.equal(seen.filter((s) => s === "worker-1").length, 1);
              assert.equal(seen.filter((s) => s === "worker-1-check-base").length, 1);
              if (mode !== "checkpoint") assert.equal(seen.filter((s) => s === "worker-1-continue-0").length, 1);
              if (mode === "recheck outage") assert.equal(seen.filter((s) => s === "worker-1-fix-1").length, 1);
            }
            assert.equal(git("show", merged + ":left"), "kept");
            git("merge-base", "--is-ancestor", first, merged);
            assert.equal(final.result.verification.reports.at(-1).commit, merged);
          }
          assert.equal(seen.filter((x) => x === "plan").length, 1);
          assert.equal(seen.filter((x) => x === "worker-0").length, 1);
        })
      );
      return [];
    });
  });
}

for (const mode of [
  "missing submission",
  "stalled",
  "uncertain",
  "missing coverage",
  "final repairs",
  "no repairs",
]) {
  test("v16 / delivery / " + mode, async (t) => {
    const { project, base, git, write } = fixture(t);
    let head,
      thread,
      first,
      attempts = 0;
    const turns = [];
    function agent(turn) {
      const s = turn.origin.step;
      turns.push(s);
      if (s === "plan")
        return {
          output: {
            route: "solo",
            jobs: [],
            assessment: easy,
            contract: "exact answer",
            acceptance: "correct result\nedge case",
          },
        };
      if (s === "integrate") {
        if (!head) {
          first = head = write(base, "result", mode.includes("repairs") ? "wrong" : "right");
          git("branch", "initial", head);
          thread = "thread-" + turn.key;
        }
        if (mode === "missing submission") return {};
        if (["stalled", "uncertain"].includes(mode))
          return {
            ending: "stopped",
            detail:
              "it was not done after 40 minutes" +
              (mode === "uncertain" ? ", and its turn could not be stopped" : ""),
          };
        return ready(head);
      }
      if (s === "integrate-recover") {
        assert.equal(turn.thread, thread);
        if (mode === "missing submission") assert.match(turn.prompt, /Report only/);
        return ready(head);
      }
      if (s.startsWith("repair-integration")) {
        assert.match(turn.prompt, /regression/);
        if (++attempts === 2) assert.match(turn.prompt, /different implementation/);
        head = write(head, "result", attempts === 1 ? "still wrong" : "right");
        git("branch", "fix" + attempts, head);
        return ready(head);
      }
      assert.ok(s.startsWith("verify-"));
      if (!s.includes("correct-")) assert.equal(turn.launch.workspace.baseRef, head);
      const actual = git("show", head + ":result");
      const status = actual === "right" ? "passed" : "failed";
      return {
        output: {
          status,
          commit: head,
          summary: "tested both",
          checks: [
            {
              command: "probe",
              files: ["result"],
              evidence: actual,
              result: status,
              criteria: mode === "missing coverage" ? [1] : [1, 2],
            },
          ],
        },
      };
    }
    await evaluate(mode, agent, function* (world) {
      return yield* world.server(
        Effect.fn(function* (w) {
          const { runId } = yield* w.start(
            "agent-ensemble",
            {
              project,
              goal: mode,
              memory: false,
              confirmPlan: false,
              competition: "off",
              oversight: "off",
              recovery: mode === "no repairs" ? { finalRepairs: 0 } : {},
            },
            { idempotencyKey: "delivery" }
          );
          const final = yield* end(w, runId);
          if (["no repairs", "missing coverage", "uncertain"].includes(mode)) {
            assert.equal(final.status, "stopped", final.detail);
            assert.equal(attempts, 0);
            assert.equal(turns.includes("integrate-recover"), false);
            if (mode === "missing coverage") assert.match(final.detail, /acceptance mapping/);
          } else {
            assert.equal(final.status, "completed", final.detail);
            if (mode === "final repairs") {
              assert.equal(attempts, 2);
              assert.deepEqual(
                final.result.verification.reports.map((x) => x.status),
                ["failed", "failed", "passed"]
              );
              git("merge-base", "--is-ancestor", first, head);
            } else assert.equal(turns.filter((s) => s === "integrate-recover").length, 1);
            assert.equal(final.result.verification.covered.length, 2);
            assert.equal(final.result.verification.reports.at(-1).commit, head);
            assert.equal(git("show", head + ":result"), "right");
          }
          return [];
        })
      );
    });
  });
}
