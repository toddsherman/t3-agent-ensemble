// Pinned behavioral checks for the two phase reports. Runs on exported Git blobs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? ".";
const source = (file) => readFileSync(resolve(root, "measurement", file), "utf8").trim();
const load = (file) => import(pathToFileURL(resolve(root, "measurement", file)));
const entry = (role, start, end, turns = []) => ({
  role,
  started: new Date(start).toISOString(),
  ended: new Date(end).toISOString(),
  turns,
  note: "PRIVATE",
});
const observed = { usage: { input: 5, output: 2, cachedInput: 1 }, raw: "PRIVATE" };
const steps = [
  entry("implementation", 0, 20, [observed]),
  entry("checker", 10, 28, [observed, {}]),
  entry("checker", 12, 25, [observed]),
  entry("specialist-tests", 22, 26, [observed]),
];
const keys = ["planning", "work", "checker", "specialist", "verification", "repair"].sort();
const targets = ["phase-time", "phase-usage"].filter((key) => source(key + ".mjs") !== "// Pending");
assert.ok(targets.length, "A report must be implemented");
for (const key of targets) {
  const test = key + ".test.mjs";
  assert.ok(source(test) !== "// Pending", "Regression suite required");
  const { phaseTime, phaseUsage } = await load(key + ".mjs");
  const input = { steps: structuredClone(steps) };
  const value = key === "phase-time" ? phaseTime(input) : phaseUsage(input);
  assert.deepEqual(input, { steps });
  assert.deepEqual(Object.keys(value).sort(), keys);
  assert.ok(!JSON.stringify(value).includes("PRIVATE"));
  if (key === "phase-time") {
    assert.deepEqual(value.checker, { dispatches: 2, timed: 2, busyMs: 18, sharedMs: 14, aloneMs: 4 });
    assert.deepEqual(value.work, { dispatches: 1, timed: 1, busyMs: 20, sharedMs: 10, aloneMs: 10 });
    assert.equal(phaseTime({ steps: [...steps, {}] }).work.busyMs, null);
    assert.equal(phaseTime({ steps: [...steps, {}] }).checker.sharedMs, null);
  } else {
    assert.deepEqual(value.checker, {
      dispatches: 2,
      turns: 3,
      reported: 2,
      input: null,
      output: null,
      cachedInput: null,
      noTurn: 0,
    });
    assert.deepEqual(value.work, {
      dispatches: 1,
      turns: 1,
      reported: 1,
      input: 5,
      output: 2,
      cachedInput: 1,
      noTurn: 0,
    });
    assert.equal(phaseUsage({ steps: [...steps, {}] }).work.input, null);
    assert.equal(phaseUsage({ steps: [...steps, {}] }).work.noTurn, 1);
  }
  await load(test);
}
