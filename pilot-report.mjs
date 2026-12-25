#!/usr/bin/env node
// Report metadata only. Never copy raw workflow results, task text, or errors to an export.
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { readCapacity, readRuns } from "./audit-data.mjs";

const unique = (items) => [...new Set(items.filter(Boolean))];
const nonnegative = (v) => Number.isSafeInteger(v) && v >= 0;
const parse = (value) => JSON.parse(value ?? "null");
const sha = (value) => (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) ? value : null);
const ms = (a, b) => (Number.isFinite(b - a) && b >= a ? b - a : null);
const model = (provider, model) =>
  provider || model ? { provider: provider ?? null, model: model ?? null } : null;
const label = (target) => (target?.provider || "?") + "/" + (target?.model || "?");
const good = (outcome) => ["completed", "ready", "passed", "done"].includes(outcome);
const activeStatus = (status) => ["running", "waiting", "paused", "pending"].includes(status);

function durations(spans) {
  let end = 0,
    sum = 0,
    union = 0;
  for (const [a, b] of spans.sort(([a], [b]) => a - b)) {
    if (!(b >= a)) continue;
    sum += b - a;
    union += Math.max(0, b - Math.max(end, a));
    end = Math.max(end, b);
  }
  return { totalMs: sum, busyMs: union, overlapMs: sum - union };
}

// Half-open intervals. Simultaneous turns on a single thread count once.
export function concurrency(turns, running, now) {
  const events = [],
    live = new Set();
  let timed = 0;
  for (const t of turns) {
    const start = Date.parse(t.started);
    const open = running && t.status === "running" && !t.ended;
    const end = open ? now : Date.parse(t.ended);
    if (open && t.session) live.add(t.session);
    if (!t.session || !(end >= start)) continue;
    timed++;
    if (end === start) continue;
    events.push([start, 1, t.session], [end, -1, t.session]);
  }
  const active = new Map();
  let peak = 0,
    previous = 0,
    parallelMs = 0;
  for (const [time, delta, id] of events.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (active.size >= 2) parallelMs += time - previous;
    previous = time;
    const count = (active.get(id) ?? 0) + delta;
    if (count) active.set(id, count);
    else active.delete(id);
    peak = Math.max(peak, active.size);
  }
  return { running: live.size, peak: timed || !turns.length ? peak : null, parallelMs, timedTurns: timed };
}

function tokens(t) {
  const u = parse(t.usage);
  if (u?.usageStatus !== "complete" || !nonnegative(u.inputTokens) || !nonnegative(u.outputTokens)) return null;
  return {
    input: u.inputTokens,
    output: u.outputTokens,
    cachedInput: nonnegative(u.cachedInputTokens) ? u.cachedInputTokens : null,
  };
}
function byProvider(turns) {
  const groups = new Map();
  for (const t of turns) {
    const key = [t.observed?.provider || "unknown", t.observed?.model || "unknown"].join("/");
    if (!groups.has(key))
      groups.set(key, { model: key, turns: 0, reported: 0, input: null, output: null, cachedInput: null });
    const g = groups.get(key);
    g.turns++;
    if (!t.usage) continue;
    g.reported++;
    for (const k of ["input", "output", "cachedInput"]) if (t.usage[k] != null) g[k] = (g[k] ?? 0) + t.usage[k];
  }
  return [...groups.values()];
}
function inferRole(stage, plan) {
  if (/-judge/.test(stage)) return "judge";
  if (/^(plan|revise-plan)/.test(stage)) return "planner";
  if (/^verify-/.test(stage))
    return stage.includes("panel-1") ? "adversarial" : stage.includes("panel-0") ? "correctness" : "review";
  if (/^repair-/.test(stage)) return stage.split("-")[1];
  if (/^(integrate|recheck-integration)/.test(stage)) return plan?.route === "team" ? "integration" : "solo";
  return plan?.jobs?.[Number(stage.match(/^worker-(\d+)/)?.[1])]?.role ?? "unknown";
}
function assessment(item) {
  const { difficulty, confidence, risk } = item?.assessment ?? {};
  return { difficulty: difficulty ?? null, confidence: confidence ?? null, risk: risk ?? null };
}

