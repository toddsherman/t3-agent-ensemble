// Optional T3 Code v0.1.17 local projection adapter. This is observation only.
// No signal, permission, user decision or retry is ever issued from this module.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const minute = 60_000;
const permissionKinds = new Set(["command", "file-read", "file-change", "permission", "mcp-elicitation", "user_input"]);
const unavailable = () => ({
  state: "unknown", progress: false, updatedAt: 0, pending: false, denied: false,
  repeated: false, approvalWait: false, interrupted: false, active: false,
  requestKind: null, completedTools: 0, artifacts: 0, submitted: false,
});

function snapshot(runId, stage, read, fallback) {
  if (typeof runId !== "string" || !runId || typeof stage !== "string" || !stage) return fallback;
  let db;
  try {
    // Older runtimes without node:sqlite must still load the workflow.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
    db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true, timeout: 150 });
    db.exec("PRAGMA query_only=ON; BEGIN");
    const step = db.prepare(`SELECT thread_id, turn_id FROM workflow_steps
      WHERE run_id=? AND name=? AND kind='agent'`).get(runId, stage);
    if (!step?.thread_id || !step.turn_id) return fallback;
    return read(db, step.thread_id, step.turn_id);
  } catch {
    // Missing or incompatible projections do not constitute evidence of a stall.
    return fallback;
  } finally {
    db?.close();
  }
}

// Recovery-only private lookup. Check Git ownership and ancestry before reuse.
// Never include these identifiers or paths in the activity receipt.
export function assignmentTree(runId, stage) {
  return snapshot(runId, stage, (db, threadId) => {
    const row = db.prepare(`SELECT json_extract(payload_json, '$.worktreePath') AS path, deleted_at
      FROM orchestration_v2_projection_threads WHERE thread_id=?`).get(threadId);
    if (row?.deleted_at) return null;
    const path = row ? row.path : db.prepare(`SELECT worktree_path AS path
      FROM orchestration_v2_thread_launch_workflows WHERE thread_id=? AND status='completed'
      ORDER BY updated_at DESC LIMIT 1`).get(threadId)?.path;
    return typeof path === "string" && isAbsolute(path) && !path.includes("\0") ? { path, threadId } : null;
  }, null);
}

// T3 marks a response resolved before its outbox delivers it. Match both
// identities in the same SQLite snapshot. No result of this read grants access.
function requestState(row, effects, timedOut) {
  if (row.decision==="decline") return "denied";
  if (row.decision==="cancel") return "cancelled";
  if (effects.some(e=>e.decision==="decline")) return "denied";
  if (effects.some(e=>e.decision==="cancel")) return "cancelled";
  if (row.status==="pending") return "pending";
  if (row.status==="resolved" && ["accept","acceptForSession","acceptAlways"].includes(row.decision)) {
    const matching=effects.filter(e=>e.decision===row.decision);
    if (effects.length!==matching.length) return "unresolved";
    if (matching.some(e=>e.status==="succeeded")) return "approved";
    if (matching.some(e=>["failed","cancelled"].includes(e.status))) return "delivery-failed";
    return matching.length ? "delivering" : "unconfirmed";
  }
  if (row.decision || effects.length) return "unresolved";
  if (row.status==="expired" || (row.status==="cancelled" && timedOut)) return "expired";
  return row.status==="cancelled" ? "cancelled" : "unresolved";
}

const timestamp = (value) => Date.parse(value) || 0;

