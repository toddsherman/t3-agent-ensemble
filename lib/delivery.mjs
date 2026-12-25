// Pure decisions. Only typed receipts can authorize a retry. Reviewer text is data.
import { createHash } from "node:crypto";
const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const retry = new Set(["oversized-prompt","scope-mismatch","missing-prerequisite","missing-handoff","empty-continuation","authorization-delivery","diagnosis","timeout","tool","transport","resource","capability","planning","outage","evidence","permission-expired","permission-delivery","phase-conflict","incomplete-report"]);
export function disposition(a, {head, owned = [], artifacts = [], immutable = false} = {}) {
  if (a.kind === "restriction" || a.category==="authorization") return "authorization";
  if (a.kind === "missing-evidence") return a.verdict==="block"?"blocked":"evidence";
  if (a.verdict === "clear") {
    // A positive label cannot erase a contradictory safety objection, even
    // when a second flag claims an isolated correction is complete.
    if(a.category==="safety" || a.kind==="unsafe-code")return "safety";
    if(a.category==="scope")return "scope";
    if(a.scopeRequest || a.category || a.kind || a.preventive || a.finding?.trim() || a.regression?.trim() || a.files?.length || a.artifact)
      return "blocked";
    return "clear";
  }
  const localized = !!a.regression?.trim() && a.files?.length && a.files.every(f=>owned.includes(f));
  if (a.category === "defect" && a.regression && a.files?.length) return head ? "repair" : "defect";
  if (a.verdict === "block") return "blocked";
  if (a.category === "safety") {
    if (!head && a.preventive && a.regression) return "prevent";
    return a.kind === "unsafe-code" && localized && !immutable ? "quarantine" : "safety";
  }
  if (a.category === "scope") {
    if (!head && a.preventive && a.regression) return "prevent";
    if (!head && a.kind === "ownership" && artifacts.some(x=>x.path===a.artifact)) return "clarify";
    if (head && ["procedure","improvement"].includes(a.kind) && localized && !immutable) return "reconcile";
    return "scope";
  }
  return head ? "blocked" : "warning";
}
// Clause-level conflicts are only auto-resolved for declared outputs or a
// shared aggregate emitted by disjoint shards. Never infer new tracked paths.
export function contractFor(plan) {
  const jobs=plan.jobs, norm=f=>f.normalize("NFC").toLowerCase();
  const writers=new Map(jobs.flatMap((j,i)=>j.files.map(f=>[norm(f),i])));
  const outputs=new Map(), revisions=[];
  for (const a of plan.artifacts??[]) {
    const k=norm(a.path), owner=writers.get(k)??"integrate";
    if (outputs.has(k) || (a.owner!=="integrate" && !writers.has(norm(a.owner))) ||
        (a.owner==="integrate" ? "integrate" : writers.get(norm(a.owner)))!==owner)
      return {error:"Artifact owner disagrees with approved file ownership or is duplicated"};
    outputs.set(k,{path:a.path,owner});
  }
  const patterns=/\b(?:emit|produce|generate|write|assemble|create)\s+(?:the\s+)?[`"']?([\w./-]+\.[a-z0-9]{1,12})\b/ig;
  const claims=new Map();
  jobs.forEach((j,i)=>{
    for (const m of (j.task+"\n"+j.verify).matchAll(patterns)) {
      const path=m[1], k=norm(path);
      if (!claims.has(k)) claims.set(k,{path,owners:new Set()});
      claims.get(k).owners.add(i);
    }
  });
  for (const [k,{path,owners}] of claims) {
    const assigned=writers.get(k);
    if (!outputs.has(k) && assigned!=null && [...owners].some(i=>i!==assigned))
      outputs.set(k,{path,owner:assigned});
    if (!outputs.has(k) && owners.size>1 && [...owners].every(i=>/\b(?:shard|partition|slice)\b/i.test(jobs[i].task)))
      outputs.set(k,{path,owner:"integrate"});
    if (outputs.has(k)) for (const i of owners) if (outputs.get(k).owner!==i)
      revisions.push({worker:i,path,owner:outputs.get(k).owner,reason:"Resolve duplicate output instruction against exclusive ownership"});
  }
  const artifacts=[...outputs.values()];
  const parts=jobs.map((j,i)=>({worker:i,parts:Math.max(1,Math.ceil((j.seconds||0)/2700))})).filter(r=>r.parts>1);
  return {artifacts,revisions,parts,version:hash([artifacts,revisions,parts])};
}
export function directions(contract, index) {
  if (!contract) return "";
  const shared=contract.artifacts.map(a=>a.owner===index
    ? "You alone produce "+a.path+(index==="integrate"?" after validating the complete disjoint union of all required inputs.":" within your assigned files.")
    : "Do not emit "+a.path+". Owner: "+(a.owner==="integrate"?"integration lead":"worker-"+a.owner)+". Validate only your assigned contribution and its interface.");
  const part=contract.parts.find(p=>p.worker===index);
  if (part) shared.push("Divide work into at least "+part.parts+" independently checked subsets. Persist each completed item before starting another. Reuse verified subsets on recovery.");
  return shared.length ? "Authoritative execution clarification "+contract.version.slice(0,12)+" supersedes conflicting output directions only. All acceptance criteria still apply. "+shared.join(" ") : "";
}
export function assessDelivery(results, context) {
  const {authorized,remaining,successors,until,now,standalone,prior=[],reserve=0}=context;
  const gate=!authorized?"no recovery grant":!standalone?"parent controls scheduling":successors<=0?"successor allowance exhausted":
    remaining<=reserve?"integration or verification reserve reached":until && now>=until?"deadline reached":"";
  const rows=results.map((r,i)=>{
    const stage="worker-"+i;
    if(r.ok) return {stage,state:"accepted",commit:r.value.commit,action:"reuse after lineage and evidence check"};
    if(r.waiting) return {stage,state:"dependent",cause:"prerequisites",waiting:r.waiting,action:"defer until prerequisites clear"};
    const cause=r.exhaustedProvider?"outage":r.recoverable;
    const previous=prior.find(p=>p.stage===stage);
    const count=previous?.cause===cause?(previous?.count||0)+1:1;
    const eligible=retry.has(cause) && !r.fenced;
    const action=({"oversized-prompt":"Reference a smaller verified packet", "scope-mismatch":"Join checked corrections from the exclusive owner",
      "missing-prerequisite":"Recheck preparation and the pinned producer", "missing-handoff":"Recover exact receipts",
      "empty-continuation":"Reconstruct the scoped request", "authorization-delivery":"Reconcile the exact approval generation",
      diagnosis:"Use a fresh diagnostic route with pinned evidence", "permission-expired":"Request a fresh T3 decision on a qualified static inspection. No grant transfers.",
      "permission-delivery":"Reconcile the provider response first. Only the normal T3 prompt may grant access.",
      "phase-conflict":"Rebuild the phase from its allowed obligations and preserve the original checks.",
      "incomplete-report":"Revalidate the preserved candidate and obtain only missing checks.",resource:count>1?"serialize smaller batches":"wait for an exclusive memory lease",outage:"wait for reset or eligible provider",
      capability:"refresh authorized evidence and requalify",timeout:"resume checked subsets with a fresh strategy",
      evidence:"verify pinned evidence independently",planning:"use bounded alternative plan",tool:"recheck tool on isolated input",transport:"resume from last validated receipt"})[cause];
    const reason=eligible?gate:(r.reason || "Missing disposition evidence. A replacement cannot provide authorization.");
    return {stage,state:!eligible?"protected":gate?"exhausted":cause==="resource"?"queued":"recoverable",
      cause:eligible?cause:r.classification??"unclassified",count,action:reason||action,reason:r.reason,
      options:{reuse:"Preserve pinned work and validated manifests",provider:reason||"Eligible routes only, recheck before admission",
        alternative:reason||action,smaller:reason||"Split at verified item boundaries and reduce concurrency",
        remediation:reason||"Revalidate scope and checker evidence first",successor:reason||"Authorized within shared limits"}};
  });
  const next=rows.find(x=>x.state==="queued"||x.state==="recoverable");
  return {rows,remaining,successors,until,gate,eligible:!!next,cause:next?.cause??null,
    completed:rows.filter(r=>r.state==="accepted").length};
}

// Restore only regular files. No checkout, filters, hooks, shell or source execution.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const invoke=promisify(execFile);
export async function restoreImport(project,base,source,owned) {
  if (!/^[0-9a-f]{7,64}$/.test(source) || !owned.length) throw Error("Missing import identity");
  const dir=await mkdtemp(join(tmpdir(),"ae-import-"));
  const git=async (...args)=>(await invoke("git",["--no-optional-locks","--no-replace-objects","--literal-pathspecs",
    "-c","core.hooksPath=/dev/null","-c","commit.gpgSign=false",...args],{cwd:project,timeout:15000,
    env:{...process.env,GIT_INDEX_FILE:join(dir,"index"),GIT_TERMINAL_PROMPT:"0"}})).stdout;
  try {
    const pin=(await git("rev-parse","--verify",source+"^{commit}")).trim();
    await git("read-tree",base);
    const entries=[];
    for(const file of owned) {
      const raw=await git("ls-tree","-z",pin,"--",file);
      if (!raw) continue; // An approved new regression file may not exist in the source.
      const m=/^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(raw);
      if (!m || m[3]!==file) throw Error("Unsupported import entry");
      await git("update-index","--add","--cacheinfo",m[1],m[2],file);
      entries.push({file,mode:m[1],blob:m[2]});
    }
    if(!entries.length) throw Error("Missing approved paths in source");
    const tree=(await git("write-tree")).trim();
    const parentTree=(await git("rev-parse",base+"^{tree}")).trim();
    const commit=tree===parentTree ? base :
      (await git("commit-tree",tree,"-p",base,"-m","Preserve approved files from "+pin+" unchanged")).trim();
    for(const e of entries) if(await git("ls-tree","-z",commit,"--",e.file)!==await git("ls-tree","-z",pin,"--",e.file))
      throw Error("Import content or mode mismatch");
    return {pin,commit,base,entries};
  } finally {await rm(dir,{recursive:true,force:true});}
}

// Pending leases are not measurements. Only subtract outstanding demand, never
// subtract a verified resident allocation twice. No inference on pressure.
export function admissionDecision({active,waiting,token,now,free,need,models=[],ceiling=2,probe=0}) {
  if (!need) return {ok:true,free};
  const local=active.filter(s=>s.memoryMiB>0);
  const reserved=local.reduce((sum,a)=>sum+a.memoryMiB,probe);
  const pending=local.reduce((sum,a)=>sum+a.memoryMiB-Math.min(a.memoryMiB,Math.max(0,a.residentMiB||0)),probe);
  const queue=waiting.filter(a=>a.until>now).sort((a,b)=>a.since-b.since||a.token.localeCompare(b.token));
  // A large job may be bypassed briefly when it cannot fit. Reserve the next
  // release for the oldest waiter after one minute, even across projects.
  const older=queue.find(a=>a.token!==token && (a.since<(queue.find(x=>x.token===token)?.since??now) ||
    (a.since===(queue.find(x=>x.token===token)?.since??now) && a.token<token)) &&
    (now-a.since>=60000 || a.need+pending<=free));
  const reason=older?"older request":local.some(a=>a.models?.some(m=>models.includes(m)))?"model busy":
    local.length>=ceiling?"local concurrency":need+pending>free?"memory pressure":null;
  return {ok:!reason,reason,free,reserved,pending,need,concurrent:local.length,queued:queue.length};
}

// Complete the review for non-worker stages too. Absence of an explicit
// machine receipt cannot grant a new writer, regardless of diagnostic text.
export function terminalReview({reason,records,spent,approved,now}) {
  const remaining=Math.max(0,approved.limits.maxDispatches-spent);
  const deadline=!!approved.limits.until && now>=approved.limits.until;
  const left=approved.recovery.successors-approved.depth;
  const pending=records.eligible;
  const entries=Object.keys(records);
  const finalFailures=entries.filter(k=>/^verification\./.test(k)).length;
  const limit=deadline?"approved deadline elapsed":!remaining?"no dispatches remain":
    left<=0?"successor limit reached":!pending?"no safe typed interruption on this stage":"";
  const preserved=entries.filter(k=>/^(?:expectedSeal\.|proof\.|prepared\.|resolvedOwner\.|resolution\.|adjusted\.|handoff\.|accepted\.|manifest\.|provenance\.|pending\.|clearance\.|partial\.|isolation\.|incomplete\.|review\.|integration$|finalState$)/.test(k));
  const decisions=(records.assessment?.rows??[]).map((row,i)=>{
    const related=entries.filter(k=>(/^(?:accepted|provenance|fence|waiting)\./.test(k) && k.endsWith("."+i)) || k===row.stage || k.includes("."+row.stage+"-") || k.endsWith("."+row.stage));
    const evidence=related.filter(k=>/^(?:checker|decision|incident|clearance|partial|manifest|provenance|incomplete|strategy|review|fence|waiting|isolation|accepted|worker-)/.test(k));
    const completed=related.filter(k=>k.startsWith("clearance.")).flatMap(k=>records[k].completed??[]);
    const criteria=approved.plan?.jobs?.[i]?.verify;
    const stillEligible=["recoverable","queued"].includes(row.state) && !!pending && !limit;
    const issue=row.state==="exhausted"?row.action:row.reason||row.action||limit;
    const fallback=row.cause==="permission-denied"?"The requested operation was declined. Only a new explicit authorization can change that decision.":
      row.cause==="permission-cancelled"?"The operation was cancelled. No automatic replacement is authorized.":issue;
    return {...row,diagnosis:records["diagnosed."+row.stage]??null,evidence,completed:row.state==="accepted"?["assignment verification"]:completed,
      outstanding:row.state==="accepted"?[]:[criteria??"Original assignment checks", "Independent verification on integrated commit"],
      artifacts:evidence.flatMap(k=>[records[k]?.head,records[k]?.commit,records[k]?.result?.value?.commit,records[k]?.key].filter(Boolean)),
      attempted:related.filter(k=>/^(?:decision|incident|isolation|strategy|worker-|clearance|review|partial)/.test(k)),
      remainingOptions:stillEligible?[row.action]:[],human:["accepted","dependent"].includes(row.state)||stillEligible?null:fallback};
  });
  const blocked=pending?"Revalidate the failed stage on the pinned base.":reason;
  return {reason,remaining,deadline,successorsLeft:left,attempts:spent,checks:finalFailures,preserved,
    decisions,strategies:{
      alternative:pending?"Requalify the allowed routes in order.":"A different provider cannot clear this finding. "+blocked,
      reuse:preserved.length?"Revalidate saved identities and evidence.":"No completed candidate or batch receipt.",
      sequential:pending?.cause==="resource"?"Requeue with concurrency one.":"No unresolved admission pressure on the selected stage.",
      subdivision:records.assessment?"See the per-assignment review.":"No separable pending assignment at this stage.",
      dependencies:records.assessment?"Only children of unresolved assignments wait.":"This stage requires its complete input.",
      remediation:pending?"Continue the bounded repair chain.":"No authorized unused repair for this stop. "+blocked,
      successor:limit|| (!pending?"No eligible interruption after per-assignment review.":approved.authorized?"Bound successor may continue.":"Require a fresh decision before dispatch.")
    }};
}