function readAudit(records) {
  const dispatch = new Map(),
    results = new Map(),
    performance = [],
    skips = [],
    selections = [],
    verification = [];
  let plan = null;
  const evidence = { findings: [], contracts: [], challenges: [] };
  const numeric = (value, keys) =>
    value && keys.every((k) => nonnegative(value[k])) ? Object.fromEntries(keys.map((k) => [k, value[k]])) : null;
  for (const s of records) {
    if (!s.audit) continue;
    const v = parse(s.audit);
    if (v?.schema !== 1) continue;
    if (s.name === "audit.plan") {
      if (v.decomposition) {
        evidence.decomposition = numeric(v.decomposition, ["proposed", "merged", "edges"]);
        evidence.forecast = numeric(v.forecast, ["fanout", "writer", "verification", "selected", "solo"]);
        evidence.reserve = numeric(v.reserve, ["writer", "review", "milliseconds"]);
      }
      plan = {
        route: v.route,
        strategy: v.strategy,
        source: v.source,
        approval: v.approval,
        capacity: v.capacity
          ? {
              total: v.capacity.total,
              adaptive: v.capacity.adaptive,
              providers: Object.fromEntries(
                ["codex", "claudeAgent", "antigravity", "cursor", "opencode"].map((id) => [
                  id,
                  v.capacity.providers[id],
                ])
              ),
            }
          : null,
        approvedAt: s.started_at,
        competition: v.competition,
        panel: v.panel,
        base: sha(v.base),
        assignments: v.assignments.map((a) => ({
          stage: a.stage,
          ...(a.conditional === true ? { conditional: true } : {}),
          role: a.role,
          dependsOn: a.dependsOn,
          files: a.files,
          assessment: assessment(a),
          preferred: model(a.preferred.provider, a.preferred.model),
        })),
      };
    } else if (s.name === "audit.batch" && sha(v.id) && nonnegative(v.index)) {
      evidence.batch = { id: v.id, index: v.index };
    } else if (s.name === "audit.context") {
      evidence.context = numeric(v, ["available", "planner", "writer"]);
    } else if (s.name === "audit.adapt" && ["clear", "concern", "budget"].includes(v.reason)) {
      evidence.adaptation = { ...numeric(v, ["approved", "added"]), reason: v.reason };
    } else if (
      s.name.startsWith("audit.finding.") &&
      nonnegative(v.index) &&
      ["clear", "concern", "block"].includes(v.verdict)
    ) {
      evidence.findings.push({ index: v.index, verdict: v.verdict });
    } else if (s.name.startsWith("audit.challenge.") && nonnegative(v.index) && nonnegative(v.count)) {
      evidence.challenges.push({ index: v.index, count: v.count });
    } else if (
      s.name.startsWith("audit.contract.") &&
      ["together", "ordered", "shared"].includes(v.coupling) &&
      ["passed", "failed", "skipped"].includes(v.outcome) &&
      ["verify-candidate", "verify-repair"].includes(v.stage)
    ) {
      evidence.contracts.push({
        ...numeric(v, ["index", "elapsedMs"]),
        stage: v.stage,
        coupling: v.coupling,
        outcome: v.outcome,
      });
    } else if (s.name.startsWith("audit.dispatch.")) {
      dispatch.set(s.name.slice("audit.dispatch.".length), {
        stage: v.stage,
        role: v.role,
        requested: model(v.provider, v.model),
        base: sha(v.base),
        trigger: v.trigger,
        ownerIndex: v.ownerIndex ?? null,
        capacity: v.capacity
          ? {
              preferred: v.capacity.preferred,
              reason: v.capacity.reason,
              maximum: v.capacity.maximum,
              limit: v.capacity.limit,
              occupied: v.capacity.occupied,
              active: v.capacity.active,
              total: v.capacity.total,
              waitedMs: v.capacity.waitedMs,
            }
          : null,
        mode: v.mode,
        dispatched: s.started_at,
        // A fixed-target drill has no candidate route to record.
        route: (v.route ?? []).map(({ provider, model, state }) => ({ provider, model, state })),
      });
    } else if (s.name.startsWith("audit.performance.")) {
      performance.push({
        stage: s.name.slice("audit.performance.".length),
        at: s.started_at,
        provider: v.provider,
        before: v.before,
        after: v.after,
        reason: v.reason,
        elapsedMs: v.elapsedMs,
      });
    } else if (s.name.startsWith("audit.result.")) {
      results.set(s.name.slice("audit.result.".length), { failure: v.failure, outcome: v.outcome });
    } else if (s.name.startsWith("audit.selection.")) {
      selections.push({
        at: s.started_at,
        stage: v.stage,
        option: v.option,
        winner: model(v.winner.provider, v.winner.model),
        judge: model(v.judge.provider, v.judge.model),
      });
    } else if (s.name.startsWith("audit.verification.")) {
      verification.push({
        at: s.started_at,
        stage: v.stage,
        method: v.method,
        commit: sha(v.commit),
        verdict: v.verdict,
        checks: v.checks,
        failed: v.failed,
      });
    } else if (s.name.startsWith("audit.skip.")) {
      skips.push({
        at: s.started_at,
        stage: v.stage,
        role: v.role,
        provider: v.provider,
        model: v.model,
        reason: v.reason,
        until: v.until ?? null,
      });
    }
  }
  return { dispatch, results, skips, plan, selections, verification, performance, evidence };
}

function providerTurns(rows) {
  const ids = new Set(),
    output = [];
  for (const row of rows) {
    // Rows for a request with no provider turn must never count as model work.
    if (row.provider_turn_id === null || (row.provider_turn_id && ids.has(row.provider_turn_id))) continue;
    if (row.provider_turn_id) ids.add(row.provider_turn_id);
    output.push({
      stage: row.stage,
      session: row.thread_id,
      request: row.request,
      attempt: row.attempt_ordinal,
      turn: row.provider_turn_id,
      status: row.status,
      started: row.started_at,
      ended: row.completed_at,
      observed: model(row.provider, row.model),
      usage: tokens(row),
    });
  }
  return output;
}
function requests(rows) {
  const byId = new Map();
  for (const r of rows) {
    if (!r.request) continue;
    if (!byId.has(r.request))
      byId.set(r.request, {
        request: r.request,
        session: r.thread_id,
        mode: r.ordinal === 1 ? "new" : "continue",
        round: r.round ?? null,
        correction: r.correction ?? null,
        status: r.request_status,
        started: r.requested_at,
        ended: r.request_ended,
        configured: model(r.configured_provider, r.configured_model),
        attempts: [],
      });
    const { attempts } = byId.get(r.request);
    if (r.attempt_id && !attempts.some((a) => a.ordinal === r.attempt_ordinal))
      attempts.push({ ordinal: r.attempt_ordinal, provider: r.provider, status: r.attempt_status });
  }
  return [...byId.values()];
}

