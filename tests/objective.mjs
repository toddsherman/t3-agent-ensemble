import "./profile.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {readFileSync,writeFileSync,symlinkSync,readdirSync,unlinkSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {assessDelivery,contractFor,directions,disposition,admissionDecision} from "../lib/delivery.mjs";
import {openBatch,fingerprint} from "../lib/batches.mjs";
const scope={authorized:true,remaining:42,successors:2,standalone:true,until:0,now:100, reserve:3};
const failure=(recoverable,reason=String(recoverable))=>({ok:false,reason,recoverable});
const items=Array.from({length:300},(_,i)=>({id:"sample-"+i,input:fingerprint(["data",i])}));
const recipe=fingerprint({model:"fixture",method:"transcription",revision:1});
test("v18 / one objective, six outstanding, a protected branch never buries the resource queue",()=>{
  const results=Array.from({length:13},(_,i)=>({ok:true,value:{commit:String(i).padStart(40,"0")}}));
  results[4]=failure(undefined,"scope");results[5]=failure(undefined,"safety");
  results[8]=failure(undefined,"contract");results[9]=failure("resource");results[10]=failure("resource");
  results[12]={ok:false,waiting:["job-9","job-10","job-11"]};
  const review=assessDelivery(results,scope);
  assert.equal(review.eligible,true);assert.equal(review.completed,7);
  assert.deepEqual(review.rows.filter(x=>x.state==="queued").map(x=>x.stage),["worker-9","worker-10"]);
  assert.equal(review.rows[12].state,"dependent");assert.equal(review.rows[4].state,"protected");
  assert.match(assessDelivery(results,{...scope,prior:review.rows}).rows[9].action,/serialize/);
  for(const limit of [{authorized:false},{successors:0},{remaining:3},{until:90},{standalone:false}])
    assert.equal(assessDelivery(results,{...scope,...limit}).eligible,false);
});
test("v18 / unique shared producer, no loss of acceptance or authority",()=>{
  const plan={jobs:[0,1,2,3].map(i=>({files:["rows-"+i],task:"Review shard "+i+". Emit gaps.json.",seconds:10500})),acceptance:"complete union"};
  const before=structuredClone(plan);const c=contractFor(plan);
  assert.equal(c.artifacts[0].owner,"integrate");assert.equal(c.revisions.length,4);
  assert.equal(c.parts[0].parts,4);assert.match(directions(c,0),/Do not emit gaps.json/);
  assert.match(directions(c,"integrate"),/disjoint union/);assert.deepEqual(plan,before);
  assert.ok(contractFor({...plan,artifacts:[{path:"rows-2",owner:"rows-1"}]}).error);
  assert.ok(contractFor({...plan,artifacts:[{path:"all",owner:"integrate"},{path:"ALL",owner:"integrate"}]}).error);
});
test("v18 / typed checker decisions preserve restrictions and immutable content",()=>{
  const context={owned:["src"]}, f={verdict:"concern",category:"safety",kind:"unsafe-code",files:["src"],regression:"sentinel"};
  assert.equal(disposition(f,context),"quarantine");
  assert.equal(disposition({...f,verdict:"block",kind:"restriction",category:"defect"},context),"authorization");
  assert.equal(disposition({...f,kind:"missing-evidence",category:"unclear"},context),"evidence");
  assert.equal(disposition({...f,category:"authorization"},context),"authorization");
  assert.equal(disposition({...f,verdict:"block"},context),"blocked");
  assert.equal(disposition({...f,files:["other"]},context),"safety");
  assert.equal(disposition({...f,category:"scope",kind:"improvement"},{...context,head:true}),"reconcile");
  assert.equal(disposition({...f,category:"scope",kind:"improvement"},{...context,head:true,immutable:true}),"scope");
  assert.equal(disposition({...f,category:"scope",kind:"ownership",artifact:"union"},{artifacts:[{path:"union"}]}),"clarify");
});
test("v18 / four concurrent demands wait beyond 148 seconds then run singly, expired tickets release",()=>{
  const waiting=[0,1,2,3].map(i=>({token:String(i),since:i,until:500000,need:36000}));
  const check=(token,free=44000,active=[])=>admissionDecision({now:150000,active,waiting,token,free,need:36000,models:["speech"]});
  for(const t of waiting)assert.equal(check(t.token,30000).ok,false);
  while(waiting.length){
    const first=waiting[0];
    assert.equal(check(first.token).ok,true);
    for(const t of waiting.slice(1))assert.equal(check(t.token).ok,false);
    waiting.shift();
    assert.equal(check(first.token,100000,[{models:["speech"],memoryMiB:36000}]).ok,false);
  }
  waiting.push({token:"dead",since:1,until:2000,need:36000});
  assert.equal(check("fresh").ok,true);
  assert.equal(check("fresh",44000,[{memoryMiB:36000,residentMiB:31000}]).ok,true);
});
test("v18 / process loss at 250 of 300, exact reuse, stale inputs, changed recipe and duplicate prevention",()=>{
  const key=fingerprint("interrupted"), store=openBatch(key), m=store.plan({recipe,items});
  function save(item){return store.put({...item,manifest:m.sha,output:{value:item.id},evidence:"fixture oracle"});}
  for(const item of items.slice(0,250))save(item);
  const script=fileURLToPath(new URL("../lib/batches.mjs",import.meta.url));
  const resumed=JSON.parse(execFileSync(process.execPath,[script,key,"snapshot"],{input:'{"limit":50}'}));
  assert.equal(resumed.staged,250);assert.equal(resumed.remaining,50);
  for(const row of resumed.done) assert.equal(store.get(row).output.value,row.id);
  for(const item of resumed.next)save(item);
  assert.equal(store.snapshot().remaining,0);
  assert.throws(()=>store.put({...items[0],manifest:m.sha,output:"other",evidence:"conflict"}));
  const change=items.map((x,i)=>i===2?{...x,input:fingerprint("edited")}:x);
  const next=store.plan({recipe,items:change,previous:m.sha});
  assert.equal(store.snapshot().remaining,1);assert.throws(()=>save(items[2]));
  store.plan({recipe:fingerprint("different runtime"),items:change,previous:next.sha});
  assert.equal(store.snapshot().remaining,300);
});
test("v18 / separate namespaces, symlink rejection and altered results",()=>{
  const key=fingerprint("isolate"), store=openBatch(key), manifest=store.plan({items:items.slice(0,1),recipe}).sha;
  store.put({manifest,...items[0],output:"A",evidence:"check"});
  assert.equal(openBatch(fingerprint("other")).snapshot().count,0);
  const folder=join(process.env.T3CODE_HOME,"ensemble-items-v18",key);
  const file=join(folder,readdirSync(folder).find(f=>f!=="manifest.json"));
  const previous=JSON.parse(readFileSync(file));writeFileSync(file,JSON.stringify({...previous,output:"B"}));
  assert.throws(()=>store.snapshot());unlinkSync(file);symlinkSync(join(folder,"manifest.json"),file);
  assert.throws(()=>store.snapshot());assert.throws(()=>openBatch("../escape"));
});

