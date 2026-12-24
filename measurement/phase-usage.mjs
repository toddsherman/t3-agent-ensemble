// Token coverage for each audit phase. Only phase names and numbers leave this module.
import { phase, phases } from "./phase.mjs";
import { usage } from "./usage.mjs";

export function phaseUsage(run) {
  const groups = Object.fromEntries(phases.map((name) => [name, []]));
  for (const step of run?.steps ?? []) groups[phase(step)].push(step);

  return Object.fromEntries(phases.map((name) => {
    const group = groups[name];
    const noTurn = group.filter((step) => !step?.turns?.length).length;
    const { turns, reported, input, output, cachedInput } = usage({ steps: group });
    // A dispatch without observed turns leaves the phase totals unknown.
    const totals = noTurn
      ? { input: null, output: null, cachedInput: null }
      : { input, output, cachedInput };
    return [name, { dispatches: group.length, turns, reported, ...totals, noTurn }];
  }));
}