// Never read post.* or inbox.* payloads into routine reports. Summaries
// accept only the metadata fields explicitly chosen below.
function ensembleMetrics(steps, timeline, version) {
  const entries = steps
    .filter((s) => s.audit && s.name.startsWith("audit."))
    .map((s) => [s.name.slice(6), parse(s.audit), s.started_at])
    .filter(([, v]) => v?.schema === 1);
  const get = (key) => entries.find(([n]) => n === key)?.[1];
  const group = (key) => entries.filter(([n]) => n.startsWith(key + ".")).map(([, v]) => v);
  const policy = get("limits");
  if (!policy) return null;
  const checks = group("checker").map(({ stage, phase, verdict, commit }) => ({
    stage,
    phase,
    verdict,
    commit: sha(commit),
  }));
  const warnings = checks.filter((c) => c.verdict === "concern" || c.verdict === "block");
  const messages = group("mail").flatMap((v) =>
    v.events.map(({ id, from, to, kind, bytes, replyTo }) => ({ id, from, to, kind, bytes, replyTo }))
  );
  const readings = group("inbox").flatMap((v) => v.ids.map((id) => ({ id, target: v.target })));
  const receipt = get("coordinator.load");
  const snapshots = ["load", "save"].flatMap((phase) => {
    const event = get("okf." + phase);
    if (
      !event ||
      !["empty", "published", "unavailable", "superseded"].includes(event.status) ||
      ![event.records, event.pending, event.notes].every(nonnegative)
    )
      return [];
    const { status, records, pending, notes } = event;
    return [{ phase, status, records, pending, notes }];
  });
  const overhead = (select) => {
    const requests = timeline.filter(select);
    const turns = requests.flatMap((s) => s.turns);
    const measured = turns.filter((t) => t.usage);
    return {
      dispatches: requests.length,
      agentMs: requests.reduce((n, s) => n + (s.elapsedMs ?? 0), 0),
      turns: turns.length,
      usageReports: measured.length,
      outputTokens: measured.length ? measured.reduce((n, t) => n + t.usage.output, 0) : null,
    };
  };
  const limits = group("limit").map(({ stage, reason, policy }) => ({ stage, reason, policy }));
  return {
    // These count semantic requests, dispatched agent steps and their results
    // separately. Native schema-correction turns remain in counts.corrections.
    ...(version >= 15 ? { recovery: {
      ...(version >= 21 && get("linked.parent")?.format===1 ? {handoff:{
        from:get("linked.parent").writer,to:version,format:1,consumed:get("linked.parent").consumed
      }}:{}),
      ...(version >= 20 ? {
        capabilityBlocksAtDispatch:group("preflight").filter(x=>x.unresolved===true).length,
        unresolvedCapabilities:group("unfinished").at(-1)?.states?.filter(r=>r.cause==="capability"&&r.state!=="accepted").length??0,
        scopeDecisions:group("scope").length,
        referencedMessages:group("packet").length,
        prerequisiteDeliveries:group("prerequisites").length,
        diagnosedFailures:group("diagnosis").length,
      } : {}),
      ...(version >= 19 ? {
        permissionReissues:group("diagnosis").filter(x=>x.strategy==="reissue").length,
        permissionResumptions:group("diagnosis").filter(x=>x.cause==="permission-approved" && x.strategy==="continue").length,
        phaseCorrections:group("phase-corrected").length,
        blockedCorrectionsReviewed:group("resolved").filter(x=>x.incomplete===true).length,
      } : {}),
      ...(version >= 18 ? {
        resourceWaits:group("queue").filter(x=>x.pressure).length,
        measuredPools:group("resources").filter(x=>x.measured).length,
        peakMLXBytes:Math.max(0,...group("resources").map(x=>x.measured?.peakMLXBytes??0))||null,
        isolationClearances:group("resolved").filter(x=>x.isolated).length,
        reviewedBatches:group("items").length,
        ownershipClarifications:get("execution.contract")?.clarified??0,
        assessment:get("unfinished")?.states?.map(({stage,state,cause})=>({stage,state,cause}))??[],
      } : {}),
      ...(version >= 17 ? {
        diagnoses:group("diagnosis").length,
        expiredPermissions:group("diagnosis").filter(x=>x.cause==="approval-expired").length,
        productiveExtensions:group("diagnosis").filter(x=>x.strategy==="extend").length,
        capabilityGaps:group("preflight").filter(x=>x.missing>0).length,
        capabilityHandoffs:group("rerouted").filter(x=>x.cause==="capability").length,
        freshAttempts:group("rerouted").length,
        subdivisions:group("subdivision").length,
        advisoryFallbacks:group("advisory").length,
        recoveryPending:group("pending").length,
      }:{}),
      ...(version >= 16 ? {
        disqualifiedCandidates:group("disqualified").length,
        repairAttempts:group("repair").length,
        verifiedRepairs:group("resolved").length,
        repeatedFailures:[...group("repair"),...group("finalRepair")].filter(v=>v.repeated).length,
        scopedReplans:group("repair").filter(v=>v.replan).length,
        replacements:group("repair").filter(v=>v.replacement).length,
        finalRepairs:group("finalRepair").length,
        inheritedCommits:group("inherited").length,
        linkedRecoveries:group("linked").length,
        missingSubmissions:group("recovery").filter(v=>v.kind==="submission").length,
        verifiedCriteria:get("delivery.final")?.criteria ?? 0,
      }:{}),
      correctionRequests: group("recovery").filter(v => v.kind === "format").length,
      timeoutRequests: group("recovery").filter(v => v.kind === "timeout").length,
      transportRequests: group("recovery").filter(v => v.kind === "transport").length,
      dispatched: group("dispatch").filter(v => ["correction", "recovery"].includes(v.trigger)).length,
      correctedReports: group("corrected").length,
      resumedTurns: group("recovered").filter(v => v.status === "returned").length,
      exhaustedCorrections: group("exhausted").length,
      exhaustedTurns: group("recovered").filter(v => v.status === "exhausted").length,
      acceptedCheckpoints: group("accepted").filter(v => v.kind === "checkpoint").length,
      acceptedCommits: group("accepted").filter(v => v.kind === "commit").length,
    } } : {}),
    oversight: policy.oversight,
    memoryEnabled: policy.memory,
    ...(snapshots.length ? { snapshots } : {}),
    limits,
    budget: Object.fromEntries(
      ["maxMinutes", "maxDispatches", "maxCheckpoints", "maxSpecialists", "reviewRisk", "onLimit"].map((k) => [
        k,
        policy[k],
      ])
    ),
    checks,
    warnings: warnings.length,
    blocks: checks.filter((c) => c.verdict === "block").length,
    responses: group("response").filter((v) => v.answered).length,
    clearedAfterWarning: unique(
      warnings
        .filter(
          (c) =>
            c.phase === "base" &&
            checks.some((x) => x.stage === c.stage && x.phase === "diff" && x.verdict === "clear")
        )
        .map((c) => c.stage)
    ).length,
    checker: overhead((s) => s.role === "checker"),
    specialists: overhead((s) => s.role?.startsWith("specialist-")),
    recruited: group("specialist").length,
    checkpoints: group("checkpoint").length,
    continuations: overhead((s) => /-continue-\d+/.test(s.stage)),
    messages,
    messageBytes: messages.reduce((n, m) => n + m.bytes, 0),
    delivered: messages.filter(
      (m) =>
        readings.some((x) => x.id === m.id && x.target === m.to) ||
        group("specialist").some((v) => v.request === m.id)
    ).length,
    replies: messages.filter((m) => m.kind === "ANSWER").length,
    recordsLoaded: receipt?.records ?? 0,
    pendingCandidates: receipt?.pending ?? 0,
    recordsOmitted: receipt?.omitted ?? 0,
    notesLoaded: receipt?.notes ?? 0,
    notesSaved: get("coordinator.save")?.notes ?? 0,
    feedback: null,
  };
}

