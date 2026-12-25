// Only structured plan entries establish ownership. Agent prose never grants access.
import {createHash} from "node:crypto";
import {openSync,closeSync,readSync,constants,fstatSync,realpathSync,lstatSync,mkdirSync} from "node:fs";
import {join,resolve} from "node:path";
import {homedir} from "node:os";
export const seal=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const canon=p=>p.normalize("NFC").toLowerCase();
const milestoneId=/^[a-z][a-z0-9-]{0,55}$/;
const forbidden=/^(?:\.git|\.t3|\.env|credentials?|secrets?|.*\.(?:key|pem|p12))(?:\.|$)/i;
export function safePath(p){
  return typeof p==="string"&&p.length<=512&&p===p.trim()&&!/[\\:*?\x00-\x1f\x7f]/.test(p)&&
    p.split("/").every(x=>x&&x!=="."&&x!==".."&&!forbidden.test(x));
}
export function scopeDecision(request,{owner,jobs,allowed,protectedFiles=[],immutable=false,authorized=false,remaining=0}){
  if(!request||!Array.isArray(request.files)||!request.files.length||request.files.length>8||
    ![request.reason,request.regression].every(s=>typeof s==="string"&&s.trim()&&s.length<=600))
    return {action:"diagnose",cause:"invalid-report"};
  const files=[...new Set(request.files)];
  if(immutable||files.some(p=>!safePath(p)||protectedFiles.some(f=>canon(f)===canon(p))))
    return {action:"hold",cause:"security-restriction"};
  const indexes=files.map(f=>jobs.findIndex(j=>j.files.includes(f)));
  if(!authorized||indexes.some(i=>i<0||jobs[i].immutable))return {action:"approval",cause:"scope-mismatch"};
  const others=[...new Set(indexes.filter(i=>i!==owner))];
  if(!remaining)return {action:"hold",cause:"resources-exhausted"};
  if(others.length)return {action:"refer",owners:others,files,cause:"scope-mismatch"};
  return {action:"adjust",files:[...new Set([...allowed,...files])],cause:"scope-mismatch"};
}
export function indexOfJob(jobs,ref){
  const i=jobs.findIndex((_,i)=>ref==="job-"+(i+1));
  if(i>=0)return i;
  return jobs.filter(j=>j.role===ref).length===1?jobs.findIndex(j=>j.role===ref):-1;
}
// Compile BEFORE approval. A preparation has its own evidence identity. It
// cannot erase a job dependency or manufacture a real operation permission.
export function compileGraph(plan){
  const jobs=plan.jobs, ref=x=>indexOfJob(jobs,x), issues=[],changes=[], list=[], seen=new Set();
  const deps=jobs.map(j=>(j.dependsOn??[]).map(ref));
  const owns=new Map(jobs.flatMap((j,i)=>j.files.map(f=>[canon(f),i])));
  const declarations=new Map((plan.artifacts??[]).map(a=>[canon(a.path),a.owner]));
  const blocked=(id,msg)=>issues.push(id+": "+msg);
  const records=(plan.milestones??[]);
  if(records.length>64)return {error:"Too many prerequisite milestones"};
  const visiting=new Set(),finished=new Set();
  function visit(n){
    if(finished.has(n))return true;
    if(visiting.has(n)||!deps[n])return false;
    visiting.add(n);
    if(!deps[n].every(visit))return false;
    visiting.delete(n);finished.add(n);return true;
  }
  const valid=()=>{visiting.clear();finished.clear();return deps.every((_,i)=>visit(i))};
  for(const m of records){
    if(!milestoneId.test(m.id)||seen.has(m.id)||!m.check?.trim()||!m.consumers.length||
      !m.consumers.every(c=>ref(c)>=0)||m.check.length>1800||m.access?.length>900){
      blocked(m.id,"invalid, duplicate or unreachable milestone");continue;
    }
    seen.add(m.id);
    const consumers=[...new Set(m.consumers.map(ref))];
    let producer=ref(m.producer);
    const preparation=m.kind==="baseline";
    if(preparation){
      // Only a declared independent baseline may move ahead of integration.
      // Never break a cycle by deleting an edge required for correctness.
      if(!["prepare","integrate"].includes(m.producer)||!m.access?.trim()){
        blocked(m.id,"baseline needs a defined preparation and access scope");continue;
      }
      producer=-1;
      changes.push({id:m.id,phase:"prepare",reason:"Obtain independently sealed baseline before consumers"});
    }else{
      if(m.kind==="artifact"){
        if(!safePath(m.path)){blocked(m.id,"unsafe prerequisite path");continue}
        const actual=owns.get(canon(m.path));
        if(actual==null||!jobs[actual].files.includes(m.path)){blocked(m.id,"missing artifact producer");continue}
        const claim=declarations.get(canon(m.path));
        if(claim && claim!==m.path && claim!=="integrate"){blocked(m.id,"conflicting artifact owner");continue}
        if(actual!==producer){
          changes.push({id:m.id,owner:actual,reason:"Use exclusive writer for required artifact"});
          producer=actual;
        }
      }
      if(producer<0){blocked(m.id,"missing verified producer");continue}
      for(const i of consumers){
        if(!deps[i].includes(producer))deps[i].push(producer);
      }
    }
    list.push({...m,producer,consumers});
  }
  if(records.length&&!valid())issues.push("Circular or unreachable milestone dependency. Separate the prerequisite into an independently checkable preparation.");
  if(issues.length)return {error:issues.join(" ").slice(0,1300)};
  return {list,changes,deps,hash:seal([list,deps])};
}
export function location(objective,id,create=false){
  if(!/^[a-zA-Z0-9_-]{1,96}$/.test(objective)||!milestoneId.test(id))throw Error("Unknown preparation");
  let dir=realpathSync(resolve(process.env.T3CODE_HOME||join(homedir(),".t3")));
  for(const n of ["prepared-v20",objective]){
    dir=join(dir,n);
    if(create){try{mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=="EEXIST")throw e}}
    const st=lstatSync(dir);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw Error("Unsafe preparation directory");
  }
  return join(dir,id+".json");
}
export function inspectSeal(objective,id){
  let fd;
  try{
    const file=location(objective,id);
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const st=fstatSync(fd);
    if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o077)||!st.size||st.size>256*1024*1024)return null;
    const h=createHash("sha256"), buf=Buffer.alloc(65536);
    for(let n;(n=readSync(fd,buf));)h.update(buf.subarray(0,n));
    const end=lstatSync(file);
    if(end.ino!==st.ino||end.dev!==st.dev||end.ctimeMs!==st.ctimeMs||end.size!==st.size)return null;
    return {location:file,sha256:h.digest("hex"),bytes:st.size};
  }catch{return null}finally{if(fd!=null)closeSync(fd)}
}
export function classifyFailure(r){
  if(r.ok||r.waiting||r.recoverable||r.exhaustedProvider)return r;
  const original=r.classification||"", why=r.reason??"";
  if(r.fenced||/denied|cancel|permission-|authorization|safety|security|scope/.test(original))
    return {...r,fenced:true,classification:original||"security-restriction"};
  const type=/permission (denied|declined)|user declined/i.test(why)?"permission-denied":
    /permission|approval|authorization|authori[sz]ed/i.test(why)?"authorization":
    /spending|budget|deadline|allowance|exhausted|limit reached/i.test(why)?"resources-exhausted":
    /unsafe|safety|forbidden|unauthorized|untrusted|outside (?:scope|verified)|out.of.scope|dirty|unexpected parent|changed|invalid lineage|protected/i.test(why)?"security-restriction":
    /no verified execution path|capability/i.test(why)?"capability":
    /conflict.*instruction|isolated.*obligation/i.test(why)?"phase-conflict":
    /handoff|checkpoint.*empty/i.test(why)?"missing-handoff":
    /prerequisite/i.test(why)?"missing-prerequisite":original||"unclassified";
  return {...r,classification:type};
}
export function nextStrategy(cause,history=[],progress=""){
  const choices={
    "oversized-prompt":["split and reference exact evidence", "reduce the active slice and verify its receipt"],
    "missing-prerequisite":["rebuild prerequisite graph and revalidate seals","repeat only independent clearance on the pinned producer"],
    "missing-handoff":["reconstruct the scoped receipt from the journal","deliver a fresh manifest for the preserved candidate"],
    "empty-continuation":["deliver the unmet requirements and current receipts"],
    "authorization-delivery":["reread original approval and check live delivery"],
    "scope-mismatch":["route the additional finding to its authorized owner","join the checked owner corrections before validation"],
    "phase-conflict":["separate preparation from validation","isolate the offending phase in a fresh checkout"],
    capability:["probe and requalify eligible tools","select another qualified execution path"],
    timeout:["resume preserved checkpoints with a fresh agent","subdivide remaining work and requalify its provider"],
    resource:["recheck leases and reduce concurrency","serialize remaining verified batches"],
    outage:["wait for reset and recheck eligible providers","switch to another available qualified route"],
    "permission-expired":["reconcile and request new authorization on a fresh static reader"],
    "permission-delivery":["reconcile exact decision before any replacement operation"]
  };
  const options=choices[cause]??["recover from pinned evidence with reviewed constraints","revalidate outstanding work on an independent qualified route"];
  const tried=history.filter(x=>x.cause===cause&&x.progress===progress);
  const change=options.find(s=>!tried.some(t=>t.change===s));
  return change?{cause,change,progress}:null;
}