test("v19 / terminal diagnostics distinguish dependency, permission, partial validation and exhausted budgets",async()=>{
  const {terminalReview}=await import("../lib/delivery.mjs");
  const results=[{ok:false,reason:"declined",classification:"permission-denied",fenced:true},
    {ok:false,waiting:["job-1"]},failure("permission-expired"),failure("resource")];
  const assessment=assessDelivery(results,scope);
  const records={assessment,eligible:{cause:"permission-expired"},"decision.worker-0-check-base":{kind:"denied"},
    "clearance.worker-2-isolate-1":{head:"a".repeat(40),completed:["synthetic regression"]}};
  const approved={limits:{maxDispatches:30},recovery:{successors:2},depth:0,authorized:true,plan:{jobs:results.map(()=>({verify:"original checks"}))}};
  const audit=terminalReview({reason:"pending",records,spent:16,approved,now:5});
  assert.equal(audit.remaining,14);assert.equal(audit.decisions[1].cause,"prerequisites");
  assert.match(audit.decisions[0].human,/declined/);
  assert.equal(audit.decisions[2].human,null);
  assert.deepEqual(audit.decisions[2].artifacts,["a".repeat(40)]);
  assert.ok(audit.decisions[2].outstanding.includes("original checks"));
  assert.ok(audit.decisions[2].completed.includes("synthetic regression"));
  assert.equal(assessDelivery(results,{...scope,successors:0}).rows[2].state,"exhausted");
});

test("v19 / contradictory checker labels cannot release a scoped operation",()=>{
  const a={verdict:"clear",finding:"",isolatedComplete:true};
  for(const context of [{},{head:"a".repeat(40)}]){
    assert.equal(disposition(a,context),"clear");
    for(const objection of [{category:"authorization"},{kind:"restriction"},{category:"safety"},{kind:"unsafe-code"},
      {category:"scope"},{category:"defect"},{files:["unit"]},{regression:"must not overwrite"},{finding:"material concern"}])
      assert.notEqual(disposition({...a,...objection},context),"clear");
  }
});