export function applyFeedback(data, supplied) {
  if (!supplied || typeof supplied !== "object" || Array.isArray(supplied))
    throw Error("Expected feedback keyed by run ID");
  for (const run of data) {
    if (!Object.hasOwn(supplied, run.run)) continue;
    const entry = supplied[run.run];
    if (!run.ensemble || !entry || typeof entry !== "object" || Array.isArray(entry))
      throw Error("Expected a v12 run and feedback object");
    const { soloMinutes, handsOnMinutes, ratings = {} } = entry;
    const hasTime = soloMinutes !== undefined || handsOnMinutes !== undefined;
    if (hasTime && ![soloMinutes, handsOnMinutes].every((n) => Number.isFinite(n) && n >= 0 && n <= 1e7))
      throw Error("Supply both nonnegative soloMinutes and handsOnMinutes");
    const ids = new Set(
      run.ensemble.checks
        .filter((x) => ["block", "concern"].includes(x.verdict))
        .map((x) => x.stage + "." + x.phase)
    );
    if (
      !ratings ||
      typeof ratings !== "object" ||
      Array.isArray(ratings) ||
      Object.entries(ratings).some(
        ([key, r]) => !ids.has(key) || !["useful", "false-positive", "unclear"].includes(r)
      )
    )
      throw Error("Unknown checker finding or rating");
    run.ensemble.feedback = {
      ratings,
      soloMinutes: soloMinutes ?? null,
      handsOnMinutes: handsOnMinutes ?? null,
      estimatedSavedMinutes: hasTime && run.verified ? soloMinutes - handsOnMinutes : null,
    };
  }
  return data;
}

function ensembleOverview(runs) {
  const data = runs.flatMap((r) => (r.ensemble ? [r.ensemble] : []));
  const sum = (fn) => data.reduce((n, x) => n + fn(x), 0);
  const snapshots = data.flatMap((e) => e.snapshots ?? []);
  const recoveries = data.flatMap((e) => e.recovery ?? []);
  const ratings = data.flatMap((e) => Object.values(e.feedback?.ratings ?? {}));
  const times = data.flatMap((e) =>
    e.feedback?.estimatedSavedMinutes == null ? [] : [e.feedback.estimatedSavedMinutes]
  );
  return {
    runs: data.length,
    ...(recoveries.length ? { recovery: {
      measuredRuns: recoveries.length,
      ...Object.fromEntries([...new Set(recoveries.flatMap(r=>Object.keys(r)))].map(key =>
        [key, recoveries.reduce((total, r) => total + (r[key] ?? 0), 0)])),
    } } : {}),
    checkerCalls: sum((e) => e.checker.dispatches),
    checkerAgentMs: sum((e) => e.checker.agentMs),
    warnings: sum((e) => e.warnings),
    responses: sum((e) => e.responses),
    clearedAfterWarning: sum((e) => e.clearedAfterWarning),
    blocks: sum((e) => e.blocks),
    rated: ratings.length,
    useful: ratings.filter((x) => x === "useful").length,
    falsePositives: ratings.filter((x) => x === "false-positive").length,
    messages: sum((e) => e.messages.length),
    messageBytes: sum((e) => e.messageBytes),
    delivered: sum((e) => e.delivered),
    replies: sum((e) => e.replies),
    checkpoints: sum((e) => e.checkpoints),
    continuationAgentMs: sum((e) => e.continuations.agentMs),
    specialistCalls: sum((e) => e.specialists.dispatches),
    limitsReached: sum((e) => e.limits.length),
    pendingCandidates: sum((e) => e.pendingCandidates),
    notesLoaded: sum((e) => e.notesLoaded),
    notesSaved: sum((e) => e.notesSaved),
    ...(snapshots.length ? {
      okfPublished: snapshots.filter((s) => s.status === "published").length,
      okfUnavailable: snapshots.filter((s) => s.status === "unavailable").length,
    } : {}),
    timedByHuman: times.length,
    estimatedSavedMinutes: times.length ? times.reduce((a, b) => a + b, 0) : null,
  };
}