// Bind the latest provider turn to this exact workflow step, never to the
// thread's latest activity (the same thread can carry unrelated continuations).
export function activity(runId, stage, {timedOut=false}={}) {
  return snapshot(runId, stage, (db, threadId, turnId) => {
    const turn = db.prepare(`SELECT t.provider_turn_id AS id, t.started_at, t.status,
      json_type(r.payload_json,'$.output') = 'object' AS submitted
      FROM orchestration_v2_projection_run_attempts a
      JOIN orchestration_v2_projection_provider_turns t
        ON t.thread_id=a.thread_id AND t.run_attempt_id=a.attempt_id
      JOIN orchestration_v2_projection_runs r
        ON r.thread_id=a.thread_id AND r.run_id=a.run_id
      WHERE a.thread_id=? AND a.run_id=?
      ORDER BY a.attempt_ordinal DESC, t.ordinal DESC LIMIT 1`).get(threadId, turnId);
    if (!turn?.id) return unavailable();
    const active = ["pending", "running"].includes(turn.status);
    const interrupted = ["interrupted", "cancelled"].includes(turn.status);
    // T3 may overwrite the pointer during an internal retry. Bind prior
    // permission refusals to the exact engine-generated message identifiers.
    const ids = [0,1].flatMap(i=>["","/correct/0","/correct/1"].map(suffix=>
      "workflow:"+createHash("sha256").update([runId,stage,i].join("/")+suffix).digest("hex")));
    const requests = db.prepare(`SELECT q.kind, q.status, q.created_at, q.resolved_at,
        json_extract(q.payload_json,'$.decision') AS decision,
        json_extract(q.payload_json,'$.id') AS request_id, q.thread_id AS owner,
        q.provider_turn_id=? AS current_turn
      FROM orchestration_v2_projection_runtime_requests q
      JOIN orchestration_v2_projection_provider_turns t
        ON t.thread_id=q.thread_id AND t.provider_turn_id=q.provider_turn_id
      JOIN orchestration_v2_projection_run_attempts a
        ON a.thread_id=t.thread_id AND a.attempt_id=t.run_attempt_id
      JOIN orchestration_v2_projection_runs r ON r.thread_id=a.thread_id AND r.run_id=a.run_id
      WHERE (a.thread_id=? AND a.run_id=?) OR
        (a.thread_id IN (?,?,?) AND json_extract(r.payload_json,'$.userMessageId') IN (?,?,?,?,?,?))
      ORDER BY q.created_at DESC`).all(turn.id, threadId, turnId,threadId,ids[0],ids[3],...ids)
      .filter((r) => permissionKinds.has(r.kind));
    const outbox=requests.length && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_effect_outbox'").get()
      ? db.prepare(`SELECT status,json_extract(payload_json,'$.decision') AS decision
          FROM orchestration_v2_effect_outbox WHERE thread_id=? AND effect_type='runtime-request.respond'
          AND json_extract(payload_json,'$.requestId')=?`) : null;
    // Explicit user interruption can race the workflow deadline. The native
    // interrupt command contains the *workflow turn*, not just the thread ID.
    let interruptOrigin="unknown";
    if (requests.length && timedOut && interrupted && outbox) {
      const interrupts=db.prepare(`SELECT command_id,status FROM orchestration_v2_effect_outbox
        WHERE thread_id=? AND effect_type='provider-turn.interrupt'
          AND json_extract(payload_json,'$.providerTurnId')=?`).all(threadId,turn.id);
      const prefix="workflow:interrupt:"+threadId+":"+turnId+":";
      if(interrupts.some(q=>!q.command_id?.startsWith(prefix))) interruptOrigin="external";
      else if(interrupts.some(q=>q.status==="succeeded"))interruptOrigin="deadline";
    }
    const scoped=requests.map(q=>{
      const effects=q.request_id && outbox ? outbox.all(q.owner,q.request_id) : [];
      const permission=q.current_turn && q.status==="cancelled" && timedOut && interrupted && !q.decision &&
        interruptOrigin==="unknown"?"unresolved":requestState(q,effects,interruptOrigin==="deadline" && !!q.current_turn);
      return {...q,permission,stamp:createHash("sha256").update(JSON.stringify([q.owner,q.request_id,q.created_at])).digest("hex").slice(0,20)};
    });
    const refusal=scoped.find(q=>q.permission==="denied" || q.decision==="cancel");
    const current=scoped.filter(q=>q.current_turn);
    const live=current.filter(q=>q.permission==="pending");
    const unresolved=current.find(q=>["delivering","unresolved","unconfirmed"].includes(q.permission));
    const request=refusal ?? current.find(q=>q.permission==="cancelled") ?? live[0] ?? unresolved ?? current.find(q=>q.permission!=="approved") ?? current[0];
    const permission=refusal?refusal.permission:interruptOrigin==="external"?"cancelled":request?.permission ?? "none";
    const denied=!!refusal;
    const pending=live.length>0 && active && !denied && permission!=="cancelled";
    const approvalWait=!denied && !["none","approved"].includes(permission);
    const requestKey=request ? createHash("sha256").update(JSON.stringify(current.map(q=>[q.stamp,q.permission]).sort())).digest("hex").slice(0,20) : null;
    // Compare repeated operations inside SQLite. No inputs, outputs, prompts,
    // reasoning, filenames or chat content leave the projection query.
    const items = db.prepare(`WITH recent AS (
        SELECT ordinal,type,status,updated_at,
          CASE WHEN type IN ('command_execution','dynamic_tool') THEN json_extract(payload_json,'$.input') END AS op,
          CASE WHEN type='dynamic_tool' THEN json_extract(payload_json,'$.toolName') END AS tool,
          CASE WHEN type='command_execution' THEN
            coalesce(json_extract(payload_json,'$.exitCode'),0) != 0 OR
            coalesce(json_extract(payload_json,'$.outputIndicatesFailure'),0) END AS bad
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id=? AND run_id=? AND provider_turn_id=?
          AND type IN ('file_change','checkpoint','command_execution','dynamic_tool','file_search','web_search')
        ORDER BY ordinal DESC LIMIT 64
      ) SELECT type,status,updated_at,bad,
        op='Preparing workspace' AND type='command_execution' AS setup,
        lower(tool) LIKE '%t3_submit_output' AS submitting,
        op IS NOT NULL AND op=lag(op) OVER w AND tool IS lag(tool) OVER w AND type=lag(type) OVER w AS duplicate
      FROM recent WINDOW w AS (ORDER BY ordinal) ORDER BY ordinal DESC`).all(threadId, turnId, turn.id);

    const failed = (i) => i?.status === "failed" || !!i?.bad;
    const succeeded = (i) => i.status === "completed" && !failed(i) && !i.setup;
    const artifact = (i) => i.type === "file_change" || i.type === "checkpoint";
    const artifacts = items.filter((i) => artifact(i) && succeeded(i)).length;
    const completedTools = items.filter((i) => !artifact(i) && succeeded(i)).length;
    const submitted = !!turn.submitted || items.some((i) => i.submitting && succeeded(i));
    const repeated = !!items[0]?.duplicate && failed(items[0]) && failed(items[1]);
    const lastSuccess = Math.max(0, ...items.filter(succeeded).map((i) => timestamp(i.updated_at)));
    const updatedAt = Math.max(timestamp(turn.started_at), lastSuccess,
      timestamp(request?.created_at), ...items.map((i) => timestamp(i.updated_at)));
    const now = Date.now();
    const progress = !denied && !approvalWait && !repeated && lastSuccess > 0 && lastSuccess <= now + minute &&
      now - lastSuccess < 5 * minute;
    const working = active && items.some((i) => ["running", "waiting"].includes(i.status) && !i.setup);
    const stale = updatedAt > 0 && now - updatedAt >= 5 * minute;
    const state = permission==="cancelled" ? "approval-cancelled" : denied ? "denied" : pending ? "approval" :
      permission==="expired" ? "approval-expired" : approvalWait ? "approval-unresolved"
      : repeated ? "repeated" : submitted ? "submitted" : progress ? "productive"
      : working ? "tool-running" : stale ? "stalled" : interrupted ? "interrupted" : "quiet";
    return { state, progress, updatedAt, pending, denied, repeated, approvalWait, interrupted,
      active, permission, interruptOrigin, requestKey, activeRevisions:live.map(q=>q.stamp), requestCount:live.length, requestKinds:[...new Set(live.map(q=>q.kind))],
      requestKind: request?.kind ?? null, completedTools, artifacts, submitted };
  }, unavailable());
}

