import assert from "node:assert/strict";
import { phaseUsage } from "./phase-usage.mjs";

const PHASES = ["planning", "work", "checker", "specialist", "verification", "repair"];
const FIELDS = ["cachedInput", "dispatches", "input", "noTurn", "output", "reported", "turns"];
const EMPTY = Object.freeze({
  dispatches: 0,
  turns: 0,
  reported: 0,
  input: null,
  output: null,
  cachedInput: null,
  noTurn: 0,
});

const turn = (...metrics) => {
  const usage = {};
  if (metrics.length > 0) usage.input = metrics[0];
  if (metrics.length > 1) usage.output = metrics[1];
  if (metrics.length > 2) usage.cachedInput = metrics[2];
  return { usage, raw: "PRIVATE", note: "PRIVATE" };
};

const step = (role, turns, extra = {}) => ({
  role,
  turns,
  note: "PRIVATE",
  goal: "PRIVATE",
  files: ["PRIVATE"],
  ...extra,
});

function emptyReport() {
  return Object.fromEntries(PHASES.map((name) => [name, { ...EMPTY }]));
}

function freezeDeep(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const nested of Object.values(value)) freezeDeep(nested);
  }
  return value;
}

function assertShape(report) {
  assert.equal(Object.getPrototypeOf(report), Object.prototype);
  assert.deepEqual(Object.keys(report).sort(), [...PHASES].sort());
  for (const name of PHASES) {
    const row = report[name];
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.deepEqual(Object.keys(row).sort(), FIELDS);
    for (const field of ["dispatches", "turns", "reported", "noTurn"]) {
      assert.equal(Number.isSafeInteger(row[field]) && row[field] >= 0, true);
    }
    for (const field of ["input", "output", "cachedInput"]) {
      assert.equal(row[field] === null || (Number.isSafeInteger(row[field]) && row[field] >= 0), true);
    }
  }
  assert.equal(JSON.stringify(report).includes("PRIVATE"), false);
}

function assertUnchanged(run, before) {
  assert.deepEqual(run, before);
}

// Missing and null steps mean none: every phase is present and empty.
{
  for (const run of [{}, { steps: null }, { steps: undefined }, { steps: [] }]) {
    const before = structuredClone(run);
    const report = phaseUsage(run);
    assertShape(report);
    assert.deepEqual(report, emptyReport());
    assertUnchanged(run, before);
  }
}