export function summarize(run, steps, rows, now = Date.now()) {
  const result = parse(run.result_json) ?? {};
  const plan = result.plan ?? parse(steps.findLast((s) => s.proposal)?.proposal);
  const audit = readAudit(steps);
  const live = activeStatus(run.status) && !run.ended_at;
  const elapsed = Date.parse(run.ended_at) || (live ? now : Date.parse(run.updated_at));
  const spans = (kind) =>
    steps.filter((s) => s.kind === kind).map((s) => [Date.parse(s.started_at), Date.parse(s.ended_at) || elapsed]);
  const count = (regex) => steps.filter((s) => regex.test(s.name)).length;
  const turns = providerTurns(rows);
  const agents = steps.filter((s) => s.kind === "agent");
  for (const [name, dispatch] of audit.dispatch) {
    if (!agents.some((s) => s.name === name))
      agents.push({ name, status: live ? "pending" : "unconfirmed", started_at: dispatch.dispatched, attempts: 0 });
  }
  const timeline = agents
    .map((s) => {
      const d = audit.dispatch.get(s.name),
        end = audit.results.get(s.name);
      const calls = requests(rows.filter((r) => r.stage === s.name));
      const observed = turns.filter((t) => t.stage === s.name);
      const sessions = unique([...calls.map((c) => c.session), s.thread_id]);
      const requested = d?.requested ?? calls[0]?.configured ?? null;
      const role = d?.role ?? inferRole(s.name, plan);
      const outcome = s.verdict ?? s.status ?? end?.outcome;
      // T3 updates the agent step's start time on retry. Recover the first
      // dispatch, including time spent on failed initial rounds.
      const started = [d?.dispatched, calls[0]?.started, s.started_at].filter(Boolean).sort()[0];
      return {
        stage: s.name,
        role,
        base: d?.base ?? null,
        trigger: d?.trigger ?? null,
        ownerIndex: d?.ownerIndex ?? null,
        capacity: d?.capacity ?? null,
        route: d?.route ?? [],
        mode: d?.mode ?? calls[0]?.mode ?? null,
        requested,
        requestSource: d ? "workflow" : requested ? "t3-selection" : null,
        attempts: s.attempts,
        outcome,
        failure: end?.failure ?? null,
        sessions,
        commit: sha(s.produced),
        dispatched: d?.dispatched ?? null,
        started,
        ended: s.ended_at ?? null,
        elapsedMs: ms(Date.parse(started), Date.parse(s.ended_at) || elapsed),
        requests: calls,
        turns: observed,
      };
    })
    .sort((a, b) => Date.parse(a.dispatched ?? a.started) - Date.parse(b.dispatched ?? b.started));
  const calls = timeline.flatMap((s) => s.requests);
  const sessions = unique(timeline.flatMap((s) => s.sessions));
  const verified =
    run.status === "completed" &&
    result.verification?.reports?.at(-1)?.status === "passed" &&
    !!sha(result.candidate?.commit) &&
    result.verification.reports.at(-1).commit === result.candidate.commit;
  const repairs = new Set(timeline.filter((s) => s.stage.startsWith("repair-")).map((s) => s.stage.split("-")[1]))
    .size;
  const assessments = audit.plan
    ? audit.plan.assignments.map((a) => ({ role: a.role, ...a.assessment }))
    : plan
      ? [
          { role: plan.route === "team" ? "integration" : "solo", ...assessment(plan) },
          ...(plan.jobs ?? []).map((j) => ({ role: j.role, ...assessment(j) })),
        ]
      : [];
  return {
    schema: 1,
    run: run.run_id,
    workflow: run.workflow,
    version: run.version,
    projectKey: run.projectKey,
    source:
      audit.plan?.source ??
      (audit.evidence.batch ? "batch" : ["issue", "pr"].includes(run.source) ? run.source : "manual"),
    started: run.started_at,
    ended: run.ended_at ?? null,
    status: run.status,
    ...(live ? { asOf: new Date(now).toISOString() } : {}),
    route: audit.plan?.route ?? result.route ?? plan?.route ?? "undecided",
    verified,
    base: sha(result.base) ?? audit.plan?.base ?? null,
    candidate: sha(result.candidate?.commit),
    ensemble: ensembleMetrics(steps, timeline, run.version),
    elapsedMs: ms(Date.parse(run.started_at), elapsed),
    approvalMs: durations(spans("ask")).busyMs,
    ...durations(timeline.map((s) => [Date.parse(s.started), Date.parse(s.ended) || elapsed])),
    planEdits: count(/^revise-plan$/),
    repairs,
    firstPass: verified ? !result.repair : repairs ? false : null,
    creditSwitches: count(/reached a usage limit · trying /),
    recoverySwitches: count(/service unavailable · trying /),
    escalations: count(/requested expert help/),
    successfulHandoffs: timeline.filter((a) => /-backup-|-expert|-reset/.test(a.stage) && good(a.outcome)).length,
    counts: {
      plannedWorkers: audit.plan
        ? audit.plan.assignments.filter((a) => a.stage.startsWith("worker-")).length
        : null,
      capacityReroutes: timeline.filter((s) => s.capacity?.reason === "capacity").length,
      performanceReroutes: timeline.filter((s) => s.capacity?.reason === "performance").length,
      limitChanges: audit.performance.filter((p) => p.before !== p.after).length,
      queued: timeline.filter((s) => s.capacity?.waitedMs > 0).length,
      queueMs: timeline.reduce((total, s) => total + (s.capacity?.waitedMs ?? 0), 0),
      dispatches: timeline.length,
      newRequests: timeline.filter((s) => s.mode === "new").length,
      continuations: timeline.filter((s) => s.mode === "continue").length,
      launched: unique(calls.filter((c) => c.mode === "new").map((c) => c.session)).length,
      sessions: sessions.length,
      ran: unique(turns.map((t) => t.session)).length,
      ...concurrency(turns, live, now),
      engineRetries: calls.filter((c) => c.round > 0 && c.correction === 0).length,
      corrections: calls.filter((c) => c.correction > 0).length,
      providerAttempts: calls.reduce((n, c) => n + c.attempts.length, 0),
      providerTurns: turns.length,
      missingModel: turns.filter((t) => !t.observed?.model).length,
      withoutProviderTurn: timeline.filter((s) => !s.turns.length).length,
      unmatched: timeline.filter((s) => s.sessions.length && !s.requests.length).length,
      skipped: audit.skips.length,
    },
    assessments,
    approvedPlan: audit.plan,
    ...(run.version >= 13
      ? {
          coordination: {
            ...audit.evidence,
            verifiedAfterPlanMs:
              verified && audit.verification.at(-1)?.verdict === "passed"
                ? ms(Date.parse(audit.plan?.approvedAt), Date.parse(audit.verification.at(-1).at))
                : null,
          },
        }
      : {}),
    performance: audit.performance,
    skipped: audit.skips,
    selections: audit.selections,
    verification: audit.verification,
    providers: byProvider(turns),
    steps: timeline,
  };
}
export function report(path, options = {}) {
  return readRuns(path, options, summarize);
}

