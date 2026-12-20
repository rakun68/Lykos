import { newRetryObservation } from "../loop/retry-observer.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import type { StandaloneSessionState } from "../session/session.js";
import { resolveTheme } from "./theme/resolve.js";
import { createAgentUi, parseInteractiveInput, piContextFraction, previewResult, runFromSessionState, type StreamEvent } from "./s0.js";
import { contextSegment } from "./renderers/line.js";
import { setEngineExtensionCommands } from "./commands.js";
import { engineCommandsOf } from "./engine-commands.js";
import { Ledger } from "../ledger/ledger.js";
import { loadPriorSessionUsage } from "../session/interactive.js";

function freshState(): StandaloneSessionState {
  return {
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 9000,
      cacheWrite: 500,
      cacheWrite1h: 0,
      reasoning: 0,
      nestedInput: 0,
      nestedOutput: 0,
      nestedCacheRead: 0,
      nestedCacheWrite: 0,
      calls: [
        {
          hop: "direct",
          source: "assistant_message",
          provider: "deepseek",
          model: "deepseek-v4-flash",
          input: 1000,
          output: 200,
          cacheRead: 9000,
          cacheWrite: 500,
          costUsd: 0.01,
          ts: Date.now(),
        },
      ],
    },
    toolCalls: [],
    turns: 1,
    lastText: "hello",
    humanInterventions: 0,
  retry: newRetryObservation(),
  };
}

describe("parseInteractiveInput", () => {
  it("maps Engine-shaped commands to owned actions, catches unknown /word, and leaves paths as prompts", () => {
    assert.equal(parseInteractiveInput("").kind, "empty");
    assert.equal(parseInteractiveInput("/exit").kind, "exit");
    assert.equal(parseInteractiveInput("/quit").kind, "exit");
    assert.equal(parseInteractiveInput("/help").kind, "help");
    assert.equal(parseInteractiveInput("/hotkeys").kind, "help");
    // Ticket 04: /specialist is no longer refused — bare lists, a name switches.
    assert.equal(parseInteractiveInput("/specialist").kind, "specialist-list");
    assert.equal(parseInteractiveInput("/specialist budget").kind, "specialist-switch");
    assert.equal(parseInteractiveInput("/model").kind, "refuse-model");
    assert.equal(parseInteractiveInput("/clear").kind, "refuse-model");
    assert.deepEqual(parseInteractiveInput("/init"), { kind: "init", args: "" });
    assert.deepEqual(parseInteractiveInput("/add-dir /tmp/extra"), { kind: "permissions", args: "dir add /tmp/extra" });
    assert.equal(parseInteractiveInput("hello").kind, "prompt");
    // GAP-19: an unknown /word is caught with closest matches; a path like /usr/bin stays a prompt.
    const unknownSkill = parseInteractiveInput("/skill:review");
    assert.equal(unknownSkill.kind, "unknown-command");
    const typo = parseInteractiveInput("/modle");
    assert.equal(typo.kind, "unknown-command");
    if (typo.kind === "unknown-command") {
      assert.equal(typo.command, "/modle");
      assert.ok(typo.suggestions.includes("/model"), `expected /model suggestion: ${typo.suggestions.join(", ")}`);
    }
    // An engine prompt template is a known word: it goes to the engine as text, which expands it.
    setEngineExtensionCommands(engineCommandsOf({ session: { promptTemplates: [{ name: "review-pr", description: "Review a PR" }] } }));
    try {
      assert.deepEqual(parseInteractiveInput("/review-pr 42"), { kind: "prompt", text: "/review-pr 42" });
    } finally {
      setEngineExtensionCommands([]);
    }
    assert.equal(parseInteractiveInput("/review-pr 42").kind, "unknown-command");
    const pathPrompt = parseInteractiveInput("/usr/bin is on PATH");
    assert.deepEqual(pathPrompt, { kind: "prompt", text: "/usr/bin is on PATH" });
    const bang = parseInteractiveInput("!ls");
    assert.equal(bang.kind, "bash");
    if (bang.kind === "bash") assert.equal(bang.sendToModel, true);
    const quiet = parseInteractiveInput("!!date");
    assert.equal(quiet.kind, "bash");
    if (quiet.kind === "bash") assert.equal(quiet.sendToModel, false);
    const cont = parseInteractiveInput("hello\\");
    assert.equal(cont.kind, "continue");
  });

  // 2026-09-07 (UI feedback item 2).
  it("parses a client's message actions: the prompt's text, however many lines, and how many alike come after it", () => {
    assert.deepEqual(parseInteractiveInput("/__rewind 2 fix it\nand test"), { kind: "rewind-to", nth: 2, text: "fix it\nand test" });
    assert.deepEqual(parseInteractiveInput("/__fork 0 go"), { kind: "fork-at", nth: 0, text: "go" });
    assert.deepEqual(parseInteractiveInput("/__rewind id:p_abc123"), { kind: "rewind-to", id: "p_abc123" });
    assert.deepEqual(parseInteractiveInput("/__fork id:turn:2"), { kind: "fork-at", id: "turn:2" });
    assert.equal(parseInteractiveInput("/__fork go").kind, "prompt", "no count: not a message action");
  });

  it("parses /rename and its /name alias, and treats a bare one as a question", () => {
    const named = parseInteractiveInput("/rename the parser rename");
    assert.equal(named.kind, "rename");
    if (named.kind === "rename") assert.equal(named.name, "the parser rename");
    const aliased = parseInteractiveInput("/name something else");
    assert.equal(aliased.kind, "rename");
    // No argument is a REPORT, not a clear: a command whose only visible
    // effect is a changed word in a list should be askable before it is
    // used, and "erase the name" is not a thing anyone typed.
    const bare = parseInteractiveInput("/rename");
    assert.equal(bare.kind, "rename");
    if (bare.kind === "rename") assert.equal(bare.name, "");
  });
});

