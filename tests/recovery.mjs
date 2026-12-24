// Independent end-to-end holdout. Use the unmodified T3 evaluator, its
// approval API and link parser, real Git objects and a separate content oracle.
// No production project, prompts, journal, credentials or provider calls.
import "./profile.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
const load = path => import(pathToFileURL(resolve(process.argv[2], path)).href);
const { grade } = await load("evals/workflow-authoring/grade.ts");
const { Effect, Option } = await load("apps/server/src/workflows/api.ts");
const { parseWorkflowRunHref } = await load("packages/shared/src/workflowRunLinks.ts");
const workflow = process.argv[3] ?? fileURLToPath(new URL("../agent-ensemble.ts", import.meta.url));
const helper = process.argv[4] ?? fileURLToPath(new URL("../pilot-activation.mjs", import.meta.url));

test("v15 / separate eight-job competition, approval, chat links and content oracle", async t => {
  const root = mkdtempSync(join(tmpdir(), "ensemble-holdout-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const project = join(root, "project");
  mkdirSync(project);
  const env = { ...process.env, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1",
    GIT_AUTHOR_NAME:"Fixture", GIT_AUTHOR_EMAIL:"a@example.invalid",
    GIT_COMMITTER_NAME:"Fixture", GIT_COMMITTER_EMAIL:"a@example.invalid" };
  const git = (...args) => execFileSync("git", args, { cwd:project, env, encoding:"utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-qm", "base", "--allow-empty");
  const base = git("rev-parse","HEAD");
  // A disposable CLI can only return the snapshot handed to it by the evaluator.
  const envId = "11111111-1111-4111-8111-111111111111";
  mkdirSync(join(env.T3CODE_HOME, "userdata"), {recursive:true});
  writeFileSync(join(env.T3CODE_HOME, "userdata", "environment-id"), envId);
  writeFileSync(join(root,"t3"), '#!/bin/sh\n[ "$1 $2 $4" = "workflow show --json" ] || exit 41\ncat snapshot\n', {mode:0o700});
  function watch(snapshot) {
    writeFileSync(join(root,"snapshot"), JSON.stringify(snapshot));
    const id = snapshot.run.runId;
    const value = JSON.parse(execFileSync(process.execPath, [helper,"watch",id],
      {cwd:root, env:{...env, PATH:root + ":" + env.PATH}, encoding:"utf8"}));
    assert.deepEqual(parseWorkflowRunHref(value.link), {environmentId:envId, runId:id});
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE|fixture-chat/);
    return value;
  }
  const risky = {difficulty:"complex",confidence:"low",risk:"contained",reason:"check two paths"};
  const easy = {difficulty:"routine",confidence:"high",risk:"contained",reason:"single file"};
  const jobs = Array.from({length:8}, (_,i) => ({
    role:"implementation", task:"produce output " + i, files:["item" + i], verify:"inspect",
    assessment:[0,1,6].includes(i) ? risky : easy, dependsOn:i === 2 ? ["job-2"] : i === 7 ? ["job-7"] : [],
  }));
  const widths = new Map([["worker-0-option-0",3367], ["worker-0-option-1",771], ["worker-1",2283], ["worker-6",2289]]);
  const findings = new Map([["worker-0-option-1",[2103,1544]], ["worker-6",[1721,1466]]]);
  const heads = new Map(), seen = new Map(), reviewers = new Set();
  const done = commit => ({output:{status:"ready",summary:"checked",commit,response:"boundary covered",
    checks:[{command:"read",evidence:"observed file",result:"passed",commit}]}});
  const selected = () => jobs.map((_,i) => heads.get(i ? "worker-" + i : "worker-0-option-0"));
  function agent(turn) {
    const name = turn.origin.step;
    assert.ok(!seen.has(name), "duplicate work " + name);
    seen.set(name, turn.thread ?? "thread-" + turn.key);
    if (name === "plan") return {output:{route:"team",jobs,assessment:easy,contract:"PRIVATE",acceptance:"all eight"}};
    const prior = name.replace(/-correct-1$/, "");
    const corrected = prior !== name;
    if (corrected) {
      assert.equal(turn.thread, seen.get(prior));
      assert.match(turn.prompt, /Do not redo work/);
    }
    if (prior.endsWith("-check-base")) {
      const [a,b] = findings.get(prior.replace(/-check-base$/, "")) ?? [10,20];
      return {output:{verdict:"concern",finding:"f".repeat(corrected ? 900 : a),evidence:"e".repeat(corrected ? 1200 : b)}};
    }
    if (widths.has(prior)) return {output:{status:"checkpoint",commit:"",checks:[],
      summary:"s".repeat(corrected ? 1600 : widths.get(prior))}};
    if (name.endsWith("-check-diff")) return {output:{verdict:"clear",finding:"",evidence:"read the diff"}};
    if (name === "worker-0-judge") return {output:{winner:heads.get("worker-0-option-0"),reason:"required data"}};
    if (name.startsWith("worker-")) {
      const owner = name.replace(/-continue-0$/, "");
      const i = Number(owner.split("-")[1]);
      const parent = i === 2 ? heads.get("worker-1") : i === 7 ? heads.get("worker-6") : base;
      if (turn.thread) assert.equal(turn.thread, seen.get(owner));
      else assert.equal(turn.launch.workspace.baseRef, parent);
      const path = jobs[i].files[0];
      git("read-tree",parent);
      writeFileSync(join(project,path),owner);
      git("add",path);
      const commit = git("commit-tree",git("write-tree"),"-p",parent,"-m",owner);
      git("read-tree",base);
      rmSync(join(project,path));
      heads.set(owner,commit);
      return done(commit);
    }
    if (name === "integrate") {
      const commits = selected();
      assert.equal(new Set(commits).size, 8);
      let target = commits[0];
      for (const next of commits.slice(1)) {
        const tree = git("merge-tree","--write-tree",target,next);
        target = git("commit-tree",tree,"-p",target,"-p",next,"-m","assemble");
      }
      git("branch","candidate",target);
      return done(target);
    }
    assert.match(name,/^verify-candidate-panel-[01]$/);
    reviewers.add(turn.model.instanceId);
    const commit = turn.launch.workspace.baseRef;
    for (const [i,job] of jobs.entries()) assert.equal(git("show",commit + ":" + job.files[0]),i ? "worker-" + i : "worker-0-option-0");
    return {output:{status:"passed",commit,summary:"contents validated",
      checks:[{command:"git show " + name,evidence:"8 expected files",files:[],result:"passed"}]}};
  }
  const check = Effect.fn(function* (world) {
    return yield* world.server(Effect.fn(function* (w) {
      const input = { project, goal:"PRIVATE fixture", originThread:"fixture-chat", confirmPlan:true, memory:false, competition:"always" };
      const {runId} = yield* w.start("agent-ensemble", input, {idempotencyKey:"holdout"});
      assert.equal(Option.getOrThrow(yield* world.asks(w,runId)),"approve-plan");
      assert.deepEqual([...seen.keys()],["plan"]);
      const card = watch(yield* w.get(runId));
      assert.equal(card.action,"approval");
      assert.equal(card.request,"approve-plan");
      // Only the evaluator's disposable run receives this synthetic decision.
      yield* w.signal({runId, wait:"approve-plan"}, {choice:"Proceed"}, {id:"fixture"});
      const end = yield* w.waitFor(runId, r => ["completed","stopped","paused"].includes(r.status))
        .pipe(Effect.timeoutOption("30 seconds"));
      const run = Option.getOrThrow(end);
      assert.equal(run.status,"completed",run.detail);
      const view = watch(yield* w.get(runId));
      assert.equal(view.verified,true);
      assert.equal(view.acceptedCheckpoints,4);
      assert.equal(view.acceptedCommits,8);
      assert.equal(view.correctedReports,5);
      assert.equal(view.recoveryRequests,5);
      assert.equal(reviewers.size,2);
      assert.equal(view.commit,git("rev-parse","candidate"));
      assert.equal(git("rev-parse","HEAD"),base);
      assert.equal(git("status","--porcelain"),"");
      for (const sha of selected()) git("merge-base","--is-ancestor",sha,view.commit);
      assert.equal(git("merge-base",heads.get("worker-0-option-1"),view.commit),base);
      return [];
    }));
  });
  assert.deepEqual(await grade(workflow,{id:"independent",source:"agent-ensemble",task:"test",
    scenarios:[{name:"approval and competition",agent,check}]}),[]);
});
