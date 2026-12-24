// Independent reference checks for production audit calculations. Compare the
// event sweeps against a deliberately simple minute-free, discrete clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { phaseTime } from "../measurement/phase-time.mjs";
import { providerTime } from "../measurement/provider-time.mjs";
import { phaseUsage } from "../measurement/phase-usage.mjs";
import { providerUsage } from "../measurement/provider-usage.mjs";

const iso = (ms) => new Date(ms).toISOString();
test("Phase overlap and provider concurrency match a discrete clock in 300 histories", () => {
  let seed = 42;
  const random = (n) => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n;
  for (let i = 0; i < 300; i++) {
    const list = Array.from({ length: random(20) }, () => {
      const a = random(18),
        b = a + random(12);
      const phase = ["work", "planning", "checker"][random(3)];
      const provider = random(3) ? "codex" : "opencode";
      const session = String(random(4));
      const interval = { started: iso(a), ended: iso(b) };
      return {
        a,
        b,
        phase,
        provider,
        session,
        step: {
          ...interval,
          role: phase === "planning" ? "planner" : phase,
          turns: [{ ...interval, session, observed: { provider } }],
        },
      };
    });
    const run = { steps: list.map((e) => e.step) };
    const byPhase = phaseTime(run),
      byProvider = providerTime(run);
    const clock = Array.from({ length: 30 }, (_, n) => list.filter((e) => e.a <= n && n < e.b));
    for (const phase of ["planning", "work", "checker"]) {
      const occupied = clock.filter((t) => t.some((e) => e.phase === phase));
      const shared = occupied.filter((t) => t.some((e) => e.phase !== phase));
      assert.equal(byPhase[phase].busyMs, occupied.length);
      assert.equal(byPhase[phase].sharedMs, shared.length);
      assert.equal(byPhase[phase].aloneMs, occupied.length - shared.length);
    }
    for (const provider of ["codex", "opencode"]) {
      const counts = clock.map((t) => new Set(t.filter((e) => e.provider === provider).map((e) => e.session)).size);
      assert.equal(byProvider[provider].busyMs, counts.filter((n) => n > 0).length);
      assert.equal(byProvider[provider].parallelMs, counts.filter((n) => n > 1).length);
      assert.equal(byProvider[provider].peak, Math.max(...counts));
    }
  }
});
test("A missing dispatch and a missing token metric have different effects", () => {
  const run = {
    steps: [
      { role: "checker", turns: [{ observed: { provider: "codex" }, usage: { input: 0, output: 5, cachedInput: 0 } }] },
      { role: "checker", turns: null },
      {
        role: "specialist-security",
        turns: [{ observed: { provider: "PRIVATE" }, usage: { input: 8, output: null, cachedInput: 0 } }],
      },
    ],
  };
  const groups = phaseUsage(run),
    providers = providerUsage(run);
  assert.equal(groups.checker.noTurn, 1);
  assert.equal(groups.checker.input, null);
  assert.equal(groups.specialist.input, 8);
  assert.equal(providers.codex.input, 0);
  assert.equal(providers.unknown.output, null);
  assert.doesNotMatch(JSON.stringify([groups, providers]), /PRIVATE/);
});
test("Both clocks reject impossible dates and dates without a zone", () => {
  for (const started of ["2026-02-29T00:00:00Z", "2026-02-28T00:00:00"]) {
    const span = { started, ended: "2026-03-02T00:00:00Z" };
    const run = { steps: [{ ...span, turns: [{ ...span, session: "one" }] }] };
    assert.equal(phaseTime(run).work.timed, 0);
    assert.equal(providerTime(run).unknown.timed, 0);
  }
});
