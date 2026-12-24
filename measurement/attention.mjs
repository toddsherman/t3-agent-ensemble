function invalid() {
  throw new TypeError("Invalid attention spans");
}

function jsonField(record, key) {
  const field = Object.getOwnPropertyDescriptor(record, key);
  if (!field?.enumerable || !Object.hasOwn(field, "value")) invalid();
  return field.value;
}

// In start order, only the portion beyond the previous union adds time.
function unionMs(sorted, kind) {
  let total = 0;
  let end = 0;
  for (const span of sorted) {
    if (kind && span.kind !== kind) continue;
    if (span.endMs > end) {
      total += span.endMs - Math.max(end, span.startMs);
      end = span.endMs;
    }
  }
  return total;
}

export function attention(spans) {
  if (spans != null && !Array.isArray(spans)) invalid();
  if (!spans?.length) {
    return { steeringMs: null, reviewMs: null, activeMs: null };
  }

  const sorted = [];
  for (let i = 0; i < spans.length; i++) {
    const span = jsonField(spans, i);
    if (!span || typeof span !== "object" || Array.isArray(span) ||
        Reflect.ownKeys(span).length !== 3) invalid();
    const kind = jsonField(span, "kind");
    const startMs = jsonField(span, "startMs");
    const endMs = jsonField(span, "endMs");
    if ((kind !== "steering" && kind !== "review") ||
        !Number.isSafeInteger(startMs) || startMs < 0 ||
        !Number.isSafeInteger(endMs) || endMs < startMs) invalid();
    sorted.push({ kind, startMs, endMs });
  }
  sorted.sort((a, b) => a.startMs - b.startMs);
  return {
    steeringMs: unionMs(sorted, "steering"),
    reviewMs: unionMs(sorted, "review"),
    activeMs: unionMs(sorted),
  };
}
