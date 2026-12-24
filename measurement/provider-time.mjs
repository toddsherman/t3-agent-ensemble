import { provider, providers } from "./provider.mjs";

import { instant } from "./instant.mjs";

function sweep(events) {
  events.sort((a, b) => a.time - b.time);
  const active = new Map(); // Session to its number of open turns.
  let busyMs = 0, parallelMs = 0, peak = 0;
  for (let i = 0; i < events.length;) {
    const { time } = events[i];
    // Apply every change at this instant before looking at the active set. Intervals are half-open.
    for (; i < events.length && events[i].time === time; i++) {
      const { session, change } = events[i];
      const open = (active.get(session) ?? 0) + change;
      if (open) active.set(session, open);
      else active.delete(session);
    }
    if (!active.size) continue;
    // Every open turn still has an end event, so a later event exists.
    const span = events[i].time - time;
    busyMs += span;
    if (active.size > 1) parallelMs += span;
    peak = Math.max(peak, active.size);
  }
  return { busyMs, parallelMs, peak };
}

// Concurrent session time by provider. One untimed turn leaves that provider's time metrics unknown.
export function providerTime(run) {
  const groups = new Map(providers.map(id => [id, { turns: 0, timed: 0, events: [] }]));
  for (const step of run?.steps ?? []) {
    for (const turn of step?.turns ?? []) {
      const group = groups.get(provider(turn));
      group.turns++;
      const session = turn?.session;
      const start = instant(turn?.started), end = instant(turn?.ended);
      if (typeof session !== "string" || !session || !(end >= start)) continue;
      group.timed++;
      if (end > start) {
        group.events.push({ time: start, session, change: 1 }, { time: end, session, change: -1 });
      }
    }
  }
  return Object.fromEntries([...groups].map(([id, { turns, timed, events }]) => [id, {
    turns, timed,
    ...(timed === turns ? sweep(events) : { busyMs: null, parallelMs: null, peak: null }),
  }]));
}