describe("createAgentUi — streaming and HUD", () => {
  it("streams text_delta, records tool start/end with a diff, and --json matches the HUD ViewModel", () => {
    const chunks: string[] = [];
    const ui = createAgentUi({
      width: 80,
      theme: resolveTheme("mono", "none", "unicode"),
      header: { model: "deepseek-v4-flash", sessionId: "sess1", cwd: "/work" },
      write: (t) => chunks.push(t),
      ledgerPath: ":memory:",
      config: SHIPPED_DEFAULTS,
      startedUtc: "2026-08-31T00:00:00Z",
    });
    const listeners: Array<(ev: StreamEvent) => void> = [];
    const unsub = ui.attach(
      {
        subscribe(fn) {
          listeners.push(fn);
          return () => {};
        },
      },
      () => freshState(),
    );
    listeners[0]!({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hi" } });
    listeners[0]!({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " there" } });
    listeners[0]!({ type: "message_update", assistantMessageEvent: { type: "text_end" } });
    listeners[0]!({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "edit",
      args: { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] },
    });
    listeners[0]!({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "edit",
      args: { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] },
      isError: false,
      result: { ok: true },
    });
    unsub();

    const out = chunks.join("");
    assert.match(out, /lykos/);
    assert.match(out, /Hi there/);
    assert.match(out, /edit/);
    assert.match(out, /a\.ts/);
    assert.equal(ui.streamed, true);

    const hud = ui.writeHud(freshState(), "sess1");
    assert.equal(hud.tokens.counters.cacheRead, 9000);
    assert.equal(hud.tokens.counters.cacheWrite, 500);
    assert.equal(ui.snapshotJson(), JSON.stringify(hud));
    assert.doesNotMatch(out, /~\$/);
  });

  it("runFromSessionState keeps cache read and write separate", () => {
    const run = runFromSessionState({ sessionId: "s", startedUtc: "2026-08-31T00:00:00Z", state: freshState() });
    assert.equal(run.totals.cacheRead, 9000);
    assert.equal(run.totals.cacheWrite, 500);
    assert.notEqual(run.totals.cacheRead, run.totals.input);
  });

  it("runFromSessionState includes priorUsage seeded from the ledger on resume (LIVE-5)", () => {
    const state = freshState();
    state.priorUsage = {
      calls: 4,
      costUsd: 0.25,
      input: 1000,
      output: 200,
      cacheRead: 3000,
      cacheWrite: 100,
      reasoning: 50,
    };
    const run = runFromSessionState({ sessionId: "s", startedUtc: "2026-08-31T00:00:00Z", state });
    assert.equal(run.totals.calls, 5);
    assert.ok(run.totals.costUsd !== null && Math.abs(run.totals.costUsd - 0.26) < 1e-9, `expected 0.26, got ${run.totals.costUsd}`);
    assert.equal(run.totals.input, 2000);
    assert.equal(run.totals.output, 400);
    assert.equal(run.totals.cacheRead, 12000);
    assert.equal(run.totals.cacheWrite, 600);
    assert.equal(run.totals.reasoning, 50);
  });

  it("a resumed session's unpriced earlier calls stay unknown, and a mixed history stays partial", () => {
    const prior = { costUsd: 0, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    const unpriced = freshState();
    unpriced.usage.calls = [];
    unpriced.priorUsage = { ...prior, calls: 3, unpricedCalls: 3 };
    assert.equal(runFromSessionState({ sessionId: "s", startedUtc: "2026-08-31T00:00:00Z", state: unpriced }).totals.costUsd, null, "$?, not $0");

    const mixed = freshState();
    mixed.usage.calls = [];
    mixed.priorUsage = { ...prior, costUsd: 0.5, calls: 3, unpricedCalls: 1 };
    const totals = runFromSessionState({ sessionId: "s", startedUtc: "2026-08-31T00:00:00Z", state: mixed }).totals;
    assert.equal(totals.costUsd, 0.5);
    assert.equal(totals.costPartial, true, "$0.50+?");
  });

  it("the resume query counts the earlier calls that have no price", () => {
    const ledger = Ledger.open(":memory:");
    ledger.db.prepare(`INSERT INTO sessions (id, started_utc, harness_commit, brief) VALUES ('s', '2026-08-31T00:00:00Z', 'x', 'b')`).run();
    const call = ledger.db.prepare(
      `INSERT INTO calls (id, session_id, hop, ts_utc, agent, provider, model, price_version, cost_usd) VALUES (?, 's', 0, '2026-08-31T00:00:00Z', 'worker', 'p', 'm', 'v1', ?)`,
    );
    call.run("c1", 0.5);
    call.run("c2", null);
    const prior = loadPriorSessionUsage(ledger, "s");
    assert.equal(prior?.calls, 2);
    assert.equal(prior?.unpricedCalls, 1);
    assert.equal(prior?.costUsd, 0.5);
    ledger.close();
  });

  it("previewResult unwraps Engine content text blocks instead of stringifying raw JSON", () => {
    assert.equal(
      previewResult({ content: [{ type: "text", text: "line 1\nline 2" }], details: { exitCode: 0 } }),
      "line 1\nline 2",
    );
    assert.equal(previewResult({ ok: true }), '{"ok":true}');
  });
});