// Forecast error has a narrower denominator than delivery rate. Failed and
// unplanned requests remain visible even when there is no matching end time.
function coordinationOverview(runs) {
  const rows = new Map();
  for (const r of runs) {
    if (!r.coordination) continue;
    const route = ["team", "solo", "investigate"].includes(r.approvedPlan?.route)
      ? r.approvedPlan.route
      : "unplanned";
    const source = r.workflow && !["agent-ensemble", "team-pilot"].includes(r.workflow) ? "drill" : r.source;
    const key = JSON.stringify([r.version, source, route]);
    if (!rows.has(key))
      rows.set(key, {
        version: r.version,
        source,
        route,
        runs: 0,
        settled: 0,
        verified: 0,
        forecasts: 0,
        timedForecasts: 0,
        absoluteErrorMs: 0,
        investigations: 0,
        followups: 0,
        firstContractFailures: 0,
        generatedInputs: 0,
      });
    const row = rows.get(key);
    const c = r.coordination;
    row.runs++;
    if (["completed", "stopped", "cancelled", "failed", "skipped"].includes(r.status)) row.settled++;
    if (r.verified) row.verified++;
    if (c.forecast) row.forecasts++;
    if (c.forecast && r.verified && nonnegative(c.verifiedAfterPlanMs)) {
      row.timedForecasts++;
      row.absoluteErrorMs += Math.abs(c.forecast.selected * 1000 - c.verifiedAfterPlanMs);
    }
    row.investigations += c.findings.length;
    row.followups += c.adaptation?.added ?? 0;
    row.firstContractFailures += c.contracts.filter(
      (v) => v.stage === "verify-candidate" && v.outcome === "failed"
    ).length;
    row.generatedInputs += c.challenges.reduce((n, v) => n + v.count, 0);
  }
  return [...rows.values()].map(({ absoluteErrorMs, ...row }) => ({
    ...row,
    meanAbsoluteErrorMs: row.timedForecasts ? Math.round(absoluteErrorMs / row.timedForecasts) : null,
  }));
}

// One row per role and last observed provider/model. Earlier failed attempts
// stay in the timeline and in total provider usage. No credit for a team win
// is assigned to an individual model.
export function overview(runs) {
  const groups = new Map();
  for (const r of runs)
    for (const s of r.steps) {
      const last = s.turns.at(-1)?.observed;
      const observed = last?.model ? label(last) : last ? (last.provider ?? "?") + "/?" : "no turn";
      const key = JSON.stringify([s.role, label(s.requested), observed]);
      if (!groups.has(key))
        groups.set(key, {
          role: s.role,
          requested: label(s.requested),
          observed,
          dispatches: 0,
          turns: 0,
          succeeded: 0,
          failed: 0,
          escalated: 0,
          blocked: 0,
          pending: 0,
          elapsedMs: 0,
          timed: 0,
        });
      const g = groups.get(key);
      g.dispatches++;
      g.turns += s.turns.length;
      if (s.failure) g.failed++;
      else if (good(s.outcome)) g.succeeded++;
      else if (s.outcome === "escalate") g.escalated++;
      else if (s.outcome === "blocked") g.blocked++;
      else if (["running", "pending", "unconfirmed", "waiting", "paused"].includes(s.outcome)) g.pending++;
      else g.failed++;
      if (s.ended && s.elapsedMs !== null) {
        g.elapsedMs += s.elapsedMs;
        g.timed++;
      }
    }
  const settled = runs.filter((r) => ["completed", "stopped", "cancelled", "failed", "skipped"].includes(r.status));
  const verified = settled.filter((r) => r.verified);
  const timeline = runs.flatMap((r) => r.steps);
  const turns = timeline.flatMap((s) => s.turns);
  return {
    ensemble: ensembleOverview(runs),
    coordination: coordinationOverview(runs),
    runs: runs.length,
    settled: settled.length,
    verified: verified.length,
    verifiedFirstPass: verified.filter((r) => r.firstPass).length,
    repaired: settled.filter((r) => r.repairs).length,
    agents: {
      dispatches: timeline.length,
      capacityReroutes: runs.reduce((sum, r) => sum + r.counts.capacityReroutes, 0),
      performanceReroutes: runs.reduce((sum, r) => sum + r.counts.performanceReroutes, 0),
      limitChanges: runs.reduce((sum, r) => sum + r.counts.limitChanges, 0),
      queued: runs.reduce((sum, r) => sum + r.counts.queued, 0),
      launched: unique(timeline.flatMap((s) => s.requests.filter((c) => c.mode === "new").map((c) => c.session)))
        .length,
      ran: unique(turns.map((t) => t.session)).length,
      running: unique(
        runs
          .filter((r) => activeStatus(r.status) && !r.ended)
          .flatMap((r) =>
            r.steps.flatMap((s) => s.turns.filter((t) => t.status === "running" && !t.ended).map((t) => t.session))
          )
      ).length,
      providerTurns: turns.length,
      reportedModel: turns.filter((t) => t.observed?.model).length,
      reportedUsage: turns.filter((t) => t.usage).length,
      corrections: runs.reduce((sum, r) => sum + r.counts.corrections, 0),
      retries: runs.reduce((sum, r) => sum + r.counts.engineRetries, 0),
      escalations: runs.reduce((sum, r) => sum + r.escalations, 0),
      creditSwitches: runs.reduce((sum, r) => sum + r.creditSwitches, 0),
      serviceSwitches: runs.reduce((sum, r) => sum + r.recoverySwitches, 0),
    },
    byRole: [...groups.values()].map(({ timed, elapsedMs, ...g }) => ({
      ...g,
      meanMs: timed ? Math.round(elapsedMs / timed) : null,
    })),
  };
}

