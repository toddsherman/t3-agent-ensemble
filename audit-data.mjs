// T3 Code 0.1.17 read adapter. The sqlite snapshot is the authority for
// observed sessions. Dispatch records are intent, including failed starts.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Read only the shared allocator and the existing per-account cooldowns.
export function readCapacity(path, config, now = Date.now()) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const entry = db.prepare("SELECT value_json FROM workflow_store WHERE key=?");
    const read = (key) => JSON.parse(entry.get(key)?.value_json ?? "null");
    const state = read("team-pilot/v11/capacity");
    const slots = Object.values(state?.active ?? {});
    const total = Math.min(config.total, ...slots.map((s) => s.total));
    const providers = Object.entries(config.providers).map(([provider, maximum]) => {
      const health = state?.health?.[provider];
      const cooldown = read("team-pilot/v9/cooldown/" + provider);
      const held = cooldown?.until > now;
      const using = slots.filter((s) => s.provider === provider);
      const limit = Math.min(
        maximum,
        ...using.map((s) => s.maximum),
        config.adaptive && health ? health.limit : Infinity
      );
      return {
        provider,
        maximum,
        limit,
        occupied: using.length,
        available: held ? 0 : Math.max(0, Math.min(total - slots.length, limit - using.length)),
        cooldownUntil: held ? new Date(cooldown.until).toISOString() : null,
        healthy: config.adaptive && limit < maximum ? (health?.healthy ?? 0) : null,
      };
    });
    return { adaptive: config.adaptive, total, occupied: slots.length, providers };
  } finally {
    db.close();
  }
}

// workflowAgent.ts can retry a dead turn once and request up to two output
// corrections per round. stepThread overwrites its previous turn pointer.
// WorkflowAgentThreads.ts uses this deterministic message ID for both new
// and continued sessions. Do not include arbitrary later turns on a thread.
function messageKeys(runId, name) {
  const keys = new Map();
  for (const round of [0, 1]) {
    for (const correction of [0, 1, 2]) {
      const suffix = correction ? "/correct/" + (correction - 1) : "";
      const id = "workflow:" + sha256([runId, name, round].join("/") + suffix);
      keys.set(id, { round, correction });
    }
  }
  return keys;
}

export function readRuns(path, options, summarize) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const runs = db
      .prepare(
        `SELECT run_id, workflow, version, status, started_at, updated_at, ended_at, result_json,
        json_extract(input_json,'$.project') project,
        json_extract(input_json,'$.source.kind') source
      FROM workflow_runs
      WHERE (workflow IN ('agent-ensemble','team-pilot') OR (? AND (workflow GLOB 'agent-ensemble-*-drill' OR workflow GLOB 'agent-ensemble-qwen-*' OR workflow GLOB 'team-pilot-*-drill' OR workflow GLOB 'team-pilot-qwen-*')))
        AND (NOT ? OR (ended_at IS NULL AND status IN ('running','waiting','paused')))
        AND (? IS NULL OR run_id=?)
        AND (? IS NULL OR json_extract(input_json,'$.project')=?)
      ORDER BY started_at DESC,run_id LIMIT ?`
      )
      .all(
        +!!options.drills,
        +!!options.active,
        options.run ?? null,
        options.run ?? null,
        options.project ?? null,
        options.project ?? null,
        options.limit ?? 100
      );
    const steps = db.prepare(`SELECT name, kind, attempts, status, thread_id, turn_id, started_at, ended_at,
       CASE WHEN kind='agent' THEN json_extract(result_json,'$.status') END AS verdict,
       CASE WHEN kind='agent' THEN json_extract(result_json,'$.commit') END AS produced,
       CASE WHEN name LIKE 'revise-plan%' THEN json_extract(result_json,'$.plan')
            WHEN name='plan' OR name LIKE 'plan-backup-%' OR name='plan-reset' THEN result_json END AS proposal,
       CASE WHEN kind='step' AND name GLOB 'audit.*' THEN result_json END AS audit
       FROM workflow_steps WHERE run_id=? ORDER BY started_at,rowid`);
    // Index lookup on the linked thread plus each possible original thread.
    // Filter by the exact T3 run OR deterministic message before joining usage.
    const activity = db.prepare(`SELECT r.run_id AS request, r.thread_id, r.ordinal, r.status AS request_status,
        r.requested_at, r.completed_at AS request_ended, json_extract(r.payload_json,'$.userMessageId') message,
        coalesce(json_extract(r.payload_json,'$.modelSelection.instanceId'), r.provider_instance_id,r.provider) configured_provider,
        json_extract(r.payload_json,'$.modelSelection.model') configured_model,
        a.attempt_id, a.attempt_ordinal, a.status AS attempt_status, coalesce(a.provider_instance_id,a.provider) provider,
        t.provider_turn_id, t.started_at, t.completed_at, t.status,
        json_extract(t.payload_json,'$.model') model, json_extract(t.payload_json,'$.turnTokenUsage') usage
        FROM orchestration_v2_projection_runs r
        LEFT JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id AND a.thread_id=r.thread_id
        LEFT JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id AND t.thread_id=a.thread_id
        WHERE r.thread_id IN (?,?,?) AND
          (r.run_id=? OR json_extract(r.payload_json,'$.userMessageId') IN (?,?,?,?,?,?))
        ORDER BY r.requested_at, r.ordinal, a.attempt_ordinal, t.ordinal`);
    const now = Date.now();
    return runs.map((run) => {
      const records = steps.all(run.run_id);
      const rows = [];
      for (const s of records.filter((s) => s.kind === "agent")) {
        const keys = messageKeys(run.run_id, s.name);
        const ids = [...keys.keys()];
        for (const row of activity.all(s.thread_id, ids[0], ids[3], s.turn_id, ...ids)) {
          const key = keys.get(row.message);
          // The exact stored pointer remains valid for historical versions
          // even if T3 changes how it derives workflow message keys.
          if (!key && (row.request !== s.turn_id || row.thread_id !== s.thread_id)) continue;
          rows.push({ ...row, ...key, stage: s.name });
        }
      }
      run.projectKey = run.project ? sha256(run.project).slice(0, 16) : null;
      return summarize(run, records, rows, now);
    });
  } finally {
    db.close();
  }
}
