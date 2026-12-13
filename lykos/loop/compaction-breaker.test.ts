import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SettingsManager, shouldCompact } from "@lykos/coding-agent";
import type { CompactionRecord } from "./self-compact.js";
import {
  attachAutoCompactionBreaker,
  AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES,
  AUTO_COMPACT_PAUSED_NOTICE,
} from "./compaction-breaker.js";

function fakeSession(settingsManager: SettingsManager) {
  const listeners = new Set<(ev: unknown) => void>();
  return {
    settingsManager,
    subscribe(fn: (ev: unknown) => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(ev: unknown): void {
      for (const fn of listeners) fn(ev);
    },
  };
}

describe("CMP-10: auto-compaction circuit breaker", () => {
  it("pauses automatic compaction after 3 consecutive failures, tells the user once, and resets on manual /compact success", () => {
    const settings = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 4_000 } });
    const session = fakeSession(settings);
    const notices: string[] = [];
    const breaker = attachAutoCompactionBreaker(session, { onTrip: (msg) => notices.push(msg) });

    assert.equal(AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES, 3);
    assert.equal(shouldCompact(95_000, 100_000, settings.getCompactionSettings()), true);

    // Failures 1 and 2: still enabled, no notice.
    for (let i = 1; i <= 2; i += 1) {
      session.emit({ type: "compaction_start", reason: "threshold" });
      session.emit({ type: "compaction_end", reason: "threshold", aborted: false, result: undefined, errorMessage: "Auto-compaction failed: 500" });
      assert.equal(breaker.consecutiveFailures, i);
      assert.equal(breaker.tripped, false);
      assert.equal(settings.getCompactionEnabled(), true);
      assert.equal(notices.length, 0);
    }

    // Failure 3: trips, disables automatic compaction in memory, notifies once.
    session.emit({ type: "compaction_start", reason: "threshold" });
    session.emit({ type: "compaction_end", reason: "threshold", aborted: false, result: undefined, errorMessage: "Auto-compaction failed: 500" });
    assert.equal(breaker.consecutiveFailures, 3);
    assert.equal(breaker.tripped, true);
    assert.equal(settings.getCompactionEnabled(), false);
    assert.equal(shouldCompact(95_000, 100_000, settings.getCompactionSettings()), false);
    assert.deepEqual(notices, [AUTO_COMPACT_PAUSED_NOTICE]);

    // Additional automatic failure does not notify again.
    session.emit({ type: "compaction_start", reason: "overflow" });
    session.emit({ type: "compaction_end", reason: "overflow", aborted: false, result: undefined, errorMessage: "Context overflow recovery failed: 500" });
    assert.equal(notices.length, 1);

    // Manual /compact failure does not interfere; manual /compact success resets counter and re-enables auto-compaction.
    session.emit({ type: "compaction_start", reason: "manual" });
    session.emit({ type: "compaction_end", reason: "manual", aborted: false, result: { summary: "## Goal", estimatedTokensAfter: 12_000 } });
    assert.equal(breaker.consecutiveFailures, 0);
    assert.equal(breaker.tripped, false);
    assert.equal(settings.getCompactionEnabled(), true);
    assert.equal(shouldCompact(95_000, 100_000, settings.getCompactionSettings()), true);
  });

  it("ignores user cancels and resets consecutive failures on a successful shake", () => {
    const settings = SettingsManager.inMemory({ compaction: { enabled: true } });
    const session = fakeSession(settings);
    const records: CompactionRecord[] = [];
    const breaker = attachAutoCompactionBreaker(session, { compactionRecords: () => records });

    // Two failures
    for (let i = 0; i < 2; i += 1) {
      session.emit({ type: "compaction_start", reason: "threshold" });
      session.emit({ type: "compaction_end", reason: "threshold", aborted: false, result: undefined, errorMessage: "Auto-compaction failed: 503" });
    }
    assert.equal(breaker.consecutiveFailures, 2);

    // Real user cancel does not increment or reset.
    session.emit({ type: "compaction_start", reason: "threshold" });
    session.emit({ type: "compaction_end", reason: "threshold", aborted: true, result: undefined });
    assert.equal(breaker.consecutiveFailures, 2);
    assert.equal(breaker.tripped, false);

    // Successful shake resets the consecutive failure counter.
    session.emit({ type: "compaction_start", reason: "threshold" });
    records.push({
      kind: "compaction",
      id: "c-shake",
      trigger: "engine-threshold",
      strategy: "self-compact",
      model: "p/m",
      tier: "100k",
      context_window: 100_000,
      tokens_before: 90_000,
      tokens_after: 50_000,
      result: "ok",
      attempt: 1,
      ts: new Date().toISOString(),
      method: "shake",
      fell_through: [],
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
    });
    session.emit({ type: "compaction_end", reason: "threshold", aborted: true, result: undefined });
    assert.equal(breaker.consecutiveFailures, 0);
    assert.equal(breaker.tripped, false);
  });
});
