import assert from "node:assert/strict";
import { phaseTime } from "./phase-time.mjs";

const iso = ms => new Date(ms).toISOString();
const step = (role, start, end) => ({ role, started: iso(start), ended: iso(end) });
const row = (dispatches, timed, busyMs, sharedMs, aloneMs) =>
  ({ dispatches, timed, busyMs, sharedMs, aloneMs });
const zero = row(0, 0, 0, 0, 0);
const empty = {
  planning: zero, work: zero, checker: zero, specialist: zero, verification: zero, repair: zero,
};
for (const run of [{}, { steps: null }, { steps: [] }]) {
  assert.deepEqual(phaseTime(run), empty);
}

// Unsorted duplicates and nesting never create cross-phase sharing on their own.
const work = step("PRIVATE", -5, 15);
const run = { goal: "PRIVATE", steps: [
  step("implementation", 1, 4), work, work, step("implementation", 12, 20),
  { ...step("review", 20, 24), turns: [{ note: "PRIVATE" }] },
] };
const before = structuredClone(run);
const report = phaseTime(run);
assert.deepEqual(run, before);
assert.ok(!JSON.stringify(report).includes("PRIVATE"));
assert.deepEqual(report, { ...empty, work: row(4, 4, 25, 0, 25), verification: row(1, 1, 4, 0, 4) });

// Two other phases overlap each other within planning. Checker changes hands at 8.
assert.deepEqual(phaseTime({ steps: [
  step("planner", 0, 20), step("checker", 2, 8), step("checker", 8, 14),
  step("specialist-tests", 6, 16), step("review", 9, 9),
  { ...step("review", 20, 22), stage: "repair-1" },
] }), {
  ...empty, planning: row(1, 1, 20, 14, 6), checker: row(2, 2, 12, 12, 0),
  specialist: row(1, 1, 10, 10, 0), verification: row(1, 1, 0, 0, 0),
  repair: row(1, 1, 2, 0, 2),
});

assert.deepEqual(phaseTime({ steps: [
  { started: "1970-01-01T01:00:00+01:00", ended: iso(5) }, step("work", 10, 15),
] }).work, row(2, 2, 10, 0, 10));

for (const invalid of [
  {}, step("work", 4, 3), { started: 0, ended: iso(10) },
  { started: iso(0), ended: null }, { started: "invalid", ended: iso(1) },
  { started: iso(0), ended: "March 4, 2024" },
  { started: iso(0), ended: "2023-02-29T00:00:00Z" },
]) {
  assert.deepEqual(phaseTime({ steps: [
    step("work", 0, 10), invalid, step("checker", 2, 8), step("planner", 4, 4),
  ] }), {
    ...empty, work: row(2, 1, null, null, null), checker: row(1, 1, 6, null, null),
    planning: row(1, 1, 0, null, null),
  });
}
assert.deepEqual(phaseTime({ steps: [{}] }), { ...empty, work: row(1, 0, null, null, null) });

const size = 20000;
const steps = Array.from({ length: size }, (_, i) => step(i % 2 ? "checker" : "work", i, i + size));
assert.deepEqual(phaseTime({ steps }), {
  ...empty,
  work: row(size / 2, size / 2, 2 * size - 2, 2 * size - 3, 1),
  checker: row(size / 2, size / 2, 2 * size - 2, 2 * size - 3, 1),
});
