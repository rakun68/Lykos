/** "7d" -> 7. Whole days only; anything else is a caller error. */
export function parseSinceDays(since: string): number | null {
  const m = /^(\d+)d$/.exec(since.trim());
  if (!m) return null;
  const days = Number(m[1]);
  return days > 0 ? days : null;
}
