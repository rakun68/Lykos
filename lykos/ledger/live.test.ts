import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Ledger } from "./ledger.js";
import {
  liveSnapshotPath,
  readLiveSnapshot,
  readRunningSessionsSpendToday,
  readTodayRollup,
  readTodayWithRunning,
  recordLiveUsage,
  removeLiveSnapshot,
  runningSessionsDir,
  localDay,
  localDayBounds,
  writeLiveSnapshot,
  type LiveSnapshot,
} from "./live.js";

function tempLedgerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "lykos-live-"));
  return join(dir, "ledger.db");
}

describe("live cache", () => {
  it("writes live.json after startSession and keeps it current after recordCall", async () => {
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const sessionId = ledger.startSession({ brief: "test task", harnessCommit: "abc" });

    const afterStart = readLiveSnapshot(path, sessionId);
    assert.ok(afterStart);
    assert.equal(afterStart.sessionId, sessionId);
    assert.equal(afterStart.totals.calls, 0);
    assert.equal(afterStart.endedUtc, null);

    // Past the 4 Hz throttle window (live.ts) so this recordCall's write is
    // not suppressed as a burst follow-up to startSession's forced write.
    await new Promise((resolve) => setTimeout(resolve, 260));

    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      ts: new Date("2026-08-29T12:00:00Z"),
    });

    const afterCall = readLiveSnapshot(path, sessionId);
    assert.ok(afterCall);
    assert.equal(afterCall.totals.calls, 1);
    assert.equal(afterCall.totals.input, 100);
    assert.ok(afterCall.lastCall);
    assert.equal(afterCall.lastCall.model, "deepseek-v4-flash");
    assert.equal(afterCall.lastCall.toolSchemaTokens, null);
    assert.equal(afterCall.lastCall.toolCount, null);
    assert.equal(afterCall.lastCall.prefixChanged, false);

    ledger.close();
  });

  it("marks live.json ended and updates today.json after endSession", () => {
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const sessionId = ledger.startSession({ brief: "test task", harnessCommit: "abc" });
    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      ts: new Date("2026-08-29T12:00:00Z"),
    });
    ledger.endSession({ id: sessionId, outcome: "success", outcomeSource: "verification_command" });

    const live = readLiveSnapshot(path, sessionId);
    assert.ok(live);
    assert.ok(live.endedUtc);
    assert.equal(live.outcome, "success");

    const rollup = readTodayRollup(path);
    assert.ok(rollup);
    assert.equal(rollup.sessions, 1);
    assert.equal(rollup.successes, 1);
    assert.ok(rollup.spentUsd > 0);

    ledger.close();
  });

  it("does not write a live cache for an in-memory ledger", () => {
    const ledger = Ledger.open(":memory:");
    const sessionId = ledger.startSession({ brief: "no cache", harnessCommit: "abc" });
    // No directory exists for ":memory:", so this only proves refreshLiveCache
    // did not throw trying to write beside a non-existent path.
    assert.equal(readLiveSnapshot(":memory:", sessionId), null);
    ledger.close();
  });
});

describe("atomic write (D15)", () => {
  it("removes its temporary file when the rename fails, and still throws", () => {
    const path = tempLedgerPath();
    const target = liveSnapshotPath(path, "s1");
    // A non-empty directory where the file should go: the rename over it
    // fails on every platform, standing in for Windows' held-open target.
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep"), "x");
    assert.throws(() => writeLiveSnapshot(path, { sessionId: "s1" } as LiveSnapshot));
    assert.deepEqual(readdirSync(join(target, "..")), ["live.json"]);
  });
});

