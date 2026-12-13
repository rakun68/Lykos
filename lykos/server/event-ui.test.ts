import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { InteractiveSession } from "../session/interactive.js";
import type { AgentUi, AgentUiOptions, StreamEvent } from "../surface/s0.js";
import { createEventUi } from "./event-ui.js";
import type { EventData } from "./protocol.js";

describe("the status line during a run", () => {
  it("draws the context again at each turn's end, not only when the run ends", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let tokens = 1000;
    const session = { getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }), systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = {
      header: { model: "p/m" },
      ledgerPath: join(dir, "ledger.db"),
      config: { budget: {} },
      startedUtc: new Date().toISOString(),
    } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls: [] };
    const state = { usage, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    const typed = state as unknown as Parameters<AgentUi["writeHud"]>[0];
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => typed);
    ui.writeHud(typed, "s1");

    tokens = 5000;
    listener?.({ type: "turn_end" });
    const drawn = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").map((e) => e.usage.contextTokens);
    assert.deepEqual(drawn, [1000, 5000]);
  });

  it("sends a compaction's start and its end with the summary, a cancel and an error", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const session = { getContextUsage: () => undefined, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => ({}) as unknown as Parameters<AgentUi["writeHud"]>[0]);
    listener?.({ type: "compaction_start", reason: "manual" } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "manual", aborted: false, result: { summary: "## Goal" } } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "manual", aborted: true, result: undefined } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "manual", aborted: false, result: undefined, errorMessage: "Compaction failed: x" } as unknown as StreamEvent);
    ui.writeCompactionQueued?.(true);
    ui.writeCompactionQueued?.(false);
    assert.deepEqual(
      events.filter((e) => e.type === "compaction"),
      [
        { type: "compaction", phase: "start" },
        { type: "compaction", phase: "end", summary: "## Goal" },
        { type: "compaction", phase: "end", aborted: true },
        { type: "compaction", phase: "end", error: "Compaction failed: x" },
        { type: "compaction", phase: "queued" },
        { type: "compaction", phase: "dequeued" },
      ],
    );
  });
});
