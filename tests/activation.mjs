import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync, symlinkSync } from "node:fs";

const helper = fileURLToPath(new URL("../pilot-activation.mjs", import.meta.url));
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pilot enrollment "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    T3CODE_THREAD_ID: "test-chat-id",
    T3CODE_HOME: join(cwd, ".git", "profile"),
    PATH: cwd + ":" + process.env.PATH,
  };
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  mkdirSync(join(env.T3CODE_HOME, "userdata"), { recursive: true });
  writeFileSync(join(env.T3CODE_HOME, "userdata", "environment-id"), "fixture-env\n");
  writeFileSync(join(cwd, "t3"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(".git/args", JSON.stringify(args));
if (args[1] === "list") console.log(fs.readFileSync(".git/list", "utf8"));
else if (args[1] === "show") console.log(fs.readFileSync(fs.existsSync(".git/"+args[2])?".git/"+args[2]:".git/view", "utf8"));
else console.log(JSON.stringify({run:{runId:require("node:crypto").createHash("sha256").update(args[4]).digest("hex").slice(0,32), workflow:"agent-ensemble", version:15, status:"running", detail:"private"},steps:[]}));
`, { mode: 0o755 });
  const path = join(cwd, "AGENTS.md");
  const original = "Existing instructions with no trailing newline.";
  writeFileSync(path, original);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
  };
  commit();
  function call(command, key, input = "", directory = cwd, cursor) {
    const r = spawnSync(process.execPath, [helper, command, ...(key ? [key] : []), ...(cursor ? [cursor] : [])], {
      cwd: directory,
      env,
      input,
      encoding: "utf8",
    });
    const captured = join(cwd, ".git", "args");
    return { status: r.status, out: r.stdout.trim(), error: r.stderr,
      args: existsSync(captured) ? JSON.parse(readFileSync(captured, "utf8")) : null };
  }
  return { path, call, original, commit, cwd, git };
}
test("ensemble / a one-off request works without enrollment and retries use the same key", (t) => {
  const { call, git, cwd, path, original, commit } = setup(t);
  const goal = "Add an export with $(touch unexpected), `echo nope` and 'quotes'.\nTest it. 📚";
  const key = "ABE3EDC3-19C9-4552-A5CE-35FFFD5EC69A";
  const config = git("config", "--local", "--list");
  const submitted = call("once", key, goal);
  assert.equal(submitted.status, 0, submitted.error);
  const args = submitted.args;
  assert.doesNotMatch(submitted.out, /private|quotes|test-chat-id/);
  assert.deepEqual(args.slice(0, 4), ["workflow", "start", "agent-ensemble", "--key"]);
  assert.ok(args[4].endsWith("-" + key));
  assert.deepEqual(args.slice(5), ["--input", JSON.stringify({
    project: realpathSync(cwd), goal, strategy: "auto", confirmPlan: true, originThread: "test-chat-id",
  }), "--json"]);
  assert.equal(call("once", key, goal).out, submitted.out);
  assert.notEqual(call("once", "another", goal).out, submitted.out);
  assert.equal(git("config", "--local", "--list"), config);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(call("status").out, "disabled");
  assert.equal(call("start", key, goal).status, 1);
  assert.equal(call("enable").status, 0);
  commit();
  assert.equal(call("once", key, goal).out, call("start", key, goal).out);
  assert.equal(call("status").out, "ready");
});

test("ensemble / invalid requests and unsafe checkouts stop before any dispatch", (t) => {
  const { call, git, cwd, path, original, commit } = setup(t);
  const marker = join(cwd, "dispatched");
  writeFileSync(join(cwd, "t3"), "#!/bin/sh\ntouch dispatched\n");
  commit();
  for (const [key, goal] of [["bad/key", "task"], ["", "task"], ["ok", " \n"], ["ok", "a\0b"], ["ok", "a".repeat(24001)]]) {
    assert.equal(call("once", key, goal).status, 1);
  }
  const linked = cwd + "-linked";
  git("worktree", "add", "--quiet", "--detach", linked, "HEAD");
  t.after(() => rmSync(linked, { recursive: true, force: true }));
  assert.equal(call("once", "linked", "task", linked).status, 1);
  assert.equal(existsSync(join(linked, "dispatched")), false);
  writeFileSync(path, original + " edits");
  assert.equal(call("once", "dirty", "task").status, 1);
  assert.equal(readFileSync(path, "utf8"), original + " edits");
  assert.equal(existsSync(marker), false);
});

test("ensemble / a failed submission keeps the goal out of error output", (t) => {
  const { call, cwd, commit } = setup(t);
  writeFileSync(join(cwd, "t3"), '#!/bin/sh\necho "$@" >&2\nexit 1\n');
  commit();
  const result = call("once", "test-key", "private-goal");
  assert.equal(result.status, 1);
  assert.equal(result.out, "");
  assert.doesNotMatch(result.error, /private-goal/);
  assert.match(result.error, /same key/);
});
test("v13 / activation requires explicit enrollment, pins the root and supports reversal", (t) => {
  const { path, call, original, commit, git } = setup(t);
  assert.equal(call("status").out, "disabled");
  assert.equal(call("start", "one", "test").status, 1);
  assert.equal(call("enable").status, 0);
  assert.match(call("status").out, /blocked/);
  assert.equal(call("start", "one", "test").status, 1);
  assert.equal(call("enable").status, 0);
  assert.equal(readFileSync(path, "utf8").split("<!-- agent-ensemble:begin -->").length, 2);
  commit();
  assert.equal(call("status").out, "ready");
  const text = "Add export with $(echo text) & quotes ' and newlines.\nInclude tests.";
  const invocation = call("start", "one", text);
  assert.equal(invocation.status, 0, invocation.error);
  const args = invocation.args;
  assert.deepEqual(args.slice(0, 4), ["workflow", "start", "agent-ensemble", "--key"]);
  assert.equal(JSON.parse(args[6]).goal, text);
  assert.equal(JSON.parse(args[6]).confirmPlan, true);
  assert.equal(call("start", "one", text).out, invocation.out);
  assert.notEqual(call("start", "two", text).out, invocation.out);
  assert.equal(call("start", "../bad", text).status, 1);
  assert.equal(call("start", "one", "").status, 1);
  git("config", "--local", "--unset", "teamPilot.activation");
  assert.equal(call("status").out, "disabled");
  assert.equal(call("enable").status, 0);
  assert.equal(call("disable").status, 0);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(call("status").out, "disabled");
});
test("v13 / activation protects changed instructions and rejects symlinks", (t) => {
  const { path, call, original, cwd } = setup(t);
  writeFileSync(path, original + " edits");
  assert.equal(call("enable").status, 1);
  assert.equal(readFileSync(path, "utf8"), original + " edits");
  writeFileSync(path, original);
  assert.equal(call("enable").status, 0);
  const modified = readFileSync(path, "utf8").replace("## Agent Ensemble", "## Custom");
  writeFileSync(path, modified);
  assert.equal(call("disable").status, 1);
  assert.equal(readFileSync(path, "utf8"), modified);
  assert.equal(call("status").out, "disabled");
  rmSync(path);
  symlinkSync(join(cwd, "t3"), path);
  assert.equal(call("enable").status, 1);
});

test("Agent Ensemble recognizes a prior enrollment and removes only its instruction block", (t) => {
  const { call, path, original, commit } = setup(t);
  assert.equal(call("enable").status, 0);
  const earlier = readFileSync(path, "utf8").replaceAll("Agent Ensemble", "Team Pilot").replaceAll("agent-ensemble", "team-pilot");
  writeFileSync(path, earlier);
  commit();
  assert.equal(call("status").out, "ready");
  assert.equal(call("start", "legacy", "test").args[2], "agent-ensemble");
  assert.equal(call("disable").status, 0);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("v15 / chat follows only the original workflow and exposes approvals, safe progress and exact verification", (t) => {
  const { call, cwd } = setup(t);
  const first = JSON.parse(call("once", "chat", "private request").out);
  const { runId } = first;
  assert.equal(first.link, "/workflows?env=fixture-env&run=" + runId);
  const run = { workflow: "agent-ensemble", version: 15, runId, title: "private", detail: "private" };
  const steps = [{kind:"ask", name:"approve-plan", detail:"private", status:"running"}];
  const get = (status) => {
    writeFileSync(join(cwd, ".git", "view"), JSON.stringify({ run: { ...run, status }, steps }));
    const r = call("watch", runId, "", cwd, first.cursor);
    assert.equal(r.status, 0, r.error);
    assert.deepEqual(r.args, ["workflow","show",runId,"--json"]);
    assert.doesNotMatch(r.out, /private|test-chat-id/);
    return JSON.parse(r.out);
  };
  assert.equal(get("waiting").request, "approve-plan");
  steps[0].name = "approve-revised-plan";
  assert.equal(get("waiting").action, "approval");
  steps[0].status = "completed";
  for (const [name, kind] of [["accepted.0","commit"],["accepted.1","checkpoint"],["recovery.1","format"],["corrected.1","format"]])
    steps.push({name:"audit." + name, status:"completed", result:{kind, note:"private"}});
  const progress = get("running");
  assert.equal(progress.acceptedCommits, 1);
  assert.equal(progress.acceptedCheckpoints, 1);
  assert.equal(progress.recoveryRequests, 1);
  assert.equal(progress.correctedReports, 1);
  assert.equal(progress.action, "follow");
  assert.equal(get("paused").action, "attention");
  run.resumesAt = "2030-01-01T00:00:00.000Z";
  assert.equal(get("paused").action, "follow");
  run.detail = "Correction attempts exhausted. private";
  assert.equal(get("stopped").reason, "correction limit");
  assert.equal(get("cancelled").action, "ended");
  const commit = "f".repeat(40);
  run.result = { candidate: { commit }, verification:{reports:[{status:"passed", commit:"e".repeat(40)}]} };
  assert.equal(get("completed").verified, false);
  run.result.verification.reports.push({status:"passed", commit});
  assert.equal(get("completed").commit, commit);
  assert.equal(call("watch", "a".repeat(32)).status, 1);
  assert.equal(call("watch", "--unexpected").status, 1);
});
test("v16 / chat follows an authenticated successor and requires acceptance coverage",t=>{
  const {call,cwd}=setup(t);
  const root="a".repeat(32), child="b".repeat(32), commit="c".repeat(40);
  const receipt=(id,data)=>writeFileSync(join(cwd,".git",id),JSON.stringify(data));
  const run={workflow:"agent-ensemble",version:16,runId:root,status:"stopped",
    detail:"Ensemble recovery pending: provider outage",endedAt:new Date().toISOString()};
  const event=(name,result)=>({name:"audit."+name,status:"completed",result});
  receipt(root,{run,steps:[event("pending.outage",{})]});
  const next={...run,runId:child,status:"completed",detail:"private",result:{
    candidate:{commit},verification:{reports:[{commit,status:"passed",checks:[{result:"passed"}]}],covered:[]}}};
  receipt("list",[next]);
  const steps=[event("linked.parent",{parent:root}),event("delivery.final",{verified:true,commit,criteria:1,checks:1})];
  receipt(child,{run:next,steps});
  const watch=()=>JSON.parse(call("watch",root).out);
  assert.equal(watch().verified,false);
  next.result.verification.covered=[{commands:["private"]}];
  receipt(child,{run:next,steps});
  const result=watch();
  assert.equal(result.runId,child);
  assert.equal(result.predecessor,root);
  assert.equal(result.verified,true);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  receipt(child,{run:next,steps:steps.slice(1)});
  assert.equal(watch().runId,root);
});

test("v17 / active chat surfaces a nested permission request before either timeout", async (t) => {
  const {fixture} = await import("./activity-fixture.mjs");
  const {call,cwd} = setup(t);
  const root = join(cwd,".git");
  const runId = "7".repeat(32), stage = "worker-2-fix-2-replan";
  const run = {runId,workflow:"agent-ensemble",version:17,status:"waiting"};
  const steps = [{kind:"agent",name:stage,status:"running"}];
  const home = join(root,"profile");
  const watch = () => {
    writeFileSync(join(root,"view"), JSON.stringify({run,steps}));
    const r = call("watch",runId);
    assert.equal(r.status,0,r.error);
    assert.deepEqual(r.args,["workflow","show",runId,"--json"]);
    assert.doesNotMatch(r.out,/private|secret|input|threadId|turnId/);
    return JSON.parse(r.out);
  };
  const before = watch();
  assert.equal(before.action,"follow");
  fixture({runId,stage,state:"pending",home});
  const request = watch();
  assert.equal(request.action,"approval");
  assert.equal(request.request,"agent-permission");
  assert.deepEqual(request.requestKinds,["command"]);
  assert.equal(request.pendingRequests,1);
  assert.deepEqual(request.requestSteps,[stage]);
  assert.equal(request.link,"/workflows?env=fixture-env&run="+runId);
  assert.notEqual(before.cursor,request.cursor);
  assert.equal(watch().cursor,request.cursor);
  fixture({runId,stage,state:"cancelled",home});
  assert.equal(watch().action,"follow");
  fixture({runId,stage,state:"pending",home});
  run.status = "cancelled";
  assert.equal(watch().action,"ended");
});

test("v17 / receipt redacts diagnoses and follows successive linked recoveries without persisting stale alerts", (t) => {
  const {call,cwd} = setup(t);
  const root = "1".repeat(32), child = "2".repeat(32), grandchild = "3".repeat(32);
  const save = (id,view) => writeFileSync(join(cwd,".git",id),JSON.stringify(view));
  const audit = (name,result={}) => ({status:"completed",name:"audit."+name,result});
  const parent = {runId:root,workflow:"agent-ensemble",version:17,status:"stopped",
    detail:"Ensemble recovery pending: actionable interruption",endedAt:new Date(Date.now()-600000).toISOString()};
  const middle = {...parent,runId:child,endedAt:new Date().toISOString()};
  save(root,{run:parent,steps:[audit("pending.timeout")]});
  save("list",[middle]);
  save(child,{run:middle,steps:[audit("linked.parent",{parent:root}),audit("pending.capability")]});
  const get = (id) => {
    const r = call("watch",id);
    assert.equal(r.status,0,r.error);
    assert.doesNotMatch(r.out,/private|secret|worker-1/);
    return JSON.parse(r.out);
  };
  const receipt = get(root);
  assert.equal(receipt.runId,child);
  assert.equal(receipt.action,"follow");
  assert.equal(receipt.predecessorLink,"/workflows?env=fixture-env&run="+root);
  assert.equal(receipt.awaitingSuccessor,true);
  const latest = {...middle,runId:grandchild,status:"running",detail:"private"};
  save("list",[latest]);
  const steps = [audit("linked.parent",{parent:child}),audit("plan",{assignments:[{stage:"worker-1"},{stage:"worker-2"}]}),
    audit("inherited.worker-1",{kind:"commit"}),audit("diagnosis.a",{cause:"timeout",strategy:"fresh",detail:"secret"}),
    audit("diagnosis.b",{cause:"private",strategy:"secret"}),audit("advisory.b",{status:"fallback"}),
    audit("rerouted.x"),audit("preflight.run",{missing:1})];
  save(grandchild,{run:latest,steps});
  const current = get(child);
  assert.equal(current.predecessor,child);
  assert.equal(current.runId,grandchild);
  assert.equal(current.remainingWorkers,1);
  assert.deepEqual(current.causes,["timeout"]);
  assert.deepEqual(current.strategies,["fresh"]);
  assert.equal(current.reroutedAssignments,1);
  assert.equal(current.advisoryFallbacks,1);
  assert.equal(current.capabilityGaps,1);
  save("list",[latest,{...latest,runId:"4".repeat(32)}]);
  assert.equal(get(child).action,"attention");
  const commit = "c".repeat(40);
  const check = {command:"secret",criteria:[1],result:"passed"};
  const verification = {reports:[{status:"passed",commit,checks:[check]}],criteria:["private"],
    covered:[{criterion:"private",commands:["wrong"]}]};
  const finished = {...latest,status:"completed",result:{candidate:{commit},verification}};
  steps.push(audit("delivery.final",{verified:true,commit,criteria:1,checks:1}));
  save(grandchild,{run:finished,steps});
  assert.equal(get(grandchild).verified,false);
  verification.covered[0].commands = ["secret"];
  save(grandchild,{run:finished,steps});
  assert.equal(get(grandchild).verified,true);
  verification.reports[0].checks[0].criteria = [2];
  save(grandchild,{run:finished,steps});
  assert.equal(get(grandchild).verified,false);
});

test("v18 / mixed assessment is redacted, and a confirmed successor remains active",t=>{
  const {call,cwd}=setup(t);
  const parent="a".repeat(32),child="b".repeat(32);
  const save=(id,body)=>writeFileSync(join(cwd,".git",id),JSON.stringify(body));
  const row=(name,result)=>({status:"completed",name:"audit."+name,result});
  const root={runId:parent,workflow:"agent-ensemble",version:18,status:"stopped",
    endedAt:new Date().toISOString(),detail:"Ensemble recovery pending: actionable interruption"};
  save(parent,{run:root,steps:[row("pending.resource",{}),row("unfinished",{states:[{state:"protected",reason:"secret"},{state:"queued"},{state:"dependent"}]})]});
  save("list",[]);
  const waiting=JSON.parse(call("watch",parent).out);
  assert.equal(waiting.assessment.protected,1);assert.equal(waiting.assessment.queued,1);
  assert.equal(waiting.action,"follow");assert.doesNotMatch(JSON.stringify(waiting),/secret/);
  const current={...root,runId:child,status:"running",detail:null};
  save("list",[current]);save(child,{run:current,steps:[row("linked.parent",{parent}),row("resolved.a",{isolated:true}),
    row("items.a",{stage:"worker-1",count:250}),row("items.b",{stage:"worker-1",count:300})]});
  const data=JSON.parse(call("watch",parent).out);
  assert.equal(data.reviewedItems,300);assert.equal(data.isolatedRepairs,1);assert.equal(data.predecessor,parent);assert.equal(data.predecessorAssessment.protected,1);
});
test("v18 / a verified label cannot substitute for nonblank independent evidence",t=>{
  const {call,cwd}=setup(t),runId="e".repeat(32),commit="a".repeat(40);
  const check={command:"exercise",result:"passed",criteria:[1],evidence:""};
  const view={run:{runId,version:18,workflow:"agent-ensemble",status:"completed",result:{candidate:{commit},
    verification:{reports:[{status:"passed",commit,checks:[check]}],criteria:["Boundary holds"],covered:[{criterion:"Boundary holds",commands:["exercise"]}]}}},
    steps:[{status:"completed",name:"audit.delivery.final",result:{commit,verified:true,checks:1,criteria:1}}]};
  for(const evidence of ["","   ","1 passed"]){
    check.evidence=evidence;writeFileSync(join(cwd,".git",runId),JSON.stringify(view));
    assert.equal(JSON.parse(call("watch",runId).out).verified,!!evidence.trim());
  }
});

test("v19 / concurrent permission cards include impact, count, a stable link and a fresh revision on replacement",async t=>{
  const {fixture}=await import("./activity-fixture.mjs");
  const {call,cwd}=setup(t),root=join(cwd,".git"),home=join(root,"profile"),runId="b".repeat(32);
  const steps=["worker-0-check-base","worker-1-check-base-permission-1","worker-2"].map(name=>({name,kind:"agent",status:"running"}));
  writeFileSync(join(root,"view"),JSON.stringify({run:{runId,workflow:"agent-ensemble",version:19,status:"running"},steps}));
  const get=()=>JSON.parse(call("watch",runId).out);
  for(const {name:stage} of steps.slice(0,2))fixture({runId,stage,home,state:"pending"});
  const both=get();
  assert.equal(both.pendingRequests,2);assert.equal(both.otherActiveSteps,1);
  assert.equal(both.link,"/workflows?env=fixture-env&run="+runId);
  assert.deepEqual(both.requestSteps,steps.slice(0,2).map(s=>s.name));
  assert.match(both.waitingImpact,/timeout/);assert.match(both.decision,/decline/);
  assert.equal(get().cursor,both.cursor);
  fixture({runId,stage:steps[0].name,home,state:"pending"});
  assert.notEqual(get().cursor,both.cursor);
  assert.doesNotMatch(JSON.stringify(both),/secret|private|turnId|threadId/);
});

test("v19 / approval links retain generated batch, challenge, integration and repair stage names",async t=>{
  const {fixture}=await import("./activity-fixture.mjs");
  const {call,cwd}=setup(t),root=join(cwd,".git"),home=join(root,"profile"),runId="d".repeat(32);
  const names=["worker-0-items-resume","worker-0-items-repaired-check-diff","challenge-1","recheck-integration",
    "verify-repair","verify-repair-2","repair-job-3-2","repair-integration","repair-component-1"];
  const steps=[...names,"worker-1-private-secret"].map(name=>({name,kind:"agent",status:"running"}));
  writeFileSync(join(root,"view"),JSON.stringify({run:{runId,workflow:"agent-ensemble",version:19,status:"running"},steps}));
  for(const {name:stage} of steps)fixture({runId,stage,home,state:"pending"});
  const view=JSON.parse(call("watch",runId).out);
  assert.deepEqual(view.requestSteps,names);assert.equal(view.pendingRequests,steps.length);
  assert.doesNotMatch(JSON.stringify(view),/secret/);
});

test("v19 / a stopped request cannot present stale permission as a live approval",t=>{
  const {call,cwd}=setup(t),root=join(cwd,".git"),runId="c".repeat(32);
  for(const [detail,reason] of [
    ["The command permission expired in worker-0-check-base","expired permission, no active decision"],
    ["Permission recovery allowance exhausted for worker-1","permission recovery limit"],
    ["T3 permission denied for worker-2","operation declined or cancelled"],
    ["No confirmed termination or settled permission for worker-3","permission delivery unresolved"]]){
    writeFileSync(join(root,"view"),JSON.stringify({run:{runId,workflow:"agent-ensemble",version:19,status:"stopped",detail},steps:[]}));
    const view=JSON.parse(call("watch",runId).out);
    assert.equal(view.action,"ended");assert.equal(view.reason,reason);assert.equal(view.request,undefined);
  }
});

test("v20 / repeated Git requests have exact agent links, stable revision, limited wording and delivered receipt",async t=>{
  const {fixture,decide}=await import("./activity-fixture.mjs");
  const {DatabaseSync}=await import("node:sqlite");
  const {call,cwd}=setup(t),root=join(cwd,".git"),home=join(root,"profile"),runId="f".repeat(32);
  const steps=["worker-0-check-base","worker-1-refer-0-source-check-diff"].map((name,i)=>({name,kind:"agent",status:"running",threadId:"workflow:"+(i?"a":"b").repeat(64)}));
  writeFileSync(join(root,"view"),JSON.stringify({run:{runId,workflow:"agent-ensemble",version:20,status:"running"},steps}));
  const get=()=>JSON.parse(call("watch",runId).out);
  const reqs=steps.map(({name:stage,threadId},i)=>{
    const r=fixture({runId,stage,threadId,home,state:"pending"});
    const db=new DatabaseSync(r.path);
    db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET payload_json=? WHERE thread_id=?").run(JSON.stringify({id:r.providerTurnId,responseCapability:{type:"live"}}),r.threadId);
    const prompt=i?"git ls-tree HEAD && other":"git ls-tree HEAD";
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,2,'approval_request','pending',?,?)").run(r.threadId,r.turnId,r.providerTurnId,new Date().toISOString(),JSON.stringify({requestId:r.providerTurnId,prompt,options:[{decision:"accept",label:"Allow once"},{decision:"decline",label:"Deny"}]}));
    db.close();return r;
  });
  const a=get();assert.equal(a.permissionEvents.length,2);assert.equal(a.cursor,get().cursor);
  for(const [i,r] of reqs.entries()){
    const row=a.permissionEvents.find(x=>x.stage===steps[i].name);
    assert.equal(row.threadLink,"t3-thread://v2/fixture-env/"+r.threadId);assert.equal(row.allow,"Allow once");
    assert.equal(row.description,i?"review the requested command operation":"list Git files");
  }
  decide(reqs[0]);const b=get();
  assert.equal(b.permissionEvents.filter(x=>x.delivered===true).length,1);
  assert.equal(b.permissionEvents.find(x=>x.state==="pending").revision,a.permissionEvents.find(x=>x.stage===steps[1].name).revision);
  assert.doesNotMatch(JSON.stringify(b),/ls-tree|&&|secret/);
});

test("v21 / follow a newer compatible release only with an authenticated link audit",t=>{
  const {call,cwd}=setup(t);
  const root="a".repeat(32), child="b".repeat(32);
  const save=(name,data)=>writeFileSync(join(cwd,".git",name),JSON.stringify(data));
  const run={workflow:"agent-ensemble",version:20,runId:root,status:"stopped",
    detail:"Ensemble recovery pending: actionable interruption",endedAt:new Date().toISOString()};
  const next={...run,runId:child,version:21,status:"running"};
  save(root,{run,steps:[{name:"audit.pending.timeout",status:"completed"}]});
  save("list",[next]);
  const follow=(values)=>{
    save(child,{run:next,steps:[{name:"audit.linked.parent",status:"completed",
      result:{parent:root,format:1,writer:20,target:21,...values}}]});
    const result=call("watch",root);
    assert.equal(result.status,0,result.error);
    return JSON.parse(result.out);
  };
  for(const bad of [{format:2},{parent:child},{writer:19},{target:22}])
    assert.equal(follow(bad).runId,root);
  const linked=follow({});
  assert.equal(linked.runId,child);
  assert.equal(linked.predecessor,root);
  assert.deepEqual(linked.handoff,{from:20,to:21});
  save("list",[next,next]);
  assert.equal(follow({}).action,"attention");
});