// Snapshots are replaceable. The authoritative event history lives in T3.
// A later refresh must not append duplicates, clobber other runs or leave
// partial files. Refuse IDs that could redirect writes outside the directory.
export function exportRuns(runs, directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const run of runs) {
    if (!/^[A-Za-z0-9_-]{1,150}$/.test(run.run)) throw Error("Unsafe workflow run ID");
    const temp = join(directory, "." + randomUUID() + ".tmp");
    try {
      writeFileSync(temp, JSON.stringify(run, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, join(directory, run.run + ".json"));
    } finally {
      rmSync(temp, { force: true });
    }
  }
}

function showTimeline(r) {
  console.log(r.run, r.workflow, "v" + r.version, r.started, r.status);
  console.log(
    r.counts.dispatches,
    "dispatches ·",
    r.counts.launched,
    "new sessions ·",
    r.counts.ran,
    "ran ·",
    r.counts.running,
    "running · peak",
    r.counts.peak ?? "?",
    "·",
    r.counts.providerTurns,
    "provider turns"
  );
  console.log(
    "Elapsed",
    seconds(r.elapsedMs),
    "s · approval",
    seconds(r.approvalMs),
    "s · concurrent work",
    seconds(r.counts.parallelMs),
    "s · verified",
    r.verified,
    "· repairs",
    r.repairs
  );
  if (r.ensemble) console.table([ensembleOverview([r])]);
  if (r.approvedPlan) {
    console.log(
      "Plan",
      r.approvedPlan.approval,
      "· source",
      r.source,
      "· competition",
      r.approvedPlan.competition ?? "off",
      "· panel",
      r.approvedPlan.panel
    );
    const policy = r.approvedPlan.capacity;
    if (r.coordination) {
      const { forecast, verifiedAfterPlanMs, findings, contracts, challenges } = r.coordination;
      console.log(
        "Seconds from plan · forecast",
        forecast?.selected ?? "?",
        "· solo estimate",
        forecast?.solo ?? "?",
        "· verified",
        seconds(verifiedAfterPlanMs) ?? "?"
      );
      console.log(
        "Findings",
        findings.length,
        "· shared checks",
        contracts.length,
        "· generated inputs",
        challenges.reduce((n, c) => n + c.count, 0)
      );
    }
    if (policy)
      console.log("Capacity", policy.total, "total ·", policy.adaptive ? "adaptive" : "fixed", policy.providers);
    console.table(
      r.approvedPlan.assignments.map((a, i) => ({
        job:
          a.stage === "integrate"
            ? "lead"
            : a.role === "investigator"
              ? a.stage + (a.conditional ? " (conditional)" : "")
              : "job-" + (i + 1),
        role: a.role,
        after: a.dependsOn.join(", "),
        preferred: label(a.preferred),
        ...a.assessment,
      }))
    );
  } else console.log("No recorded approved plan for this run.");
  const sessionList = unique(r.steps.flatMap((s) => s.sessions));
  for (const s of r.steps) {
    const sessions = s.sessions.map((id) => "#" + (1 + sessionList.indexOf(id))).join(",") || "–";
    const observed = unique(s.turns.map((t) => label(t.observed))).join(", ") || "no turn";
    console.log("\n" + s.started, s.stage, "·", s.role, "·", s.mode ?? "?", sessions, s.trigger ?? "");
    console.log(
      "  " + (s.requestSource === "workflow" ? "Requested" : "Configured"),
      label(s.requested),
      "· observed",
      observed
    );
    console.log(" ", s.failure ?? s.outcome, "·", seconds(s.elapsedMs) ?? "?", "s · turns", s.turns.length);
    const c = s.capacity;
    if (c)
      console.log(
        "  Preferred",
        c.preferred,
        "· provider slots",
        c.occupied + "/" + c.limit,
        "· all slots",
        c.active + "/" + c.total,
        "· queued",
        seconds(c.waitedMs),
        "s"
      );
  }
  const changes = r.performance.filter((p) => p.before !== p.after);
  if (changes.length) console.table(changes);
  if (r.skipped.length) console.table(r.skipped);
  if (r.selections.length)
    console.table(
      r.selections.map((s) => ({
        stage: s.stage,
        option: s.option,
        winner: label(s.winner),
        judge: label(s.judge),
      }))
    );
  if (r.verification.length)
    console.table(
      r.verification.map(({ stage, method, verdict, checks, failed }) => ({
        stage,
        method,
        verdict,
        checks,
        failed,
      }))
    );
  console.log("Session numbers are local to this run. A ? marks a value T3 did not report.");
}
const seconds = (ms) => (ms == null ? null : Math.round(ms / 100) / 10);
if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean" },
      project: { type: "string" },
      run: { type: "string" },
      limit: { type: "string" },
      drills: { type: "boolean" },
      feedback: { type: "string" },
      db: { type: "string" },
      latest: { type: "boolean" },
      summary: { type: "boolean" },
      export: { type: "string" },
      active: { type: "boolean" },
      capacity: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`node pilot-report.mjs [--latest | --run ID] [--project PATH] [--limit N] [--drills]
                       [--summary] [--json] [--export DIRECTORY] [--db PATH]
  Default       Recent Agent Ensemble runs, agent counts, verification and token coverage
  --latest      Most recent matching run with a role and session timeline
  --feedback FILE  Join local human time estimates and checker ratings by run ID
  --active      Currently open workflows, including paused runs and approval waits
  --capacity    Current Agent Ensemble limits and shared slots for this T3 installation
  --run ID      Inspect a full workflow run ID, including stopped runs
  --drills      Include named test workflows in the selection
  --summary     Group dispatch outcomes by role, requested and reported model
  --json        Machine-readable output, including per-turn evidence unless summarized
  --export DIR  Save one private JSON snapshot per matching run, refreshing existing ones`);
    process.exit(0);
  }
  const limit = Number(values.limit ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw Error("Expected --limit 1 to 10000");
  const path = values.db ?? join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "statev2.sqlite");
  if (values.capacity) {
    const defaults = JSON.parse(readFileSync(new URL("./concurrency.json", import.meta.url), "utf8"));
    const file = join(dirname(dirname(resolve(path))), "team-pilot", "concurrency.json");
    let overrides = {};
    try {
      overrides = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const config = { ...defaults, ...overrides, providers: { ...defaults.providers, ...overrides?.providers } };
    if (
      !overrides ||
      typeof overrides !== "object" ||
      Array.isArray(overrides) ||
      Object.keys(overrides).some((k) => !Object.hasOwn(defaults, k)) ||
      ("providers" in overrides &&
        (!overrides.providers || typeof overrides.providers !== "object" || Array.isArray(overrides.providers))) ||
      !Number.isInteger(config.total) ||
      config.total < 1 ||
      config.total > 32 ||
      typeof config.adaptive !== "boolean" ||
      Object.entries(config.providers).some(
        ([id, n]) => !Object.hasOwn(defaults.providers, id) || !nonnegative(n) || n > 32
      ) ||
      !Object.values(config.providers).some(Boolean)
    )
      throw Error("Invalid Agent Ensemble concurrency.json");
    const snapshot = readCapacity(path, config);
    if (values.json) console.log(JSON.stringify(snapshot, null, 2));
    else {
      console.log(
        snapshot.occupied,
        "of",
        snapshot.total,
        "shared slots occupied ·",
        snapshot.adaptive ? "adaptive" : "fixed"
      );
      console.table(snapshot.providers);
      console.log(
        "Available slots share the overall limit. Provider sign-in and remaining credits are not probed."
      );
    }
    process.exit(0);
  }
  const data = report(path, {
    ...values,
    limit: values.latest ? 1 : limit,
    project: values.project && resolve(values.project),
  });
  if (values.feedback) applyFeedback(data, JSON.parse(readFileSync(values.feedback, "utf8")));
  if (values.export) {
    exportRuns(data, resolve(values.export));
    console.error("Saved", data.length, "run snapshots in", resolve(values.export));
  }
  if (!data.length && values.run) {
    console.error("No matching Agent Ensemble run. Use a full ID and include --drills for test workflows.");
    process.exitCode = 1;
  }
  if (values.json) console.log(JSON.stringify(values.summary ? overview(data) : data, null, 2));
  else if (!data.length) console.log("No matching runs.");
  else if (values.summary) {
    const { byRole, agents, ensemble, coordination, ...totals } = overview(data);
    if (ensemble.runs) console.table([ensemble]);
    if (coordination.length) console.table(coordination);
    console.table([totals]);
    console.table([agents]);
    console.table(byRole);
    console.log(
      "Succeeded describes the agent step. Verification applies to the integrated run. A ? means unknown."
    );
  } else {
    if (values.run || values.latest || values.active) data.forEach(showTimeline);
    else
      console.table(
        data.map((r) => ({
          run: r.run,
          v: r.version,
          route: r.route,
          status: r.status,
          verified: r.verified,
          seconds: seconds(r.elapsedMs),
          workers: r.counts.plannedWorkers,
          calls: r.counts.dispatches,
          launched: r.counts.launched,
          ran: r.counts.ran,
          running: r.counts.running,
          peak: r.counts.peak,
          turns: r.counts.providerTurns,
          retries: r.counts.engineRetries,
          fixes: r.repairs,
          switches: r.creditSwitches + r.recoverySwitches,
          expert: r.escalations,
        }))
      );
    console.table(data.flatMap((r) => r.providers.map((p) => ({ run: r.run.slice(0, 10), ...p }))));
    console.log(
      "Workers are approved specialist assignments. Launched counts new sessions. Ran and peak use observed provider turns. Tokens cover complete reports only."
    );
    if (
      data.some(
        (r) => r.counts.unmatched || r.counts.withoutProviderTurn || r.counts.providerTurns > r.counts.timedTurns
      )
    )
      console.log(
        "Some activity has incomplete evidence. Inspect counts and steps with --json before drawing conclusions."
      );
  }
}
