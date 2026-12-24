/** A cost to four places, as the reports print it. No figure is `$?`, never `$0.0000` (AGENTS.md rule 4). */
export function usd4(n: number | null | undefined): string {
  return n === null || n === undefined ? "$?" : `$${n.toFixed(4)}`;
}

/** What a set of calls cost: the priced sum, and how many of `calls` had no price. */
export interface Spend {
  calls: number;
  unpriced: number;
  spent_usd: number | null;
}

/** A sum over calls: `$?` when none had a price, `$0.0123+?` when only some did. No calls at all cost nothing. */
export function usdSpend(s: Spend, dividedBy = 1): string {
  if (s.calls === 0) return usd4(0);
  if (s.unpriced >= s.calls) return usd4(null);
  return `${usd4((s.spent_usd ?? 0) / dividedBy)}${s.unpriced > 0 ? "+?" : ""}`;
}

/** The `Spend` of the calls one live run made. */
export function spendOf(calls: readonly { costUsd?: number }[]): Spend {
  const priced = calls.filter((c) => c.costUsd !== undefined);
  return { calls: calls.length, unpriced: calls.length - priced.length, spent_usd: priced.reduce((sum, c) => sum + (c.costUsd ?? 0), 0) };
}

/** SQL for a `Spend`, over `calls` rows. */
export const SPEND_COLUMNS = "COUNT(*) AS calls, COALESCE(SUM(cost_usd IS NULL), 0) AS unpriced, SUM(cost_usd) AS spent_usd";