// Observe the final decision again after the engine's timeout rather than
// racing the projection and the provider response outbox. No grant is replayed.
export async function settlePermission(runId, stage, initial, read=activity, delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  let state=initial;
  if (!initial.requestKey || initial.denied) return state;
  for (const wait of [125,375,1000,2000]) {
    await delay(wait);
    const next=read(runId,stage,{timedOut:true});
    if (!next.requestKey || next.state==="unknown") return {...state,permission:"unresolved",approvalWait:true};
    if (next.denied) return next;
    if (state.requestKey===next.requestKey && next.permission==="approved" && !next.active) return next;
    state=next;
  }
  return state;
}
export function permissionAction(state) {
  if (state.denied || state.permission==="cancelled" || state.interruptOrigin==="external") return "stop";
  if (state.active || state.pending || !state.requestKey || !state.interrupted || state.interruptOrigin!=="deadline") return "wait";
  if (state.permission==="approved") return "continue";
  if (["expired","delivery-failed"].includes(state.permission)) return "reissue";
  return "wait";
}

// Read-through view of the live card and the exact response effect. Neither
// raw prompts nor commands leave this adapter. A provider may override labels.
export function decisionCards(runId,stages){
  const out=[];
  let db;
  try{
    const {DatabaseSync}=process.getBuiltinModule("node:sqlite");
    const home=process.env.T3CODE_HOME||join(homedir(),".t3");
    db=new DatabaseSync(join(home,"userdata","statev2.sqlite"),{readOnly:true,timeout:150});
    db.exec("PRAGMA query_only=ON; BEGIN");
    const q=db.prepare("SELECT w.name AS stage,w.thread_id AS owner,q.kind,q.created_at,q.status,"+
      "json_extract(q.payload_json,'$.decision') AS decision,json_extract(q.payload_json,'$.id') AS request_id,"+
      "json_extract(q.payload_json,'$.responseCapability.type') AS channel,t.provider_turn_id AS turn,w.turn_id AS invocation "+
      "FROM workflow_steps w JOIN orchestration_v2_projection_run_attempts a ON a.thread_id=w.thread_id AND a.run_id=w.turn_id "+
      "JOIN orchestration_v2_projection_provider_turns t ON t.thread_id=a.thread_id AND t.run_attempt_id=a.attempt_id "+
      "JOIN orchestration_v2_projection_runtime_requests q ON q.thread_id=w.thread_id AND q.provider_turn_id=t.provider_turn_id "+
      "WHERE w.run_id=? AND w.kind='agent' ORDER BY q.created_at DESC").all(runId);
    const find=db.prepare("SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND provider_turn_id=? AND run_id=? "+
      "AND type='approval_request' AND json_extract(payload_json,'$.requestId')=? ORDER BY ordinal DESC LIMIT 1");
    const effects=db.prepare("SELECT status,json_extract(payload_json,'$.decision') AS decision "+
      "FROM orchestration_v2_effect_outbox WHERE thread_id=? AND effect_type='runtime-request.respond' AND json_extract(payload_json,'$.requestId')=?");
    for(const row of q){
      const s=stages.get(row.stage);
      if(!s||!row.request_id||!permissionKinds.has(row.kind)||!s.local||s.thread&&s.thread!==row.owner)continue;
      const revision=createHash("sha256").update(JSON.stringify([row.owner,row.request_id,row.created_at])).digest("hex").slice(0,20);
      const effect=effects.all(row.owner,row.request_id);
      const state=requestState(row,effect,false);
      const item=JSON.parse(find.get(row.owner,row.turn,row.invocation,row.request_id)?.payload_json??"null");
      if(!item||row.kind==="user_input")continue;
      const card={revision,stage:row.stage,kind:row.kind,state};
      if(state==="pending"){
        if(!s.live||row.channel!=="live"||!s.env||!/^[a-zA-Z0-9:_-]{1,160}$/.test(row.owner))continue;
        const options=item.options;
        const label=(decision,labels)=>options===undefined?labels[0]:
          Array.isArray(options)?options.find(x=>x.decision===decision&&labels.includes(x.label))?.label:undefined;
        const allow=label("accept",["Approve","Allow once"]), decline=label("decline",["Decline","Deny"]);
        const read=/^git (?:--no-pager )?(ls-tree|grep|show|diff|cat-file|rev-parse)(?: [a-zA-Z0-9_.:/-]+)*$/.exec(item.prompt??"");
        const description=read?({"ls-tree":"list Git files",grep:"search tracked content",show:"display Git content",diff:"compare changes","cat-file":"inspect a Git object","rev-parse":"identify a revision"})[read[1]]:"review the requested "+row.kind+" operation";
        out.push({...card,threadLink:"t3-thread://v2/"+s.env+"/"+row.owner,description,
          ...(allow?{allow}:{}),...(decline?{decline}:{}),
          instruction:"Inspect the entire operation in T3. "+(allow?"If every part is in scope, select "+allow+".":"Use the choices on the live card.")+(decline?" To refuse it select "+decline+".":"")});
      }else if(["approved","denied","cancelled","unconfirmed","delivering","delivery-failed"].includes(state)){
        out.push({...card,delivered:state==="approved"});
      }
    }
    return out;
  }catch{return []}finally{db?.close()}
}
