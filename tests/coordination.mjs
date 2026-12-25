// Reconstructed counts and contracts, never private content or permissions.
import "./profile.mjs";
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync,writeFileSync,statSync,unlinkSync,symlinkSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import {scopeDecision,compileGraph,inspectSeal,location,nextStrategy,classifyFailure} from "../lib/coordination.mjs";
import {packet,expandedLength,sizeFailure} from "../lib/packets.mjs";
import {assessDelivery,disposition} from "../lib/delivery.mjs";
const {expandAssistantCitationsForProvider:expand,serializeAssistantCitation:quote}=await import(pathToFileURL(resolve(process.argv[2],"packages/shared/src/assistantCitations.ts")));
const hash=x=>createHash("sha256").update(x).digest("hex");
const q=(i,extras={})=>quote({version:1,environmentId:"test",threadId:"drill",messageId:"m"+i,text:"<".repeat(7000),start:0,end:7000,prefix:"",suffix:"",...extras});
test("v20 / expanded 128755 over 120000, same oracle as pinned T3, no compounded retry history",()=>{
  const raw=[q(1),q(2),q(3)].join("\n");
  const complete=raw+"x".repeat(128755-expand(raw).length);
  assert.ok(complete.length<120000);
  assert.equal(expandedLength(complete),128755);
  for(const x of [raw,q(3,{comment:"中文<&"}),q(1)+" "+q(1),"⚠️ "+q(1,{text:"a🌳\n>"})])assert.equal(expandedLength(x),expand(x).length);
  for(let i=0;i<4;i++){
    const o=packet({brief:complete,runId:"successor"+i,stage:"worker-1",base:"e".repeat(40),level:i});
    assert.ok(o.stats.sent<=112000);
    const manifest=JSON.parse(readFileSync(o.manifest));
    assert.equal(manifest.receipt,o.receipt);
    assert.equal(manifest.sha256,hash(complete));
    assert.equal(manifest.order.map(i=>readFileSync(manifest.chunks[i].file,"utf8")).join(""),complete);
    assert.equal(statSync(o.manifest).mode&0o777,0o600);
  }
  assert.ok(sizeFailure("Message exceeds 120,000 characters after expanding quotes (it has 128,755)"));
  assert.ok(!sizeFailure("permission denied for oversized input"));
});
test("v20 / deduplication preserves repeated safety requirements and rejects a corrupt chunk",()=>{
  const line="Never process private files.\n".repeat(5)+"🌳".repeat(13000)+"\n";
  const opts={brief:line.repeat(5),runId:"dedup",stage:"test",base:"abc"};
  const x=packet(opts),m=JSON.parse(readFileSync(x.manifest));
  assert.ok(m.order.length>m.chunks.length);
  assert.equal(m.order.map(i=>readFileSync(m.chunks[i].file,"utf8")).join(""),opts.brief);
  writeFileSync(m.chunks[0].file,"substituted");
  assert.throws(()=>packet(opts),/Unverified/);
});
const jobs=[{files:["paths.py","caller.py"]},{files:["checker.py"]}];
test("v20 / worker restrictions, distinct owners and genuine boundaries",()=>{
  const cfg={owner:0,jobs,allowed:["paths.py"],authorized:true,remaining:1};
  const decide=(p,over={})=>scopeDecision({files:[p],reason:"correct an adjacent defect",regression:"protect the sentinel"},{...cfg,...over});
  assert.equal(decide("caller.py").action,"adjust");
  assert.deepEqual(decide("checker.py").owners,[1]);
  assert.equal(decide("new.py").action,"approval");
  for(const p of [".git/config","../file",".env","foo/private.pem"])assert.equal(decide(p).action,"hold");
  assert.equal(decide("caller.py",{protectedFiles:["Caller.py"]}).action,"hold");
  assert.equal(decide("caller.py",{remaining:0}).cause,"resources-exhausted");
  assert.equal(disposition({verdict:"clear",scopeRequest:{files:["x"]}}),"blocked");
});
test("v20 / future producer becomes preparation, exact owner added, real cycle and missing producer rejected",()=>{
  const m={id:"capture",producer:"integrate",consumers:["job-2"],check:"seal authorized inputs",kind:"baseline",access:"synthetic only"};
  const artifact={...m,id:"src",kind:"artifact",path:"caller.py"};
  const plan={jobs,milestones:[m,artifact]};
  const graph=compileGraph(plan);assert.equal(graph.list[0].producer,-1);
  assert.deepEqual(graph.deps,[[],[0]]);
  assert.match(compileGraph({...plan,jobs:[{...jobs[0],dependsOn:["job-2"]},jobs[1]]}).error,/Circular/);
  assert.match(compileGraph({jobs,milestones:[{...artifact,path:"missing"}]}).error,/producer/);
  assert.match(compileGraph({jobs,milestones:[{...m,access:""}]}).error,/access/);
});
test("v20 / immutable private prerequisite excludes links, missing evidence and changed files",()=>{
  const path=location("exercise","before",true);
  const read=()=>inspectSeal("exercise","before");
  assert.equal(read(),null);
  writeFileSync(path,"{}",{mode:0o600});const old=read();
  writeFileSync(path,"{ }");assert.notEqual(read().sha256,old.sha256);
  unlinkSync(path);symlinkSync(import.meta.filename,path);assert.equal(read(),null);
});
test("v20 / 52 dispatches with three accepted, three actionable and five dependent, denial remains protected",()=>{
  const rows=[...Array.from({length:3},()=>({ok:true,value:{commit:"b".repeat(40)}})),
    ...["scope-mismatch","oversized-prompt","missing-prerequisite"].map(recoverable=>({ok:false,recoverable})),
    ...Array.from({length:5},()=>({waiting:["job-4"]}))];
  const ctx={authorized:true,remaining:52,standalone:true,successors:1,reserve:2,now:100};
  const r=assessDelivery(rows,ctx);
  assert.equal(r.completed,3);assert.equal(r.eligible,true);
  assert.equal(r.rows.filter(x=>x.state==="dependent").length,5);
  assert.equal(r.rows.filter(x=>x.state==="recoverable").length,3);
  const denial=classifyFailure({ok:false,fenced:true,classification:"permission-denied",reason:"Permission denied"});
  assert.equal(assessDelivery([denial],ctx).eligible,false);
  assert.equal(assessDelivery(rows,{...ctx,remaining:2}).eligible,false);
  const a=nextStrategy(r.cause),b=nextStrategy(r.cause,[a]);assert.notEqual(a.change,b.change);
  assert.equal(nextStrategy(r.cause,[a,b]),null);
});
