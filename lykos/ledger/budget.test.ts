import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { guardToolCall, isGatedTool, recordBudgetTrip, sessionExceedsRunCap } from "./budget.js";
import { Ledger } from "./ledger.js";
import { writeLiveSnapshot, writeTodayRollup } from "./live.js";
import type { BudgetConfig } from "../config/types.js";

function tempLedgerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "lykos-budget-"));
  return join(dir, "ledger.db");
}

const BUDGET: Required<BudgetConfig> = {
  per_run_usd: 0.5,
  per_day_usd: 2.0,
  on_exceed: "stop",
  max_concurrent_delegates: 3,
};

describe("isGatedTool", () => {
  it("gates only the calls that start new spend", () => {
    assert.equal(isGatedTool("run"), true);
    assert.equal(isGatedTool("spawn"), true);
    assert.equal(isGatedTool("spawn_batch"), true);
    assert.equal(isGatedTool("follow_up"), true);
    assert.equal(isGatedTool("steer"), false);
    assert.equal(isGatedTool("abort"), false);
    assert.equal(isGatedTool("status"), false);
  });
});

describe("guardToolCall", () => {
  it("never trips on a non-gated tool, regardless of budget state", () => {
    const path = tempLedgerPath();
    writeTodayRollup(path, {
      schemaVersion: 1,
      date: new Date().toISOString().slice(0, 10),
      spentUsd: 999,
      sessions: 5,
      successes: 5,
      updatedUtc: new Date().toISOString(),
    });
    const verdict = guardToolCall({
      toolName: "steer",
      args: { sessionId: "s1", message: "stop" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("trips the day cap once today's recorded spend reaches it", () => {
    const path = tempLedgerPath();
    writeTodayRollup(path, {
      schemaVersion: 1,
      date: new Date().toISOString().slice(0, 10),
      spentUsd: 2.0,
      sessions: 3,
      successes: 2,
      updatedUtc: new Date().toISOString(),
    });
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "do a small thing" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, true);
    if (verdict.tripped) assert.equal(verdict.capKind, "day");
  });

  it("does not trip the day cap while under it, with no other signal", () => {
    const path = tempLedgerPath();
    writeTodayRollup(path, {
      schemaVersion: 1,
      date: new Date().toISOString().slice(0, 10),
      spentUsd: 0.1,
      sessions: 1,
      successes: 1,
      updatedUtc: new Date().toISOString(),
    });
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "short" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("treats a missing today.json as zero spent today, not as tripped", () => {
    const path = tempLedgerPath(); // never written — fresh workspace, no prior session
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "first run of the day" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("trips the concurrency cap when spawn_batch requests more than max_concurrent_delegates", () => {
    const path = tempLedgerPath();
    const tasks = Array.from({ length: 5 }, (_, i) => ({ prompt: `task ${i}` }));
    const verdict = guardToolCall({
      toolName: "spawn_batch",
      args: { tasks },
      ledgerPath: path,
      budget: BUDGET, // max_concurrent_delegates: 3
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, true);
    if (verdict.tripped) assert.equal(verdict.capKind, "concurrency");
  });

  it("lets spawn_batch through at or under the concurrency cap", () => {
    const path = tempLedgerPath();
    const tasks = Array.from({ length: 3 }, (_, i) => ({ prompt: `task ${i}` }));
    const verdict = guardToolCall({
      toolName: "spawn_batch",
      args: { tasks },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("blocks follow_up on a session already known to have exceeded the per-run cap", () => {
    const path = tempLedgerPath();
    const verdict = guardToolCall({
      toolName: "follow_up",
      args: { sessionId: "blown-session", prompt: "one more thing" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(["blown-session"]),
    });
    assert.equal(verdict.tripped, true);
    if (verdict.tripped) assert.equal(verdict.capKind, "run");
  });

  it("trips the per-run cap on preflight estimate for a pathologically large prompt", () => {
    const path = tempLedgerPath();
    // ~4 chars/token estimator: 16,000,000 chars ≈ 4M tokens. Even at
    // deepseek-v4-flash's cheapest window (off-peak, $0.15/mtok) that prices
    // at ~$0.60 — over the $0.50 cap regardless of which peak/off-peak
    // window the test happens to run in, so this can't flake on time of day.
    const hugePrompt = "x".repeat(16_000_000);
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: hugePrompt },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, true);
    if (verdict.tripped) assert.equal(verdict.capKind, "run");
  });

  it("does not trip the per-run preflight estimate for an ordinary prompt", () => {
    const path = tempLedgerPath();
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "reply with pong" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("does not throw and does not trip on an unpriced model — cannot estimate is not tripped", () => {
    const path = tempLedgerPath();
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "hello", model: "nobody/not-a-real-model" },
      ledgerPath: path,
      budget: BUDGET,
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, false);
  });

  it("T39.4: per-run preflight includes taskSpentUsd so a cheap prompt after expensive children still trips", () => {
    const path = tempLedgerPath();
    const verdict = guardToolCall({
      toolName: "spawn",
      args: { prompt: "x".repeat(4_000), model: "deepseek/deepseek-v4-flash" },
      ledgerPath: path,
      budget: { ...BUDGET, per_run_usd: 0.01 },
      defaultModel: "deepseek/deepseek-v4-flash",
      trippedSessions: new Set(),
      taskSpentUsd: 0.0099,
    });
    assert.equal(verdict.tripped, true);
    if (verdict.tripped) {
      assert.equal(verdict.capKind, "run");
      assert.match(verdict.reason, /task tree/);
    }
  });
});

describe("budget.on_exceed: warn", () => {
  const over = { toolName: "run", args: { prompt: "short" }, defaultModel: "deepseek-v4-flash", trippedSessions: new Set<string>(), taskSpentUsd: 9 };

  it("lets the call go on with a warning that says what was exceeded; stop refuses it", () => {
    const ledgerPath = tempLedgerPath();
    const warned = guardToolCall({ ...over, ledgerPath, budget: { ...BUDGET, on_exceed: "warn" } });
    assert.equal(warned.tripped, false);
    assert.match((!warned.tripped && warned.warning) || "", /per-run spend cap reached/);
    assert.equal(guardToolCall({ ...over, ledgerPath, budget: BUDGET }).tripped, true);
  });

  it("still refuses more delegates at once than the machine is allowed", () => {
    const tasks = Array.from({ length: 5 }, (_, i) => ({ prompt: `task ${i}` }));
    const verdict = guardToolCall({ ...over, toolName: "spawn_batch", args: { tasks }, taskSpentUsd: 0, ledgerPath: tempLedgerPath(), budget: { ...BUDGET, on_exceed: "warn" } });
    assert.equal(verdict.tripped, true);
  });

  it("a run already at its cap is refused on a model with no price too", () => {
    const verdict = guardToolCall({ ...over, args: { prompt: "short", model: "nobody/not-a-real-model" }, ledgerPath: tempLedgerPath(), budget: BUDGET });
    assert.equal(verdict.tripped, true);
  });
});

describe("the day cap", () => {
  it("counts what other sessions running now have spent, and never this one twice", () => {
    const ledgerPath = tempLedgerPath();
    const now = new Date().toISOString();
    for (const sessionId of ["other", "mine"]) {
      writeLiveSnapshot(ledgerPath, {
        schemaVersion: 1, sessionId, taskId: null, brief: null, startedUtc: now, heartbeatUtc: now, endedUtc: null, outcome: null, outcomeSource: null, lastCall: null,
        totals: { costUsd: 1.5, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1 },
      });
    }
    const input = { toolName: "run", args: { prompt: "short" }, ledgerPath, budget: { ...BUDGET, per_run_usd: 100 }, defaultModel: "deepseek-v4-flash", trippedSessions: new Set<string>() };
    assert.equal(guardToolCall({ ...input, liveSessionId: "mine", unrecordedSpentUsd: 0.1 }).tripped, false, "1.5 + 0.1 of 2");
    const verdict = guardToolCall({ ...input, liveSessionId: "mine", unrecordedSpentUsd: 0.6 });
    assert.equal(verdict.tripped && verdict.capKind, "day", "1.5 + 0.6 of 2");
  });
});

describe("the task tree's spend", () => {
  it("is parent and children, not the parent node alone", () => {
    const ledger = Ledger.open(":memory:");
    const parent = ledger.startSession({ brief: "p", harnessCommit: "x" });
    const child = ledger.startSession({
      brief: "c",
      harnessCommit: "x",
      parentSessionId: parent,
    });
    ledger.recordCall({
      sessionId: parent,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 },
      ts: new Date("2026-08-29T12:00:00Z"),
    });
    ledger.recordCall({
      sessionId: child,
      agent: "scout",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 },
      hop: 1,
      ts: new Date("2026-08-29T12:00:00Z"),
    });
    const parentOnly = ledger.callTotals(parent).costUsd!;
    const tree = ledger.taskCallTotals(parent).costUsd!;
    assert.ok(tree > parentOnly);
    const mid = parentOnly + (tree - parentOnly) / 2;
    assert.equal(sessionExceedsRunCap(ledger, parent, mid), false);
    ledger.close();
  });
});

describe("sessionExceedsRunCap", () => {
  it("reads real recorded cost, not an estimate", () => {
    const ledger = Ledger.open(":memory:");
    const sessionId = ledger.startSession({ brief: "expensive session", harnessCommit: "abc" });
    ledger.recordCall({
      sessionId,
      agent: "worker",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      tokens: { input: 50_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
      ts: new Date("2026-08-29T12:00:00Z"),
    });
    assert.equal(sessionExceedsRunCap(ledger, sessionId, 0.5), true);
    assert.equal(sessionExceedsRunCap(ledger, sessionId, 1_000_000), false);
    ledger.close();
  });
});

describe("recordBudgetTrip", () => {
  it("writes an abandoned session with zero calls and a reason in the notes", () => {
    const ledger = Ledger.open(":memory:");
    const verdict = guardToolCall({
      toolName: "run",
      args: { prompt: "x" },
      ledgerPath: ":memory:",
      budget: { ...BUDGET, per_day_usd: 0 },
      defaultModel: "deepseek-v4-flash",
      trippedSessions: new Set(),
    });
    assert.equal(verdict.tripped, true);
    if (!verdict.tripped) throw new Error("expected a trip");

    const sessionId = recordBudgetTrip(ledger, { toolName: "run", verdict });
    const row = ledger.db.prepare(`SELECT outcome, notes FROM sessions WHERE id = ?`).get(sessionId) as {
      outcome: string;
      notes: string;
    };
    assert.equal(row.outcome, "abandoned");
    assert.match(row.notes, /spend kill switch tripped \(day cap\)/);
    assert.equal(ledger.hasCalls(sessionId), false);
    ledger.close();
  });
});
