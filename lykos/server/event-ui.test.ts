import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { localDay } from "../ledger/live.js";
import { createExtensionRuntime, ExtensionRunner, SessionManager } from "@lykos/coding-agent";
import type { InteractiveSession } from "../session/interactive.js";
import type { AgentUi, AgentUiOptions, StreamEvent } from "../surface/s0.js";
import { createEventUi, shortRetryReason, toolEndData } from "./event-ui.js";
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

  it("LIVE-2: emits usage immediately at each assistant message_end before tools run in a multi-call turn", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-live2-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let ctxTokens = 10_000;
    const session = {
      getContextUsage: () => ({ tokens: ctxTokens, contextWindow: 100_000, percent: ctxTokens / 1000 }),
      systemPrompt: "",
      sessionId: "s1",
    } as unknown as InteractiveSession;
    const opts = {
      header: { model: "p/m" },
      ledgerPath: join(dir, "ledger.db"),
      config: { budget: {} },
      startedUtc: new Date().toISOString(),
    } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    const calls: Array<{ source: string; provider: string; model: string; input: number; output: number; costUsd: number }> = [];
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => state as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // First model call completes and calls a long-running tool (turn_end has NOT fired yet).
    listener?.({ type: "turn_start" });
    listener?.({ type: "message_start", message: { role: "assistant", usage: { output: 0 } } });
    calls.push({ source: "assistant_message", provider: "p", model: "m", input: 1000, output: 50, costUsd: 0.01 });
    u.input = 1000;
    u.output = 50;
    listener?.({ type: "message_end", message: { role: "assistant", usage: { output: 50 } } });
    listener?.({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 60" } });

    const beforeToolEnd = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage");
    assert.equal(beforeToolEnd.length, 1, "usage must be emitted right at message_end before tool finishes");
    assert.equal(beforeToolEnd[0]!.usage.calls, 1);
    assert.equal(beforeToolEnd[0]!.usage.runUsd, 0.01);

    // Tool finishes, turn_end fires (should not duplicate identical usage), then second call runs.
    listener?.({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, result: "ok" });
    listener?.({ type: "turn_end" });
    assert.equal(events.filter((e) => e.type === "usage").length, 1, "turn_end does not duplicate unchanged usage");

    ctxTokens = 15_000;
    listener?.({ type: "turn_start" });
    listener?.({ type: "message_start", message: { role: "assistant", usage: { output: 0 } } });
    calls.push({ source: "assistant_message", provider: "p", model: "m", input: 500, output: 30, costUsd: 0.005 });
    u.input = 1500;
    u.output = 80;
    listener?.({ type: "message_end", message: { role: "assistant", usage: { output: 30 } } });

    const afterSecond = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage");
    assert.equal(afterSecond.length, 2, "second model call emits usage immediately at message_end");
    assert.equal(afterSecond[1]!.usage.calls, 2);
    assert.equal(afterSecond[1]!.usage.contextTokens, 15_000);
  });

  it("LIVE-15: caches today.json across repeated writeHud calls and refreshes only when a new model call arrives", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-live15-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.db");
    const { writeTodayRollup } = await import("../ledger/live.js");
    const today = localDay();
    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 1.25, sessions: 1, successes: 1, updatedUtc: new Date().toISOString() });

    const session = { getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }), systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath, config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls: Array<{ source: string; provider: string; model: string; input: number; output: number; costUsd: number }> = [];
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };
    const typed = state as unknown as Parameters<AgentUi["writeHud"]>[0];

    ui.writeHud(typed, "s1");
    // Update today.json on disk without a new model call: cached value must be reused (no re-read).
    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 9.99, sessions: 2, successes: 2, updatedUtc: new Date().toISOString() });
    ui.writeHud(typed, "s1");

    // Now a new model call arrives: cache refreshes from disk.
    calls.push({ source: "assistant_message", provider: "p", model: "m", input: 100, output: 10, costUsd: 0.01 });
    ui.writeHud(typed, "s1");

    const todayVals = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").map((e) => e.usage.todayUsd);
    assert.equal(todayVals[0], 1.25);
    assert.equal(todayVals[1], 1.25, "without a new model call, today.json is served from cache");
    assert.ok(todayVals[2]! >= 9.99, `after a new model call, today.json refreshes (got ${todayVals[2]})`);
  });

  it("LIVE-3: forwards auto_retry_start and auto_retry_end as retry protocol events with a short reason", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-live3-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const session = { getContextUsage: () => undefined, systemPrompt: "", sessionId: "s1" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: join(dir, "ledger.db"), config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    let listener: ((ev: StreamEvent) => void) | undefined;
    ui.attach({ subscribe: (l) => ((listener = l), () => {}) }, () => ({}) as unknown as Parameters<AgentUi["writeHud"]>[0]);

    listener?.({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5000,
      errorMessage: "Error: 429 rate limit exceeded\nsecond line detail",
    } as StreamEvent);
    listener?.({
      type: "auto_retry_end",
      attempt: 1,
      success: true,
    } as StreamEvent);

    const retries = events.filter((e) => (e as { type: string }).type === "retry");
    assert.deepEqual(retries, [
      { type: "retry", phase: "start", attempt: 1, maxAttempts: 3, delayMs: 5000, reason: "429 rate limit exceeded", detail: "429 rate limit exceeded" },
      { type: "retry", phase: "end", attempt: 1, success: true },
    ]);
  });

  it("LIVE-4: Today includes current running session spend and other open sessions' live.json spend", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-live4-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.db");
    const { writeLiveSnapshot, writeTodayRollup } = await import("../ledger/live.js");
    const nowIso = new Date().toISOString();
    const today = localDay(nowIso);

    // Finished sessions already in today.json: $1.00
    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 1.0, sessions: 1, successes: 1, updatedUtc: nowIso });
    // Another running session (endedUtc: null) started today with $0.40 spent so far
    writeLiveSnapshot(ledgerPath, {
      schemaVersion: 1,
      sessionId: "other-running",
      taskId: null,
      brief: "other",
      startedUtc: nowIso,
      heartbeatUtc: nowIso,
      endedUtc: null,
      outcome: null,
      outcomeSource: null,
      totals: { costUsd: 0.4, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2 },
      lastCall: null,
    });
    // An ended session whose live.json is still on disk must NOT be double-counted (already in today.json)
    writeLiveSnapshot(ledgerPath, {
      schemaVersion: 1,
      sessionId: "already-ended",
      taskId: null,
      brief: "done",
      startedUtc: nowIso,
      heartbeatUtc: nowIso,
      endedUtc: nowIso,
      outcome: "success",
      outcomeSource: "human",
      totals: { costUsd: 1.0, input: 2000, output: 400, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 3 },
      lastCall: null,
    });

    const session = { getContextUsage: () => ({ tokens: 2000, contextWindow: 100_000, percent: 2 }), systemPrompt: "", sessionId: "current-s" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath, config: { budget: {} }, startedUtc: nowIso } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls = [{ source: "assistant_message", provider: "p", model: "m", input: 500, output: 50, costUsd: 0.25 }];
    const u = { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 1, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };

    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "current-s");
    const lastUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(lastUsage);
    // $1.00 (finished) + $0.40 (other running) + $0.25 (current running) = $1.65
    assert.ok(
      Math.abs((lastUsage.usage.todayUsd ?? 0) - 1.65) < 1e-9,
      `expected todayUsd 1.65 (finished + other running + current), got ${lastUsage.usage.todayUsd}`,
    );
  });

  it("R4(a): resuming a session whose earlier process died preserves its prior spend in Today and live.json", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-r4a-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.db");
    const { readLiveSnapshot, readTodayWithRunning, writeLiveSnapshot, writeTodayRollup } = await import("../ledger/live.js");
    const nowIso = new Date().toISOString();
    const today = localDay(nowIso);

    // Finished sessions in today.json: $1.00 (does NOT include crashed-s, which never ended)
    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 1.0, sessions: 1, successes: 1, updatedUtc: nowIso });
    // Dead process of crashed-s left live.json with endedUtc: null and $0.50 spent
    writeLiveSnapshot(ledgerPath, {
      schemaVersion: 1,
      sessionId: "crashed-s",
      taskId: null,
      brief: "crashed",
      startedUtc: nowIso,
      heartbeatUtc: nowIso,
      endedUtc: null,
      outcome: null,
      outcomeSource: null,
      totals: { costUsd: 0.5, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2 },
      lastCall: null,
    });

    const session = { getContextUsage: () => ({ tokens: 2000, contextWindow: 100_000, percent: 2 }), systemPrompt: "", sessionId: "crashed-s" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath, config: { budget: {} }, startedUtc: nowIso } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls: Array<Record<string, unknown>> = [];
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 0, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };

    // Before the resumed process makes any new call, Today must not drop below $1.00 + $0.50 = $1.50
    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "crashed-s");
    const bootUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(bootUsage);
    assert.ok(
      Math.abs((bootUsage.usage.todayUsd ?? 0) - 1.5) < 1e-9,
      `expected todayUsd 1.50 at resume boot, got ${bootUsage.usage.todayUsd}`,
    );

    // After the resumed process makes a $0.10 call, Today must be $1.60 and live.json must keep $0.60 (not drop to $0.10)
    calls.push({ source: "assistant_message", provider: "p", model: "m", input: 500, output: 50, costUsd: 0.1, ts: Date.now() });
    u.input = 500;
    u.output = 50;
    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "crashed-s");
    const afterCallUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(afterCallUsage);
    assert.ok(
      Math.abs((afterCallUsage.usage.todayUsd ?? 0) - 1.6) < 1e-9,
      `expected todayUsd 1.60 after resumed call, got ${afterCallUsage.usage.todayUsd}`,
    );
    const liveAfter = readLiveSnapshot(ledgerPath, "crashed-s");
    assert.ok(liveAfter);
    assert.ok(Math.abs((liveAfter.totals.costUsd ?? 0) - 0.6) < 1e-9, `expected live.json costUsd 0.60, got ${liveAfter.totals.costUsd}`);
    // Another running session reading Today sees $1.00 (finished) + $0.60 (crashed-s) = $1.60
    const otherView = readTodayWithRunning(ledgerPath, { excludeSessionId: "other-s" });
    assert.ok(otherView);
    assert.ok(Math.abs(otherView.spentUsd - 1.6) < 1e-9, `expected other session Today 1.60, got ${otherView.spentUsd}`);
  });

  it("R4(b): a session started yesterday counts only calls made today in Today and live.json todaySpend", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-r4b-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.db");
    const { readTodayWithRunning, writeLiveSnapshot, writeTodayRollup } = await import("../ledger/live.js");
    const now = new Date();
    const nowIso = now.toISOString();
    const today = localDay(nowIso);
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayIso = yesterday.toISOString();

    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 1.0, sessions: 1, successes: 1, updatedUtc: nowIso });
    writeLiveSnapshot(ledgerPath, {
      schemaVersion: 1,
      sessionId: "overnight-s",
      taskId: null,
      brief: "overnight",
      startedUtc: yesterdayIso,
      heartbeatUtc: yesterdayIso,
      endedUtc: null,
      outcome: null,
      outcomeSource: null,
      totals: { costUsd: 0.3, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1 },
      lastCall: null,
    });

    const session = { getContextUsage: () => ({ tokens: 2000, contextWindow: 100_000, percent: 2 }), systemPrompt: "", sessionId: "overnight-s" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath, config: { budget: {} }, startedUtc: yesterdayIso } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls = [
      { source: "assistant_message", provider: "p", model: "m", input: 1000, output: 200, costUsd: 0.3, ts: yesterday.getTime() },
      { source: "assistant_message", provider: "p", model: "m", input: 500, output: 50, costUsd: 0.2, ts: now.getTime() },
    ];
    const u = { input: 1500, output: 250, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 2, lastText: "", humanInterventions: 0, initialModel: "p/m", currentModel: "p/m", modelSwitches: 0 };

    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "overnight-s");
    const lastUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(lastUsage);
    // $1.00 (finished today) + $0.20 (overnight-s today call ONLY; yesterday's $0.30 excluded) = $1.20
    assert.ok(
      Math.abs((lastUsage.usage.todayUsd ?? 0) - 1.2) < 1e-9,
      `expected todayUsd 1.20 (excluding yesterday's $0.30), got ${lastUsage.usage.todayUsd}`,
    );
    // Another running session sees $1.00 + $0.20 = $1.20 from overnight-s's live.json todaySpend
    const otherView = readTodayWithRunning(ledgerPath, { excludeSessionId: "other-s", now });
    assert.ok(otherView);
    assert.ok(Math.abs(otherView.spentUsd - 1.2) < 1e-9, `expected other session Today 1.20, got ${otherView.spentUsd}`);
  });

  it("R4(a): resuming a cleanly ended session does not double-count spend already in today.json", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-event-ui-r4a-ended-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.db");
    const { writeLiveSnapshot, writeTodayRollup } = await import("../ledger/live.js");
    const nowIso = new Date().toISOString();
    const today = localDay(nowIso);

    // Cleanly ended session's $0.50 is already in today.json, and its live.json has endedUtc set
    writeTodayRollup(ledgerPath, { schemaVersion: 1, date: today, spentUsd: 0.5, sessions: 1, successes: 1, updatedUtc: nowIso });
    writeLiveSnapshot(ledgerPath, {
      schemaVersion: 1,
      sessionId: "ended-s",
      taskId: null,
      brief: "ended",
      startedUtc: nowIso,
      heartbeatUtc: nowIso,
      endedUtc: nowIso,
      outcome: "success",
      outcomeSource: "human",
      totals: { costUsd: 0.5, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2 },
      lastCall: null,
    });

    const session = { getContextUsage: () => ({ tokens: 2000, contextWindow: 100_000, percent: 2 }), systemPrompt: "", sessionId: "ended-s" } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath, config: { budget: {} }, startedUtc: nowIso } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls = [{ source: "assistant_message", provider: "p", model: "m", input: 500, output: 50, costUsd: 0.1, ts: Date.now() }];
    const u = { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = {
      usage: u,
      priorUsage: { costUsd: 0.5, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 2, unrecordedTodayCostUsd: 0, unrecordedTodayDate: today },
      toolCalls: [],
      turns: 1,
      lastText: "",
      humanInterventions: 0,
      initialModel: "p/m",
      currentModel: "p/m",
      modelSwitches: 0,
    };

    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "ended-s");
    const lastUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(lastUsage);
    // $0.50 (already in today.json) + $0.10 (new call) = $0.60 (never $1.10)
    assert.ok(
      Math.abs((lastUsage.usage.todayUsd ?? 0) - 0.6) < 1e-9,
      `expected todayUsd 0.60 without double-counting, got ${lastUsage.usage.todayUsd}`,
    );
  });

  it("LIVE-6: includes subagentCostUsd in parent runUsd, emits usage on subagent call, and forwards tool.update toolCount", () => {
    const listeners: Array<(ev: unknown) => void> = [];
    const session = {
      getContextUsage: () => ({ tokens: 2000, contextWindow: 100_000, percent: 2 }),
      systemPrompt: "",
      sessionId: "parent-s",
      subscribe: (fn: (ev: unknown) => void) => {
        listeners.push(fn);
        return () => {};
      },
    } as unknown as InteractiveSession;
    const opts = { header: { model: "p/m" }, ledgerPath: ":memory:", config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls = [{ source: "assistant_message", provider: "p", model: "m", input: 500, output: 50, costUsd: 0.15 }];
    const u = {
      input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0,
      nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0,
      calls, subagentCostUsd: 0, subagentCalls: 0,
    };
    const state = {
      usage: u, toolCalls: [], turns: 1, lastText: "", humanInterventions: 0,
      initialModel: "p/m", currentModel: "p/m", modelSwitches: 0,
      onSubagentCall: undefined as (() => void) | undefined,
    };
    const detach = ui.attach(session as unknown as Parameters<AgentUi["attach"]>[0], () => state as unknown as Parameters<AgentUi["writeHud"]>[0]);

    // Child starts a tool -> agent tool emits tool_execution_update with details.toolCount
    for (const fn of listeners) {
      fn({ type: "tool_execution_start", toolCallId: "ag-1", toolName: "agent", args: { description: "inspect" } });
      fn({ type: "tool_execution_update", toolCallId: "ag-1", toolName: "agent", partialResult: { details: { toolCount: 2 } } });
    }
    const updates = events.filter((e): e is Extract<EventData, { type: "tool.update" }> => e.type === "tool.update");
    assert.deepEqual(updates, [{ type: "tool.update", toolId: "ag-1", toolCount: 2 }]);

    // Child finishes a model call worth $0.35 -> parent state accumulates subagentCostUsd and triggers onSubagentCall
    u.subagentCostUsd = 0.35;
    u.subagentCalls = 1;
    state.onSubagentCall?.();
    const lastUsage = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(lastUsage);
    assert.ok(Math.abs((lastUsage.usage.runUsd ?? 0) - 0.5) < 1e-9, `expected runUsd 0.50 (0.15 + 0.35), got ${lastUsage.usage.runUsd}`);
    // Today excludes parent's subagentCostUsd so the child's own live.json / ledger row is not double-counted.
    assert.ok(Math.abs((lastUsage.usage.todayUsd ?? 0) - 0.15) < 1e-9, `expected todayUsd 0.15 (parent own spend only), got ${lastUsage.usage.todayUsd}`);
    detach();
  });

  it("LIVE-7: unpriced calls emit runUsd=null and mixed priced+unpriced calls set runCostPartial=true", () => {
    const session = { getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }), systemPrompt: "", sessionId: "s-unpriced" } as unknown as InteractiveSession;
    const opts = { header: { model: "custom/local" }, ledgerPath: ":memory:", config: { budget: {} }, startedUtc: new Date().toISOString() } as unknown as AgentUiOptions;
    const events: EventData[] = [];
    const ui = createEventUi(opts, session, { emit: (e) => events.push(e), status: () => {} });
    const calls: Array<Record<string, unknown>> = [{ source: "assistant_message", provider: "custom", model: "local", input: 500, output: 100 }];
    const u = { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, nestedInput: 0, nestedOutput: 0, nestedCacheRead: 0, nestedCacheWrite: 0, calls };
    const state = { usage: u, toolCalls: [], turns: 1, lastText: "", humanInterventions: 0, initialModel: "custom/local", currentModel: "custom/local", modelSwitches: 0 };

    // All unpriced -> runUsd must be null (never 0), runCostPartial absent.
    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "s-unpriced");
    const u1 = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(u1);
    assert.equal(u1.usage.runUsd, null);
    assert.equal(u1.usage.runCostPartial, undefined);

    // Add a priced call -> mixed session emits priced sum with runCostPartial=true.
    calls.push({ source: "assistant_message", provider: "deepseek", model: "deepseek-chat", input: 400, output: 80, costUsd: 0.12 });
    ui.writeHud(state as unknown as Parameters<AgentUi["writeHud"]>[0], "s-unpriced");
    const u2 = events.filter((e): e is Extract<EventData, { type: "usage" }> => e.type === "usage").at(-1);
    assert.ok(u2);
    assert.ok(Math.abs((u2.usage.runUsd ?? 0) - 0.12) < 1e-9);
    assert.equal(u2.usage.runCostPartial, true);
  });
});

