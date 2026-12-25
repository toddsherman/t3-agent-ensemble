// Fixtures use a private profile, dummy file metadata and simulated test receipts.
// The separate probe-local CLI is the only test that loads actual weights.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  inventory, assess, requirements, planningReport, memoryAvailableMiB, runtimeFingerprint,
  parakeet, probeState, refreshProbe,
} from "../lib/capabilities.mjs";

const primary = { instanceId: "primary", model: "reader-1" };
const secondary = { instanceId: "secondary", model: "reader-1" };
const capability = "audio-understanding";

async function lab(t) {
  const home = mkdtempSync(join(tmpdir(), "v17-capabilities-"));
  const previous = { HOME: process.env.HOME, T3CODE_HOME: process.env.T3CODE_HOME };
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const folder = join(home, ".t3", "agent-ensemble");
  process.env.HOME = home;
  process.env.T3CODE_HOME = join(home, ".t3");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, "capabilities.json");
  const localModel = "demo-voice-1";
  const root = join(home, "Local Models", localModel);
  const catalog = join(home, "MODELS.md");
  const weights = join(root, "model.safetensors");
  mkdirSync(root, { recursive: true });
  writeFileSync(catalog, "| Speech/" + localModel + " | offline test asset |\n");
  writeFileSync(join(root, "config.json"), "{}");
  writeFileSync(join(root, "README.md"), "fixture");
  writeFileSync(join(root, "model.safetensors.index.json"), '{"weight_map":{"layer0":"model.safetensors"}}');
  writeFileSync(weights, "metadata only");
  truncateSync(weights, 1024 * 1024);
  const scan = () => inventory(catalog);
  const { host, at } = await scan();
  const receipt = { ...primary, capability, via: "native", checkedAt: at, expiresAt: at + 600000,
    probe: "fixture-v1", sha256: "a".repeat(64) };
  const configure = (receipts, more = {}) =>
    writeFileSync(file, JSON.stringify({ version: 1, host, receipts, ...more }), { mode: 0o600 });
  const local = { ...receipt, via: "local", capability: "transcription", localModel, memoryMiB: 256,
    runtime: process.execPath, runtimeFingerprint: runtimeFingerprint(process.execPath) };
  configure([local]);
  local.fingerprint = (await scan()).local[localModel].fingerprint;
  configure([local]);
  return { scan, configure, receipt, local, weights, root, file, catalog, home };
}

test("v17 / qualification / observed audio obligations stay distinct", () => {
  const ids = requirements("Review by-ear samples, direct listening to speech, automated transcription, speaker embeddings, " +
    "diarization, signal analysis, cross-model agreement and human listening.");
  assert.deepEqual(new Set(ids), new Set([capability, "human-listening", "speaker-matching", "diarization",
    "signal-analysis", "transcription", "cross-model-agreement"]));
  assert.deepEqual(requirements("Repair speaker attribution logic using the fixture only."), []);
  assert.deepEqual(requirements("Fix browser tests without running them."), []);
  assert.deepEqual(requirements("Use Python3 for the audio input handler. No listening is needed."), ["tool:python3"]);
  assert.deepEqual(requirements("Check a fixture only.\nDirect listening required.", ["browser"]), ["browser",capability]);
  assert.deepEqual(requirements('Reject verified "direct listening". Never claim direct listening.'), []);
  assert.deepEqual(requirements('Verify accepted returns true for the real result and false for null, {}, verified "direct listening", numeric 21 and string "22".'), []);
  assert.deepEqual(requirements('Reject "direct listening" metadata, then listen to each clip.'), [capability]);
  assert.deepEqual(requirements('Reject "direct listening".', [capability]), [capability]);
  assert.deepEqual(requirements('Require rejection of null, {}, direct listening, numeric 21 and string "22".'), []);
  assert.deepEqual(requirements("Independently verify the real English transcription."), ["transcription"]);
  assert.deepEqual(requirements("Implement clip playback. No direct listening."), []);
  assert.deepEqual(requirements("Control the audio player without using ASR."), []);
  assert.deepEqual(requirements("Listen to each proposed excerpt and neighboring context.", ["asr"]), ["transcription", capability]);
  assert.deepEqual(requirements("Test via Playwright and ffprobe.", ["browser", "tool:ffmpeg"]), ["browser", "tool:ffmpeg", "tool:ffprobe"]);
  assert.deepEqual(requirements("Generate code", ["invalid ID", "__proto__"]), ["unknown-capability"]);
  assert.deepEqual(requirements("Inspect the screenshot and watch the video. Use internet access."), ["image-understanding", "video-understanding", "internet"]);
});

