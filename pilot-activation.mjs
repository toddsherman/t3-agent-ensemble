#!/usr/bin/env node
// Explicit one-off requests or project enrollment. Never commit a project file.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { activity, decisionCards } from "./lib/activity.mjs";

import { release, linkedReceipt } from "./lib/continuity.mjs";

const marker = "<!-- agent-ensemble:begin -->";
const priorBlock =
  [
    marker,
    "## Agent Ensemble for this project",
    "",
    "For my top-level T3 chat requests to implement, fix or test code in this enrolled checkout, I am requesting the installed agent-ensemble workflow by default. Honor an explicit opt-out or a different requested workflow. Answer questions, research, planning and reviews directly.",
    "",
    "Never apply this instruction inside a workflow, worktree, delegated task, automated resume or nested assignment. Never enable enrollment yourself. If the local helper is absent or status reports disabled, use ordinary chat.",
    "",
    'From the project root run `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" status`. When ready, pass the agreed coding goal as plain text on stdin to `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" start REQUEST_KEY`. Use a fresh alphanumeric or hyphenated key per user request and reuse it on retry. Keep credentials and private records out of the goal.',
    "",
    "Use the returned run for follow-up. Present the workflow's editable plan, respect approvals, and check the final independent verdict. Do not also implement the request in chat. If enrolled but blocked, explain why and leave existing edits in place.",
    "<!-- agent-ensemble:end -->",
  ].join("\n") + "\n";
// Exact matches only. An earlier enrollment can be disabled without rewriting user edits.
const v15Block = priorBlock.replace(
  "Use the returned run for follow-up.",
  "Follow the returned run in this chat with the helper command `watch RUN_ID CURSOR`. Keep following through bounded automatic retries. Share its direct link, material progress and the final verification result. Pause for real approvals or blockers. Never restart a terminal run."
);
const v16Block = v15Block.replace(
  "Never restart a terminal run.",
  "Follow a linked, workflow-authorized successor via its returned run ID. Never duplicate work or bypass an approval, hold, cancellation or limit."
);
const v17Block = v16Block.replace(
  "Pause for real approvals or blockers.",
  "For a plan decision, nested permission request or genuine blocker, send the workflow link and explain the decision needed. Never approve on the user's behalf. Follow independent work and automatic recovery without requesting a manual restart."
);
const v18Block = v17Block.replace("Follow independent work and automatic recovery without requesting a manual restart.",
  "Track the approved objective through linked runs. Follow queued, resumed and independent work. Report material milestones once. Include what was preserved, why recovery is blocked and the recommended decision when human action is needed.");