// TC-1: a cut inside a surrogate pair sends a lone surrogate, which the Rust client refuses.
describe("cuts that land inside an emoji", () => {
  const E = "\u{1F600}";
  const MAX = 8 * 1024;
  const preview = (name: string, text: string): string => {
    const d = toolEndData("t", name, {}, { content: [{ type: "text", text }] }, false);
    assert.equal(d.type, "tool.end");
    return d.type === "tool.end" ? (d.preview ?? "") : "";
  };
  const head = (kept: string, omitted: number): string => `${kept}\n… ${omitted} more characters in the transcript`;
  const tail = (kept: string, omitted: number): string => `… ${omitted} earlier characters in the transcript\n${kept}`;

  it("keep the head of a long tool output whole, the emoji before, across and after the cut", () => {
    assert.equal(preview("read", `${"x".repeat(MAX - 2)}${E}tail`), head(`${"x".repeat(MAX - 2)}${E}`, 4));
    assert.equal(preview("read", `${"x".repeat(MAX - 1)}${E}tail`), head("x".repeat(MAX - 1), 6));
    assert.equal(preview("read", `${"x".repeat(MAX)}${E}tail`), head("x".repeat(MAX), 6));
  });

  it("keep the tail of a long shell output whole, the emoji before, across and after the cut", () => {
    assert.equal(preview("bash", `abc${E}${"y".repeat(MAX - 2)}`), tail(`${E}${"y".repeat(MAX - 2)}`, 3));
    assert.equal(preview("bash", `abc${E}${"y".repeat(MAX - 1)}`), tail("y".repeat(MAX - 1), 5));
    assert.equal(preview("bash", `abc${E}${"y".repeat(MAX)}`), tail("y".repeat(MAX), 5));
  });

  it("keep a shortened retry reason whole", () => {
    assert.equal(shortRetryReason(`${"x".repeat(45)}${E}zzzz`), `${"x".repeat(45)}${E}…`);
    assert.equal(shortRetryReason(`${"x".repeat(46)}${E}zzzz`), `${"x".repeat(46)}…`);
    assert.equal(shortRetryReason(`${"x".repeat(47)}${E}zzzz`), `${"x".repeat(47)}…`);
  });
});
