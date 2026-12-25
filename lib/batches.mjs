// Project / objective / job scoped, append-only inference cache. A stored
// result is a candidate. Only a separate workflow review can attest its digest.
import {createHash,randomUUID} from "node:crypto";
import {closeSync,constants as C,fsyncSync,openSync,readFileSync,writeFileSync,lstatSync,realpathSync,
  linkSync,unlinkSync,renameSync,mkdirSync,fstatSync,existsSync} from "node:fs";
import {homedir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
const hex=/^[a-f0-9]{64}$/;
export const fingerprint=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireState(ok){if(!ok) throw Error("Invalid or stale batch data");}
function folder(key) {
  requireState(hex.test(key));
  let path=realpathSync(process.env.T3CODE_HOME||join(homedir(),".t3"));
  for(const name of ["ensemble-items-v18",key]) {
    path=join(path,name);
    try { mkdirSync(path,{mode:0o700}); } catch(e) {if(e.code!=="EEXIST") throw e;}
    const stat=lstatSync(path);
    requireState(stat.isDirectory() && !(stat.mode&0o077) && stat.uid===process.getuid() && realpathSync(path)===path);
  }
  return path;
}
function read(file) {
  const fd=openSync(file,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
  try {
    const st=fstatSync(fd);
    requireState(st.isFile() && st.uid===process.getuid() && !(st.mode&0o077) && st.size<=16*1024**2);
    return JSON.parse(readFileSync(fd,"utf8"));
  } finally {closeSync(fd);}
}
function atomic(dir,name,value,replace=false){
  const dest=join(dir,name),tmp=join(dir,"."+randomUUID());
  const text=JSON.stringify(value);
  requireState(Buffer.byteLength(text)<=16*1024**2);
  const fd=openSync(tmp,"wx",0o600);
  try {
    try{writeFileSync(fd,text);fsyncSync(fd);}finally{closeSync(fd);}
    if(replace)renameSync(tmp,dest);
    else {
      try{linkSync(tmp,dest);}
      catch(e){if(e.code!=="EEXIST" || fingerprint(read(dest))!==fingerprint(value))throw Error("Conflicting batch writer");}
    }
    const directory=openSync(dir,"r");
    try{fsyncSync(directory);}finally{closeSync(directory);}
  } finally {try{unlinkSync(tmp);}catch(e){if(e.code!=="ENOENT")throw e;}}
}
function source(item) {
  requireState(typeof item?.id==="string" && item.id.length>0 && item.id.length<=512 &&
    !/[\x00-\x1f]/.test(item.id) && hex.test(item.input));
  return {id:item.id,input:item.input};
}
export function openBatch(key) {
  const dir=folder(key), index=join(dir,"manifest.json");
  const address=(recipe,item)=>fingerprint([key,recipe,source(item)]);
  function manifest(){
    const data=read(index);
    requireState(data.key===key && data.sha===fingerprint([data.recipe,data.items]) && hex.test(data.recipe) &&
      Array.isArray(data.items) && data.items.length<=100000 && new Set(data.items.map(x=>source(x).id)).size===data.items.length);
    return data;
  }
  function get(m,item){
    const id=address(m.recipe,item), file=join(dir,id+".json");
    if(!existsSync(file))return;
    const data=read(file);
    requireState(data.id===id && data.sha===fingerprint([id,data.output,data.evidence]) &&
      data.output!=null && typeof data.evidence==="string" && !!data.evidence.trim());
    return data;
  }
  return {
    plan({recipe,items,previous}){
      requireState(hex.test(recipe) && Array.isArray(items) && items.length>0 && items.length<=100000);
      items=items.map(source).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      requireState(new Set(items.map(x=>x.id)).size===items.length);
      const sha=fingerprint([recipe,items]), data={key,recipe,items,sha};
      const lock=join(dir,".revision");
      if(previous){
        // One owner may advance the input set. Inference objects stay immutable.
        const fd=openSync(lock,"wx",0o600);
        try{requireState(manifest().sha===previous);atomic(dir,"manifest.json",data,true);}
        finally{closeSync(fd);unlinkSync(lock);}
      }else atomic(dir,"manifest.json",data);
      return {sha,count:items.length};
    },
    put({manifest:expected,id,input,output,evidence}){
      const m=manifest(), item=m.items.find(x=>x.id===id);
      requireState(m.sha===expected && item && item.input===input && output!=null &&
        typeof evidence==="string" && !!evidence.trim() && evidence.length<=4096);
      const k=address(m.recipe,item),sha=fingerprint([k,output,evidence]);
      atomic(dir,k+".json",{id:k,output,evidence,sha});
      return {sha};
    },
    get({id}){const m=manifest(), item=m.items.find(x=>x.id===id);requireState(!!item);return get(m,item)??null;},
    snapshot({limit=25,after=[],detail=false}={}){
      if(!existsSync(index))return {count:0,staged:0,remaining:null};
      const m=manifest(), done=[],missing=[],accepted=new Set(after);
      requireState(Number.isInteger(limit) && limit>0 && limit<=1000);
      for(const item of m.items){
        const data=get(m,item);
        if(data)done.push({id:item.id,sha:data.sha});
        else missing.push(item);
      }
      return {manifest:m.sha,recipe:m.recipe,count:m.items.length,staged:done.length,remaining:missing.length,
        digest:fingerprint([m.sha,done]), ...(detail?{next:missing.slice(0,limit),review:done.filter(x=>!accepted.has(x.sha)).slice(0,limit),done}: {})};
    }
  };
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    const [, ,key,operation]=process.argv;
    requireState(["plan","put","get","snapshot"].includes(operation));
    const body=readFileSync(0,"utf8");
    console.log(JSON.stringify(openBatch(key)[operation]({...JSON.parse(body||"{}"),detail:true})));
  } catch {console.error("Batch command rejected. Check input identity, revision, permissions and result integrity.");process.exitCode=1;}
}
