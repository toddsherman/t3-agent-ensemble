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

const timestamp = (value) => Date.parse(value) || 0;

// Bind the latest provider turn to this exact workflow step, never to the
// thread's latest activity (the same thread can carry unrelated continuations).
export function activity(runId, stage) {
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
        json_extract(q.payload_json,'$.decision') IN ('decline','cancel') AS denied,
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
    const refusal = requests.find((r) => r.denied);
    const live = requests.find((r) => r.current_turn && r.status === "pending");
    const expired = requests.find((r) => r.current_turn && ["cancelled", "expired"].includes(r.status));
    const request = refusal ?? live ?? expired;
    const denied = !!refusal;
    const pending = !!live && active;
    const approvalWait = !denied && !!request;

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
    const progress = !request && !repeated && lastSuccess > 0 && lastSuccess <= now + minute &&
      now - lastSuccess < 5 * minute;
    const working = active && items.some((i) => ["running", "waiting"].includes(i.status) && !i.setup);
    const stale = updatedAt > 0 && now - updatedAt >= 5 * minute;
    const state = denied ? "denied" : pending ? "approval" : approvalWait ? "approval-expired"
      : repeated ? "repeated" : submitted ? "submitted" : progress ? "productive"
      : working ? "tool-running" : stale ? "stalled" : interrupted ? "interrupted" : "quiet";
    return { state, progress, updatedAt, pending, denied, repeated, approvalWait, interrupted,
      active, requestKind: request?.kind ?? null, completedTools, artifacts, submitted };
  }, unavailable());
}
