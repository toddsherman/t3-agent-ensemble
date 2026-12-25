import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkpoint, readCheckpoint, current, legacy, pendingReason, release } from "../lib/continuity.mjs";

const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function sample() {
  const id="b".repeat(32), routes=hash("fixture");
  const run={workflow:"agent-ensemble",id,status:"stopped",detail:pendingReason,tags:[current.tag+id,"ae-writer-"+release]};
  const limits={maxDispatches:8,until:400,maxSpecialists:2}, recovery={successors:2};
  const plan={acceptance:"keep the test"}, input={goal:"fixture",project:"/fixture"};
  const scope=hash([input.goal,plan,"policy","capacity",limits,recovery]);
  const approved={scope,goal:input.goal,plan,limits,recovery,policy:"policy",capacity:"capacity",
    parent:null,objective:id,depth:0,authorized:true,reviewed:true,authority:{plan:scope,source:id,reviewed:true,limits}};
  const strategy={change:"independent verification",cause:"timeout"};
  const terminal={input,eligible:true,outcome:"stopped",strategy,spent:{attempts:["plan","worker-0"],helpers:[]}};
  const saved={approved,request:{input,limits,recovery},"accepted.0":{commit:"c".repeat(40)},
    "recoveryPlan.0":strategy,eligible:{used:2,remaining:2,depth:0,strategy,cause:strategy.cause},terminal};
  terminal.continuity=checkpoint(id,saved,terminal,routes);
  return {reader:current,run,saved,routes,now:350};
}

test("continuity / later compatible reader retains sealed evidence and ignores transient monitor state",()=>{
  const value=sample();
  value.saved.monitor={at:351};
  value.saved.successor={id:"e".repeat(32)};
  value.saved["activity.worker"]={state:"idle"};
  assert.equal(readCheckpoint({...value,target:release+2}).ok,true);
  assert.equal(readCheckpoint({...value,target:release-1}).ok,false);
  assert.equal(readCheckpoint({...value,now:400}).ok,false);
});
test("continuity / corruption, incomplete receipts and downgrade attempts fail closed",()=>{
  for(const change of [
    v=>delete v.saved.terminal.continuity, v=>delete v.saved["accepted.0"],
    v=>v.saved.terminal.spent.attempts.pop(), v=>v.saved.approved.plan.acceptance="different",
    v=>v.saved.terminal.continuity.format++, v=>v.saved.terminal.continuity.writer--,
    v=>v.run.tags.pop(), v=>v.reader=legacy, v=>v.run.status="cancelled",
    v=>v.run.detail="Plan held", v=>v.saved.delivery={verified:true}, v=>v.saved.terminal.eligible=false,
  ]) {
    const v=sample(); change(v);
    assert.equal(readCheckpoint(v).ok,false,String(change));
  }
});
test("continuity / valid digest alone cannot override limits, permissions, original request or strategy",()=>{
  for(const change of [
    v=>v.saved.eligible.used--, v=>v.saved.eligible.depth++, v=>v.saved.terminal.input.source={kind:"pr"},
    v=>v.saved.terminal.input.batch={id:"fixture"},v=>v.saved.terminal.input={...v.saved.terminal.input,project:"/elsewhere"},
    v=>v.saved.approved.authorized=false,v=>v.saved.approved.authority.plan="other", v=>delete v.saved.approved.authority,
    v=>v.saved["recoveryPlan.0"]={change:"other"},v=>v.saved.terminal.spent.helpers=["a","b","c"],
    v=>v.saved.terminal.spent.attempts=Array.from("abcdefgh"),v=>v.saved.terminal.spent.attempts=["a","a"],
  ]) {
    const v=sample(); change(v);
    delete v.saved.terminal.continuity;
    v.saved.terminal.continuity=checkpoint(v.run.id,v.saved,v.saved.terminal,v.routes);
    assert.equal(readCheckpoint(v).ok,false,String(change));
  }
});
