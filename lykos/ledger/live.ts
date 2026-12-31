// The one addition to the write path docs/07-ui-and-hud.md §1.1 calls for:
// small, atomically-written cache files that let a fast reader (the
// status-line adapter, the stderr HUD) show current numbers without opening
// SQLite. Justified by measurement, not by the doc alone — see DECISIONS.md
// 2026-08-29 "live.json cache, measured": a cold `node` process that opens
// the real ledger in WAL mode and runs one query measured p50 78ms / p95 95ms
// on the dev machine, against p50 47ms / p95 56ms for a bare JSON read at the
// same process-start cost. Against the §8 budget of p95 < 50ms including node
// start, SQLite alone already exceeds it; the cache is what makes the budget
// reachable at all, not a premature optimisation.
//
// The ledger stays authoritative. Both files may be deleted at any time —
// a reader that finds them missing or unparsable falls back to null, never
// throws, and a caller falls back to the ledger itself.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface LiveTotals {
  /** T238: null while no call is recorded (a session before its ingest): usage unknown, never $0. */
  costUsd: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  calls: number;
  /** Of `calls`, those with no price. Absent in a file an older Lykos wrote. */
  unpricedCalls?: number;
}

export interface LiveLastCall {
  tsUtc: string;
  agent: string;
  phase: string | null;
  provider: string;
  model: string;
  contextBefore: number | null;
  contextAfter: number | null;
  /** T4.1: catalog measurement for this call; null if unmeasured. */
  toolSchemaTokens: number | null;
  toolCount: number | null;
  /** T4.2: true when this call's tool-schema hash differs from the previous. */
  prefixChanged: boolean;
}

export interface LiveSnapshot {
  schemaVersion: 1;
  sessionId: string;
  taskId: string | null;
  brief: string | null;
  startedUtc: string;
  heartbeatUtc: string;
  endedUtc: string | null;
  outcome: string | null;
  outcomeSource: string | null;
  totals: LiveTotals;
  lastCall: LiveLastCall | null;
  /** T238: model turns ended so far, written at each turn end. Absent when nothing counted them. */
  turns?: number;
  /** The tool the session started last. Absent before its first. */
  lastTool?: string;
  /** R4: spend incurred on one local day (YYYY-MM-DD), for sessions that span midnight. */
  todaySpend?: { date: string; costUsd: number };
}

export interface TodayRollup {
  schemaVersion: 1;
  date: string; // YYYY-MM-DD, UTC
  spentUsd: number;
  sessions: number;
  successes: number;
  updatedUtc: string;
}

/** Directory sibling to ledger.db that holds one subdirectory per session. */
export function sessionsDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), "sessions");
}

export function liveSnapshotPath(ledgerPath: string, sessionId: string): string {
  return join(sessionsDir(ledgerPath), sessionId, "live.json");
}

export function todayRollupPath(ledgerPath: string): string {
  return join(dirname(ledgerPath), "today.json");
}

/** The calendar day (YYYY-MM-DD) a moment falls on where the person is: what "today" means everywhere spend is shown. */
export function localDay(at: Date | string | number = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** That day's bounds `[startUtc, endUtc)` as UTC timestamps, for range queries on indexed timestamp columns. A day the
 *  clocks change is 23 or 25 hours long. */
export function localDayBounds(now: Date = new Date()): { date: string; startUtc: string; endUtc: string } {
  const midnight = (plus: number): string => new Date(now.getFullYear(), now.getMonth(), now.getDate() + plus).toISOString();
  return { date: localDay(now), startUtc: midnight(0), endUtc: midnight(1) };
}

/** Directory sibling to `sessions/` holding one empty marker file per open (`endedUtc === null`) session (R3). */
export function runningSessionsDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), "running");
}

function runningMarkerPath(ledgerPath: string, sessionId: string): string {
  return join(runningSessionsDir(ledgerPath), sessionId);
}

function markSessionRunning(ledgerPath: string, sessionId: string): void {
  const marker = runningMarkerPath(ledgerPath, sessionId);
  if (existsSync(marker)) return;
  try {
    ensureRunningIndex(ledgerPath);
    writeFileSync(marker, "", "utf8");
  } catch {
    // Index is a best-effort cache; a filesystem hiccup must not fail a session write.
  }
}

function unmarkSessionRunning(ledgerPath: string, sessionId: string): void {
  // No index yet means nothing to remove: creating it empty here would stop the seed from ever running.
  if (!existsSync(runningSessionsDir(ledgerPath))) return;
  try {
    rmSync(runningMarkerPath(ledgerPath, sessionId), { force: true });
  } catch {
    // Index is a best-effort cache; stale entries are dropped on read.
  }
}

/**
 * Builds `running/` once, from `sessions/`, for a workspace whose sessions predate the index. The first writer
 * or reader to find it missing seeds it, so a session opened before the upgrade is never left out. The markers
 * are written in a scratch directory and renamed into place, so no reader sees a partial index; a process that
 * loses the rename to another one drops its copy.
 */