test("v17 / qualification / local tool path does not imply native or direct listening ability", async t => {
  const { scan, local, configure, receipt } = await lab(t);
  const snapshot = JSON.parse(JSON.stringify(await scan()));
  const path = assess(snapshot, primary, ["transcription"]);
  assert.ok(path.ok);
  assert.equal(path.memoryMiB, 256);
  assert.match(path.paths[0], /via local\/demo-voice/);
  assert.equal(assess(snapshot, primary, [capability]).ok, false);
  assert.equal(assess(snapshot, secondary, ["transcription"]).ok, false);
  configure([{ ...receipt, ...secondary, via: "tool", tool: "audio-fixture" }, local]);
  const key = await scan();
  const alternatives = [primary, secondary].filter(model => assess(key, model, [capability]).ok);
  assert.deepEqual(alternatives, [secondary]);
  const report = planningReport(key, {
    jobs: [{ task: "Listen to each excerpt" }, { task: "Transcribe files" }], acceptance: "Check human listening.",
  }, [primary, secondary]);
  assert.match(report, /audio-fixture/);
  assert.match(report, /Verification — Unverified human-listening/);
  assert.match(report, /256 MiB/);
  assert.ok(!report.includes(local.sha256));
  const constrained = planningReport(key, {
    jobs: [{ task: "Listen to the sample" }], investigations: [{ question: "Transcribe the sample" }],
    acceptance: "Direct listening covers the sample",
  }, [primary, secondary], { "Job 1": [primary], "Research 1": [], Verification: [secondary] });
  assert.match(constrained, /Job 1 — Unverified audio-understanding/);
  assert.match(constrained, /Research 1 — Unverified transcription/);
  assert.match(constrained, /Verification — reader-1 .*audio-fixture/);
});

test("v17 / qualification / exact provider, model, host, version, expiry and session restrictions", async t => {
  const { scan, receipt, configure, file } = await lab(t);
  configure([receipt]);
  const valid = await scan();
  assert.ok(assess(valid, primary, [capability]).ok);
  assert.equal(assess(valid, { ...primary, model: "reader-2" }, [capability]).ok, false);
  assert.equal(assess(valid, secondary, [capability]).ok, false);
  for (const changed of [
    { probe: "fixture-v0" }, { sha256: "" }, { via: "agent-report" }, { via: "tool", tool: "arbitrary shell command" },
    { checkedAt: receipt.expiresAt }, { expiresAt: receipt.checkedAt - 100 }, { expiresAt: receipt.checkedAt + 86400001 },
    { capability: "human-listening" },
  ]) {
    configure([{ ...receipt, ...changed }]);
    assert.deepEqual((await scan()).receipts, []);
  }
  for (const changed of [{ host: "another-device" }, { version: 2 }, { disabled: [{ ...primary, capability }] }]) {
    configure([receipt], changed);
    assert.equal(assess(await scan(), primary, [capability]).ok, false);
  }
  configure([receipt]);
  chmodSync(file, 0o644);
  assert.equal(assess(await scan(), primary, [capability]).ok, false);
});

test("v17 / qualification / disk files alone, partial copies and missing runtimes cannot route", async t => {
  const { scan, configure, local, weights, root, home, catalog } = await lab(t);
  for (const change of [{ runtime: join(home, "missing-binary") }, { runtimeFingerprint: "stale" },
    { memoryMiB: 1 }, { fingerprint: "not-current" }]) {
    configure([{ ...local, ...change }]);
    assert.equal(assess(await scan(), primary, ["transcription"]).ok, false);
  }
  configure([local]);
  const outside = join(home, "dummy-backup.bin");
  writeFileSync(outside, "fixture");
  rmSync(weights);
  assert.equal((await scan()).local[local.localModel].status, "incomplete");
  symlinkSync(outside, weights);
  assert.equal(assess(await scan(), primary, ["transcription"]).ok, false);
  rmSync(root, { recursive: true });
  assert.equal((await scan()).local[local.localModel].status, "absent");
  rmSync(catalog);
  assert.equal(assess(await scan(), primary, ["transcription"]).ok, false);
});

test("v17 / qualification / inference reservations count each model once and detect pressure", async t => {
  const { scan, configure, local } = await lab(t);
  configure([local, { ...local, capability: "gpu" }, { ...local, capability: "local-inference" }]);
  const snapshot = await scan();
  const ids = ["transcription", "local-inference", "gpu"];
  const first = assess(snapshot, primary, ids);
  assert.ok(first.ok);
  assert.equal(first.memoryMiB, 256);
  const waiting = assess({ ...snapshot, availableMiB: first.memoryMiB - 1 }, primary, ids);
  assert.ok(waiting.ok && waiting.constrained);
  assert.equal(assess({ ...snapshot, ceilingMiB: 1 }, primary, ids).ok, false);
  for (const id of ["filesystem", "code-execution", "local-inference"]) {
    const restricted = { ...snapshot, disabled: [{ ...primary, capability: id }] };
    assert.equal(assess(restricted, primary, ["transcription"]).ok, false);
  }
  assert.ok(memoryAvailableMiB() >= 0);
});

