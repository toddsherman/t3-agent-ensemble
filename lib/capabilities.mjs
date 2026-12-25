// Host facts are hints for scheduling, never permission to use a tool or proof
// of acceptance. Only the operator's private profile can add model probe results.
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, constants, accessSync, lstatSync, realpathSync, statSync, statfsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir, arch, freemem, homedir, platform, totalmem } from "node:os";
import { basename, join, isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MiB = 1024 ** 2;
const day = 86400000;
const sha = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const profile = () => process.env.T3CODE_HOME || join(homedir(), ".t3");
const sizeMiB = bytes => Math.max(0, Math.floor(bytes / MiB));
const slack = () => Math.min(4096, Math.ceil(totalmem() / MiB / 8));
export function memoryAvailableMiB() {
  return Math.max(0, sizeMiB(freemem()) - slack());
}

// Hints augment, but cannot remove, explicit capability declarations. Avoid
// interpreting ordinary media-player implementation as a request to listen.
const patterns = {
  "human-listening": /\b(?:human|manual|owner)[ -](?:listening|listener|aural review)|\b(?:listen|review) by (?:a )?human\b/i,
  "audio-understanding": /\b(?:listen(?:ing)? to|by[ -]ear|direct(?:ly)? listen(?:ing)?|audible support|understand (?:the )?audio|audio (?:input|understanding)|hear (?:the )?(?:audio|voices?|recordings?))\b/i,
  transcription: /\b(?:asr|speech[ -](?:recognition|to[ -]text)|transcrib(?:e|ing)|(?:automated|english|speech|audio) transcription)\b/i,
  "speaker-matching": /\b(?:speaker (?:identification|matching|attribution|embeddings?|verification)|identify (?:the )?speakers?|voice (?:prints?|matching)|match (?:the )?voices?)\b/i,
  diarization: /\bdiari[sz](?:e|ation|ing)\b/i,
  "signal-analysis": /\b(?:vad|voice activity detection|signal (?:analysis|screening)|detect silence|measure (?:the )?(?:waveform|loudness))\b/i,
  "cross-model-agreement": /\bcross[ -]model (?:agreement|consensus)\b/i,
  "image-understanding": /\b(?:image (?:and video )?understanding|visual inspection|(?:inspect|understand|analy[sz]e|interpret) (?:the )?(?:screenshots?|images?|photographs?))\b/i,
  "video-understanding": /\b(?:video understanding|(?:watch|inspect|analy[sz]e|interpret) (?:the )?(?:footage|video|screen recording))\b/i,
  browser: /\b(?:browser[ -](?:interaction|automation|enabled|test|tests|suite)|in (?:a |the )?(?:real |headless )?browser|playwright|selenium|puppeteer)\b/i,
  filesystem: /\bfile[ -]?system access\b/i,
  "code-execution": /\b(?:code execution|execute (?:the )?(?:tests?|code))\b/i,
  "local-inference": /\b(?:local (?:model )?inference|run (?:a |the )?local (?:model|asr)|inference on (?:the )?(?:mac|gpu))\b/i,
  gpu: /\b(?:gpu (?:acceleration|inference|compute)|cuda|metal acceleration|on (?:the )?gpu)\b/i,
  internet: /\b(?:internet access|online research|web research|search (?:the )?(?:web|internet)|browse (?:the )?(?:web|internet)|fetch (?:the )?(?:remote|online|external))\b/i,
};
const safeTool = /^tool:[a-z0-9][a-z0-9._+-]{0,47}$/;
const alias = {
  audio: "audio-understanding", "direct-listening": "audio-understanding", listening: "audio-understanding",
  "direct-audio-understanding": "audio-understanding", "audio-input": "audio-understanding",
  asr: "transcription", "speech-recognition": "transcription", "speaker-identification": "speaker-matching",
  "speaker-embeddings": "speaker-matching", "voice-matching": "speaker-matching", "speaker-diarization": "diarization",
  image: "image-understanding", video: "video-understanding", "browser-interaction": "browser",
  "filesystem-access": "filesystem", "local-model-inference": "local-inference", "gpu-acceleration": "gpu",
  "internet-access": "internet", network: "internet", "human-review": "human-listening",
};
const methods=new Set(["audio-understanding","transcription","diarization","speaker-matching","image-understanding","video-understanding"]);
function canonical(value) {
  const key = typeof value === "string" ? value.trim().toLowerCase().replace(/[ _]+/g, "-") : "";
  if (key.startsWith("local:")) {
    const name=key.slice(6), id=Object.hasOwn(alias,name)?alias[name]:name;
    return methods.has(id)?"local:"+id:"unknown-capability";
  }
  if (Object.hasOwn(alias, key)) return alias[key];
  if (Object.hasOwn(patterns, key) || safeTool.test(key)) return key;
  return "unknown-capability";
}
export function requirements(text, declared = []) {
  const ids = new Set((Array.isArray(declared) ? declared : [declared]).map(canonical));
  const content = String(text || "").replace(/\b(?:without|no|avoid|do not|don't|must not)\s+(?:(?:use|using|requiring)\s+)?(?:a\s+)?(?:direct listening|listening to|asr|internet access|transcription|gpu acceleration|human listening|browser automation|local (?:model )?inference)\b/gi, "");
  for (const clause of content.split(/[\n.;]+/)) {
    // File names, handlers and stubbed contracts need not consume the media
    // they describe. Explicit requirements are retained even for a fixture.
    // Acceptance tests often contain negative metadata labels. The rejected
    // string is fixture data. Only remove metadata labels in a negative
    // clause, preserving any affirmative requirement later on that line.
    const semantic = clause
      .replace(/\b(?:rejection of|reject(?:s|ed)?|false for|invalid values?|negative (?:cases?|examples?))\s+(?:(?:null|\{\}|verified|numeric \d+|string "\d+"|and|or)[,\s]*)*(?:direct listening|human listening|audio understanding)(?=[,\s]*$|,|\s+(?:metadata|labels?|values?|and|or|as a))/gi,"")
      .replace(/\b(?:never|do not|must not|without)\s+(?:claim(?:ing)?|assert(?:ing)?|imply(?:ing)?|represent(?:ing)?(?: it)? as)\s+(?:direct listening|human listening|audio understanding)\b/gi,"")
      .replace(/\b(?:reject(?:s|ed)?|false for|invalid|negative example|must fail)\b[^.;\n]{0,160}?["'‘“\x60](?:direct listening|human listening|audio understanding)["'’”\x60]/gi,
        match=>match.replace(/["'‘“\x60](?:direct listening|human listening|audio understanding)["'’”\x60]/gi,""));
    const oriented = semantic.replace(/\baudio input (?=handler|component|field|form|parser|validation|control)/gi, "");
    const fixtureOnly = /\b(?:(?:code|fixtures?|mock|stub|interface)[ -]only|(?:using|with) (?:the )?(?:fixtures?|mocks?|stubs?) only|without (?:actually )?running (?:them|it|the tests))\b/i.test(oriented);
    for (const [id, re] of Object.entries(patterns)) {
      if (fixtureOnly && !["code-execution","filesystem"].includes(id) &&
          !/\b(?:listen to|direct listening|human listening|by ear|run (?:a |the )?(?:real |live )?browser|transcribe|watch (?:the )?video)\b/i.test(oriented)) continue;
      if (re.test(oriented)) {
        ids.add(id);
        if(methods.has(id)&&new RegExp("\\blocal(?:ly)?(?: model)?[- ](?:"+re.source+")","i").test(oriented))ids.add("local:"+id);
      }
    }
  }
  for (const m of content.matchAll(/\b(ffmpeg|ffprobe|python3|tool:[a-z0-9][a-z0-9._+-]{0,47})\b/gi))
    ids.add(m[0].toLowerCase().startsWith("tool:") ? canonical(m[0]) : "tool:" + m[0].toLowerCase());
  for(const id of ids)if(id.startsWith("local:"))ids.add(id.slice(6));
  return [...ids];
}

function smallFile(file, max) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > max) throw Error("Unsupported file");
  return readFileSync(file, "utf8");
}
function stamp(info) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
}
export function runtimeFingerprint(file) {
  try {
    if (!isAbsolute(file)) return null;
    const path = realpathSync(file);
    const info = statSync(path);
    // A receipt may describe an installed runtime. Never run that path.
    if (!info.isFile() || path.startsWith("/Volumes/") || info.mode & 2) return null;
    accessSync(path, constants.X_OK);
    return sha([path, stamp(info)]);
  } catch { return null; }
}

const candidates = {
  "Qwen3-ASR-1.7B": [4400, "model.safetensors.index.json", "preprocessor_config.json", "vocab.json", "merges.txt"],
  "parakeet-tdt-0.6b-v3": [2300, "model.safetensors", "tokenizer.model", "vocab.txt"],
  "speaker-diarization-coreml": [120, "plda-parameters.json", "xvector-transform.json", ...["Segmentation", "Embedding", "FBank", "PldaRho", "PLDA"].map(x => x + ".mlmodelc/coremldata.bin")],
  "Qwen3-ForcedAligner-0.6B-8bit": [1200, "model.safetensors.index.json", "preprocessor_config.json", "vocab.json", "merges.txt"],
  "Qwen4-35B-A3B-8bit": [56000, "model.safetensors.index.json", "preprocessor_config.json"],
  "realtime1-mini-thinker-mlx-4bit": [19000],
  "whisper-large-v3-mlx": [2800],
};
// Only the catalog is read on the backup volume. No weight files are loaded.
// File stamps detect change after a successful fixture. They cannot prove
// inference quality or that an untested copy is complete.
function workingCopy(name, line) {
  if (!line) return { status: "uncatalogued" };
  try {
    const home = realpathSync(homedir());
    const path = join(home, "Local Models", name);
    const device = statSync(home).dev;
    if (realpathSync(path) !== path || path.startsWith("/Volumes/")) return { status: "unsafe" };
    const files = new Map();
    function scan(prefix = "", depth = 0) {
      const folder = join(path, prefix);
      if (depth > 10 || statSync(folder).dev !== device) throw Error("Invalid folder");
      for (const file of readdirSync(folder).sort()) {
        if (file === ".cache" || file === ".DS_Store") continue;
        const key = join(prefix, file);
        const info = lstatSync(join(path, key));
        if (info.dev !== device || info.isSymbolicLink() || files.size > 4096) throw Error("Invalid entry");
        if (info.isDirectory()) scan(key, depth + 1);
        else if (info.isFile()) files.set(key, stamp(info));
        else throw Error("Unsupported entry");
      }
    }
    scan();
    const [minimum, ...required] = Object.hasOwn(candidates, name) ? candidates[name] : [1];
    const bytes = [...files.values()].reduce((n, info) => n + info[2], 0);
    const index = "model.safetensors.index.json";
    if (files.has(index)) {
      const shards = new Set(Object.values(JSON.parse(smallFile(join(path, index), 8 * MiB)).weight_map));
      if (!shards.size || [...shards].some(x => typeof x !== "string" || basename(x) !== x || !x.endsWith(".safetensors")))
        throw Error("Invalid weights manifest");
      required.push(...shards);
    }
    if (sizeMiB(bytes) < minimum || !["config.json", "README.md", ...required].every(k => files.get(k)?.[2] > 0))
      return { status: "incomplete" };
    return { status: "present", sizeMiB: Math.ceil(bytes / MiB), fingerprint: sha([line, [...files]]) };
  } catch (e) {
    return { status: e.code === "ENOENT" ? "absent" : "incomplete" };
  }
}

function privateJSON(name) {
  const folder = join(profile(), "agent-ensemble");
  const file = join(folder, name);
  const info = lstatSync(file);
  const parent = lstatSync(folder);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022) ||
      !info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error();
  return JSON.parse(smallFile(file, 128 * 1024));
}
function readProfile() {
  try {
    const config = privateJSON("capabilities.json");
    if (config.version !== 1 || !Array.isArray(config.receipts) || config.receipts.length > 256 ||
        !Array.isArray(config.disabled ?? []) || config.disabled?.some(x => !validTarget(x))) throw Error();
    return config;
  } catch (e) {
    return e.code === "ENOENT" ? { receipts: [] } : { receipts: [], invalid: true };
  }
}
function validTarget(r) {
  return r && [r.instanceId, r.model].every(x => typeof x === "string" && /^[\w./+-]{1,150}$/.test(x)) &&
    r.capability !== "unknown-capability" && r.capability === canonical(r.capability);
}
const token = /^[\w.+-]{1,80}$/;
const knownMethods = {
  "Qwen3-ASR-1.7B": ["transcription"],
  "parakeet-tdt-0.6b-v3": ["transcription"],
  "whisper-large-v3-mlx": ["transcription"],
  "speaker-diarization-coreml": ["diarization", "speaker-matching"],
  "Qwen3-ForcedAligner-0.6B-8bit": ["tool:forced-aligner"],
  "Qwen4-35B-A3B-8bit": ["image-understanding"],
};
function checkReceipt(r, snapshot) {
  if (!validTarget(r) || r.capability === "human-listening" || r.probe !== "fixture-v1" ||
      typeof r.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(r.sha256) ||
      !Number.isSafeInteger(r.checkedAt) || !Number.isSafeInteger(r.expiresAt) ||
      r.checkedAt > snapshot.at || r.expiresAt <= snapshot.at || r.expiresAt - r.checkedAt > day) return null;
  const record = { instanceId: r.instanceId, model: r.model, capability: r.capability,
    via: r.via, expiresAt: r.expiresAt, sha256: r.sha256, memoryMiB: 0 };
  if (r.via === "local") {
    const copy = snapshot.local[r.localModel];
    const runtime = runtimeFingerprint(r.runtime);
    if (typeof r.localModel !== "string" || !copy?.fingerprint || copy.fingerprint !== r.fingerprint ||
        !runtime || runtime !== r.runtimeFingerprint ||
        !Number.isSafeInteger(r.memoryMiB) || r.memoryMiB < copy.sizeMiB || r.memoryMiB > snapshot.ceilingMiB ||
        snapshot.diskMiB < 512) return null;
    if (Object.hasOwn(knownMethods, r.localModel) &&
        !["gpu", "local-inference", ...knownMethods[r.localModel]].includes(r.capability)) return null;
    return { ...record, path: r.localModel, memoryMiB: r.memoryMiB };
  }
  if (["gpu", "local-inference"].includes(r.capability)) return null;
  if (r.via === "native" && !r.capability.startsWith("tool:") && r.capability !== "cross-model-agreement")
    return { ...record, path: r.model };
  if (r.via === "tool" && typeof r.tool === "string" && token.test(r.tool)) return { ...record, path: r.tool };
  return null;
}

// Never spawn commands from plans, profile data, PATH, or the project. Running
// "ffmpeg -filters" checks the build itself without opening private media.
let toolsCache;
async function tools() {
  if (toolsCache?.until > Date.now() && toolsCache.home === homedir()) return { ...toolsCache.value };
  const commands = { git: ["--version"], ffmpeg: ["-hide_banner", "-filters"], ffprobe: ["-version"],
    python3: ["-I", "-S", "-B", "--version"], node: ["--version"] };
  const values = {};
  await Promise.all(Object.entries(commands).map(async ([name, args]) => {
    const choices = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(dir => join(dir, name));
    if (name === "node" && basename(process.execPath) === "node") choices.unshift(process.execPath);
    for (const path of choices) {
      if (!runtimeFingerprint(path)) continue;
      try {
        const { stdout } = await exec(path, args, {
          cwd: "/", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 1800, maxBuffer: 256 * 1024,
        });
        if (!stdout.trim()) continue;
        values["tool:" + name] = name;
        if (name === "ffmpeg" && /\bastats\b/.test(stdout) && /\bsilencedetect\b/.test(stdout))
          values["signal-analysis"] = "ffmpeg";
        if (name === "node" || name === "python3") values["code-execution"] = name;
        break;
      } catch { /* unavailable on this host */ }
    }
  }));
  try { accessSync(homedir(), constants.R_OK | constants.X_OK); values.filesystem = "workspace"; } catch {}
  toolsCache = { until: Date.now() + 60000, home: homedir(), value: values };
  return { ...values };
}

// One fixed opt-in fixture tests a host transcription path independently
// of a provider. A positive result is never evidence of human listening.
const base = "/Applications/oMLX.app/Contents/Resources/Python/";
export const parakeet = Object.freeze({
  probe: "parakeet-tdt-jfk-v1", name: "parakeet-tdt-0.6b-v3", memoryMiB: 8192,
  runtime: base + "cpython-3.11/bin/python3",
  packages: base + "framework-mlx-base/lib/python3.11/site-packages",
  fixture: "/opt/homebrew/opt/whisper.cpp/share/whisper.cpp/jfk.wav",
  result: "880038ec1c8c450de59e56c613f14ac01b455a934e4752321e07f1a7cbcec0ee",
});
function parakeetRuntime() {
  try {
    const bin = runtimeFingerprint(parakeet.runtime);
    if (!bin) return null;
    const files = ["mlx_audio/stt/models/parakeet/parakeet.py", "mlx_audio/stt/models/parakeet/audio.py",
      "mlx_audio/stt/utils.py", "mlx/core.cpython-311-darwin.so"];
    return sha([bin, ...files.map(file => {
      const filename = join(parakeet.packages, file);
      if (realpathSync(filename) !== filename) throw Error("Unexpected runtime link");
      return stamp(statSync(filename));
    })]);
  } catch { return null; }
}
// A refresh never creates or replaces the operator's authorization. A revoked
// or superseded grant invalidates all refreshed results, including late writes.
export function probeState(snapshot, grant, cached) {
  function valid(r) {
    return !snapshot.invalid && r?.probe === parakeet.probe && r.host === snapshot.host &&
      r.sha256 === parakeet.result && r.words === 22 && Number.isSafeInteger(r.peakMLXBytes) &&
      r.peakMLXBytes > 0 && r.peakMLXBytes <= 6 * 2 ** 30 &&
      snapshot.parakeetRuntime && snapshot.parakeetRuntime === r.runtimeFingerprint &&
      snapshot.local[parakeet.name]?.fingerprint && snapshot.local[parakeet.name].fingerprint === r.fingerprint &&
      Number.isSafeInteger(r.checkedAt) && r.checkedAt > 0 && r.checkedAt <= snapshot.at &&
      snapshot.diskMiB >= 512 && snapshot.ceilingMiB >= parakeet.memoryMiB;
  }
  const missing = { parakeetProbe: null, refreshable: false, grantHash: null };
  if (!valid(grant)) return missing;
  const grantHash = sha(grant);
  const recent = valid(cached) && cached.grantHash === grantHash && cached.checkedAt >= grant.checkedAt ? cached : grant;
  if (recent.checkedAt + day <= snapshot.at)
    return { ...missing, grantHash, refreshable: grant.refresh === true };
  return { grantHash, refreshable: grant.refresh===true && recent.checkedAt+day-snapshot.at<=100*60000, parakeetProbe: {
    path: parakeet.name, via: "local", memoryMiB: parakeet.memoryMiB, expiresAt: recent.checkedAt + day,
  } };
}

export async function inventory(catalogFile = join(profile(), "agent-ensemble", "MODELS.md")) {
  const config = readProfile();
  let environment = "";
  try { environment = smallFile(join(profile(), "userdata", "environment-id"), 256).trim(); } catch {}
  const host = sha(["fixture-v1", environment, profile(), platform(), arch(), runtimeFingerprint(join(profile(), "bin", "t3"))]);
  let diskMiB = 0;
  try {
    const disk = statfsSync(homedir());
    diskMiB = sizeMiB(disk.bavail * disk.bsize);
  } catch {}
  const snapshot = {
    host, at: Date.now(), availableMiB: memoryAvailableMiB(), ceilingMiB: sizeMiB(totalmem()) - slack(), diskMiB,
    tools: await tools(), local: {}, receipts: [], invalid: !!config.invalid, parakeetRuntime: parakeetRuntime(),
    disabled: (config.disabled ?? []).map(({ instanceId, model, capability }) => ({ instanceId, model, capability })),
  };
  let catalog = "";
  try { catalog = smallFile(catalogFile, 4 * MiB); } catch {}
  const entries = new Map();
  for (const line of catalog.split("\n")) {
    const column = line.match(/^\|\s*([^|]+?)\s*\|/)?.[1];
    if (column) entries.set(basename(column), line);
  }
  const names = new Set(Object.keys(candidates));
  for (const r of config.receipts) {
    if (typeof r?.localModel === "string" && token.test(r.localModel) && !r.localModel.startsWith(".") &&
        entries.has(r.localModel) && !Object.hasOwn(Object.prototype, r.localModel)) names.add(r.localModel);
  }
  for (const name of names) snapshot.local[name] = workingCopy(name, entries.get(name));
  if (config.host === host)
    snapshot.receipts = config.receipts.map(r => checkReceipt(r, snapshot)).filter(Boolean);
  let grant = null, cached = null;
  try { grant = privateJSON("parakeet-probe.json"); } catch {}
  try { cached = privateJSON("parakeet-fresh.json"); } catch {}
  return { ...snapshot, ...probeState(snapshot, grant, cached) };
}

const match = (r, model) => r.instanceId === model.instanceId && r.model === model.model;
export function assess(snapshot, model, ids) {
  const missing = [], paths = [], memory = new Map();
  let expiresAt=Number.MAX_SAFE_INTEGER;
  const denied = new Set(snapshot.disabled.filter(r => match(r, model)).map(r => r.capability));
  const hostAccess = !denied.has("filesystem") && !denied.has("code-execution");
  const requested = new Set(ids.map(canonical));
  const strict=new Set([...requested].filter(id=>id.startsWith("local:")).map(id=>id.slice(6)));
  for(const id of strict){requested.delete("local:"+id);requested.add(id)}
  const candidates=new Map();
  for (const id of requested) {
    if (snapshot.invalid || denied.has(id) || id === "human-listening" || id === "unknown-capability") {
      missing.push(id);
      continue;
    }
    const options = snapshot.receipts.filter(r => r.capability === id && match(r, model) && r.expiresAt > snapshot.at &&
      !denied.has("tool:" + r.path) &&
      (r.via === "native" || (hostAccess && (r.via !== "local" || !denied.has("local-inference")))));
    if (requested.has("transcription") && snapshot.parakeetProbe && snapshot.parakeetProbe.expiresAt > snapshot.at && hostAccess &&
        !denied.has("gpu") && !denied.has("local-inference") &&
        !denied.has("tool:parakeet") && ["transcription", "local-inference", "gpu"].includes(id))
      options.push(snapshot.parakeetProbe);
    const tool = snapshot.tools[id];
    if (tool && !denied.has("tool:" + tool) && (hostAccess || id === "filesystem" || id === "code-execution"))
      options.push({ path: tool, via: "host", memoryMiB: 0 });
    candidates.set(id,options.filter(r=>(!strict.has(id)||r.via==="local")&&(r.via!=="local"||!denied.has("local:"+id))));
  }
  // A general local-inference receipt proves its own operation only. Prefer
  // an applicable local method, then permit a separately verified tool plus
  // explicit local-inference evidence. Never infer speaker identity from ASR.
  const analyses=[...requested].filter(id=>methods.has(id));
  const combined=requested.has("local-inference")&&analyses.length;
  if(combined){
    const pairs=analyses.flatMap(id=>(candidates.get(id)??[]).filter(r=>r.via==="local")
      .map(r=>({id,r}))).sort((a,b)=>Number(strict.has(b.id))-Number(strict.has(a.id))||
      Number(a.r.expiresAt<snapshot.at+5400000)-Number(b.r.expiresAt<snapshot.at+5400000)||a.r.memoryMiB-b.r.memoryMiB);
    const pair=pairs[0];
    if(pair){candidates.set(pair.id,[pair.r]);candidates.set("local-inference",[pair.r])}
    else candidates.set("local-inference",(candidates.get("local-inference")??[])
      .filter(r=>r.via==="local"&&r!==snapshot.parakeetProbe));
  }
  for(const [id,options] of candidates){
    const chosen=options.filter(r=>!(combined&&methods.has(id)&&r.via==="native"))
      .sort((a,b)=>Number(a.expiresAt<snapshot.at+5400000)-Number(b.expiresAt<snapshot.at+5400000)||a.memoryMiB-b.memoryMiB)[0];
    if (!chosen) { missing.push(id); continue; }
    if(chosen.expiresAt) expiresAt=Math.min(expiresAt,chosen.expiresAt);
    paths.push(id + " via " + chosen.via + "/" + chosen.path);
    if (chosen === snapshot.parakeetProbe && !memory.has(chosen.path))
      paths.push("Use the internal Local Models copy with offline oMLX MLX Audio, " +
        "cpython-3.11 and framework-mlx-base site-packages. Probe scope is English ASR on Metal.");
    if (chosen.memoryMiB) memory.set(chosen.path, Math.max(memory.get(chosen.path) ?? 0, chosen.memoryMiB));
  }
  const memoryMiB = [...memory.values()].reduce((a, b) => a + b, 0);
  if (memoryMiB > snapshot.ceilingMiB) missing.push("memory");
  return { ok: missing.length === 0, missing, paths, models:[...memory.keys()],expiresAt,memoryMiB, constrained: memoryMiB > snapshot.availableMiB };
}

export function planningReport(snapshot, plan, models, routes = {}) {
  const stages = [
    ...(plan.jobs ?? []).map((j, i) => ["Job " + (i + 1), requirements([j.task, j.verify].join("\n"), j.capabilities)]),
    ...(plan.investigations ?? []).map((j, i) => ["Research " + (i + 1), requirements(j.question, j.capabilities)]),
    ...(plan.milestones??[]).map(m=>["milestone-"+m.id,requirements(m.check,m.capabilities)]),
    ["Verification", requirements(plan.acceptance, plan.capabilities)],
  ].filter(([, ids]) => ids.length);
  if (!stages.length) return "No specialized dependencies identified. Recheck tools and permissions before dispatch.";
  const lines = new Map();
  for (const [name, ids] of stages) {
    const options = (routes[name] ?? models).map(m => ({ m, ...assess(snapshot, m, ids) }));
    const valid = options.filter(x => x.ok);
    const sample = valid.find(x => !x.constrained) ?? valid[0];
    const detail = sample
      ? sample.m.model + " (" + sample.paths.join(", ") + ")" +
        (sample.memoryMiB ? " · " + sample.memoryMiB + " MiB" + (sample.constrained ? " waiting for memory" : "") : "") +
        " · fallback " + (valid.find(x => x !== sample)?.m.model ?? "unconfirmed")
      : "Unverified " + (options.sort((a, b) => a.missing.length - b.missing.length)[0]?.missing ?? ids).join(", ") +
        ". No confirmed route covers all requirements.";
    if (!lines.has(detail)) lines.set(detail, []);
    lines.get(detail).push(name);
  }
  const report = [...lines].sort(([a], [b]) => Number(b.startsWith("Unverified")) - Number(a.startsWith("Unverified")))
    .map(([detail, names]) => names.join(", ") + " — " + detail);
  if (stages.some(([, ids]) => ids.some(id => ["audio-understanding", "human-listening"].includes(id))))
    report.push("Listening requires direct evidence. Transcripts, signal measurements and speaker matching are distinct.");
  if (stages.some(([, ids]) => ids.includes("transcription")) && !snapshot.parakeetProbe &&
      snapshot.parakeetRuntime && snapshot.local[parakeet.name]?.status === "present")
    report.push("An internal Parakeet copy and oMLX runtime were detected. Run the offline speech fixture before relying on them.");
  report.push("Host tools depend on the assigned session's permissions. Confirm every material change to acceptance.");
  return report.join("\n");
}


// These are the only two entry points for inference. Both pin the model,
// fixture, interpreter, arguments and environment. The workflow calls only
// refreshProbe after acquiring a resource lease for a transcription task.
export async function probeLocal(record = false) {
  return runProbe(await inventory(), record === true);
}

export async function refreshProbe() {
  try {
    const snapshot = await inventory();
    if (snapshot.parakeetProbe && !snapshot.refreshable) return { status: "current" };
    if (!snapshot.refreshable) return { status: "unapproved" };
    if (memoryAvailableMiB() < parakeet.memoryMiB + 4096 || snapshot.diskMiB < 1024) return { status: "busy" };
    await runProbe(snapshot, true, true);
    const after = await inventory();
    return { status: after.parakeetProbe && after.grantHash === snapshot.grantHash ? "refreshed" : "changed" };
  } catch (e) {
    return { status: e.message === "Busy" ? "busy" : "failed" };
  }
}

export const modelSetup = String.raw`
import sys, pathlib, json, hashlib, os, fcntl, wave, re
folder, packages, fixture = map(pathlib.Path, sys.argv[1:])
# Serialize probes even across multiple T3 profiles. An interrupted process
# releases its lock on the model directory without a stale lease.
lock = os.open(folder, os.O_RDONLY)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(75)
def require(condition):
    if not condition:
        raise ValueError("Probe prerequisite missing")
def verify(path, expected):
    require(not path.is_symlink() and not str(path.resolve()).startswith('/Volumes/'))
    with path.open("rb") as src:
        require(hashlib.file_digest(src, "sha256").hexdigest() == expected)
require(folder.resolve() == folder)
# Pin the model files used to validate this offline probe.
for name, digest in {
    'config.json':'f320f1292511f34ec47f513755fe20fd01dbfc09a925d42730e66059a6e1ef4c',
    'model.safetensors':'05e01c7f396c298cf7d23f61da7b504adeab698f0aaeafd9c82d198625464592',
    'tokenizer.model':'eacec2b0a77f336d4a2ca4a25a7047575d3c2b74de47e997f4c205126ed3135e',
    'tokenizer.vocab':'41130ff456706304a1adec782ccc9e003c4d417e8e324353d281be958cac4e17',
    'vocab.txt':'3cde1409fd78783a79b29ed4d32da57c746993856f7c8263bcb905d2e5839db7',
}.items():
    verify(folder/name, digest)
verify(fixture, "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e")
sys.path.insert(0, str(packages))
import mlx.core as mx
import numpy as np
from mlx_audio.stt.models.parakeet.parakeet import Model
require(mx.metal.is_available())
mx.set_memory_limit(6*2**30)
mx.set_default_device(mx.gpu)
model=Model.from_config(json.loads((folder/'config.json').read_bytes()))
model.load_weights(str(folder/'model.safetensors'), strict=True)
`;
const python = modelSetup+String.raw`with wave.open(str(fixture),'rb') as f:
    require((f.getframerate(),f.getnchannels(),f.getsampwidth(),f.getnframes())==(16000,1,2,176000))
    x=mx.array(np.frombuffer(f.readframes(176000),dtype='<i2').astype(np.float32)/32768.0)
words=re.findall("[a-z0-9]+", model.generate(x).text.lower())
print(json.dumps({"sha256":hashlib.sha256(" ".join(words).encode()).hexdigest(),
                  "words":len(words),"peakMLXBytes":mx.get_peak_memory()}))
`;

async function runProbe(inv, record, refresh = false) {
  const fingerprint = inv.local[parakeet.name]?.fingerprint;
  if (!fingerprint || !inv.parakeetRuntime || inv.invalid) throw Error("Missing catalog entry, internal model, trusted profile or oMLX runtime.");
  if (memoryAvailableMiB() < parakeet.memoryMiB + 4096 || inv.diskMiB < 1024) throw Error("Insufficient memory or free disk space.");
  const temp = mkdtempSync(join(tmpdir(), "ensemble-asr-"));
  try {
    let result;
    try {
      const { stdout } = await exec(parakeet.runtime, [
        "-I", "-S", "-B", "-c", python, join(homedir(), "Local Models", parakeet.name), parakeet.packages, parakeet.fixture,
      ], {
        cwd: temp, timeout: 90000, killSignal: "SIGKILL", maxBuffer: 16384,
        env: { HOME: temp, TMPDIR: temp, PATH: "/usr/bin:/bin", HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
      });
      result = JSON.parse(stdout);
    } catch (e) {
      if (e.code === 75) throw Error("Busy");
      throw Error("Offline speech probe failed. Check concurrent probes, the pinned model and fixture, MLX Audio and Metal.");
    }
    if (result.sha256 !== parakeet.result || result.words !== 22 || !Number.isSafeInteger(result.peakMLXBytes) ||
        result.peakMLXBytes <= 0 || result.peakMLXBytes > 6 * 2 ** 30) throw Error("Speech or memory check failed.");
    const after = await inventory();
    if (after.invalid || after.host !== inv.host || after.parakeetRuntime !== inv.parakeetRuntime ||
        (refresh && (!after.refreshable || after.grantHash !== inv.grantHash)) ||
        after.local[parakeet.name]?.fingerprint !== fingerprint) throw Error("Configuration changed during the probe.");
    const receipt = { probe: parakeet.probe, checkedAt: after.at, host: inv.host, fingerprint,
      runtimeFingerprint: inv.parakeetRuntime, ...result,
      ...(refresh ? { grantHash: inv.grantHash } : { refresh: true }) };
    if (record) {
      const folder = join(profile(), "agent-ensemble");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const stat = lstatSync(folder);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw Error("Unsafe profile folder.");
      const file = join(folder, refresh ? "parakeet-fresh.json" : "parakeet-probe.json");
      const staging = join(folder, "." + randomUUID() + ".tmp");
      try {
        writeFileSync(staging, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
        renameSync(staging, file);
      } finally { rmSync(staging, { force: true }); }
    }
    return { verified: "English transcription", model: parakeet.name,
      fixtureSeconds: 11, ...result, reservationMiB: parakeet.memoryMiB, recorded: record, automaticRefresh: record };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Only the managed local process publishes residency. A stale or unverifiable
// receipt never reduces the reservation for an external model.
export function poolReport(id, report) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw Error("Invalid pool lease");
  const dir=join(profile(),"agent-ensemble","pool");
  mkdirSync(dir,{recursive:true,mode:0o700});
  const st=lstatSync(dir);
  if(!st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o077) || realpathSync(dir)!==dir)throw Error("Unsafe pool receipt directory");
  const file=join(dir,id+".json"),temp=join(dir,randomUUID());
  try{
    writeFileSync(temp,JSON.stringify({...report,lease:id,at:Date.now()}),{flag:"wx",mode:0o600});
    renameSync(temp,file);
  }finally{rmSync(temp,{force:true});}
}
export function poolSample(id) {
  try{
    if(!/^[0-9a-f]{64}$/.test(id))return null;
    const file=join(profile(),"agent-ensemble","pool",id+".json");
    const st=lstatSync(file);
    if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077) || realpathSync(file)!==file || st.size>2048)return null;
    const x=JSON.parse(readFileSync(file,"utf8"));
    if(x.lease!==id || !Number.isSafeInteger(x.pid) || x.pid<2 || x.at>Date.now() || Date.now()-x.at>60000 ||
      ![x.activeMLXBytes,x.peakMLXBytes,x.peakRSSBytes,x.completed,x.failures,x.elapsedMs].every(n=>Number.isSafeInteger(n)&&n>=0))return null;
    let residentMiB=0;
    if(!x.ended){
      const line=execFileSync("/bin/ps",["-ww","-p",String(x.pid),"-o","uid=,rss=,command="],{encoding:"utf8",timeout:400,maxBuffer:65536}).trim();
      const match=line.match(/^(\d+)\s+(\d+)\s+([^\s]+)/);
      if(!match || +match[1]!==process.getuid() || match[3]!=="ae-pool-"+id)return null;
      residentMiB=Math.floor(Math.min(x.activeMLXBytes,+match[2]*1024,6*MiB*1024)/MiB);
    }
    return {residentMiB,peakMLXBytes:x.peakMLXBytes,peakRSSBytes:x.peakRSSBytes,completed:x.completed,
      failures:x.failures,elapsedMs:x.elapsedMs,ended:!!x.ended};
  }catch{return null;}
}
