// Only a manually selected pair can become field evidence. Never infer comparable
// scope from a title, prompt, estimated complexity or two nearby timestamps.
import { summary } from "./summary.mjs";
import { phaseTime } from "./phase-time.mjs";
import { phaseUsage } from "./phase-usage.mjs";
import { providerUsage } from "./provider-usage.mjs";
import { providerTime } from "./provider-time.mjs";

const counter = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const choice = (s, values) => (values.includes(s) ? s : null);
const methods = ["pinned", "independent-agent", "panel", "pinned+panel"];

function profile(run) {
  // Use the most demanding assessment in the approved plan. An integrator's
  // estimate alone can hide a high-risk worker, or vice versa.
  const jobs = run.approvedPlan?.assignments;
  if (!Array.isArray(jobs) || !jobs.length) return null;
  const axes = { difficulty: ["routine", "complex"], risk: ["contained", "high"], confidence: ["high", "low"] };
  const values = {};
  for (const [k, options] of Object.entries(axes)) {
    const levels = jobs.map((j) => options.indexOf(j.assessment?.[k]));
    if (levels.includes(-1)) return null;
    values[k] = options[Math.max(...levels)];
  }
  return values;
}

function observation(run, spans) {
  const e = run.ensemble;
  const counts = run.counts;
  const data = summary(run, spans, null);
  return {
    route: choice(run.route, ["solo", "investigate", "team", "undecided"]),
    status: choice(run.status, ["completed", "stopped", "failed", "cancelled", "skipped"]),
    assessment: profile(run),
    verification: choice(run.verification?.at(-1)?.method, methods),
    version: counter(run.version),
    oversight: choice(e?.oversight, ["off", "risk", "always"]),
    ...data,
    approvalMs: counter(run.approvalMs),
    firstPass: typeof run.firstPass === "boolean" ? run.firstPass : null,
    dispatches: counter(counts?.dispatches),
    launched: counter(counts?.launched),
    ran: counter(counts?.ran),
    peak: counter(counts?.peak),
    parallelMs: counter(counts?.parallelMs),
    missingModel: counter(counts?.missingModel),
    capacityReroutes: counter(counts?.capacityReroutes),
    performanceReroutes: counter(counts?.performanceReroutes),
    queueMs: counter(counts?.queueMs),
    creditSwitches: counter(run.creditSwitches),
    serviceSwitches: counter(run.recoverySwitches),
    corrections: counter(counts?.corrections),
    retries: counter(counts?.engineRetries),
    warnings: counter(e?.warnings),
    consultations: counter(e?.recruited),
    timeByPhase: phaseTime(run),
    usageByPhase: phaseUsage(run),
    usageByProvider: providerUsage(run),
    timeByProvider: providerTime(run),
  };
}

export function fieldPair(a, b, { soloSpans, teamSpans, comparable = false } = {}) {
  if (
    !a?.projectKey ||
    a.projectKey !== b?.projectKey ||
    !a.run ||
    !b.run ||
    a.run === b.run ||
    ![a, b].every((r) => ["agent-ensemble", "team-pilot"].includes(r.workflow) && r.ended)
  )
    throw Error("Select two different settled Agent Ensemble runs in the same project.");
  const solo = observation(a, soloSpans);
  const team = observation(b, teamSpans);
  const reasons = [];
  if (comparable !== true) reasons.push("scope-unconfirmed");
  if (solo.route !== "solo" || team.route !== "team") reasons.push("route-mismatch-or-missing");
  if (!solo.version || solo.version !== team.version) reasons.push("version-mismatch-or-missing");
  if (!solo.assessment || !team.assessment) reasons.push("assessment-missing");
  else
    for (const key of ["difficulty", "risk", "confidence"])
      if (solo.assessment[key] !== team.assessment[key]) reasons.push(key + "-mismatch");
  if (!solo.verification || solo.verification !== team.verification) reasons.push("verification-mismatch-or-missing");
  if (!solo.delivery.verified || !team.delivery.verified) reasons.push("unverified-delivery");
  const matched = reasons.length === 0;
  const elapsed = matched && solo.delivery.elapsedMs !== null && team.delivery.elapsedMs !== null;
  const timed = solo.attention.activeMs !== null && team.attention.activeMs !== null;
  if (matched && timed) team.savedMs = solo.attention.activeMs - team.attention.activeMs;
  return {
    matched,
    reasons,
    timed,
    elapsedDifferenceMs: elapsed ? solo.delivery.elapsedMs - team.delivery.elapsedMs : null,
    solo,
    team,
  };
}
