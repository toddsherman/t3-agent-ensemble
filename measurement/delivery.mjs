function counter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function delivery(run) {
  const candidate = run?.candidate;
  const last = Array.isArray(run?.verification) ? run.verification.at(-1) : null;
  const verified = run?.status === "completed" &&
    run.verified === true &&
    typeof candidate === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate) &&
    last?.verdict === "passed" &&
    last.commit === candidate;

  return {
    verified,
    elapsedMs: counter(run?.elapsedMs),
    repairs: counter(run?.repairs),
  };
}
