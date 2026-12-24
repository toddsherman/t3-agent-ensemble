// Pin expected results independently of the provider report implementations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? ".";
const path = (file) => resolve(root, "measurement", file);
const pending = (file) => readFileSync(path(file), "utf8").trim() === "// Pending";
const load = (file) => import(pathToFileURL(path(file)));
const example = (session, start, end, provider = "codex") => ({
  session,
  started: new Date(start).toISOString(),
  ended: new Date(end).toISOString(),
  observed: { provider, model: "PRIVATE" },
  usage: { input: 8, output: 2, cachedInput: 3 },
});
const input = {
  steps: [
    { turns: [example("a", 0, 10), example("b", 5, 17)] },
    { turns: [example("a", 2, 12), example("a", 17, 20), example("a", 10, 20, "PRIVATE")] },
    { turns: [{ observed: { provider: "cursor" } }] },
  ],
};
const expected = ["codex", "claudeAgent", "antigravity", "cursor", "opencode", "unknown"].sort();
const targets = ["provider-time", "provider-usage"].filter((key) => !pending(key + ".mjs"));
assert.ok(targets.length);
for (const key of targets) {
  const test = key + ".test.mjs";
  assert.ok(!pending(test));
  const { providerUsage, providerTime } = await load(key + ".mjs");
  const before = structuredClone(input);
  const value = key === "provider-time" ? providerTime(input) : providerUsage(input);
  assert.deepEqual(input, before);
  assert.deepEqual(Object.keys(value).sort(), expected);
  assert.ok(!JSON.stringify(value).includes("PRIVATE"));
  if (key === "provider-time") {
    assert.deepEqual(value.codex, { turns: 4, timed: 4, busyMs: 20, parallelMs: 7, peak: 2 });
    assert.deepEqual(value.cursor, { turns: 1, timed: 0, busyMs: null, parallelMs: null, peak: null });
    assert.equal(value.unknown.busyMs, 10);
    assert.equal(value.opencode.busyMs, 0);
  } else {
    assert.deepEqual(value.codex, { turns: 4, reported: 4, input: 32, output: 8, cachedInput: 12 });
    assert.deepEqual(value.cursor, { turns: 1, reported: 0, input: null, output: null, cachedInput: null });
    assert.equal(value.unknown.output, 2);
    assert.equal(value.opencode.input, null);
  }
  await load(test);
}
