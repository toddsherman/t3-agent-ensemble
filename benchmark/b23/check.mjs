import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [, , root = ".", part = "all"] = process.argv;
const spans = [
  { kind: "review", startMs: 4, endMs: 10 },
  { kind: "steering", startMs: 0, endMs: 6 },
];
const candidate = "a".repeat(40);
const run = {
  candidate,
  status: "completed",
  verified: true,
  verification: [{ commit: candidate, verdict: "passed" }],
  elapsedMs: 200,
  repairs: 0,
  steps: [{ turns: [{ usage: { input: 3, output: 5, cachedInput: 1 } }] }],
  private: "omit",
};
const want = {
  attention: { steeringMs: 6, reviewMs: 6, activeMs: 10 },
  usage: { turns: 1, reported: 1, input: 3, output: 5, cachedInput: 1 },
  delivery: { verified: true, elapsedMs: 200, repairs: 0 },
};
const checks = {
  attention(fn) {
    assert.deepEqual(fn(spans), want.attention);
    assert.throws(() => fn([{ ...spans[0], notes: "omit" }]), TypeError);
  },
  usage(fn) {
    assert.deepEqual(fn(run), want.usage);
    assert.equal(fn({ steps: [{ turns: [{}] }] }).output, null);
  },
  delivery(fn) {
    assert.deepEqual(fn(run), want.delivery);
    assert.equal(fn({ ...run, candidate: "b".repeat(40) }).verified, false);
  },
  summary(fn) {
    assert.deepEqual(fn(run, spans, 15), { ...want, savedMs: 5 });
    assert.equal(fn({ ...run, verified: false }, spans, 15).savedMs, null);
  },
};
assert.ok(part === "all" || Object.hasOwn(checks, part));
for (const [key, test] of Object.entries(checks))
  if (part === "all" || key === part) {
    const m = await import(pathToFileURL(resolve(root, key + ".mjs")));
    test(m[key]);
    console.log(key + " passed");
  }