describe("running session index (R3)", () => {
  function makeSnap(id: string, opts: { endedUtc?: string | null; costUsd?: number | null; startedUtc?: string } = {}): LiveSnapshot {
    const nowIso = opts.startedUtc ?? new Date().toISOString();
    return {
      schemaVersion: 1,
      sessionId: id,
      taskId: null,
      brief: id,
      startedUtc: nowIso,
      heartbeatUtc: nowIso,
      endedUtc: opts.endedUtc === undefined ? null : opts.endedUtc,
      outcome: opts.endedUtc ? "success" : null,
      outcomeSource: opts.endedUtc ? "human" : null,
      totals: {
        costUsd: opts.costUsd === undefined ? 0.25 : opts.costUsd,
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        calls: 1,
      },
      lastCall: null,
    };
  }

  it("tracks only open sessions in running/ and removes markers on end or removeLiveSnapshot", () => {
    const path = tempLedgerPath();
    const now = new Date();
    const nowIso = now.toISOString();

    writeLiveSnapshot(path, makeSnap("open-1", { startedUtc: nowIso, costUsd: 0.3 }));
    writeLiveSnapshot(path, makeSnap("open-2", { startedUtc: nowIso, costUsd: 0.2 }));
    writeLiveSnapshot(path, makeSnap("ended-1", { startedUtc: nowIso, endedUtc: nowIso, costUsd: 1.0 }));

    assert.deepEqual(readdirSync(runningSessionsDir(path)).sort(), ["open-1", "open-2"]);
    assert.deepEqual(readRunningSessionsSpendToday(path, { now }), { spentUsd: 0.5, sessions: 2 });
    assert.deepEqual(readRunningSessionsSpendToday(path, { excludeSessionId: "open-1", now }), { spentUsd: 0.2, sessions: 1 });

    // Ending open-1 removes its marker
    writeLiveSnapshot(path, makeSnap("open-1", { startedUtc: nowIso, endedUtc: nowIso, costUsd: 0.3 }));
    assert.deepEqual(readdirSync(runningSessionsDir(path)), ["open-2"]);
    assert.deepEqual(readRunningSessionsSpendToday(path, { now }), { spentUsd: 0.2, sessions: 1 });

    // Removing open-2's live snapshot also removes its marker
    removeLiveSnapshot(path, "open-2");
    assert.deepEqual(readdirSync(runningSessionsDir(path)), []);
    assert.deepEqual(readRunningSessionsSpendToday(path, { now }), { spentUsd: 0, sessions: 0 });
  });

  it("drops stale running/ markers safely and keeps crashed open sessions counted", () => {
    const path = tempLedgerPath();
    const now = new Date();
    const nowIso = now.toISOString();

    writeLiveSnapshot(path, makeSnap("crashed-open", { startedUtc: nowIso, costUsd: 0.4 }));
    writeLiveSnapshot(path, makeSnap("externally-deleted", { startedUtc: nowIso, costUsd: 0.5 }));
    writeLiveSnapshot(path, makeSnap("externally-ended", { startedUtc: nowIso, costUsd: 0.6 }));

    // Simulate external removal and external end without updating running/
    unlinkSync(liveSnapshotPath(path, "externally-deleted"));
    writeFileSync(
      liveSnapshotPath(path, "externally-ended"),
      JSON.stringify(makeSnap("externally-ended", { startedUtc: nowIso, endedUtc: nowIso, costUsd: 0.6 })),
      "utf8",
    );

    const res = readRunningSessionsSpendToday(path, { now });
    assert.equal(res.sessions, 1);
    assert.ok(Math.abs(res.spentUsd - 0.4) < 1e-9);
    // Both stale markers were dropped; crashed-open remains indexed
    assert.deepEqual(readdirSync(runningSessionsDir(path)), ["crashed-open"]);
  });

  it("seeds running/ once from existing sessions/ when upgrading a workspace without running/", () => {
    const path = tempLedgerPath();
    const now = new Date();
    const nowIso = now.toISOString();

    // Write snapshots directly to sessions/ without running/
    for (const [id, ended, cost] of [
      ["old-ended", true, 2.0],
      ["old-open", false, 0.35],
    ] as const) {
      const snapPath = liveSnapshotPath(path, id);
      mkdirSync(join(snapPath, ".."), { recursive: true });
      writeFileSync(snapPath, JSON.stringify(makeSnap(id, { startedUtc: nowIso, endedUtc: ended ? nowIso : null, costUsd: cost })), "utf8");
    }
    assert.equal(existsSync(runningSessionsDir(path)), false);

    const res = readRunningSessionsSpendToday(path, { now });
    assert.equal(res.sessions, 1);
    assert.ok(Math.abs(res.spentUsd - 0.35) < 1e-9);
    assert.deepEqual(readdirSync(runningSessionsDir(path)), ["old-open"]);

    // Subsequent reads use running/ without touching ended sessions
    rmSync(liveSnapshotPath(path, "old-ended"));
    const res2 = readRunningSessionsSpendToday(path, { now });
    assert.equal(res2.sessions, 1);
    assert.ok(Math.abs(res2.spentUsd - 0.35) < 1e-9);
  });

  it("a session that opens or ends after the upgrade seeds running/ first, so a session open before it still counts", () => {
    const path = tempLedgerPath();
    const now = new Date();
    const nowIso = now.toISOString();
    // A session the older version opened: its snapshot exists, its marker does not.
    const oldPath = liveSnapshotPath(path, "pre-upgrade");
    mkdirSync(join(oldPath, ".."), { recursive: true });
    writeFileSync(oldPath, JSON.stringify(makeSnap("pre-upgrade", { startedUtc: nowIso, costUsd: 1.5 })), "utf8");

    // A session ending first must not create an empty index that stops the seed.
    writeLiveSnapshot(path, makeSnap("ended-first", { startedUtc: nowIso, endedUtc: nowIso, costUsd: 0.1 }));
    assert.equal(existsSync(runningSessionsDir(path)), false);

    // A session opening first seeds the index with the older session before adding its own marker.
    writeLiveSnapshot(path, makeSnap("post-upgrade", { startedUtc: nowIso, costUsd: 0.25 }));
    assert.deepEqual(readdirSync(runningSessionsDir(path)).sort(), ["post-upgrade", "pre-upgrade"]);
    const res = readRunningSessionsSpendToday(path, { now });
    assert.equal(res.sessions, 2);
    assert.ok(Math.abs(res.spentUsd - 1.75) < 1e-9, `expected 1.75, got ${res.spentUsd}`);
    // The seed's scratch directory is gone.
    assert.deepEqual(readdirSync(join(path, "..", "cache")), []);
  });
});

