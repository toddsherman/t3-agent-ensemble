import assert from "node:assert/strict";
import { providerUsage } from "./provider-usage.mjs";

const keys = ["codex", "claudeAgent", "antigravity", "cursor", "opencode", "unknown"];
const fields = ["turns", "reported", "input", "output", "cachedInput"];
const empty = { turns: 0, reported: 0, input: null, output: null, cachedInput: null };
const turn = (provider, input, output, cachedInput) => ({
  observed: { provider }, usage: { input, output, cachedInput },
});
const run = (...turns) => ({ steps: [{ turns }] });
const freeze = value => {
  if (value && typeof value === "object") Object.values(value).forEach(freeze);
  return Object.freeze(value);
};

// Missing or null arrays give every provider an empty bucket.
for (const input of [
  undefined, null, {}, { steps: null }, { steps: [] },
  { steps: [null, {}, { turns: null }, { turns: [] }] },
]) {
  const result = providerUsage(input);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(Object.keys(result), keys);
  for (const key of keys) assert.deepEqual(result[key], empty);
}

// Each fixed provider is reported under its own key with the exact shape.
const each = providerUsage(run(...keys.map((key, i) => turn(key, i + 1, i + 2, i + 3))));
keys.forEach((key, i) => {
  assert.deepEqual(Object.keys(each[key]), fields);
  assert.deepEqual(each[key], { turns: 1, reported: 1, input: i + 1, output: i + 2, cachedInput: i + 3 });
});

// A dispatch without turns is not attributed to its requested provider.
const dispatched = providerUsage({ steps: [{ provider: "codex", requested: { provider: "cursor" }, turns: [] }] });
for (const key of keys) assert.deepEqual(dispatched[key], empty);

// The observed provider wins over the requested route.
const routed = providerUsage({ steps: [{
  provider: "codex", requested: { provider: "codex" },
  turns: [{ ...turn("cursor", 4, 5, 1), requested: { provider: "opencode" } }],
}] });
assert.equal(routed.cursor.turns, 1);
assert.deepEqual(routed.codex, empty);
assert.deepEqual(routed.opencode, empty);

// Every listed occurrence counts once, across steps.
const repeated = turn("codex", 2, 3, 1);
assert.deepEqual(providerUsage({ steps: [{ turns: [repeated] }, { turns: [repeated] }] }).codex,
  { turns: 2, reported: 2, input: 4, output: 6, cachedInput: 2 });

// Explicit zero is known, and cached input stays separate from input.
assert.deepEqual(providerUsage(run(turn("codex", 0, 0, 0))).codex,
  { turns: 1, reported: 1, input: 0, output: 0, cachedInput: 0 });
assert.deepEqual(providerUsage(run(turn("codex", 10, 2, 7))).codex,
  { turns: 1, reported: 1, input: 10, output: 2, cachedInput: 7 });

// One bad metric nulls only its own total, only in its own provider.
for (const bad of [undefined, null, -1, 1.5, NaN, Infinity, "1", Number.MAX_SAFE_INTEGER + 1]) {
  for (const metric of ["input", "output", "cachedInput"]) {
    const broken = turn("codex", 1, 1, 1);
    broken.usage[metric] = bad;
    const result = providerUsage(run(turn("codex", 2, 3, 4), broken, turn("cursor", 5, 6, 7)));
    assert.deepEqual(result.codex, {
      turns: 2, reported: metric === "cachedInput" ? 2 : 1,
      input: 3, output: 4, cachedInput: 5, [metric]: null,
    });
    assert.deepEqual(result.cursor, { turns: 1, reported: 1, input: 5, output: 6, cachedInput: 7 });
  }
}

// An overflowing total stays unknown even if later turns are small.
const max = Number.MAX_SAFE_INTEGER;
assert.deepEqual(providerUsage(run(turn("codex", max, 1, 0), turn("codex", 1, 1, 0), turn("codex", 0, 0, 0))).codex,
  { turns: 3, reported: 3, input: null, output: 2, cachedInput: 0 });

// A turn without usage is observed but not reported.
assert.deepEqual(providerUsage(run({ observed: { provider: "cursor" } })).cursor,
  { turns: 1, reported: 0, input: null, output: null, cachedInput: null });

// Unrecognised and missing providers share the unknown bucket without leaking names.
const private_ = freeze({ secret: "PRIVATE", steps: [{ title: "PRIVATE", turns: [
  { ...turn("PRIVATE", 1, 1, 0), session: "PRIVATE", observed: { provider: "PRIVATE", model: "PRIVATE" } },
  turn("__proto__", 1, 1, 0), turn("toString", 1, 1, 0), turn(undefined, 1, 1, 0),
  { usage: { input: 1, output: 1, cachedInput: 0 } }, null,
] }] });
const before = structuredClone(private_);
const hidden = providerUsage(private_);
assert.deepEqual(private_, before);
assert.deepEqual(Object.keys(hidden), keys);
assert.deepEqual(hidden.unknown, { turns: 6, reported: 5, input: null, output: null, cachedInput: null });
assert.ok(!JSON.stringify(hidden).includes("PRIVATE"));

console.log("provider-usage: all assertions passed");
