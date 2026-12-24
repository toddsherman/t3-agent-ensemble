import { attention } from "./attention.mjs";
import { delivery } from "./delivery.mjs";
import { usage } from "./usage.mjs";

export function summary(run, spans, soloActiveMs) {
  const measured = attention(spans);
  const result = delivery(run);
  const savedMs = result.verified && measured.activeMs !== null &&
    Number.isSafeInteger(soloActiveMs) && soloActiveMs >= 0
    ? soloActiveMs - measured.activeMs
    : null;

  return { delivery: result, usage: usage(run), attention: measured, savedMs };
}
