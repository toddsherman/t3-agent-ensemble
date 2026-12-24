function valid(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function add(total, value) {
  if (total === null || !valid(value)) return null;
  const sum = total + value;
  return Number.isSafeInteger(sum) ? sum : null;
}

export function usage(run) {
  let turns = 0;
  let reported = 0;
  let input = 0;
  let output = 0;
  let cachedInput = 0;
  for (const step of run?.steps ?? []) {
    for (const turn of step?.turns ?? []) {
      const metrics = turn?.usage;
      turns++;
      if (valid(metrics?.input) && valid(metrics?.output)) reported++;
      input = add(input, metrics?.input);
      output = add(output, metrics?.output);
      cachedInput = add(cachedInput, metrics?.cachedInput);
    }
  }
  return {
    turns,
    reported,
    input: turns ? input : null,
    output: turns ? output : null,
    cachedInput: turns ? cachedInput : null,
  };
}