const block = v18Block + " For each new nested request include the workflow link, step, decision, waiting impact and whether other work is active. Expiration is not a decision. Keep following through bounded permission reconciliation.";
const knownBlocks = [block, v18Block, v17Block, v16Block, v15Block, priorBlock].flatMap((b) => [
  b,
  b.replaceAll("Agent Ensemble", "Team Pilot").replaceAll("agent-ensemble", "team-pilot"),
]);
class ActivationError extends Error {}
const fail = (message) => {
  throw new ActivationError(message);
};
// The CLI exposes prompts, messages and provider errors. Keep them out of chat
// receipts. Watching never signals an approval, sends a turn or starts a run.
const validRun = /^[a-f0-9]{32}$/;
const safeId = /^[a-zA-Z0-9:_-]{1,160}$/;
function link(runId) {
  try {
    const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
    const env = readFileSync(join(home, "userdata", "environment-id"), "utf8").trim();
    if (safeId.test(env)) return "/workflows?" + new URLSearchParams({ env, run: runId });
  } catch {}
  return null;
}
function blocker(detail) {
  if (/budget (reached|exhausted)|spending limit|deadline reached/i.test(detail)) return "execution limit";
  if (/permission recovery allowance exhausted/i.test(detail)) return "permission recovery limit";
  if (/permission expired/i.test(detail)) return "expired permission, no active decision";
  if (/permission (denied|cancelled)/i.test(detail)) return "operation declined or cancelled";
  if (/settled permission|permission (unresolved|unconfirmed|delivering)/i.test(detail)) return "permission delivery unresolved";
  if (/permission|approval|authoriz|denied|declined/i.test(detail)) return "permission or approval required";
  if (/capabilit|no verified (path|route)|no eligible execution/i.test(detail)) return "required capability unavailable";
  if (/timed out|timeout|stalled/i.test(detail)) return "assignment timed out";
  if (/memory pressure|resource exhaustion/i.test(detail)) return "insufficient resources";
  if (/recovery (limit|attempts exhausted)/i.test(detail)) return "recovery limit";
  if (/correction attempts exhausted/i.test(detail)) return "correction limit";
  if (/protected fields/i.test(detail)) return "changed protected fields";
  if (/handoff|packet|payload|prompt|expanding quotes/i.test(detail)) return "assignment evidence delivery";
  if (/prerequisite|baseline|seal|milestone/i.test(detail)) return "prerequisite evidence unavailable";
  if (/scope|owner|referral/i.test(detail)) return "assignment boundary review";
  if (/invalid pre-commit checkpoint/i.test(detail)) return "checkpoint rejected";
  if (/checker stopped|unaddressed checker/i.test(detail)) return "checker intervention";
  if (/changed|moved|stale|dirty/i.test(detail)) return "project or source changed";
  if (/verification|failed check/i.test(detail)) return "verification";
  if (/no eligible|cooldown|provider unavailable/i.test(detail)) return "provider unavailable";
  if (/recovery failed/i.test(detail)) return "turn recovery failed";
  return "inspect workflow details";
}
// Only closed vocabulary and counts may cross into the originating chat.
// Details, commands and evidence remain in the run and its linked agent steps.
function recoveryProgress(steps, count) {
  const diagnoses = steps.filter((s) => s.name.startsWith("audit.diagnosis."));
  const known = new Set(["approval", "approval-expired", "denied", "capability", "planning", "tool",
    "resource", "timeout", "transport", "submission", "outage", "stalled", "repeated", "productive",
    "resume", "extend", "continuation", "fresh", "reassign", "subdivide", "replan", "diagnose",
    "specialist", "handoff", "report", "fallback", "stop", "blocked", "preserve", "escalate",
    "permission", "use-finding", "permission-denied", "permission-cancelled", "permission-approved",
    "permission-delivery-failed", "permission-unconfirmed", "permission-delivering", "permission-pending",
    "scope-mismatch","oversized-prompt","missing-prerequisite","missing-handoff","empty-continuation",
    "authorization-delivery","phase-conflict","security-restriction","resources-exhausted","split","diagnosis",
    "reissue", "continue", "wait"]);
  const categories = (field) => [...new Set(diagnoses.map((s) => s.result?.[field]).filter((v) => known.has(v)))];
  return {
    diagnoses: diagnoses.length,
    causes: categories("cause"),
    strategies: categories("strategy"),
    reroutedAssignments: count("rerouted"),
    subdivisions: count("subdivision"),
    advisoryFallbacks: count("advisory", (v) => v?.status === "fallback"),
    exhaustedRecoveries: count("recovered", (v) => v?.status === "exhausted"),
    capabilityGaps: count("preflight", (v) => Array.isArray(v?.missing) ? v.missing.length > 0 : v?.missing > 0),
    restoredCheckpoints: count("restored"),
  };
}
function exactCoverage(verification, report, delivery) {
  return delivery.checks === report.checks.length &&
    verification.criteria?.length === delivery.criteria &&
    verification.covered.every((item, i) => item.criterion === verification.criteria[i] &&
      item.commands.every((command) => report.checks.some((check) => check.command === command &&
        (check.criteria?.includes(i + 1) ?? delivery.criteria === 1))));
}
function receipt({ run, steps }, expected) {
  if (
    !validRun.test(run?.runId) ||
    (expected && run.runId !== expected) ||
    run.workflow !== "agent-ensemble" ||
    !Array.isArray(steps) ||
    !["running", "waiting", "paused", "completed", "stopped", "skipped", "cancelled"].includes(run.status)
  )
    fail("Unexpected workflow receipt. Check the original run in T3 before proceeding.");
  const { runId, status } = run;
  const running = steps.filter((s) => s.status === "running");
  const completed = steps.filter((s) => s.status === "completed");
  const count = (prefix, predicate = () => true) =>
    completed.filter((s) => s.name.startsWith("audit." + prefix + ".") && predicate(s.result)).length;
  const approval = running.find((s) => s.kind === "ask");
  const agents = running.filter((s) => s.kind === "agent");
  const requests = ["running", "waiting"].includes(status)
    ? agents.map((s) => ({ ...activity(runId, s.name), stage: s.name })).filter((v) => v.pending)
    : [];
  const pending =
    status === "stopped" &&
    ((run.version === 16 && run.detail === "Ensemble recovery pending: provider outage") ||
      (Number.isSafeInteger(run.version) && run.version>=17 && run.version<=release && run.detail === "Ensemble recovery pending: actionable interruption")) &&
    count("pending") > 0;
  const delivery = completed.find((s) => s.name === "audit.delivery.final")?.result;
  const approved = completed.find((s) => s.name === "audit.plan")?.result;
  const assessment=completed.find(s=>s.name==="audit.unfinished")?.result;
  const states=Array.isArray(assessment?.states)?assessment.states:[];
  const items=new Map();
  for(const s of completed)if(s.name.startsWith("audit.items.") && /^worker-\d+$/.test(s.result?.stage) && Number.isSafeInteger(s.result?.count))items.set(s.result.stage,s.result.count);
  const action = pending
    ? "follow"
    : ["stopped", "cancelled", "skipped", "completed"].includes(status)
      ? "ended"
      : approval || requests.length
        ? "approval"
        : status === "paused" && !run.resumesAt
          ? "attention"
          : "follow";
  const report = run.result?.verification?.reports?.at(-1);
  const sha = run.result?.candidate?.commit;
  const verified =
    status === "completed" &&
    report?.status === "passed" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) &&
    report.commit === sha &&
    (run.version < 16 ||
      (delivery?.verified === true &&
        delivery.commit === sha &&
        delivery.criteria > 0 &&
        report.checks?.length > 0 &&
        report.checks.every((c) => c.result === "passed" && (run.version<18 || (typeof c.command==="string" && !!c.command.trim() && typeof c.evidence==="string" && !!c.evidence.trim()))) &&
        run.result.verification.covered?.length === delivery.criteria &&
        run.result.verification.covered.every((c) => c.commands?.length > 0) &&
        (run.version < 17 || exactCoverage(run.result.verification, report, delivery))));
  const env=link(runId)?.match(/env=([^&]+)/)?.[1];
  const safeStage=(name)=>/^(?:worker-\d+|integrate|recheck-integration|verify-candidate|verify-repair|plan|revise-plan|investigate-\d+|challenge-\d+|prepare-[a-z0-9-]{1,68}|milestone-\d+-[a-z0-9-]{1,68}|repair-(?:integration|implementation|component|tests|accessibility|performance|documentation|migration|job-\d+))(?:-(?:\d+|fix|check|base|diff|permission|resume|repaired|validate|partial|option|replan|recover|continue|extend|diagnose|fresh|backup|correct|panel|judge|isolate|release|independent|items|final|adjust|compact|graph|expert|refer|source|owner|receipt|clearance|retry))*$/.test(name);
  const cards=run.version>=20?decisionCards(runId,new Map(steps.filter(s=>s.kind==="agent"&&safeStage(s.name)).map(s=>[s.name,{
    env,thread:s.threadId,local:!s.environmentId||s.environmentId===env,live:requests.some(v=>v.stage===s.name)
  }]))):[];
  const data = {
    runId,
    ...(cards.length?{permissionEvents:cards}:{}),
    link: link(runId),
    status,
    action,
    ...(action === "approval"
      ? {
          request: ["approve-plan", "approve-revised-plan"].includes(approval?.name)
            ? approval.name
            : requests.length ? "agent-permission" : "review in T3",
          ...(requests.length ? {
            pendingRequests: requests.reduce((n,r)=>n+(r.requestCount||1),0),
            ...(run.version>=19?{
              requestRevision:createHash("sha256").update(JSON.stringify(requests.map(v=>v.requestKey).sort())).digest("hex").slice(0,16),
              decision:"Review each pending operation in T3. Allow it only if it matches the approved scope, or decline it.",
              waitingImpact:"Affected steps wait for permission. A timeout can require a fresh request.",
              otherActiveSteps:Math.max(0,agents.length-requests.length),
            }:{}),
            requestKinds: [...new Set(requests.flatMap((v) => v.requestKinds??[v.requestKind]))].sort(),
            requestSteps: requests.map((v) => v.stage).filter(safeStage),
          } : {}),
        }
      : {}),
    ...(status === "paused" && run.resumesAt && Number.isFinite(Date.parse(run.resumesAt))
      ? { resumesAt: new Date(run.resumesAt).toISOString() }
      : {}),
    ...(pending ? { awaitingSuccessor: true } : {}),
    ...(action === "attention" || (status === "stopped" && !pending) ? { reason: blocker(run.detail) } : {}),
    activeAgents: agents.length,
    completedAgentSteps: completed.filter((s) => s.kind === "agent").length,
    ...(run.version >= 15
      ? {
          acceptedCommits: count("accepted", (v) => v?.kind === "commit"),
          acceptedCheckpoints: count("accepted", (v) => v?.kind === "checkpoint"),
          recoveryRequests: count("recovery"),
          correctedReports: count("corrected"),
          resumedTurns: count("recovered", (v) => v?.status === "returned"),
        }
      : {}),
    ...(run.version >= 16
      ? {
          repairedAssignments: count("resolved"),
          targetedRepairs: count("repair"),
          finalRepairs: count("finalRepair"),
          disqualifiedCandidates: count("disqualified"),
          inheritedCommits: count("inherited"),
          ...(approved?.assignments
            ? {
                remainingWorkers: Math.max(
                  0,
                  approved.assignments.filter((x) => /^worker-/.test(x.stage)).length -
                    count("accepted", (v) => v?.kind === "commit") -
                    count("inherited")
                ),
              }
            : {}),
          ...(verified ? { criteria: delivery.criteria, checks: delivery.checks } : {}),
        }
      : {}),
    ...(run.version >= 17 ? recoveryProgress(completed, count) : {}),
    ...(run.version>=19 ? {
      settlingPermissions:running.filter(s=>s.name.startsWith("permission-wait-")).length,
      permissionContinuations:count("recovered",v=>typeof v?.kind==="string"&&v.kind.startsWith("permission-")&&v.status==="returned"),
      preservedPartials:completed.filter(s=>s.name.startsWith("save.partial.")).length,
    }:{}),
    ...(run.version>=18 ? {
      queueWaits:running.filter(s=>s.name.startsWith("capacity-wait.")).length,
      reviewedItems:[...items.values()].reduce((n,v)=>n+v,0),
      isolatedRepairs:count("resolved",v=>v?.isolated===true),
      clarifications:completed.find(s=>s.name==="audit.execution.contract")?.result?.clarified|0,
      ...(states.length?{assessment:Object.fromEntries(["protected","queued","dependent","recoverable","exhausted","accepted"].map(k=>[k,states.filter(r=>r?.state===k).length]))}:{}),
    }:{}),
    ...(status === "completed"
      ? { verified, ...(verified ? { commit: sha } : { reason: "independent verification incomplete" }) }
      : {}),
  };
  return { ...data, cursor: createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16) };
}
function watch(runId, cursor) {
  if (!validRun.test(runId) || (cursor !== undefined && !/^[0-9a-f]{16}$/.test(cursor)))
    fail("Use watch RUN_ID [CURSOR]");
  const until = Date.now() + 25000;
  for (let attempt = 0; attempt < 6; attempt++) {
    const output = execFileSync("t3", ["workflow", "show", runId, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const snapshot = JSON.parse(output);
    let data = receipt(snapshot, runId);
    if (data.awaitingSuccessor) {
      const read = (args) =>
        JSON.parse(
          execFileSync("t3", ["workflow", ...args, "--json"], {
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf8",
            timeout: 15000,
            maxBuffer: 16 * 1024 * 1024,
          })
        );
      const list = read(["list", "--tag", "from-" + runId, "--limit", "5"]);
      const children = list.filter(
        (r) => r.workflow === "agent-ensemble" && validRun.test(r.runId) && r.runId !== runId
      );
      if (children.length === 1) {
        const child = read(["show", children[0].runId]);
        const bound = child.run.version === children[0].version && child.steps.some(
          (s) => s.name === "audit.linked.parent" && s.status === "completed" &&
            linkedReceipt(snapshot.run,child.run,s.result)
        );
        if (bound) data = { ...receipt(child, children[0].runId), predecessor: runId, ...(child.run.version!==snapshot.run.version?{handoff:{from:snapshot.run.version,to:child.run.version}}:{}), predecessorLink: data.link, ...(data.assessment ? {predecessorAssessment:data.assessment}:{}) };
        else if (["cancelled", "skipped", "stopped"].includes(child.run.status))
          data = { ...data, action: "attention", reason: "successor could not resume safely" };
      }
      if (
        data.runId === runId && data.awaitingSuccessor &&
        (children.length > 1 || Date.now() - Date.parse(snapshot.run.endedAt) > 5 * 60000)
      )
        data = { ...data, action: "attention", reason: "check supervisor status" };
    }
    if (!["follow","approval"].includes(data.action) || data.cursor !== cursor || Date.now() >= until || attempt === 5)
      return console.log(JSON.stringify(data));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  }
}

function main() {
  const [command, key, ...extra] = process.argv.slice(2);
  if (command === "watch" && extra.length <= 1) return watch(key, extra[0]);
  const launch = command === "start" || command === "once";
  if (
    (!launch && !["enable", "disable", "status"].includes(command)) ||
    extra.length ||
    (launch ? !/^[A-Za-z0-9-]{1,96}$/.test(key ?? "") : key !== undefined)
  )
    fail("Use enable, status, disable, start REQUEST_KEY or once REQUEST_KEY from a repository root");
  const project = realpathSync(process.cwd());
  const git = (...args) =>
    execFileSync("git", ["--no-optional-locks", ...args], {
      cwd: project,
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    if (git("rev-parse", "--show-prefix") || git("rev-parse", "--is-inside-work-tree") !== "true")
      fail("Use the Git project root");
  } catch {
    fail("Run Agent Ensemble from the root of a Git project registered in T3");
  }
  const mainCheckout =
    realpathSync(git("rev-parse", "--absolute-git-dir")) ===
    realpathSync(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  const clean = () => !git("status", "--porcelain");
  const tag = createHash("sha256").update(project).digest("hex");
  if (!mainCheckout && command !== "status") fail("Use the main checkout only");
  const submit = () => {
    if (!clean()) fail("Agent Ensemble requires a clean project root. Leave existing edits in place.");
    try {
      git("rev-parse", "--verify", "--quiet", "HEAD^{commit}");
    } catch (error) {
      if (error.status === 1) fail("Agent Ensemble needs a Git project with an initial commit");
      throw error;
    }
    const goal = readFileSync(0, "utf8").trim();
    if (!goal || goal.length > 24000 || goal.includes("\0")) fail("Expected a plain-text coding request on stdin");
    const originThread = process.env.T3CODE_THREAD_ID?.trim();
    const output = execFileSync(
      "t3",
      [
        "workflow",
        "start",
        "agent-ensemble",
        "--key",
        "project-" + tag + "-" + key,
        "--input",
        JSON.stringify({
          project,
          goal,
          strategy: "auto",
          confirmPlan: true,
          ...(originThread && safeId.test(originThread) ? { originThread } : {}),
        }),
        "--json",
      ],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 30000 }
    );
    return console.log(JSON.stringify(receipt(JSON.parse(output))));
  };
  // An explicit invocation needs no enrollment and never edits the checkout.
  if (command === "once") return submit();
  const path = join(project, "AGENTS.md"),
    stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024))
    fail("Expected a regular AGENTS.md under 1 MiB");
  const before = stat ? readFileSync(path, "utf8") : "";
  if (before.includes("\uFFFD") || before.includes("\0")) fail("Expected UTF-8 instructions");
  const count = before.match(/<!-- (?:agent-ensemble|team-pilot):begin -->/g)?.length ?? 0;
  const ends = before.match(/<!-- (?:agent-ensemble|team-pilot):end -->/g)?.length ?? 0;
  const original = knownBlocks.find((b) => before.includes(b)) ?? block;
  const managed = count === 1 && ends === 1 && before.includes(original);
  const field = "teamPilot.activation";
  let value = "";
  try {
    value = git("config", "--local", "--get", field);
  } catch (e) {
    if (e.status !== 1) throw e;
  }
  const enabled = mainCheckout && managed && value === tag;
  if (command === "status")
    return console.log(
      !enabled ? "disabled" : clean() ? "ready" : "blocked · commit or resolve existing changes first"
    );
  if (command === "start") {
    if (!enabled) fail("Automatic starts require project enrollment");
    return submit();
  }
  if (value && value !== tag) fail("A different checkout owns the local enrollment");
  if (command === "disable" && value) git("config", "--local", "--unset-all", field);
  if ((count || ends) && !managed) fail("The instruction block was edited. Preserve it for manual review");
  if (command === "enable" && !managed && !clean()) fail("Resolve existing changes before enabling");
  if (command === "enable" && !managed) {
    const suffix = (before ? "\n\n" : "") + block;
    writeFileSync(path, suffix, { flag: stat ? "a" : "wx", mode: 0o644 });
  }
  if (command === "enable") git("config", "--local", field, tag);
  if (command === "disable" && managed) {
    const after = before.replace(before.includes("\n\n" + original) ? "\n\n" + original : original, "");
    if (after === "") rmSync(path);
    else {
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, after, { flag: "wx", mode: stat.mode & 0o777 });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    }
  }
  console.log(
    command === "enable"
      ? "Enrolled. Review and commit any instruction changes before starting."
      : "Disabled. Review any project instruction changes."
  );
}
try {
  main();
} catch (e) {
  // Child errors may contain argv including a private goal.
  console.error(
    e instanceof ActivationError
      ? e.message
      : "Git or T3 command failed. Check project and workflow status before retrying with the same key."
  );
  process.exitCode = 1;
}
