// Shared, deliberately incomplete projection for disposable T3 tests only.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, realpathSync, existsSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

export function fixture({
  runId, stage, threadId = randomUUID(), turnId = randomUUID(), state, home = process.env.T3CODE_HOME,
  now = Date.now(),
}) {
  const folder = join(home, "userdata");
  if (!realpathSync(home).startsWith(realpathSync(tmpdir()) + sep))
    throw new Error("Use a disposable runtime profile in the test directory");
  mkdirSync(folder, {recursive:true});
  if (!realpathSync(folder).startsWith(realpathSync(home) + sep)) throw new Error("Unexpected test profile");
  const path = join(folder, "statev2.sqlite");
  const fresh = !existsSync(path);
  const db = new DatabaseSync(path);
  try {
    if (fresh) db.exec(`
      CREATE TABLE synthetic_activity_fixture(id);
      CREATE TABLE orchestration_v2_effect_outbox(thread_id,effect_type,status,payload_json,command_id);
      CREATE TABLE workflow_steps(run_id, name, kind, thread_id, turn_id, PRIMARY KEY(run_id, name));
      CREATE TABLE orchestration_v2_projection_run_attempts(thread_id, run_id, attempt_id, attempt_ordinal);
      CREATE TABLE orchestration_v2_projection_provider_turns(thread_id, run_attempt_id, provider_turn_id,
        status, ordinal, started_at, completed_at);
      CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, provider_turn_id, kind, status,
        created_at, resolved_at, payload_json);
      CREATE TABLE orchestration_v2_projection_turn_items(thread_id, run_id, provider_turn_id,
        ordinal, type, status, updated_at, payload_json);
      CREATE TABLE orchestration_v2_projection_runs(thread_id,run_id,payload_json);`);
    db.prepare("SELECT id FROM synthetic_activity_fixture").all();
    const insert = (table, ...values) => db.prepare(
      `INSERT INTO orchestration_v2_projection_${table} VALUES(${values.map(() => "?").join(",")})`).run(...values);
    const ago = (seconds) => new Date(now - seconds * 1000).toISOString();
    const attemptId = randomUUID(), providerTurnId = randomUUID();
    const active = ["pending", "stalled", "tool-running", "quiet", "tool-wait"].includes(state);
    db.exec("BEGIN");
    db.prepare("INSERT OR REPLACE INTO workflow_steps VALUES(?,?,?,?,?)").run(runId,stage,"agent",threadId,turnId);
    const ordinal = db.prepare("SELECT count(*) AS n FROM orchestration_v2_projection_run_attempts WHERE thread_id=? AND run_id=?").get(threadId, turnId).n + 1;
    insert("run_attempts",threadId,turnId,attemptId,ordinal);
    insert("provider_turns",threadId,attemptId,providerTurnId, active ? "running" : "interrupted",
      1, ago(state === "quiet" ? 5 : 600), active ? null : ago(0));
    insert("runs",threadId,turnId,JSON.stringify(state === "submitted" ? {output:{private:"secret"}} : {}));
    const item = (i,type,status,seconds,fields) => insert("turn_items",threadId,turnId,providerTurnId,i,type,status,
      ago(seconds),JSON.stringify({...fields,output:"secret"}));
    if (["pending", "denied", "cancelled", "tool-wait"].includes(state)) {
      const live = state === "pending" || state === "tool-wait";
      insert("runtime_requests",threadId,providerTurnId,state === "tool-wait" ? "dynamic_tool_call" : "command",
        live ? "pending" : state === "cancelled" ? "cancelled" : "resolved", ago(592), live ? null : ago(0),
        JSON.stringify({feedback:"secret", ...(state === "denied" ? {decision:"decline"} : {})}));
      db.prepare("INSERT INTO orchestration_v2_effect_outbox VALUES (?,?,?,?,?)").run(threadId,"provider-turn.interrupt","succeeded",JSON.stringify({providerTurnId}),"workflow:interrupt:"+threadId+":"+turnId+":123");
      item(1,"command_execution",live ? "running" : "interrupted",live ? 592 : 0,{input:"secret"});
    }
    if (state === "productive") item(1,"file_change","completed",3,{fileName:"secret"});
    if (state === "repeated") for (const i of [1,2]) item(i,"command_execution","failed",12-i,{input:"secret",exitCode:1});
    if (state === "tool-running") item(1,"command_execution","running",15,{input:"secret"});
    db.exec("COMMIT");
    return {path, threadId, turnId, attemptId, providerTurnId, now};
  } finally {
    db.close();
  }
}

// Write the projection and provider response effect independently. The
// production adapter never has a writer and only reads its scoped snapshot.
export function decide({path,threadId,providerTurnId},decision="accept",status="succeeded",requestId=providerTurnId){
  if(!realpathSync(path).startsWith(realpathSync(tmpdir())+sep))throw Error("Disposable profiles only");
  const db=new DatabaseSync(path);
  try {
    db.prepare("SELECT id FROM synthetic_activity_fixture").all();

    db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET status='resolved',payload_json=? WHERE thread_id=? AND provider_turn_id=?")
      .run(JSON.stringify({decision,id:providerTurnId}),threadId,providerTurnId);
    if(status)db.prepare("INSERT INTO orchestration_v2_effect_outbox VALUES(?,?,?,?,'response')")
      .run(threadId,"runtime-request.respond",status,JSON.stringify({decision,requestId}));
  } finally {db.close();}
}