test("v17 / qualification / never fabricate a native path from browser, GPU or human labels", async t => {
  const { scan, configure, receipt } = await lab(t);
  configure([]);
  const s = await scan();
  assert.equal(assess(s, { ...primary, model: "audio-browser-gpu-model" }, [capability, "browser", "gpu"]).ok, false);
  configure(["human-listening", "cross-model-agreement", "local-inference", "gpu"].map(capability => ({ ...receipt, capability })));
  assert.equal((await scan()).receipts.length, 0);
  assert.equal(assess(s, primary, ["tool:missing-dependency"]).ok, false);
});

test("v17 / qualification / scoped local probe rejects arbitrary media and arguments before inference", () => {
  const executable = fileURLToPath(new URL("../lib/probe-local.mjs", import.meta.url));
  const invalid = spawnSync(process.execPath, [executable, "--record", "untrusted.wav"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage/);
});

test("v17 / qualification / a tested ASR path can renew only the authorized offline fixture", async t => {
  await lab(t);
  assert.equal((await refreshProbe()).status, "unapproved");
  const at = Date.now();
  const shell = {
    host: "fixture-host", parakeetRuntime: "fixture-runtime", at,
    local: { [parakeet.name]: { fingerprint: "fixture-copy" } },
    diskMiB: 4096, ceilingMiB: 32768, availableMiB: 32768, disabled: [], tools: {}, receipts: [],
  };
  const grant = {
    sha256: parakeet.result, host: shell.host, probe: parakeet.probe,
    runtimeFingerprint: shell.parakeetRuntime, fingerprint: "fixture-copy",
    checkedAt: at - 86400001, words: 22, peakMLXBytes: 2600000000, refresh: true,
  };
  const soon=probeState(shell,{...grant,checkedAt:at-86400000+300000});
  assert.ok(soon.refreshable&&soon.parakeetProbe);
  const expired = probeState(shell, grant);
  assert.equal(expired.refreshable, true);
  assert.equal(expired.parakeetProbe, null);
  assert.equal(probeState(shell, { ...grant, refresh: false }).refreshable, false);
  const fresh = { ...grant, grantHash: expired.grantHash, checkedAt: at };
  const renewed = probeState(shell, grant, fresh);
  assert.ok(renewed.parakeetProbe && !renewed.refreshable);
  const s = { ...shell, ...renewed };
  const asr = assess(s, primary, ["transcription", "local-inference", "gpu"]);
  assert.ok(asr.ok);
  assert.equal(asr.memoryMiB, 8192);
  for (const id of [capability, "human-listening", "speaker-matching", "cross-model-agreement", "diarization"])
    assert.equal(assess(s, primary, [id]).ok, false);
  const changed = [
    null, { ...grant, host: "other" }, { ...grant, probe: "new" }, { ...grant, fingerprint: "changed" },
    { ...grant, runtimeFingerprint: "other" }, { ...grant, checkedAt: at + 10000 }, { ...grant, words: 19 },
  ];
  for (const replacement of changed) {
    const revoked = probeState(shell, replacement, fresh);
    assert.ok(!revoked.parakeetProbe && !revoked.refreshable);
  }
  assert.equal(probeState(shell, grant, { ...fresh, grantHash: "foreign" }).parakeetProbe, null);
  assert.equal(probeState(shell, grant, { ...fresh, sha256: "failed" }).parakeetProbe, null);
});

test("v20 / operation-local inference can complement a verified Python host path, including denials",async t=>{
  const {scan,configure,local}=await lab(t);configure([local]);
  const snapshot=await scan(),model=snapshot.receipts[0];
  assert.equal(model.via,"local");
  const py={...primary,via:"tool",path:"python3",memoryMiB:0,capability:"speaker-matching",expiresAt:snapshot.at+600000};
  snapshot.receipts.push(py);
  const ids=["local-inference","transcription","speaker-matching"];
  const r=assess(snapshot,primary,ids);
  assert.ok(r.ok&&r.paths.includes("speaker-matching via tool/python3"));
  assert.ok(!assess(snapshot,primary,["speaker-matching","local-inference"]).ok);
  assert.ok(!assess(snapshot,primary,[...ids,"local:speaker-matching"]).ok);
  snapshot.receipts.push({...model,capability:"local-inference"});
  assert.ok(assess(snapshot,primary,["local-inference","speaker-matching"]).ok);
  assert.ok(!assess(snapshot,primary,["local-inference","local:speaker-matching"]).ok);
  assert.ok(requirements("Local speaker identification").includes("local:speaker-matching"));
  snapshot.receipts.push({...model,capability:"speaker-matching"});
  assert.ok(assess(snapshot,primary,["local:speaker-matching"]).ok);
  snapshot.disabled=[{...primary,capability:"local:speaker-matching"}];
  assert.ok(!assess(snapshot,primary,["local:speaker-matching"]).ok);
  assert.ok(assess(snapshot,primary,ids).ok);
  snapshot.at+=700000;assert.ok(!assess(snapshot,primary,ids).ok);
});