describe("piContextFraction — Engine reports context percent on a 0-100 scale (D28)", () => {
  it("turns 11.1k of a 1M window into 1%, not 111%", () => {
    // Engine: percent = (tokens / contextWindow) * 100 (agent-session getContextUsage).
    const usage = { tokens: 11_100, contextWindow: 1_000_000, percent: (11_100 / 1_000_000) * 100 };
    const pct = piContextFraction(usage.percent);
    assert.equal(pct, 0.0111);
    assert.match(contextSegment({ usedTokens: usage.tokens, totalTokens: usage.contextWindow, pct }, "full", true), / 1%$/);
  });
  it("keeps an unknown percent unknown", () => {
    assert.equal(piContextFraction(null), null);
  });
});

describe("append-only approval prompt (T212 review)", () => {
  function approvalText(req: Parameters<ReturnType<typeof createAgentUi>["renderApproval"]>[0]): string {
    const ui = createAgentUi({
      width: 100,
      theme: resolveTheme("mono", "none", "unicode"),
      header: { model: "test/model", sessionId: "s", cwd: "/work/proj" },
      write: () => {},
      ledgerPath: "/tmp/ledger",
      config: SHIPPED_DEFAULTS,
      startedUtc: new Date().toISOString(),
    });
    return ui.renderApproval(req);
  }

  it("a bash path ask offers allow once and deny only", () => {
    const out = approvalText({ kind: "bash", summary: "run command", detail: "cat /etc/hosts", pathAsk: { rule: "outside the project directory" } });
    assert.match(out, /\[y\] allow once/);
    assert.doesNotMatch(out, /always/);
  });

  it("a protected write offers only allow for this session", () => {
    const out = approvalText({ kind: "write", summary: "write", detail: ".git/config", pathAsk: { rule: ".git/**", protected: true } });
    assert.match(out, /\[y\] allow for this session/);
    assert.doesNotMatch(out, /always/);
  });

  it("an ordinary approval still offers always", () => {
    const out = approvalText({ kind: "bash", summary: "run command", detail: "npm test" });
    assert.match(out, /\[a\] always this tool/);
  });

  it("an apply_plan approval prints its diffs and script, not just the first file's path", () => {
    const body = "=== Group: core (src/a.ts) ===\n-oldApi(x)\n+newApi(x, {})\n\n=== Script ===\nawait tools.edit_plan({ edits })";
    const out = approvalText({ kind: "edit", summary: "apply_plan plan-1 (1 file, 1 group)", detail: "/work/proj/src/a.ts", body, bodyKind: "text" });
    assert.match(out, /=== Group: core/);
    assert.match(out, /=== Script ===/);
    // A write's body is the whole new file: the line prompt keeps showing its path.
    const write = approvalText({ kind: "write", summary: "write 3 bytes", detail: "/work/proj/a.txt", body: "hi\n" });
    assert.match(write, /a\.txt/);
  });
});
