// What a live session has spent. Its calls reach the ledger when it ends, so the footer, the budget caps and a spawn
// all read them from here until then.

import type { LiveTotals } from "../ledger/live.js";
import type { StandaloneSessionState } from "./session.js";

/** LIVE-4: this session's own direct priced spend so far (excludes subagents, which have their own live.json/ledger rows). */
export function ownRunCostUsd(state: StandaloneSessionState): number {
  let sum = 0;
  for (const c of state.usage.calls) {
    if (typeof c.costUsd === "number" && Number.isFinite(c.costUsd)) sum += c.costUsd;
  }
  return sum;
}

function callUtcDate(ts: string | number): string | null {
  if (typeof ts === "number") {
    return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
  }
  if (ts.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(ts)) {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : ts.slice(0, 10);
  }
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null;
}

/**
 * R4(b): this process's direct priced spend incurred on `todayDate` (YYYY-MM-DD, UTC).
 * Calls with a timestamp are filtered by their own UTC date so an overnight session counts only today's calls;
 * calls without a timestamp fall back to whether the session started on `todayDate`.
 */
export function ownRunCostUsdForDate(
  state: StandaloneSessionState,
  todayDate: string,
  startedUtc: string,
): number {
  const startedToday = startedUtc.slice(0, 10) === todayDate;
  let sum = 0;
  for (const c of state.usage.calls) {
    if (typeof c.costUsd !== "number" || !Number.isFinite(c.costUsd)) continue;
    if (c.ts !== undefined) {
      if (callUtcDate(c.ts) === todayDate) sum += c.costUsd;
    } else if (startedToday) {
      sum += c.costUsd;
    }
  }
  return sum;
}

/** R4(a): prior spend from this session on `todayDate` not yet reflected in `today.json`. */
export function priorUnrecordedTodayCostUsd(state: StandaloneSessionState, todayDate: string): number {
  const prior = state.priorUsage;
  if (prior === undefined || prior.unrecordedTodayDate !== todayDate) return 0;
  const usd = prior.unrecordedTodayCostUsd;
  return typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/** A live session's spend that the ledger does not hold yet. */
export interface LiveSpend {
  /** This process's own calls. */
  ownUsd: number;
  /** The whole run: its calls before a resume, its own, and its subagents'. What the footer counts for the run. */
  runUsd: number;
  /** Its own calls of today (UTC), those of a crashed run included. Subagents record theirs themselves. */
  todayUsd: number;
}

export function liveSpend(state: StandaloneSessionState, now: Date = new Date()): LiveSpend {
  const ownUsd = ownRunCostUsd(state);
  const today = now.toISOString().slice(0, 10);
  return {
    ownUsd,
    runUsd: (state.priorUsage?.costUsd ?? 0) + ownUsd + (state.usage.subagentCostUsd ?? 0),
    todayUsd: priorUnrecordedTodayCostUsd(state, today) + ownRunCostUsdForDate(state, today, state.startedUtc ?? now.toISOString()),
  };
}

/** The run's totals as `live.json` holds them. */
export function liveTotals(state: StandaloneSessionState): LiveTotals {
  const { usage, priorUsage: prior } = state;
  return {
    costUsd: (prior?.costUsd ?? 0) + ownRunCostUsd(state),
    input: (prior?.input ?? 0) + usage.input,
    output: (prior?.output ?? 0) + usage.output,
    cacheRead: (prior?.cacheRead ?? 0) + usage.cacheRead,
    cacheWrite: (prior?.cacheWrite ?? 0) + usage.cacheWrite,
    reasoning: (prior?.reasoning ?? 0) + usage.reasoning,
    calls: (prior?.calls ?? 0) + usage.calls.length,
  };
}
