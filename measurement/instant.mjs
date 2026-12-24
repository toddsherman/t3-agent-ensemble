// Require a zone so a missing offset cannot distort overlap between providers.
// Date.parse also accepts non-ISO text and normalizes impossible calendar days.
const timestamp =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

export function instant(value) {
  if (typeof value !== "string") return NaN;
  const match = timestamp.exec(value);
  if (!match) return NaN;
  const [, year, month, day] = match;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (+day > days[month - 1]) return NaN;
  return Date.parse(value);
}
