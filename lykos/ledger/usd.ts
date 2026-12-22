/** A cost to four places, as the reports print it. */
export function usd4(n: number | null | undefined): string {
  return `$${(n ?? 0).toFixed(4)}`;
}
