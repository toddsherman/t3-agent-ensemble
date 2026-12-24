import {createHash} from "node:crypto";
import "./profile.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activity, assignmentTree } from "../lib/activity.mjs";
import { fixture } from "./activity-fixture.mjs";

const runId = "2".repeat(32);
function mutate(path, update) {
  const db = new DatabaseSync(path);
  try { update(db); } finally { db.close(); }
}
test("v17 / two interrupted planning attempts spent their time awaiting permission", () => {
  const stage = "worker-2-fix-2-replan";
  const {threadId, path} = fixture({runId,stage,state:"cancelled"});
  const next = stage + "-recover";
  const {providerTurnId} = fixture({runId,stage:next,threadId,state:"pending"});
  const first = activity(runId,stage), second = activity(runId,next);
  assert.equal(first.state,"approval-expired");
  assert.ok(first.approvalWait && !first.denied && !first.pending && !first.progress && first.interrupted);
  assert.equal(second.state,"approval");
  assert.ok(second.pending && second.active && second.approvalWait && !second.progress);
  assert.equal(second.requestKind,"command");
  mutate(path,(db) => {
    db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET status='cancelled', resolved_at=? WHERE provider_turn_id=?")
      .run(new Date().toISOString(),providerTurnId);
    db.prepare("UPDATE orchestration_v2_projection_provider_turns SET status='interrupted' WHERE provider_turn_id=?")
      .run(providerTurnId);
  });
  assert.equal(activity(runId,next).state,"approval-expired");
  assert.equal(activity(runId,next).denied,false);
  assert.doesNotMatch(JSON.stringify([first, second]), /secret|thread|turnId|command_execution/);
});
test("v17 / decline and explicit cancel are denials, cancelled requests alone are not", () => {
  const stage = "denied";
  const live = fixture({runId,stage,state:"denied"});
  assert.equal(activity(runId,stage).state,"denied");
  mutate(live.path, (db) => db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET payload_json=? WHERE provider_turn_id=?")
    .run(JSON.stringify({decision:"cancel"}),live.providerTurnId));
  assert.equal(activity(runId,stage).denied,true);
  fixture({...live,runId,stage,state:"productive"});
  assert.equal(activity(runId,stage).denied,true,"provider retry retains explicit denial on the same request");
  fixture({runId,stage,threadId:live.threadId,state:"productive"});
  assert.equal(activity(runId,stage).denied,false,"new request never attaches unrelated prior decisions");
});
test("v17 / classifier distinguishes fresh artifacts, repeated failures, stalled and pending work", () => {
  for (const state of ["stalled", "productive", "tool-running", "submitted", "repeated", "quiet"]) {
    fixture({runId,stage:state,state});
    const got = activity(runId,state);
    assert.equal(got.state,state);
    assert.equal(got.progress,state === "productive");
    assert.equal(got.repeated,state === "repeated");
    assert.equal(got.submitted,state === "submitted");
    assert.doesNotMatch(JSON.stringify(got), /secret|payload|command_execution/);
  }
  fixture({runId,stage:"old",state:"productive",now:Date.now()-360000});
  assert.equal(activity(runId,"old").progress,false);
  fixture({runId,stage:"tool",state:"tool-wait"});
  assert.equal(activity(runId,"tool").pending,false);
});
test("v17 / only the latest exact provider turn counts as progress, unrelated events stay private", () => {
  const stage = "scope";
  const live = fixture({runId,stage,state:"pending"});
  const current = fixture({...live,runId,stage,state:"stalled"});
  mutate(live.path,(db) => {
    const add = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES(?,?,?,?,?,?,?,?)");
    const now = new Date().toISOString();
    for (const [threadId, turnId, providerTurnId, type] of [
      [live.threadId,live.turnId,live.providerTurnId,"file_change"],
      [live.threadId,live.turnId,current.providerTurnId,"reasoning"],
      [live.threadId,live.turnId,current.providerTurnId,"assistant_message"],
      [live.threadId,"other",current.providerTurnId,"file_change"],
      ["other",live.turnId,current.providerTurnId,"file_change"],
    ]) add.run(threadId,turnId,providerTurnId,9,type,"completed",now,"{}");
  });
  assert.equal(activity(runId,stage).state,"stalled");
  assert.equal(activity("other",stage).state,"unknown");
  assert.equal(activity(runId,"other").state,"unknown");
});
test("v17 / missing or incompatible runtime data cannot authorize a retry or manufacture activity", (t) => {
  const original = process.env.T3CODE_HOME;
  const home = mkdtempSync(join(tmpdir(),"ensemble-absent-"));
  t.after(() => { process.env.T3CODE_HOME = original; rmSync(home,{recursive:true,force:true}); });
  process.env.T3CODE_HOME = home;
  assert.equal(activity(runId,"gone").state,"unknown");
  assert.equal(existsSync(join(home,"userdata")),false);
  const {path} = fixture({runId,stage:"gone",state:"pending"});
  mutate(path,(db) => db.exec("DROP TABLE orchestration_v2_projection_runtime_requests"));
  assert.equal(activity(runId,"gone").state,"unknown");
  assert.equal(assignmentTree(runId,"gone"),null);
});
test("v17 / private tree lookup stays scoped to the current agent checkout", () => {
  const stage = "worktree";
  const {path,threadId} = fixture({runId,stage,state:"productive"});
  const tree = "/private/fixture";
  mutate(path,(db) => {
    db.exec("CREATE TABLE orchestration_v2_projection_threads(thread_id,payload_json,deleted_at)");
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,NULL)").run(threadId,JSON.stringify({worktreePath:tree}));
  });
  assert.deepEqual(assignmentTree(runId,stage),{path:tree,threadId});
  assert.equal(assignmentTree(runId,"other"),null);
  assert.doesNotMatch(JSON.stringify(activity(runId,stage)),/private|fixture/);
  mutate(path,(db) => db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'"));
  assert.equal(assignmentTree(runId,stage),null);
});

test("v17 / a native retry cannot erase an earlier explicit refusal on the same step",()=>{
  const stage="review-backup-1";
  const id="workflow:"+createHash("sha256").update(runId+"/"+stage+"/0").digest("hex");
  const prior=fixture({runId,stage,state:"denied",threadId:id});
  mutate(prior.path,db=>db.prepare("UPDATE orchestration_v2_projection_runs SET payload_json=? WHERE thread_id=?")
    .run(JSON.stringify({userMessageId:id}),id));
  fixture({runId,stage,state:"submitted"});
  assert.equal(activity(runId,stage).denied,true);
  fixture({runId,stage:stage+"-unrelated",state:"submitted"});
  assert.equal(activity(runId,stage+"-unrelated").denied,false);
});
