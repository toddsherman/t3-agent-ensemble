// The journal format is independent of T3's immutable workflow replay version.
// A release may read format 1 only while its approval and recovery semantics agree.
import { createHash } from "node:crypto";

export const release = 21;
export const format = 1;
export const current = Object.freeze({
  prefix: "agent-ensemble/continuity/1/", tag: "ae-continuity-1-", key: "ensemble-continuity-1-recover-",
});
export const legacy = Object.freeze({
  prefix: "agent-ensemble/v20/", tag: "ae20-", key: "ensemble-v20-recover-",
});
export const readers = [current, legacy];
export const pendingReason = "Ensemble recovery pending: actionable interruption";
const v20Routes = "dc1b8744953f9ece51467be4477f23d09560da86afbe8541e7aba29ae9419c5e";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = /^[0-9a-f]{32}$/;
const validList = (v) => Array.isArray(v) && v.every(x => typeof x === "string" && x.length) && new Set(v).size === v.length;

// Exclude only mutable monitor/lease/link metadata. Sort keys because SQL storage
// does not promise insertion order. No project contents go into the public audit.
function evidence(saved) {
  return Object.keys(saved).filter(k => !/^(?:terminal$|successor$|monitor$|migrationReview$|live\.|activity\.)/.test(k))
    .sort().map(k => [k, hash(saved[k])]);
}
export function checkpoint(run, saved, terminal, routeDigest, writer = release) {
  const header = { format, writer, run, routeDigest };
  return { ...header, digest: hash([header, terminal, evidence(saved)]) };
}

// Validate twice, once before scheduling and once on the receiving side. A
// missing modern receipt can never be interpreted as a legacy checkpoint.
export function readCheckpoint({ run, saved, reader, routes, now, target = release }) {
  const fail = reason => ({ ok: false, reason });
  try {
    const { terminal: end, approved: plan, eligible, request } = saved;
    if (!readers.includes(reader) || !id.test(run.id) || run.workflow !== "agent-ensemble" ||
        !run.tags.includes(reader.tag + run.id) || run.status !== "stopped" || run.detail !== pendingReason ||
        !end?.eligible || end.outcome !== "stopped" || !end.input || end.input.source || end.input.batch ||
        saved.delivery || !plan || !eligible) return fail("ineligible-parent");
    let writer = 20;
    if (reader === legacy) {
      if (Object.hasOwn(end, "continuity") || routes !== v20Routes) return fail("unsupported-legacy-policy");
    } else {
      const { continuity, ...body } = end;
      writer = continuity?.writer;
      if (continuity?.format !== format || !Number.isSafeInteger(writer) || writer < 21 || writer > target ||
          !run.tags.includes("ae-writer-" + writer)) return fail("unsupported-format");
      if (routes !== continuity.routeDigest) return fail("route-change");
      if (continuity.run !== run.id || checkpoint(run.id, saved, body, routes, writer).digest !== continuity.digest)
        return fail("changed-evidence");
    }
    const { resumeFrom, ...original } = request.input;
    if (hash(original) !== hash(end.input) || (resumeFrom ?? null) !== plan.parent ||
        !id.test(plan.objective) || (plan.depth === 0 ? plan.objective !== run.id || !!plan.parent : !id.test(plan.parent)) ||
        hash(request.limits) !== hash(plan.limits) || hash(request.recovery) !== hash(plan.recovery) ||
        plan.scope !== hash([plan.goal,plan.plan,plan.policy,plan.capacity,plan.limits,plan.recovery]) ||
        plan.authority?.plan !== plan.scope || plan.authority.reviewed !== plan.reviewed ||
        !id.test(plan.authority.source) || typeof plan.reviewed !== "boolean" ||
        plan.authority.limits?.maxDispatches !== plan.limits.maxDispatches || plan.authority.limits.until !== plan.limits.until ||
        plan.authorized !== (plan.recovery.allowSuccessor !== false && (plan.reviewed || plan.recovery.allowSuccessor === true)))
      return fail("approval-mismatch");
    const { attempts, helpers } = end.spent;
    const { maxDispatches, maxSpecialists, until } = plan.limits;
    const { successors } = plan.recovery;
    if (![now, maxDispatches, maxSpecialists, until, successors, plan.depth].every(Number.isSafeInteger) ||
        !validList(attempts) || !validList(helpers) || helpers.length > maxSpecialists ||
        attempts.length >= maxDispatches || attempts.length !== eligible.used ||
        (until !== 0 && now >= until) || plan.depth < 0 || plan.depth >= successors ||
        eligible.depth !== plan.depth || eligible.remaining !== successors - plan.depth) return fail("invalid-budget");
    if (!end.strategy?.change || end.strategy.cause !== eligible.cause ||
        hash(eligible.strategy) !== hash(end.strategy) || hash(saved["recoveryPlan." + plan.depth]) !== hash(end.strategy))
      return fail("strategy-mismatch");
    return { ok:true, writer, target, format, legacy: reader === legacy };
  } catch {
    return fail("incomplete-checkpoint");
  }
}

// CLI projections have a version but no trusted private store. Only a completed
// engine-side link audit can establish a cross-version handoff.
export function linkedReceipt(parent, child, audit) {
  if (audit?.parent !== parent.runId || !Number.isSafeInteger(parent.version) || !Number.isSafeInteger(child.version)) return false;
  if (parent.version === child.version && parent.version <= 20) return true;
  return parent.version >= 20 && child.version >= Math.max(parent.version,21) && child.version <= release &&
    audit.format === format && audit.writer === parent.version && audit.target === child.version;
}