// All phase keys and routing precedence: checker, specialist-, planner, repair- stage, verification roles, else work.
{
  const run = {
    steps: [
      step("checker", [turn(1, 1, 0)], { stage: "repair-1" }),
      step("specialist-tests", [turn(2, 2, 0)], { stage: "repair-2" }),
      step("planner", [turn(3, 3, 0)], { stage: "repair-3" }),
      step("review", [turn(4, 4, 0)], { stage: "repair-4" }),
      step("correctness", [turn(5, 5, 0)]),
      step("adversarial", [turn(6, 6, 0)]),
      step("implementation", [turn(7, 7, 0)]),
      step("specialist", [turn(8, 8, 0)]),
      step(undefined, [turn(9, 9, 0)]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(freezeDeep(structuredClone(run)));
  assertShape(report);
  assert.deepEqual(report.checker, {
    dispatches: 1, turns: 1, reported: 1, input: 1, output: 1, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.specialist, {
    dispatches: 1, turns: 1, reported: 1, input: 2, output: 2, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.planning, {
    dispatches: 1, turns: 1, reported: 1, input: 3, output: 3, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.repair, {
    dispatches: 1, turns: 1, reported: 1, input: 4, output: 4, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.verification, {
    dispatches: 2, turns: 2, reported: 2, input: 11, output: 11, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.work, {
    dispatches: 3, turns: 3, reported: 3, input: 24, output: 24, cachedInput: 0, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Mixed observed turns with absent, null, and empty turns: noTurn counts each affected step once.
{
  const run = {
    steps: [
      step("implementation", [turn(5, 2, 1)]),
      step("implementation", []),
      { role: "implementation", turns: null, note: "PRIVATE" },
      { role: "implementation", note: "PRIVATE" },
      step("checker", [turn(5, 2, 1), {}]),
      step("checker", [turn(5, 2, 1)]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.work, {
    dispatches: 4, turns: 1, reported: 1, input: null, output: null, cachedInput: null, noTurn: 3,
  });
  assert.deepEqual(report.checker, {
    dispatches: 2, turns: 3, reported: 2, input: null, output: null, cachedInput: null, noTurn: 0,
  });
  assert.deepEqual(report.planning, EMPTY);
  assertUnchanged(run, before);
}

// Phase isolation: a noTurn dispatch nulls only that phase's totals and keeps other phases intact.
{
  const run = {
    steps: [
      step("implementation", [turn(5, 2, 1)]),
      {},
      step("checker", [turn(8, 3, 2)]),
      step("planner", [turn(1, 1, 1)]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.work, {
    dispatches: 2, turns: 1, reported: 1, input: null, output: null, cachedInput: null, noTurn: 1,
  });
  assert.deepEqual(report.checker, {
    dispatches: 1, turns: 1, reported: 1, input: 8, output: 3, cachedInput: 2, noTurn: 0,
  });
  assert.deepEqual(report.planning, {
    dispatches: 1, turns: 1, reported: 1, input: 1, output: 1, cachedInput: 1, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Missing metrics on an observed turn keep counts and null only the incomplete metric sums.
{
  const run = {
    steps: [
      step("planner", [turn(4, 1, 0), { usage: { output: 2, cachedInput: 0 }, raw: "PRIVATE" }]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.planning, {
    dispatches: 1, turns: 2, reported: 1, input: null, output: 3, cachedInput: 0, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Explicit zeros are valid reported values and remain zero rather than unknown.
{
  const run = { steps: [step("review", [turn(0, 0, 0), turn(0, 0, 0)])] };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.verification, {
    dispatches: 1, turns: 2, reported: 2, input: 0, output: 0, cachedInput: 0, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Cached input stays a separate metric and is never added into input.
{
  const run = { steps: [step("specialist-security", [turn(5, 2, 9), turn(3, 1, 4)])] };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.specialist, {
    dispatches: 1, turns: 2, reported: 2, input: 8, output: 3, cachedInput: 13, noTurn: 0,
  });
  assert.notEqual(report.specialist.input, 8 + 13);
  assertUnchanged(run, before);
}

// Missing cache coverage nulls cachedInput while input, output, and reported stay complete.
{
  const run = { steps: [step("checker", [turn(5, 2)])] };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.checker, {
    dispatches: 1, turns: 1, reported: 1, input: 5, output: 2, cachedInput: null, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Negative, non-integer, and unsafe values invalidate that metric and skip reported when input or output is bad.
{
  const run = {
    steps: [
      step("implementation", [turn(-1, 2, 0)]),
      step("checker", [turn(1.5, 2, 0)]),
      step("planner", [turn(1, Number.MAX_SAFE_INTEGER + 1, 0)]),
      step("review", [turn(4, 1, -3)]),
      step("specialist-tests", [turn(4, 1, Number.NaN)]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.work, {
    dispatches: 1, turns: 1, reported: 0, input: null, output: 2, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.checker, {
    dispatches: 1, turns: 1, reported: 0, input: null, output: 2, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.planning, {
    dispatches: 1, turns: 1, reported: 0, input: 1, output: null, cachedInput: 0, noTurn: 0,
  });
  assert.deepEqual(report.verification, {
    dispatches: 1, turns: 1, reported: 1, input: 4, output: 1, cachedInput: null, noTurn: 0,
  });
  assert.deepEqual(report.specialist, {
    dispatches: 1, turns: 1, reported: 1, input: 4, output: 1, cachedInput: null, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Sum overflow on one metric nulls that total and leaves the other safe sums in place.
{
  const run = {
    steps: [
      step("implementation", [
        turn(Number.MAX_SAFE_INTEGER, 1, 0),
        turn(1, 2, 0),
      ]),
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.work, {
    dispatches: 1, turns: 2, reported: 2, input: null, output: 3, cachedInput: 0, noTurn: 0,
  });
  assertUnchanged(run, before);
}

// Empty groups keep unknown totals; a phase whose dispatches all lack turns keeps counts and null totals.
{
  const run = {
    steps: [
      step("planner", []),
      { role: "checker", turns: null, note: "PRIVATE" },
    ],
  };
  const before = structuredClone(run);
  const report = phaseUsage(run);
  assertShape(report);
  assert.deepEqual(report.planning, {
    dispatches: 1, turns: 0, reported: 0, input: null, output: null, cachedInput: null, noTurn: 1,
  });
  assert.deepEqual(report.checker, {
    dispatches: 1, turns: 0, reported: 0, input: null, output: null, cachedInput: null, noTurn: 1,
  });
  assert.deepEqual(report.work, EMPTY);
  assert.deepEqual(report.specialist, EMPTY);
  assert.deepEqual(report.verification, EMPTY);
  assert.deepEqual(report.repair, EMPTY);
  assertUnchanged(run, before);
}

// Privacy and deep input immutability on a mixed run that also matches the pinned checker shape.
{
  const observed = { usage: { input: 5, output: 2, cachedInput: 1 }, raw: "PRIVATE" };
  const run = {
    secret: "PRIVATE",
    steps: [
      { role: "implementation", turns: [observed], note: "PRIVATE" },
      { role: "checker", turns: [observed, {}], note: "PRIVATE" },
      { role: "checker", turns: [observed], note: "PRIVATE" },
      { role: "specialist-tests", turns: [observed], note: "PRIVATE" },
    ],
  };
  const before = structuredClone(run);
  const frozen = freezeDeep(structuredClone(run));
  const report = phaseUsage(frozen);
  assertShape(report);
  assert.deepEqual(report.work, {
    dispatches: 1, turns: 1, reported: 1, input: 5, output: 2, cachedInput: 1, noTurn: 0,
  });
  assert.deepEqual(report.checker, {
    dispatches: 2, turns: 3, reported: 2, input: null, output: null, cachedInput: null, noTurn: 0,
  });
  assert.deepEqual(report.specialist, {
    dispatches: 1, turns: 1, reported: 1, input: 5, output: 2, cachedInput: 1, noTurn: 0,
  });
  const withBare = phaseUsage({ steps: [...run.steps, {}] });
  assert.equal(withBare.work.input, null);
  assert.equal(withBare.work.noTurn, 1);
  assert.equal(withBare.work.dispatches, 2);
  assert.equal(withBare.checker.input, null);
  assertUnchanged(run, before);
  assert.deepEqual(frozen, before);
}

console.log("phase-usage tests passed");
