import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const load = (k) => import(pathToFileURL(resolve(process.argv[2], k + ".mjs"))).then((m) => m[k]);
const [a, u, d, s] = await Promise.all(["attention", "usage", "delivery", "summary"].map(load));
const A = (startMs, endMs, kind = "review") => ({ kind, startMs, endMs });
const deep = assert.deepStrictEqual;
const base = "d".repeat(64);
const r = {
  status: "completed",
  verified: true,
  verification: [{ verdict: "passed", commit: base }],
  candidate: base,
  elapsedMs: 0,
  repairs: 2,
  raw: "PRIVATE",
};
const usage = (...v) => ({ steps: [{}, ...v.map((usage) => ({ turns: [{ usage }] }))] });
const good = { input: 0, output: 7, cachedInput: 0 };
const max = Number.MAX_SAFE_INTEGER;
const spans = Object.freeze([A(5, 10), A(2, 3), A(0, 6), A(10, 12), A(0, 6), A(8, 16, "steering")].map(Object.freeze));
const checks = {
  union() {
    deep(a(spans), { steeringMs: 8, reviewMs: 12, activeMs: 16 });
  },
  sparse() {
    const x = Array(2);
    x[1] = A(0, 0);
    assert.throws(() => a(x), TypeError);
  },
  missing() {
    for (const x of [null, undefined, []]) deep(a(x), { steeringMs: null, reviewMs: null, activeMs: null });
  },
  zero() {
    deep(a([A(max, max)]), { steeringMs: 0, reviewMs: 0, activeMs: 0 });
  },
  invalid() {
    const errors = new Set();
    for (const v of [
      false,
      {},
      [A(-1, 2)],
      [A(0, max + 1)],
      [A(1, 0)],
      [A(0, 1, "PRIVATE")],
      [A("0", 3)],
      [A(1.5, 2)],
      [null],
      [{ ...A(0, 0), PRIVATE: 1 }],
    ])
      assert.throws(
        () => a(v),
        (e) => {
          errors.add(e.message);
          return e instanceof TypeError && !e.message.includes("PRIVATE");
        },
      );
    assert.equal(errors.size, 1);
  },
  unknownUsage() {
    deep(u({ steps: null }), { turns: 0, reported: 0, input: null, output: null, cachedInput: null });
  },
  partial() {
    deep(u(usage(good, { ...good, input: null })), { turns: 2, reported: 1, input: null, output: 14, cachedInput: 0 });
  },
  overflow() {
    deep(u(usage({ ...good, input: max }, { ...good, input: 1, cachedInput: -1 })), {
      turns: 2,
      reported: 2,
      input: null,
      output: 14,
      cachedInput: null,
    });
  },
  absent() {
    deep(u(usage(good, null)), { turns: 2, reported: 1, input: null, output: null, cachedInput: null });
  },
  valid() {
    deep(d(r), { verified: true, elapsedMs: 0, repairs: 2 });
  },
  failClosed() {
    for (const c of [
      { status: "stopped" },
      { verified: 1 },
      { verification: null },
      { verification: [...r.verification, { commit: base, verdict: "failed" }] },
      { verification: {} },
      ...["a".repeat(41), base.toUpperCase(), 123].map((candidate) => ({
        candidate,
        verification: [{ commit: candidate, verdict: "passed" }],
      })),
    ])
      assert.equal(d({ ...r, ...c }).verified, false);
  },
  invalidTiming() {
    deep(d({ ...r, status: "stopped", elapsedMs: 0.5, repairs: -1 }), {
      verified: false,
      elapsedMs: null,
      repairs: null,
    });
  },
  private() {
    deep(s({ ...r, ...usage(good) }, spans, 0), {
      attention: { steeringMs: 8, reviewMs: 12, activeMs: 16 },
      delivery: { verified: true, elapsedMs: 0, repairs: 2 },
      usage: { turns: 1, reported: 1, ...good },
      savedMs: -16,
    });
  },
  baseline() {
    for (const v of [null, undefined, -1, "10", max + 1]) assert.equal(s(r, spans, v).savedMs, null);
    assert.equal(s(r, [], 9).savedMs, null);
    assert.equal(s(r, [A(0, 0)], 0).savedMs, 0);
  },
  propagate() {
    assert.throws(() => s(r, [{ ...A(1, 3), extra: "PRIVATE" }], 23), TypeError);
  },
};
console.log(
  JSON.stringify(
    Object.entries(checks).map(([name, check]) => {
      try {
        check();
        return { name, pass: true };
      } catch {
        return { name, pass: false };
      }
    }),
  ),
);
