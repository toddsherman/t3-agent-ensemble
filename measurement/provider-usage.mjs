import { provider, providers } from "./provider.mjs";
import { usage } from "./usage.mjs";

// Token coverage grouped by the observed provider of each turn.
export function providerUsage(run) {
  const grouped = Object.fromEntries(providers.map(key => [key, []]));
  for (const step of run?.steps ?? []) {
    for (const turn of step?.turns ?? []) grouped[provider(turn)].push(turn);
  }
  return Object.fromEntries(providers.map(key => [key, usage({ steps: [{ turns: grouped[key] }] })]));
}