function ensureRunningIndex(ledgerPath: string): void {
  const runningDir = runningSessionsDir(ledgerPath);
  if (existsSync(runningDir)) return;
  const scratch = join(dirname(ledgerPath), "cache", `running-seed-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(scratch, { recursive: true });
    const dir = sessionsDir(ledgerPath);
    for (const id of existsSync(dir) ? readdirSync(dir) : []) {
      const snap = readLiveSnapshot(ledgerPath, id);
      if (snap !== null && snap.endedUtc === null) writeFileSync(join(scratch, id), "", "utf8");
    }
    renameSync(scratch, runningDir);
  } catch {
    // Another process seeded it first, or the disk refused: the index is a best-effort cache.
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Write-temp-then-rename so a reader never observes a half-written file. */
function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, path);
  } catch (err) {
    // D15: a failed rename (on Windows, a reader holding the target open)
    // must not leave the temporary file behind; the caller still sees the error.
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function writeLiveSnapshot(ledgerPath: string, snapshot: LiveSnapshot): void {
  writeAtomic(liveSnapshotPath(ledgerPath, snapshot.sessionId), JSON.stringify(snapshot));
  if (snapshot.endedUtc === null) {
    markSessionRunning(ledgerPath, snapshot.sessionId);
  } else {
    unmarkSessionRunning(ledgerPath, snapshot.sessionId);
  }
}

/** Never throws: a missing or corrupt cache file is a cache miss, not an error. */
export function readLiveSnapshot(ledgerPath: string, sessionId: string): LiveSnapshot | null {
  const path = liveSnapshotPath(ledgerPath, sessionId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LiveSnapshot;
  } catch {
    return null;
  }
}

/**
 * T238: records the turn count at a turn end. Only an existing snapshot is updated (the boot row writes the
 * first one); a missing or unreadable one is a cache miss and nothing is written.
 */
export function recordLiveTurns(ledgerPath: string, sessionId: string, turns: number): void {
  const snap = readLiveSnapshot(ledgerPath, sessionId);
  if (snap === null) return;
  try {
    writeLiveSnapshot(ledgerPath, { ...snap, turns, heartbeatUtc: new Date().toISOString() });
  } catch {
    // A cache file a reader holds open must not fail a turn.
  }
}

/** Records the tool an open session just started, so its status names what it is doing. Best-effort, as `recordLiveUsage` is. */
export function recordLiveTool(ledgerPath: string, sessionId: string, tool: string): void {
  const snap = readLiveSnapshot(ledgerPath, sessionId);
  if (snap === null || snap.endedUtc !== null || snap.lastTool === tool) return;
  try {
    writeLiveSnapshot(ledgerPath, { ...snap, lastTool: tool, heartbeatUtc: new Date().toISOString() });
  } catch {
    // A cache file a reader holds open must not fail a tool call.
  }
}

/**
 * LIVE-4 / R4: updates an open session's `live.json` totals so other running sessions can include its spend in Today.
 * Best-effort: only updates an existing un-ended snapshot, never throws on a missing or busy file.
 */
export function recordLiveUsage(
  ledgerPath: string,
  sessionId: string,
  totals: LiveTotals,
  opts?: { todaySpend?: { date: string; costUsd: number } },
): void {
  const snap = readLiveSnapshot(ledgerPath, sessionId);
  if (snap === null || snap.endedUtc !== null) return;
  try {
    writeLiveSnapshot(ledgerPath, {
      ...snap,
      totals,
      ...(opts?.todaySpend !== undefined ? { todaySpend: opts.todaySpend } : {}),
      heartbeatUtc: new Date().toISOString(),
    });
  } catch {
    // Cache file is best-effort; a concurrent reader on Windows must not fail a model call.
  }
}

/**
 * R4: returns the priced spend an open (`endedUtc === null`) snapshot attributes to `todayDate` (YYYY-MM-DD, local).
 * Uses `snap.todaySpend` when present for `todayDate`; falls back to `snap.totals.costUsd` only when the session
 * started on `todayDate` (never guessing today's share for an earlier-day snapshot that lacks `todaySpend`).
 */
export function liveSnapshotTodaySpend(snap: LiveSnapshot | null, todayDate: string): number {
  if (snap === null || snap.endedUtc !== null) return 0;
  if (snap.todaySpend !== undefined && snap.todaySpend.date === todayDate) {
    return typeof snap.todaySpend.costUsd === "number" && Number.isFinite(snap.todaySpend.costUsd) && snap.todaySpend.costUsd > 0
      ? snap.todaySpend.costUsd
      : 0;
  }
  if (localDay(snap.startedUtc) === todayDate) {
    return typeof snap.totals.costUsd === "number" && Number.isFinite(snap.totals.costUsd) && snap.totals.costUsd > 0
      ? snap.totals.costUsd
      : 0;
  }
  return 0;
}

/**
 * LIVE-4 / R3: sums spend from open (`endedUtc === null`) sessions started today via the `running/` index
 * and `sessions/<id>/live.json`, excluding `excludeSessionId` (typically the caller's own session, whose spend
 * is added in-process). Stale index entries whose snapshot is missing or ended are dropped safely.
 */
export function readRunningSessionsSpendToday(
  ledgerPath: string,
  opts?: { excludeSessionId?: string; now?: Date },
): { spentUsd: number; sessions: number } {
  const runningDir = runningSessionsDir(ledgerPath);
  if (!existsSync(sessionsDir(ledgerPath))) return { spentUsd: 0, sessions: 0 };
  ensureRunningIndex(ledgerPath);
  let entries: string[];
  try {
    entries = readdirSync(runningDir);
  } catch {
    return { spentUsd: 0, sessions: 0 };
  }
  const todayDate = localDay(opts?.now);
  let spentUsd = 0;
  let sessions = 0;
  for (const id of entries) {
    if (opts?.excludeSessionId !== undefined && id === opts.excludeSessionId) continue;
    const snap = readLiveSnapshot(ledgerPath, id);
    const startedToday = snap !== null && localDay(snap.startedUtc) === todayDate;
    const todayCost = liveSnapshotTodaySpend(snap, todayDate);
    if (snap === null || snap.endedUtc !== null || (!startedToday && todayCost <= 0)) {
      // An ended session, or one that adds nothing to today, such as a session that crashed on an earlier day and
      // never wrote its end: its marker goes, so the index stays as small as what runs today. A session that is
      // still open writes its marker back with its next snapshot.
      try {
        rmSync(runningMarkerPath(ledgerPath, id), { force: true });
      } catch {
        // Best-effort cleanup of stale index entry.
      }
      continue;
    }
    sessions += 1;
    spentUsd += todayCost;
  }
  return { spentUsd, sessions };
}

/**
 * LIVE-4: Today's finished-session rollup (`today.json`) plus open sessions' live spend from `sessions/<id>/live.json`.
 */
export function readTodayWithRunning(
  ledgerPath: string,
  opts?: { excludeSessionId?: string; now?: Date },
): TodayRollup | null {
  const now = opts?.now ?? new Date();
  const todayDate = localDay(now);
  const base = readTodayRollup(ledgerPath);
  const baseForToday = base !== null && base.date === todayDate ? base : null;
  const running = readRunningSessionsSpendToday(ledgerPath, {
    ...(opts?.excludeSessionId !== undefined ? { excludeSessionId: opts.excludeSessionId } : {}),
    now,
  });
  if (baseForToday === null && running.sessions === 0) return null;
  return {
    schemaVersion: 1,
    date: todayDate,
    spentUsd: (baseForToday?.spentUsd ?? 0) + running.spentUsd,
    sessions: Math.max(baseForToday?.sessions ?? 0, running.sessions),
    successes: baseForToday?.successes ?? 0,
    updatedUtc: now.toISOString(),
  };
}

/**
 * Today with an open session's own spend added, from the rollup without it (`readTodayWithRunning` with that session
 * excluded). Null when there is nothing to show.
 */
export function todayWithOwn(rollup: Pick<TodayRollup, "date" | "spentUsd" | "sessions" | "successes"> | null, todayDate: string, startedUtc: string, ownUsd: number): { date: string; spentUsd: number; sessions: number; successes: number } | null {
  if (rollup === null) return ownUsd > 0 ? { date: todayDate, spentUsd: ownUsd, sessions: 1, successes: 0 } : null;
  const counts = localDay(startedUtc) === todayDate || ownUsd > 0;
  return { date: rollup.date, spentUsd: rollup.spentUsd + ownUsd, sessions: Math.max(rollup.sessions, counts ? 1 : 0), successes: rollup.successes };
}

/** Removes the per-session cache file. Safe to call on an already-removed one. */
export function removeLiveSnapshot(ledgerPath: string, sessionId: string): void {
  const path = liveSnapshotPath(ledgerPath, sessionId);
  try {
    unlinkSync(path);
  } catch {
    // already gone — the file is a cache, this is not an error
  }
  unmarkSessionRunning(ledgerPath, sessionId);
}

export function writeTodayRollup(ledgerPath: string, rollup: TodayRollup): void {
  writeAtomic(todayRollupPath(ledgerPath), JSON.stringify(rollup));
}

export function readTodayRollup(ledgerPath: string): TodayRollup | null {
  const path = todayRollupPath(ledgerPath);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as TodayRollup;
  } catch {
    return null;
  }
}

/** Throttles writes to at most 4 Hz per session (docs/07-ui-and-hud.md §1.1). */
export class LiveWriteThrottle {
  private lastWriteMs = new Map<string, number>();
  private readonly minIntervalMs: number;

  constructor(hz = 4) {
    this.minIntervalMs = 1000 / hz;
  }

  /** `force` bypasses throttling — always used for the final write on endSession. */
  shouldWrite(sessionId: string, force: boolean): boolean {
    if (force) {
      this.lastWriteMs.set(sessionId, Date.now());
      return true;
    }
    const last = this.lastWriteMs.get(sessionId) ?? 0;
    const now = Date.now();
    if (now - last < this.minIntervalMs) return false;
    this.lastWriteMs.set(sessionId, now);
    return true;
  }
}
