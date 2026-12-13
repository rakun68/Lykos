import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createExtensionRuntime, ExtensionRunner, SessionManager } from "@lykos/coding-agent";
import type { InteractiveSession } from "../session/interactive.js";
import type { AgentUi, AgentUiOptions, StreamEvent } from "../surface/s0.js";
import { createEventUi, toolEndData } from "./event-ui.js";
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

  it("keeps the tail of large shell output, omits diff on error, and remembers tool_execution_start args", (t) => {
    const big = `${"head-line\n".repeat(1200)}final-tail-line`;
    const bashEnd = toolEndData("t1", "bash", { command: "big" }, { content: [{ type: "text", text: big }] }, false);
    assert.equal(bashEnd.type, "tool.end");
    if (bashEnd.type === "tool.end") {
      assert.ok(bashEnd.preview?.endsWith("final-tail-line"), `shell preview keeps tail: ${bashEnd.preview?.slice(-80)}`);
      assert.ok(bashEnd.preview?.startsWith("… "), `shell preview notes omitted prefix: ${bashEnd.preview?.slice(0, 80)}`);
    }

    const failedEdit = toolEndData(
      "t2",
      "edit",
      { path: "a.ts", edits: [{ oldText: "old", newText: "new" }] },
      { content: [{ type: "text", text: "oldText not found" }] },
      true,
    );
    assert.equal(failedEdit.type, "tool.end");
    if (failedEdit.type === "tool.end") {
      assert.equal(failedEdit.ok, false);
      assert.equal(failedEdit.preview, "oldText not found");
      assert.equal(failedEdit.diff, undefined, "a failed edit does not attach a diff");
    }

    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-args-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const session = { getContextUsage: () => undefined, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => ({}) as unknown as Parameters<AgentUi["writeHud"]>[0]);
    listener?.({ type: "tool_execution_start", toolCallId: "w1", toolName: "write", args: { path: "hello.txt", content: "one\ntwo" } });
    // Engine's tool_execution_end omits args.
    listener?.({ type: "tool_execution_end", toolCallId: "w1", toolName: "write", isError: false, result: { content: [{ type: "text", text: "Successfully wrote to hello.txt" }] } });
    const writeEnd = events.find((e): e is Extract<EventData, { type: "tool.end" }> => e.type === "tool.end");
    assert.ok(writeEnd?.diff, "write keeps its diff from tool_execution_start args");
    assert.equal(writeEnd?.diff?.path, "hello.txt");
    assert.equal(writeEnd?.diff?.lines.length, 2);
  });

  it("forwards growing mid-stream provider outputTokens across calls in a turn without emitting usage", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const session = { getContextUsage: () => undefined, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => ({}) as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // First model call in the turn (Google-style chunk.usageMetadata growing mid-stream)
    listener?.({ type: "agent_start" });
    listener?.({ type: "message_start", message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_start" }, message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi " }, message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "there" }, message: { usage: { output: 15 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "!" }, message: { usage: { output: 42 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_end" }, message: { usage: { output: 42 } } });
    listener?.({ type: "message_end", message: { usage: { output: 50 } } });

    // Second model call in the same turn (after a tool): accumulates on top of the first call's 50 tokens
    listener?.({ type: "message_start", message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "thinking_start" }, message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hm" }, message: { usage: { output: 12 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "thinking_end" }, message: { usage: { output: 12 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_start" }, message: { usage: { output: 12 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" }, message: { usage: { output: 28 } } });
    listener?.({ type: "agent_end" });

    assert.deepEqual(
      events.filter((e) => e.type === "message.delta" || e.type === "thinking.delta"),
      [
        { type: "message.delta", text: "hi " },
        { type: "message.delta", text: "there", outputTokens: 15 },
        { type: "message.delta", text: "!", outputTokens: 42 },
        { type: "thinking.delta", text: "hm", outputTokens: 62 },
        { type: "message.delta", text: "done", outputTokens: 78 },
      ],
    );
    assert.equal(events.filter((e) => e.type === "usage").length, 0, "streaming never triggers deriveHud/usage");
  });

  it("omits outputTokens when a provider sends only a frozen initial count or zero mid-stream", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const session = { getContextUsage: () => undefined, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => ({}) as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // Anthropic-style: message_start sets output_tokens=1, deltas never update it.
    listener?.({ type: "agent_start" });
    listener?.({ type: "message_start", message: { usage: { output: 0 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_start" }, message: { usage: { output: 1 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" }, message: { usage: { output: 1 } } });
    listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" }, message: { usage: { output: 1 } } });
    listener?.({ type: "message_end", message: { usage: { output: 200 } } });
    listener?.({ type: "agent_end" });

    assert.deepEqual(
      events.filter((e) => e.type === "message.delta"),
      [
        { type: "message.delta", text: "a" },
        { type: "message.delta", text: "b" },
      ],
    );
  });

  it("CMP-8: binds extension UI notify so self-compact notices reach the session event stream", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-cmp8-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const runner = new ExtensionRunner([], createExtensionRuntime(), dir, SessionManager.inMemory(), {} as never);
    assert.equal(runner.hasUI(), false, "unbound runner starts without UI");
    const session = {
      getContextUsage: () => undefined,
      systemPrompt: "",
      sessionId: "s1",
      extensionRunner: runner,
    } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });

    assert.equal(runner.hasUI(), true, "creating the event UI binds extension UI");
    runner.getUIContext().notify("self-compact: compaction did not complete; the note is kept and will be tried again", "warning");
    runner.getUIContext().notify("   ", "info");

    assert.deepEqual(
      events.filter((e) => e.type === "system"),
      [{ type: "system", text: "self-compact: compaction did not complete; the note is kept and will be tried again" }],
    );
  });

  it("CMP-7: reports a successful shake as a finished compaction with summary instead of cancelled", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-cmp7-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const records: Array<{
      kind: "compaction";
      id: string;
      trigger: "manual";
      strategy: "self-compact";
      model: string;
      tier: string;
      context_window: number;
      tokens_before: number | null;
      tokens_after: number | null;
      result: "ok" | "failed" | "cancelled";
      error?: string;
      attempt: number;
      ts: string;
      method: "shake";
      fell_through: [];
      input_tokens: null;
      output_tokens: null;
      cache_read_tokens: null;
      cache_write_tokens: null;
      cost_usd: null;
    }> = [];
    const session = { getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }), systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = {
      header: { model: "p/m" },
      ledgerPath: join(dir, "ledger.db"),
      config: { budget: {} },
      startedUtc: new Date().toISOString(),
      compactionRecords: () => records,
    } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls: [] };
    const state = { usage, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => state as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // 1. Successful shake cancels Engine's compaction after recording method: "shake", result: "ok".
    listener?.({ type: "compaction_start", reason: "manual" } as unknown as StreamEvent);
    records.push({
      kind: "compaction",
      id: "c1",
      trigger: "manual",
      strategy: "self-compact",
      model: "p/m",
      tier: "100k",
      context_window: 100_000,
      tokens_before: 80_000,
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
    listener?.({ type: "compaction_end", reason: "manual", aborted: true, result: undefined } as unknown as StreamEvent);

    // 2. Real cancel (no new shake record) still emits aborted: true.
    listener?.({ type: "compaction_start", reason: "manual" } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "manual", aborted: true, result: undefined } as unknown as StreamEvent);

    const ends = events.filter((e): e is Extract<EventData, { type: "compaction" }> => e.type === "compaction" && e.phase === "end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0]!.aborted, undefined, "successful shake must not emit aborted: true");
    assert.ok(typeof ends[0]!.summary === "string" && ends[0]!.summary.includes("Shook"), `expected shake summary, got: ${JSON.stringify(ends[0])}`);
    assert.equal(ends[1]!.aborted, true, "real cancel still emits aborted: true");
  });

  it("CMP-5: emits a usage event right after every compaction_end (manual, auto, shake)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-cmp5-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const records: Array<{
      kind: "compaction";
      id: string;
      trigger: "manual";
      strategy: "self-compact";
      model: string;
      tier: string;
      context_window: number;
      tokens_before: number;
      tokens_after: number;
      result: "ok";
      attempt: number;
      ts: string;
      method: "shake";
      fell_through: [];
      input_tokens: null;
      output_tokens: null;
      cache_read_tokens: null;
      cache_write_tokens: null;
      cost_usd: null;
    }> = [];
    let usageNow: { tokens: number | null; contextWindow: number; percent: number | null } = {
      tokens: 85_000,
      contextWindow: 100_000,
      percent: 85,
    };
    const session = { getContextUsage: () => usageNow, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = {
      header: { model: "p/m" },
      ledgerPath: join(dir, "ledger.db"),
      config: { budget: {} },
      startedUtc: new Date().toISOString(),
      compactionRecords: () => records,
    } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls: [] };
    const state = { usage: u, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => state as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // Manual compaction end
    usageNow = { tokens: null, contextWindow: 100_000, percent: null };
    listener?.({ type: "compaction_start", reason: "manual" } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "manual", aborted: false, result: { summary: "## Goal", estimatedTokensAfter: 18_000 } } as unknown as StreamEvent);

    // Shake compaction end
    usageNow = { tokens: 80_000, contextWindow: 100_000, percent: 80 };
    listener?.({ type: "compaction_start", reason: "threshold" } as unknown as StreamEvent);
    records.push({
      kind: "compaction",
      id: "c-shake-1",
      trigger: "manual",
      strategy: "self-compact",
      model: "p/m",
      tier: "100k",
      context_window: 100_000,
      tokens_before: 80_000,
      tokens_after: 42_000,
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
    listener?.({ type: "compaction_end", reason: "threshold", aborted: true, result: undefined } as unknown as StreamEvent);

    const usages = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage");
    assert.equal(usages.length, 2, "each compaction_end emits a usage event");
    assert.equal(usages[0]!.usage.contextTokens, 18_000);
    assert.equal(usages[1]!.usage.contextTokens, 42_000);
  });

  it("CMP-6: uses Engine's estimatedTokensAfter marked as estimate until the next measured turn", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-cmp6-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let usageNow: { tokens: number | null; contextWindow: number; percent: number | null } = {
      tokens: null,
      contextWindow: 100_000,
      percent: null,
    };
    const session = { getContextUsage: () => usageNow, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls: [] };
    const state = { usage: u, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    const typed = state as unknown as Parameters<AgentUi["writeHud"]>[0];
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => typed);

    // Post-run compaction ends with estimatedTokensAfter while getContextUsage() is null.
    listener?.({ type: "compaction_start", reason: "threshold" } as unknown as StreamEvent);
    listener?.({ type: "compaction_end", reason: "threshold", aborted: false, result: { summary: "## Goal", estimatedTokensAfter: 15_000 } } as unknown as StreamEvent);
    // Turn-end writeHud runs right after post-run compaction: must keep the estimate, not overwrite with null.
    ui.writeHud(typed, "s1");

    // Next turn produces real provider usage: estimate clears.
    usageNow = { tokens: 22_000, contextWindow: 100_000, percent: 22 };
    listener?.({ type: "turn_end" });

    const usages = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").map((e) => e.usage);
    assert.equal(usages.length, 3);
    assert.equal(usages[0]!.contextTokens, 15_000);
    assert.equal(usages[0]!.contextPercent, 15);
    assert.equal(usages[0]!.contextEstimated, true);
    assert.equal(usages[1]!.contextTokens, 15_000);
    assert.equal(usages[1]!.contextEstimated, true);
    assert.equal(usages[2]!.contextTokens, 22_000);
    assert.equal(usages[2]!.contextPercent, 22);
    assert.equal(usages[2]!.contextEstimated, undefined);
  });
});