describe("R4: overnight sessions and crashed-session resume", () => {
  it("counts todaySpend for an open session started yesterday and does not guess when todaySpend is absent", () => {
    const path = tempLedgerPath();
    const now = new Date(2026, 11, 14, 8);
    const yesterdayIso = new Date(2026, 11, 13, 23, 30).toISOString();

    // Open session started yesterday WITH todaySpend for 2026-12-14
    writeLiveSnapshot(path, {
      schemaVersion: 1,
      sessionId: "overnight-with-today",
      taskId: null,
      brief: "overnight",
      startedUtc: yesterdayIso,
      heartbeatUtc: now.toISOString(),
      endedUtc: null,
      outcome: null,
      outcomeSource: null,
      totals: { costUsd: 0.9, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2 },
      lastCall: null,
      todaySpend: { date: "2026-12-14", costUsd: 0.2 },
    });
    // Open session started yesterday WITHOUT todaySpend: must not invent today's share from totals.costUsd
    writeLiveSnapshot(path, {
      schemaVersion: 1,
      sessionId: "overnight-no-today",
      taskId: null,
      brief: "overnight-unknown",
      startedUtc: yesterdayIso,
      heartbeatUtc: yesterdayIso,
      endedUtc: null,
      outcome: null,
      outcomeSource: null,
      totals: { costUsd: 0.7, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1 },
      lastCall: null,
    });

    const res = readRunningSessionsSpendToday(path, { now });
    assert.equal(res.sessions, 1);
    assert.ok(Math.abs(res.spentUsd - 0.2) < 1e-9, `expected 0.20, got ${res.spentUsd}`);
    // The session that adds nothing today leaves the index, so a crash on an earlier day is not read on every call.
    assert.deepEqual(readdirSync(runningSessionsDir(path)), ["overnight-with-today"]);
    // Still open, it comes back with its next snapshot.
    recordLiveUsage(
      path,
      "overnight-no-today",
      { costUsd: 0.8, input: 1100, output: 220, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2 },
      { todaySpend: { date: "2026-12-14", costUsd: 0.1 } },
    );
    const again = readRunningSessionsSpendToday(path, { now });
    assert.equal(again.sessions, 2);
    assert.ok(Math.abs(again.spentUsd - 0.3) < 1e-9, `expected 0.30, got ${again.spentUsd}`);
  });

  it("today.json includes today's calls from an ended session that started yesterday without counting yesterday's calls", () => {
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const sessionId = ledger.startSession({ brief: "overnight", harnessCommit: "abc", startedUtc: yesterday.toISOString() });

    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
      ts: yesterday,
    });
    const yesterdayCost = ledger.callTotals(sessionId).costUsd ?? 0;
    assert.ok(yesterdayCost > 0);

    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 },
      ts: now,
    });
    const totalCost = ledger.callTotals(sessionId).costUsd ?? 0;
    const todayOnlyCost = totalCost - yesterdayCost;
    assert.ok(todayOnlyCost > 0);

    // Before endSession, flushLiveCache populates todaySpend on live.json for the open overnight session
    ledger.flushLiveCache(sessionId);
    const liveBeforeEnd = readLiveSnapshot(path, sessionId);
    assert.ok(liveBeforeEnd?.todaySpend);
    assert.equal(liveBeforeEnd.todaySpend.date, localDay(now));
    assert.ok(Math.abs(liveBeforeEnd.todaySpend.costUsd - todayOnlyCost) < 1e-9);

    // After endSession, today.json carries only todayOnlyCost (not yesterdayCost)
    ledger.endSession({ id: sessionId, outcome: "success", outcomeSource: "verification_command" });
    const rollup = readTodayRollup(path);
    assert.ok(rollup);
    assert.ok(
      Math.abs(rollup.spentUsd - todayOnlyCost) < 1e-9,
      `expected today.json spentUsd ${todayOnlyCost}, got ${rollup.spentUsd}`,
    );
    ledger.close();
  });

  it("loadPriorSessionUsage reports unrecordedTodayCostUsd for a crashed session and 0 for a cleanly ended reopened session", async () => {
    const { loadPriorSessionUsage } = await import("../session/interactive.js");
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const now = new Date();

    // Crashed session: calls recorded, never ended -> total_cost_usd is NULL -> full cost is unrecorded in today.json
    const crashedId = ledger.startSession({ brief: "crashed", harnessCommit: "abc", startedUtc: now.toISOString() });
    ledger.recordCall({
      sessionId: crashedId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
      ts: now,
    });
    const crashedPrior = loadPriorSessionUsage(ledger, crashedId, now);
    assert.ok(crashedPrior);
    assert.ok(crashedPrior.costUsd > 0);
    assert.ok(Math.abs((crashedPrior.unrecordedTodayCostUsd ?? 0) - crashedPrior.costUsd) < 1e-9);

    // Cleanly ended session then reopened: total_cost_usd is already in today.json -> unrecordedTodayCostUsd is 0
    const endedId = ledger.startSession({ brief: "ended", harnessCommit: "abc", startedUtc: now.toISOString() });
    ledger.recordCall({
      sessionId: endedId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
      ts: now,
    });
    ledger.endSession({ id: endedId, outcome: "success", outcomeSource: "verification_command" });
    ledger.reopenSession(endedId);
    const reopenedPrior = loadPriorSessionUsage(ledger, endedId, now);
    assert.ok(reopenedPrior);
    assert.ok(reopenedPrior.costUsd > 0);
    assert.equal(reopenedPrior.unrecordedTodayCostUsd, 0);

    ledger.close();
  });

  it("uses indexed range queries on calls(ts_utc), calls(session_id, ts_utc), and sessions(started_utc) without scanning calls", () => {
    // The person's own day, whatever the machine's zone: midnight to midnight there.
    assert.deepEqual(localDayBounds(new Date(2026, 11, 31, 23, 59, 59)), {
      date: "2026-12-31",
      startUtc: new Date(2026, 11, 31).toISOString(),
      endUtc: new Date(2027, 0, 1).toISOString(),
    });
    assert.equal(localDay(new Date(2026, 11, 31, 0, 0, 1)), "2026-12-31");

    const path = tempLedgerPath();
    const initial = Ledger.open(path);
    // Simulate a pre-existing ledger missing the calls indexes, then reopen to verify migration restores them.
    initial.db.exec(`DROP INDEX IF EXISTS idx_calls_ts; DROP INDEX IF EXISTS idx_calls_session_ts;`);
    initial.close();

    const ledger = Ledger.open(path);
    const { startUtc, endUtc } = localDayBounds(new Date());

    const carriedPlan = ledger.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(DISTINCT c.session_id) AS sessions,
                COALESCE(SUM(c.cost_usd), 0) AS spent_usd
           FROM calls c
           JOIN sessions s ON s.id = c.session_id
          WHERE c.ts_utc >= ?
            AND c.ts_utc < ?
            AND s.started_utc < ?
            AND s.total_cost_usd IS NOT NULL`,
      )
      .all(startUtc, endUtc, startUtc) as Array<{ detail: string }>;
    assert.ok(
      carriedPlan.some((r) => r.detail.includes("USING INDEX idx_calls_ts")),
      `expected idx_calls_ts in carriedOver plan, got: ${carriedPlan.map((r) => r.detail).join(" | ")}`,
    );

    const todaySessionsPlan = ledger.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*) AS sessions,
                SUM(outcome = 'success') AS successes,
                COALESCE(SUM(total_cost_usd), 0) AS spent_usd
           FROM sessions
          WHERE started_utc >= ? AND started_utc < ?`,
      )
      .all(startUtc, endUtc) as Array<{ detail: string }>;
    assert.ok(
      todaySessionsPlan.some((r) => r.detail.includes("idx_sessions_start") && !r.detail.includes("SCAN")),
      `expected idx_sessions_start in today sessions plan, got: ${todaySessionsPlan.map((r) => r.detail).join(" | ")}`,
    );

    const sessionTodayPlan = ledger.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COALESCE(SUM(cost_usd), 0) AS spent_usd
           FROM calls
          WHERE session_id = ? AND ts_utc >= ? AND ts_utc < ?`,
      )
      .all("sess-1", startUtc, endUtc) as Array<{ detail: string }>;
    assert.ok(
      sessionTodayPlan.some((r) => r.detail.includes("USING INDEX idx_calls_session_ts")),
      `expected idx_calls_session_ts in session todaySpend plan, got: ${sessionTodayPlan.map((r) => r.detail).join(" | ")}`,
    );

    ledger.close();
  });

  it("reopenSession keeps a crashed run's open snapshot, whose spend is not in calls yet", () => {
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const now = new Date();
    const todayDate = localDay(now);
    const sessionId = ledger.startSession({ brief: "crashes", harnessCommit: "abc", startedUtc: now.toISOString() });
    // The run publishes its spend to live.json, then dies before its call journal reaches `calls`.
    recordLiveUsage(
      path,
      sessionId,
      { costUsd: 1.0, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1 },
      { todaySpend: { date: todayDate, costUsd: 1.0 } },
    );
    ledger.reopenSession(sessionId);
    assert.equal(readLiveSnapshot(path, sessionId)?.totals.costUsd, 1.0);
    const other = readRunningSessionsSpendToday(path, { excludeSessionId: "other", now });
    assert.ok(Math.abs(other.spentUsd - 1.0) < 1e-9, `expected 1.00 still in Today, got ${other.spentUsd}`);
    ledger.close();
  });

  it("reopenSession refreshes live.json and running/ so other sessions see new spend without double-counting", () => {
    const path = tempLedgerPath();
    const ledger = Ledger.open(path);
    const now = new Date();
    const todayDate = localDay(now);

    const sessionId = ledger.startSession({ brief: "resumable", harnessCommit: "abc", startedUtc: now.toISOString() });
    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
      ts: now,
    });
    const initialCost = ledger.callTotals(sessionId).costUsd ?? 0;
    assert.ok(initialCost > 0);

    ledger.endSession({ id: sessionId, outcome: "success", outcomeSource: "verification_command" });
    assert.notEqual(readLiveSnapshot(path, sessionId)?.endedUtc, null);
    assert.equal(existsSync(join(runningSessionsDir(path), sessionId)), false);

    // Reopen the cleanly ended session: live.json must show it open again and running/ must index it.
    ledger.reopenSession(sessionId);
    const afterReopen = readLiveSnapshot(path, sessionId);
    assert.ok(afterReopen);
    assert.equal(afterReopen.endedUtc, null);
    assert.equal(existsSync(join(runningSessionsDir(path), sessionId)), true);

    // Other sessions must not double-count initialCost (already in today.json via sessions.total_cost_usd).
    const beforeNewSpend = readTodayWithRunning(path, { excludeSessionId: "other-session", now });
    assert.ok(beforeNewSpend);
    assert.ok(
      Math.abs(beforeNewSpend.spentUsd - initialCost) < 1e-9,
      `expected Today ${initialCost} right after reopen, got ${beforeNewSpend.spentUsd}`,
    );

    // New live spend recorded while reopened must update live.json and appear in other sessions' Today.
    const addedCost = 0.4;
    recordLiveUsage(
      path,
      sessionId,
      {
        costUsd: initialCost + addedCost,
        input: 120_000,
        output: 12_000,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        calls: 2,
      },
      { todaySpend: { date: todayDate, costUsd: addedCost } },
    );
    const afterNewSpend = readTodayWithRunning(path, { excludeSessionId: "other-session", now });
    assert.ok(afterNewSpend);
    assert.ok(
      Math.abs(afterNewSpend.spentUsd - (initialCost + addedCost)) < 1e-9,
      `expected Today ${initialCost + addedCost} after new spend, got ${afterNewSpend.spentUsd}`,
    );

    ledger.close();
  });
});
