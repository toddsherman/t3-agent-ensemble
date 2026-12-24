import assert from "node:assert/strict";
import { providerTime } from "./provider-time.mjs";

const PROVIDERS = ["antigravity", "claudeAgent", "codex", "cursor", "opencode", "unknown"];
const METRICS = ["busyMs", "parallelMs", "peak", "timed", "turns"];
const ZEROS = Object.freeze({ turns: 0, timed: 0, busyMs: 0, parallelMs: 0, peak: 0 });

const iso = (ms) => new Date(ms).toISOString();

function turn(session, start, end, provider = "codex") {
  return {
    session,
    started: typeof start === "number" ? iso(start) : start,
    ended: typeof end === "number" ? iso(end) : end,
    observed: { provider, model: "PRIVATE" },
    usage: { input: 8, output: 2, cachedInput: 3 },
    note: "PRIVATE",
  };
}

function zerosExcept(overrides) {
  const value = {};
  for (const key of PROVIDERS) value[key] = { ...ZEROS };
  for (const [key, metrics] of Object.entries(overrides)) value[key] = metrics;
  return value;
}

function freezeDeep(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) freezeDeep(nested);
  }
  return value;
}

function check(run, expected, secrets = ["PRIVATE"]) {
  const snapshot = structuredClone(run);
  freezeDeep(run);
  const value = providerTime(run);
  assert.equal(typeof value, "object");
  assert.ok(value);
  assert.equal(Array.isArray(value), false);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.keys(value).sort(), PROVIDERS);
  for (const key of PROVIDERS) {
    assert.equal(Object.getPrototypeOf(value[key]), Object.prototype);
    assert.deepEqual(Object.keys(value[key]).sort(), METRICS);
  }
  const encoded = JSON.stringify(value);
  for (const secret of secrets) assert.equal(encoded.includes(secret), false);
  assert.deepEqual(run, snapshot);
  assert.deepEqual(value, expected);
  return value;
}

// Missing or null arrays count as no turns; every provider is present with zeros.
check({}, zerosExcept({}));
check({ steps: null }, zerosExcept({}));
check({ steps: [] }, zerosExcept({}));
check({ steps: [null, {}, { turns: null }, { turns: [] }] }, zerosExcept({}));

// Empty providers stay at five zeros when other providers have timed work.
check(
  { steps: [{ turns: [turn("s1", 0, 12)] }] },
  zerosExcept({
    codex: { turns: 1, timed: 1, busyMs: 12, parallelMs: 0, peak: 1 },
  }),
);

// Duplicate and nested turns from the same session never raise peak or parallel time.
check(
  {
    steps: [
      { turns: [turn("same", 0, 20), turn("same", 0, 20)] },
      { turns: [turn("same", 5, 15), turn("same", 8, 12)] },
    ],
  },
  zerosExcept({
    codex: { turns: 4, timed: 4, busyMs: 20, parallelMs: 0, peak: 1 },
  }),
);

// Three distinct sessions: union, multi-session wall time, and peak occupancy.
check(
  {
    steps: [{
      turns: [turn("a", 0, 10), turn("b", 2, 8), turn("c", 4, 6)],
    }],
  },
  zerosExcept({
    codex: { turns: 3, timed: 3, busyMs: 10, parallelMs: 6, peak: 3 },
  }),
);

// Half-open touching boundaries are adjacent, not overlapping.
check(
  {
    steps: [{
      turns: [turn("a", 0, 10), turn("b", 10, 20), turn("a", 20, 25)],
    }],
  },
  zerosExcept({
    codex: { turns: 3, timed: 3, busyMs: 25, parallelMs: 0, peak: 1 },
  }),
);

// Tied starts and ends across sessions still count as simultaneous until the shared end.
check(
  {
    steps: [{
      turns: [turn("a", 0, 10), turn("b", 0, 10), turn("c", 0, 10)],
    }],
  },
  zerosExcept({
    codex: { turns: 3, timed: 3, busyMs: 10, parallelMs: 10, peak: 3 },
  }),
);

// Zero-length intervals are timed but inactive, including when they share a timestamp.
check(
  { steps: [{ turns: [turn("z", 5, 5)] }] },
  zerosExcept({
    codex: { turns: 1, timed: 1, busyMs: 0, parallelMs: 0, peak: 0 },
  }),
);
check(
  {
    steps: [{
      turns: [turn("a", 0, 10), turn("b", 5, 5), turn("c", 5, 5)],
    }],
  },
  zerosExcept({
    codex: { turns: 3, timed: 3, busyMs: 10, parallelMs: 0, peak: 1 },
  }),
);
check(
  { steps: [{ turns: [turn("a", 5, 5), turn("b", 5, 5)] }] },
  zerosExcept({
    codex: { turns: 2, timed: 2, busyMs: 0, parallelMs: 0, peak: 0 },
  }),
);

