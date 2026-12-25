// One project and one authenticated request stream per process. No port,
// daemon, raw paths sent to Python, or persistent conversation state.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { constants as C, openSync, closeSync, readFileSync, realpathSync, fstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { inventory, modelSetup, poolReport, parakeet, memoryAvailableMiB } from "./capabilities.mjs";
const python=modelSetup+String.raw`
import time,io,base64,gc,resource
mx.eval(model.parameters())
print(json.dumps({"loaded":True}),flush=True)
for line in sys.stdin:
    start=time.monotonic()
    try:
        audio=base64.b64decode(line.strip(),validate=True)
        with wave.open(io.BytesIO(audio),'rb') as f:
            require((f.getframerate(),f.getnchannels(),f.getsampwidth())==(16000,1,2))
            require(0<f.getnframes()<=16000*60)
            pcm=f.readframes(f.getnframes())
            require(len(pcm)==2*f.getnframes())
            x=mx.array(np.frombuffer(pcm,dtype='<i2').astype(np.float32)/32768.0)
        text=model.generate(x).text
        require(isinstance(text,str) and len(text)<=16000)
        result={"text":text,"seconds":len(pcm)/32000,"peakMLXBytes":mx.get_peak_memory(),
            "activeMLXBytes":mx.get_active_memory(),"peakRSSBytes":resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
            "elapsedMs":round(1000*(time.monotonic()-start))}
        del x,audio,pcm,text
        gc.collect()
        print(json.dumps(result),flush=True)
    except Exception:
        print(json.dumps({"failed":True}),flush=True)
        sys.exit(1)
`;
function wav(root,item) {
  const path=resolve(root,item.file);
  if(!path.startsWith(root+sep) || realpathSync(path)!==path || path.startsWith("/Volumes/"))throw Error("Outside approved local root");
  const fd=openSync(path,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile() || stat.size>2*1024**2)throw Error("Expected a short WAV");
    const data=readFileSync(fd);
    if(createHash("sha256").update(data).digest("hex")!==item.input)throw Error("Source identity changed");
    return data;
  }finally{closeSync(fd);}
}
export async function localPool(root,items,save,{timeout=900000,lease}={}){
  if(lease && !/^[a-f0-9]{64}$/.test(lease)) throw Error("Invalid pool lease");
  root=realpathSync(root);
  if(root==="/" || root.startsWith("/Volumes/") || !Array.isArray(items) || !items.length || items.length>1000 ||
    new Set(items.map(x=>x.id)).size!==items.length || items.some(x=>typeof x.id!=="string" || !x.id || x.id.length>512))throw Error("Invalid queue");
  const inv=await inventory();
  if(!inv.parakeetProbe || !inv.parakeetRuntime || inv.invalid || inv.diskMiB<1024 || memoryAvailableMiB()<12288)
    throw Error("No current verified local path or insufficient resources");
  const child=spawn(parakeet.runtime,["-I","-S","-B","-u","-c",python,
    join(homedir(),"Local Models",parakeet.name),parakeet.packages,parakeet.fixture],
    {...(lease?{argv0:"ae-pool-"+lease}:{}),cwd:"/",env:{PATH:"/usr/bin:/bin",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",HF_HUB_DISABLE_TELEMETRY:"1"},
      stdio:["pipe","pipe","ignore"]});
  const closed=once(child,"close");
  child.stdin.on("error",()=>{});
  const timer=setTimeout(()=>child.kill("SIGKILL"),Math.min(3600000,timeout));
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const take=async()=>{const row=await lines.next();if(row.done)throw Error("Model busy or stopped");return JSON.parse(row.value);};
  const metrics={loads:0,completed:0,failures:0,audioSeconds:0,elapsedMs:0,peakMLXBytes:0,peakRSSBytes:0};
  try{
    if(!(await take()).loaded)throw Error("Unable to load pinned model");
    metrics.loads++;
    for(const item of items){
      if(Date.now()>=inv.parakeetProbe.expiresAt || memoryAvailableMiB()<2048)throw Error("Refresh or reduce workload");
      child.stdin.write(wav(root,item).toString("base64")+"\n");
      const result=await take();
      if(result.failed || typeof result.text!=="string" || !(result.peakMLXBytes>0 && result.peakMLXBytes<=6*2**30))throw Error("Local inference failed");
      await save({...result,id:item.id,input:item.input,method:"transcription",model:parakeet.name});
      metrics.completed++;metrics.audioSeconds+=result.seconds;metrics.elapsedMs+=result.elapsedMs;
      for(const k of ["peakMLXBytes","peakRSSBytes"]) metrics[k]=Math.max(metrics[k],result[k]);
      if(lease)poolReport(lease,{pid:child.pid,...metrics,activeMLXBytes:result.activeMLXBytes,ended:false});
    }
    return metrics;
  }catch(error){metrics.failures++;error.metrics=metrics;throw error;}
  finally{clearTimeout(timer);child.stdin.end();child.kill("SIGTERM");await closed;if(lease)poolReport(lease,{pid:child.pid,...metrics,activeMLXBytes:0,ended:true});}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const queue=JSON.parse(readFileSync(0,"utf8"));
    const metrics=await localPool(process.cwd(),queue,r=>console.log(JSON.stringify(r)),{lease:process.argv[2]});
    console.error(JSON.stringify(metrics));
  }catch(e){console.error(JSON.stringify({error:"Inference queue stopped",metrics:e.metrics}));process.exitCode=1;}
}
