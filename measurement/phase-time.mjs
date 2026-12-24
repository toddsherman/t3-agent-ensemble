import { phase, phases } from "./phase.mjs";

import { instant } from "./instant.mjs";

export function phaseTime(run) {
  const result = Object.fromEntries(phases.map(name => [name, {
    dispatches: 0, timed: 0, busyMs: 0, sharedMs: 0, aloneMs: 0,
  }]));
  const events = [];
  let incomplete = false;
  for (const step of run?.steps ?? []) {
    const row = result[phase(step)];
    row.dispatches++;
    const start = instant(step?.started);
    const end = instant(step?.ended);
    if (!(end >= start)) {
      incomplete = true;
      continue;
    }
    row.timed++;
    if (start < end) {
      events.push({ at: start, row, delta: 1 }, { at: end, row, delta: -1 });
    }
  }

  // Charge each gap before changing counts. Tied endpoints have no gap.
  events.sort((a, b) => a.at - b.at);
  const active = new Map();
  let previous = events[0]?.at;
  for (const { at, row, delta } of events) {
    if (at > previous) {
      const elapsed = at - previous;
      for (const current of active.keys()) {
        current.busyMs += elapsed;
        if (active.size > 1) current.sharedMs += elapsed;
      }
      previous = at;
    }
    const count = (active.get(row) ?? 0) + delta;
    if (count) active.set(row, count);
    else active.delete(row);
  }

  for (const row of Object.values(result)) {
    if (row.timed !== row.dispatches) row.busyMs = null;
    if (incomplete && row.dispatches) {
      row.sharedMs = row.aloneMs = null;
    } else {
      row.aloneMs = row.busyMs - row.sharedMs;
    }
  }
  return result;
}