// Nested overlap of two sessions contributes only the inner wall time to parallelMs.
check(
  { steps: [{ turns: [turn("outer", 0, 30), turn("inner", 10, 20)] }] },
  zerosExcept({
    codex: { turns: 2, timed: 2, busyMs: 30, parallelMs: 10, peak: 2 },
  }),
);

// Partial overlap of two sessions.
check(
  { steps: [{ turns: [turn("a", 0, 10), turn("b", 8, 15)] }] },
  zerosExcept({
    codex: { turns: 2, timed: 2, busyMs: 15, parallelMs: 2, peak: 2 },
  }),
);

function untimed(provider, extra) {
  return zerosExcept({
    [provider]: { turns: 1, timed: 0, busyMs: null, parallelMs: null, peak: null },
    ...extra,
  });
}

// Invalid, reversed, or non-string timestamps are untimed.
check({ steps: [{ turns: [turn("a", "not-iso", 10)] }] }, untimed("codex"));
check({ steps: [{ turns: [turn("a", 0, "yesterday")] }] }, untimed("codex"));
check({ steps: [{ turns: [turn("a", 10, 4)] }] }, untimed("codex"));
check({ steps: [{ turns: [{ ...turn("a", 0, 10), started: 0 }] }] }, untimed("codex"));
check({ steps: [{ turns: [{ ...turn("a", 0, 10), ended: new Date(10) }] }] }, untimed("codex"));
check({ steps: [{ turns: [{ session: "a", observed: { provider: "codex" } }] }] }, untimed("codex"));

// Missing or empty sessions are untimed even when timestamps are valid.
check({ steps: [{ turns: [turn("", 0, 10)] }] }, untimed("codex"));
check({ steps: [{ turns: [{ started: iso(0), ended: iso(10), observed: { provider: "codex" } }] }] }, untimed("codex"));
check({ steps: [{ turns: [turn(null, 0, 10)] }] }, untimed("codex"));
check({ steps: [{ turns: [turn(7, 0, 10)] }] }, untimed("codex"));

// An untimed turn nulls only that provider; other providers keep numeric metrics.
check(
  {
    steps: [
      { turns: [turn("ok", 0, 9, "claudeAgent"), turn("bad", 0, 4, "cursor")] },
      { turns: [{ observed: { provider: "cursor", model: "PRIVATE" } }] },
    ],
  },
  zerosExcept({
    claudeAgent: { turns: 1, timed: 1, busyMs: 9, parallelMs: 0, peak: 1 },
    cursor: { turns: 2, timed: 1, busyMs: null, parallelMs: null, peak: null },
  }),
);

// Unknown routing: unrecognized, missing, or non-listed providers share the unknown bucket.
check(
  {
    steps: [{
      turns: [
        turn("u1", 0, 10, "PRIVATE"),
        turn("u2", 4, 12, "Codex"),
        { session: "u3", started: iso(20), ended: iso(25), note: "PRIVATE" },
      ],
    }],
  },
  zerosExcept({
    unknown: { turns: 3, timed: 3, busyMs: 17, parallelMs: 6, peak: 2 },
  }),
);

// Sessions are scoped per provider: the same session id on two providers is independent.
check(
  {
    steps: [{
      turns: [
        turn("shared", 0, 10, "codex"),
        turn("shared", 0, 10, "opencode"),
        turn("other", 0, 10, "antigravity"),
      ],
    }],
  },
  zerosExcept({
    codex: { turns: 1, timed: 1, busyMs: 10, parallelMs: 0, peak: 1 },
    opencode: { turns: 1, timed: 1, busyMs: 10, parallelMs: 0, peak: 1 },
    antigravity: { turns: 1, timed: 1, busyMs: 10, parallelMs: 0, peak: 1 },
  }),
);

// Null turns route to unknown and are untimed.
check(
  { steps: [{ turns: [null] }] },
  untimed("unknown"),
);

// Pinned audit fixture: flatten across steps, keep private fields out, match expected metrics.
const pinned = {
  secret: "PRIVATE",
  steps: [
    { turns: [turn("a", 0, 10), turn("b", 5, 17)] },
    { turns: [turn("a", 2, 12), turn("a", 17, 20), turn("a", 10, 20, "PRIVATE")] },
    { turns: [{ observed: { provider: "cursor", model: "PRIVATE" } }] },
  ],
};
check(
  pinned,
  zerosExcept({
    codex: { turns: 4, timed: 4, busyMs: 20, parallelMs: 7, peak: 2 },
    cursor: { turns: 1, timed: 0, busyMs: null, parallelMs: null, peak: null },
    unknown: { turns: 1, timed: 1, busyMs: 10, parallelMs: 0, peak: 1 },
  }),
  ["PRIVATE", "\"a\"", "\"b\""],
);
