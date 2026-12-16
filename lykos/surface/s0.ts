// T37 S0 driver: folds AgentSessionEvents into a ConversationView and writes
// incrementally. The renderer (renderers/conversation.ts) is pure; this
// file owns the subscription and the slash-command surface.
//
// HUD numbers go through collect() → derive() — the same pipeline S1/S2
// use — with the in-process usage accumulator overlaid as the run snapshot
// because T34 ingest happens once at session end, so live.json is empty
// mid-turn. Overlaying is not a second accounting path: same Snapshot
// shape, same derive(), same renderTriadLine().

import type { ExtensionUIContext } from "@lykos/coding-agent";
import type { ResolvedConfig } from "../config/types.js";
import type { ApprovalRequest } from "../gate/approval.js";
import type { CompactionRecord } from "../loop/self-compact.js";
import { resolveCompactionEnd } from "../session/live-capture.js";
import type { StandaloneSessionState } from "../session/session.js";
import { collect } from "./collect.js";
import { derive } from "./derive.js";
import { liveSnapshotTodaySpend, readLiveSnapshot, readTodayWithRunning } from "../ledger/live.js";
import { stdoutWrite } from "../io-mode.js";
import {
  extractDiff,
  renderApprovalBlock,
  renderBlock,
  S0_HELP,
  type ConversationBlock,
  type ConversationView,
  type HeaderView,
  type ToolBlock,
} from "./renderers/conversation.js";
import { renderJson } from "./renderers/json.js";
import type { ResolvedTheme } from "./theme/resolve.js";
import { contextTokens } from "../ledger/context-tokens.js";
import type { RunLastCall, RunSnapshot, Snapshot, TodaySnapshot, ViewModel } from "./types.js";
import type { CacheObservation } from "./cache-gauge.js";
import type { SemanticToken } from "./theme/types.js";
import type { ContextBreakdown } from "../session/context-breakdown.js";
import { closestCommands, isCommandWord, isOwnedName, resolveExtensionCommandName, resolvePiCommandName, resolveSkillName } from "./commands.js";

/** One coloured run of a system line: `writeSystem`'s `parts`. */
export interface SystemPart {
  text: string;
  token: SemanticToken;
}

export interface StreamEvent {
  type: string;
  assistantMessageEvent?: { type?: string; delta?: string; content?: string };
  /** The assistant message an update belongs to: who wrote it and any provider usage reported on it. */
  message?: { role?: string; provider?: string; model?: string; usage?: { output?: number } };
  toolCallId?: string;
  /** P24 T317: the enclosing `codemode` tool call id for a nested call. */
  parentToolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  partialResult?: { details?: { toolCount?: number } };
  isError?: boolean;
  /** Retry backoff fields from Engine's auto_retry_* and summarization_retry_* events (LIVE-3). */
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  errorMessage?: string;
  success?: boolean;
  finalError?: string;
}

export interface Subscribable {
  subscribe(listener: (ev: StreamEvent) => void): () => void;
}

export type ParsedInput =
  | { kind: "empty" }
  | { kind: "continue"; prefix: string }
  | { kind: "exit" }
  | { kind: "help" }
  | { kind: "session" }
  | { kind: "copy" }
  /** T267: the session as Markdown. `file` is empty when none was typed, which means the clipboard. */
  | { kind: "export"; file: string }
  | { kind: "verbose" }
  /** T263: open the rewind picker over this session's earlier prompts. */
  | { kind: "rewind" }
  /** P5 #42: OpenCode `session.undo` and `session.redo`: back before the last prompt, and all of it taken back. */
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "thinking" }
  | { kind: "compact"; hint: string }
  | { kind: "followup"; text: string }
  | { kind: "effort"; level: string }
  /** 2026-09-02 round three, item 8 — both local, both free: they read state Lykos already holds in memory and never touch the model. */
  | { kind: "usage" }
  | { kind: "context" }
  /**
   * T58: open the session picker. Ends this session first — a resume is a
   * NEW session, never a swap of this one's context.
   *
   * T114: `sessionId` is set when the in-session browser already chose the
   * row, so the caller resumes it directly instead of asking a second time.
   * The rule it carries is unchanged either way.
   */
  | { kind: "resume"; sessionId?: string }
  /** T266: end this session and continue in a copy of it — a new session, `forked_from` this one. */
  | { kind: "fork" }
  /**
   * A client's message actions (OpenCode's revert and fork on a prompt): `/__rewind` rewinds code and conversation
   * to before the prompt, `/__fork` continues in a copy of the session cut before it. Targets by stable prompt `id`
   * (`id:<id>`, BFR-15), or by `nth` + `text` for legacy callers.
   */
  | { kind: "rewind-to"; id: string }
  | { kind: "rewind-to"; nth: number; text: string }
  | { kind: "fork-at"; id: string }
  | { kind: "fork-at"; nth: number; text: string }
  | { kind: "new-session" }
  | { kind: "close-session" }
  /**
   * 2026-09-07 (UI feedback item 2): name this session. With no argument it
   * reports the name it currently has and where that name came from —
   * a command whose only visible effect is a changed word in a list should
   * be askable before it is used.
   */
  | { kind: "rename"; name: string }
  /** Ticket 04: `/specialist` with no argument — list every discovered specialist, marking the active one. */
  | { kind: "specialist-list" }
  /** Ticket 04: `/specialist <name>` — switch mid-session. Unlike `/model`, a nonexistent name is reported and the session is left exactly as it was; there is no "refused" variant any more. */
  | { kind: "specialist-switch"; name: string }
  /** T217: `/output-style` bare — list discovered output styles. */
  | { kind: "output-style-list" }
  /** T217: `/output-style <name>` — switch output style mid-session. */
  | { kind: "output-style-switch"; name: string }
  /** P24 T310: `/codemode [on|off|only] [--project|--global]` — show Code Mode's settings, or write them for the next session. */
  | { kind: "codemode"; args: string }
  | { kind: "refuse-model"; spec?: string; persist?: boolean }
  /** P14.6 ticket 06: `/login <provider> [--api-key]` — the same flow as `lykos login`. `provider` is empty when none was typed. */
  | { kind: "login"; provider: string; apiKey: boolean }
  /** P14.6 ticket 06: `/credential` lists the pool, `/credential <label>` pins, `/credential auto` unpins. */
  | { kind: "credential"; arg: string }
  /** `/provider add`: declare a custom provider, question by question. `action` is what followed `/provider`. */
  | { kind: "provider"; action: string }
  | { kind: "bash"; command: string; sendToModel: boolean }
  /** T131: a skill invoked as `/handoff` or `/skill:handoff`. `skill` is the roster name, whose case may differ from what was typed. */
  | { kind: "skill"; skill: string; args: string }
  /** T131: the interaction mode. Bare reports the current one; an argument sets it. */
  | { kind: "mode"; mode: string }
  /** T209 / ADR-0041: view or adjust permissions. */
  | { kind: "permissions"; args: string }
  /**
   * P10.9 (ticket 21, D5): a slash command a Lykos extension registered. The
   * loop runs it through the host it was booted with — this parser only says
   * which one was typed, because the parser is pure and the host is not.
   */
  | { kind: "extension-command"; command: string; args: string }
  /** `/init`: inspect the project and create or update `AGENTS.md`. */
  | { kind: "init"; args: string }
  /** An unrecognised `/word` (not a path like `/usr/bin`): never sent to the model. */
  | { kind: "unknown-command"; command: string; suggestions: string[] }
  | { kind: "prompt"; text: string };

/**
 * T131: dispatch reads the SAME source completion does. `OWNED` used to be
 * a second hand-maintained list here, and it had already drifted from
 * `COMMAND_REGISTRY` — `/rename` and `/name` dispatched without ever
 * completing. `isOwnedName()` also answers for skills, which is what makes
 * `/handoff` reach a skill instead of being posted to the model as prose.
 */


/** Engine's own reasoning-effort ladder — re-exported from `surface/effort.ts`, which owns it along with the ramp that colours it. */
export { EFFORT_LEVELS } from "./effort.js";

/**
 * `continuation: false` for a source whose lines are whole prompts (`LineSource.whole`): a trailing `\` is then part
 * of the prompt (a Windows path), never the terminal's "the line goes on".
 */
export function parseInteractiveInput(line: string, opts?: { continuation?: boolean }): ParsedInput {
  const trimmed = line.trim();
  if (trimmed.length === 0) return { kind: "empty" };
  if (opts?.continuation !== false && line.endsWith("\\") && !trimmed.startsWith("!")) {
    return { kind: "continue", prefix: line.slice(0, -1) };
  }
  if (trimmed === "/exit" || trimmed === "/quit") return { kind: "exit" };
  if (trimmed.startsWith("!!")) return { kind: "bash", command: trimmed.slice(2).trim(), sendToModel: false };
  if (trimmed.startsWith("!")) return { kind: "bash", command: trimmed.slice(1).trim(), sendToModel: true };
  if (!trimmed.startsWith("/")) return { kind: "prompt", text: trimmed };

  const space = trimmed.indexOf(" ");
  const name = (space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)).toLowerCase();
  const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
  if (name === "__rewind" || name === "__fork") {
    const byId = /^id:(\S+)$/.exec(arg);
    if (byId !== null) {
      return name === "__rewind" ? { kind: "rewind-to", id: byId[1]! } : { kind: "fork-at", id: byId[1]! };
    }
    const m = /^(\d+)\s+([\s\S]+)$/.exec(arg);
    if (m !== null) {
      const at = { nth: Number(m[1]), text: m[2]! };
      return name === "__rewind" ? { kind: "rewind-to", ...at } : { kind: "fork-at", ...at };
    }
  }
  // A skill first: `/handoff`, or `/skill:handoff` for one a built-in
  // shadows. Before T131 this fell through to `prompt` and the literal text
  // `/skill:review` was sent to the model.
  const skill = resolveSkillName(name);
  if (skill !== undefined) return { kind: "skill", skill, args: arg };
  // P10.9 (ticket 21, D5): after skills and before the built-ins' own words,
  // because `resolveExtensionCommandName` already refuses a name a built-in
  // owns — `/help` stays `/help` however many extensions want it.
  const extensionCommand = resolveExtensionCommandName(name);
  if (extensionCommand !== undefined) {
    return { kind: "extension-command", command: extensionCommand, args: arg };
  }
  // T163: an Engine extension's command is Engine's to run — sent as text, as before
  // it was completable, so Engine's prompt path dispatches it.
  if (resolvePiCommandName(name) !== undefined) return { kind: "prompt", text: trimmed };
  if (!isOwnedName(name)) {
    if (isCommandWord(name)) {
      return { kind: "unknown-command", command: `/${name}`, suggestions: closestCommands(name) };
    }
    return { kind: "prompt", text: trimmed };
  }
  if (name === "help" || name === "hotkeys") return { kind: "help" };
  if (name === "session") return { kind: "session" };
  if (name === "resume") return arg.length > 0 ? { kind: "resume", sessionId: arg } : { kind: "resume" };
  if (name === "fork") return { kind: "fork" };
  if (name === "close-session") return { kind: "close-session" };
  if (name === "rename" || name === "name") return { kind: "rename", name: arg };
  // Internal browser action. `/new` remains refused because it is a head
  // rewrite when typed by a person; the browser's explicit action ends this
  // session and starts a new one through the ordinary CLI path.
  if (name === "__new") return { kind: "new-session" };
  if (name === "copy") return { kind: "copy" };
  if (name === "export") return { kind: "export", file: arg };
  if (name === "verbose") return { kind: "verbose" };
  if (name === "rewind") return { kind: "rewind" };
  if (name === "undo") return { kind: "undo" };
  if (name === "redo") return { kind: "redo" };
  if (name === "thinking") return { kind: "thinking" };
  if (name === "effort") return { kind: "effort", level: arg.toLowerCase() };
  if (name === "usage") return { kind: "usage" };
  if (name === "context") return { kind: "context" };
  if (name === "mode") return { kind: "mode", mode: arg.toLowerCase() };
  if (name === "permissions") return { kind: "permissions", args: arg };
  if (name === "add-dir") return { kind: "permissions", args: arg.length > 0 ? `dir add ${arg}` : "dir add" };
  if (name === "init") return { kind: "init", args: arg };
  if (name === "compact") return { kind: "compact", hint: arg };
  if (name === "followup") return { kind: "followup", text: arg };
  if (name === "specialist") return arg.length > 0 ? { kind: "specialist-switch", name: arg } : { kind: "specialist-list" };
  if (name === "codemode") return { kind: "codemode", args: arg };
  if (name === "output-style") return arg.length > 0 ? { kind: "output-style-switch", name: arg } : { kind: "output-style-list" };
  if (name === "login") {
    const words = arg.split(/\s+/).filter((w) => w.length > 0);
    const apiKey = words.includes("--api-key");
    const positionals = words.filter((w) => !w.startsWith("--"));
    const unknownFlag = words.some((w) => w.startsWith("--") && w !== "--api-key");
    return { kind: "login", provider: positionals.length === 1 && !unknownFlag ? positionals[0]! : "", apiKey };
  }
  if (name === "credential") return { kind: "credential", arg };
  if (name === "provider") return { kind: "provider", action: arg.toLowerCase() };
  if (name === "model") {
    const persist = arg.endsWith(" --persist") || arg === "--persist";
    const spec = arg.replace(/\s+--persist$/, "").trim();
    return { kind: "refuse-model", ...(spec ? { spec } : {}), ...(persist ? { persist: true } : {}) };
  }
  if (name === "new" || name === "clear") return { kind: "refuse-model" };
  return { kind: "prompt", text: trimmed };
}

export function runFromSessionState(opts: {
  sessionId: string;
  startedUtc: string;
  state: StandaloneSessionState;
}): RunSnapshot {
  const { state } = opts;
  const last = [...state.usage.calls].reverse().find((c) => c.source === "assistant_message") ?? state.usage.calls.at(-1);
  const lastCall: RunLastCall | null = last
    ? {
        tsUtc: typeof last.ts === "number" ? new Date(last.ts).toISOString() : typeof last.ts === "string" ? last.ts : new Date().toISOString(),
        agent: "worker",
        phase: last.source === "compaction" ? "compact" : null,
        provider: last.provider ?? "unknown",
        model: last.model ?? "unknown",
        contextBefore: last.contextBefore ?? null,
        contextAfter: last.contextAfter ?? null,
        toolSchemaTokens: null,
        toolCount: null,
        prefixChanged: false,
      }
    : null;
  const prior = state.priorUsage;
  let pricedSum = 0;
  let pricedCount = 0;
  let unpricedCount = 0;
  for (const c of state.usage.calls) {
    if (typeof c.costUsd === "number" && Number.isFinite(c.costUsd)) {
      pricedSum += c.costUsd;
      pricedCount += 1;
    } else {
      unpricedCount += 1;
    }
  }
  if (prior !== undefined) {
    const priorUnpriced = prior.unpricedCalls ?? 0;
    unpricedCount += priorUnpriced;
    if (prior.calls - priorUnpriced > 0 || prior.costUsd > 0) {
      pricedSum += prior.costUsd;
      pricedCount += Math.max(prior.calls - priorUnpriced, 1);
    }
  }
  const subUnpriced = state.usage.subagentUnpricedCalls ?? 0;
  const subPriced = Math.max(0, (state.usage.subagentCalls ?? 0) - subUnpriced);
  unpricedCount += subUnpriced;
  if (subPriced > 0 || (state.usage.subagentCostUsd ?? 0) > 0) {
    pricedSum += state.usage.subagentCostUsd ?? 0;
    pricedCount += Math.max(subPriced, 1);
  }
  const costUsd: number | null = unpricedCount > 0 && pricedCount === 0 ? null : pricedSum;
  const costPartial = unpricedCount > 0 && pricedCount > 0;
  return {
    sessionId: opts.sessionId,
    brief: null,
    startedUtc: opts.startedUtc,
    heartbeatUtc: new Date().toISOString(),
    endedUtc: null,
    outcome: null,
    outcomeSource: null,
    totals: {
      costUsd,
      ...(costPartial ? { costPartial: true } : {}),
      input: (prior?.input ?? 0) + state.usage.input,
      output: (prior?.output ?? 0) + state.usage.output,
      cacheRead: (prior?.cacheRead ?? 0) + state.usage.cacheRead,
      cacheWrite: (prior?.cacheWrite ?? 0) + state.usage.cacheWrite,
      reasoning: (prior?.reasoning ?? 0) + state.usage.reasoning,
      calls: (prior?.calls ?? 0) + state.usage.calls.length,
    },
    lastCall,
    ...(state.currentModel !== undefined ? { currentModel: state.currentModel } : {}),
    cacheObservations: state.usage.calls
      .filter((call) => call.model !== undefined && call.ts !== undefined)
      .map((call): CacheObservation => ({
        model: `${call.provider ?? "unknown"}/${call.model}`,
        cacheRead: call.cacheRead ?? 0,
        cacheWrite: call.cacheWrite ?? 0,
        atUtc: typeof call.ts === "number" ? new Date(call.ts).toISOString() : String(call.ts),
        ...(call.provider?.toLowerCase().includes("anthropic")
          ? { ttlSeconds: call.cacheWrite1h && call.cacheWrite1h > 0 ? 3600 : 300 }
          : {}),
      })),
  };
}

/**
 * What a *live* `AgentSession` knows that no ledger row does — 2026-09-02
 * UI feedback item 6.
 *
 * Both values are read straight off Engine (`AgentSession.getContextUsage()`
 * and `.thinkingLevel`) and passed through untouched. That is deliberate
 * and is the difference between this and a derived number: `07-ui-and-hud.md`
 * §1.2 forbids the UI computing its own, and Engine already computes context
 * occupancy correctly for the model actually in use. The previous
 * behaviour — a gauge fed only by a compaction event's before/after
 * tokens — is why a standalone session showed `ctx ?` for its whole life
 * unless it happened to compact.
 */
export interface LiveSessionFacts {
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  thinkingLevel?: string | undefined;
  /** The model spec, for surfaces that want it before the first call has recorded one. */
  model?: string | undefined;
}

/**
 * D28: Engine's `getContextUsage().percent` is on a 0-100 scale
 * (`(tokens / contextWindow) * 100`), and every Lykos gauge takes a 0-1
 * fraction. Passing Engine's number straight through showed 11.1k of a 1M window
 * as 111%.
 */
export function piContextFraction(percent: number | null): number | null {
  return percent === null ? null : percent / 100;
}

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

export function deriveHud(opts: {
  ledgerPath: string;
  config: ResolvedConfig;
  sessionId: string;
  startedUtc: string;
  state: StandaloneSessionState;
  live?: LiveSessionFacts;
  /** LIVE-15: cached TodaySnapshot from the caller so deriveHud does not re-read disk on every usage event. */
  todayOverride?: TodaySnapshot | null;
}): ViewModel {
  let todayOverride = opts.todayOverride;
  if (todayOverride === undefined) {
    const now = new Date();
    const todayDate = now.toISOString().slice(0, 10);
    const rollup = readTodayWithRunning(opts.ledgerPath, { excludeSessionId: opts.sessionId, now });
    const priorLiveToday = liveSnapshotTodaySpend(readLiveSnapshot(opts.ledgerPath, opts.sessionId), todayDate);
    const priorToday = Math.max(priorUnrecordedTodayCostUsd(opts.state, todayDate), priorLiveToday);
    const ownSpend = priorToday + ownRunCostUsdForDate(opts.state, todayDate, opts.startedUtc);
    const countsSessionToday = opts.startedUtc.slice(0, 10) === todayDate || ownSpend > 0;
    if (rollup !== null) {
      todayOverride = {
        date: rollup.date,
        spentUsd: rollup.spentUsd + ownSpend,
        sessions: Math.max(rollup.sessions, countsSessionToday ? 1 : 0),
        successes: rollup.successes,
      };
    } else if (ownSpend > 0) {
      todayOverride = { date: todayDate, spentUsd: ownSpend, sessions: 1, successes: 0 };
    } else {
      todayOverride = null;
    }
  }
  const base = collect({
    ledgerPath: opts.ledgerPath,
    sessionId: null,
    config: opts.config,
    todayOverride,
  });
  const run = runFromSessionState({ sessionId: opts.sessionId, startedUtc: opts.startedUtc, state: opts.state });
  const last = run.lastCall;
  const live = opts.live;
  // Engine's own figure wins over the priced-model lookup: it is the window of
  // the model actually running, and it is what Engine compacts against.
  const delegateContextTokens = live?.contextUsage?.contextWindow ?? (last ? contextTokens(last.provider, last.model) : undefined);
  const withLiveContext =
    live?.contextUsage && live.contextUsage.tokens !== null && run.lastCall
      ? { ...run, lastCall: { ...run.lastCall, contextAfter: live.contextUsage.tokens } }
      : run;
  const snapshot: Snapshot = {
    ...base,
    run: withLiveContext,
    ...(delegateContextTokens !== undefined ? { delegateContextTokens } : {}),
    ...(live?.thinkingLevel !== undefined ? { thinkingLevel: live.thinkingLevel } : {}),
  };
  const vm = derive(snapshot);
  // The footer names the model from boot, not from the last recorded call —
  // otherwise the badge is blank for the whole first turn.
  if (live?.model && vm.session.model === null) vm.session.model = live.model;
  return vm;
}

export interface AgentUiOptions {
  width: number;
  theme: ResolvedTheme;
  header: HeaderView;
  write?: (text: string) => void;
  ledgerPath: string;
  config: ResolvedConfig;
  startedUtc: string;
  /** P24 T317: optional Code Mode breaker status text for the TUI status line. */
  codemodeStatus?: () => string | undefined;
  /** CMP-7: self-compact records written so far, so a shake that cancels Engine's compaction reports as completed. */
  compactionRecords?: () => ReadonlyArray<CompactionRecord>;
}

export interface AgentUi {
  view: ConversationView;
  streamed: boolean;
  /** `typed` is what the person typed, without the notices riding in front of it (P5 #35: the new TUI shows that). `promptId` is the stable id for rewind/fork on human prompts (BFR-15). */
  writeUser(text: string, typed?: string, promptId?: string): void;
  /**
   * Optional: the conversation was rewound in place (`/undo`, `/redo`, `/rewind`, a message's revert), and the
   * transcript records it. A surface that shows the conversation whole shows it again from there (the engine server's
   * client: a reset and the active branch); an append-only one has printed it and leaves it.
   */
  conversationReplaced?(): void;
  /** Optional: called once a turn (started by writeUser, possibly extended by steers) has fully ended — success, error, or abort alike. The engine server's event UI sends `turn.end` from it, even for a turn that produced no visible content at all; the append-only renderer has no such state to clear and does not implement it. */
  endTurn?(): void;
  /**
   * `parts` is the same message with its own colours — the effort ladder
   * (2026-09-02 round three, item 7) is the only caller so far, and it
   * needs `max` to be a different colour from `low` for the message to say
   * anything the plain string does not. Surfaces that cannot paint runs
   * (the append-only renderer, a non-TTY) ignore it and print `text`, which
   * is why `text` is never optional.
   */
  writeSystem(text: string, parts?: readonly SystemPart[]): void;
  /** A slash command's answer, for a surface that shows it apart from the conversation (a popup); else `writeSystem`. */
  writeReport?(command: string, text: string, context?: ContextBreakdown): void;
  /** T124: display a queued follow-up without pretending it is a new turn. */
  writeFollowup?(text: string): void;
  /** Optional: a `/compact` arrived mid-turn and waits for the turn to end (`queued: true`), or left the queue (`queued: false`). */
  writeCompactionQueued?(queued: boolean): void;
  writeHud(state: StandaloneSessionState, sessionId: string): ViewModel;
  renderApproval(req: ApprovalRequest): string;
  attach(session: Subscribable, getState: () => StandaloneSessionState): () => void;
  snapshotJson(): string;
}

/** Exported for reuse: the engine server's event UI (`server/event-ui.ts`) needs the identical preview logic, not a second copy of it. */
export function previewResult(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (block === null || typeof block !== "object") continue;
        const b = block as { type?: unknown; text?: unknown; mimeType?: unknown };
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
        else if (b.type === "image") parts.push(`[image${typeof b.mimeType === "string" ? ` ${b.mimeType}` : ""}]`);
      }
      return parts.length > 0 ? parts.join("\n") : undefined;
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export function toolSummary(name: string, args: unknown): string {
  if (args !== null && typeof args === "object") {
    const rec = args as Record<string, unknown>;
    if (typeof rec.path === "string") return rec.path;
    if (typeof rec.command === "string") return rec.command;
    if (typeof rec.pattern === "string") return rec.pattern;
  }
  return name;
}

export function createAgentUi(opts: AgentUiOptions): AgentUi {
  const write = opts.write ?? stdoutWrite;
  const view: ConversationView = {
    blocks: [],
    hud: null,
    toolsCollapsed: true,
    // T44.3: the default flips to visible — a reasoning stream nobody sees
    // by default is not the transparency this phase requires. /thinking
    // still toggles it off for a session that wants it quiet.
    thinkingCollapsed: false,
  };
  const openTools = new Map<string, ToolBlock>();
  let streamed = false;
  let assistantOpen = false;

  const emit = (block: ConversationBlock): void => {
    view.blocks.push(block);
    const text = renderBlock(block, { width: opts.width, theme: opts.theme }, view);
    if (text) write(`${text}\n`);
  };

  emit({ kind: "header", header: opts.header });

  const ui: AgentUi = {
    view,
    get streamed() {
      return streamed;
    },
    writeUser(text: string) {
      assistantOpen = false;
      emit({ kind: "user", text });
    },
    writeSystem(text: string) {
      emit({ kind: "system", text });
    },
    writeHud(state, sessionId) {
      const vm = deriveHud({
        ledgerPath: opts.ledgerPath,
        config: opts.config,
        sessionId,
        startedUtc: opts.startedUtc,
        state,
      });
      view.hud = vm;
      const line = renderBlock({ kind: "hud" }, { width: opts.width, theme: opts.theme }, view);
      if (line) write(`${line}\n`);
      return vm;
    },
    renderApproval(req: ApprovalRequest) {
      const approval = {
        kind: req.kind,
        summary: req.summary,
        detail: req.detail,
        // A body that is already what to show (an `apply_plan`'s diffs and script) is the thing being approved.
        ...(req.bodyKind === "text" && req.body !== undefined ? { body: req.body } : {}),
        ...(req.pathAsk?.protected ? { protected: true } : {}),
        ...(req.kind === "bash" && req.pathAsk !== undefined ? { bashPathAsk: true } : {}),
      };
      emit({ kind: "approval", approval });
      return renderApprovalBlock(approval, opts.theme);
    },
    attach(session, getState) {
      void getState;
      let compactionRecordsBefore = 0;
      return session.subscribe((ev) => {
        switch (ev.type) {
          case "message_update": {
            const ame = ev.assistantMessageEvent;
            if (!ame) break;
            if (ame.type === "text_delta" && typeof ame.delta === "string") {
              streamed = true;
              if (!assistantOpen) {
                assistantOpen = true;
                view.blocks.push({ kind: "assistant", text: ame.delta });
                write(ame.delta);
              } else {
                const last = view.blocks.at(-1);
                if (last?.kind === "assistant") last.text += ame.delta;
                write(ame.delta);
              }
            } else if (ame.type === "text_end") {
              if (assistantOpen) write("\n");
              assistantOpen = false;
            } else if (ame.type === "thinking_delta" && typeof ame.delta === "string" && !view.thinkingCollapsed) {
              emit({ kind: "thinking", text: ame.delta });
            }
            break;
          }
          case "tool_execution_start": {
            const name = ev.toolName ?? "tool";
            const diff = extractDiff(name, ev.args, undefined);
            const tool: ToolBlock = {
              name,
              summary: toolSummary(name, ev.args),
              state: "running",
              ...(diff !== undefined ? { diff } : {}),
            };
            if (ev.toolCallId) openTools.set(ev.toolCallId, tool);
            emit({ kind: "tool", tool });
            break;
          }
          case "tool_execution_end": {
            const tool =
              (ev.toolCallId ? openTools.get(ev.toolCallId) : undefined) ??
              [...openTools.values()].reverse().find((t) => t.name === ev.toolName);
            if (!tool) break;
            tool.state = ev.isError ? "error" : "ok";
            const diff = extractDiff(tool.name, ev.args, ev.result);
            if (diff) tool.diff = diff;
            const preview = previewResult(ev.result);
            if (preview) tool.resultPreview = preview;
            if (ev.toolCallId) openTools.delete(ev.toolCallId);
            emit({ kind: "tool", tool });
            break;
          }
          case "compaction_start":
            compactionRecordsBefore = opts.compactionRecords?.().length ?? 0;
            emit({ kind: "system", text: "compacting…" });
            break;
          case "compaction_end": {
            const resolved = resolveCompactionEnd(
              ev as { aborted?: boolean; result?: unknown; errorMessage?: string },
              opts.compactionRecords?.().slice(compactionRecordsBefore) ?? [],
            );
            const text = resolved.aborted
              ? "compaction cancelled"
              : resolved.error !== undefined
                ? resolved.error
                : resolved.fromShake && resolved.summary !== undefined
                  ? resolved.summary
                  : "compacted";
            emit({ kind: "system", text });
            break;
          }
          default:
            break;
        }
      });
    },
    snapshotJson() {
      return view.hud ? renderJson(view.hud) : "{}";
    },
  };
  return ui;
}

export { S0_HELP };

/**
 * CMP-8: bind Engine's extension UI `notify` to the active surface's notice channel (`ui.writeSystem`)
 * so extension notices (such as self-compact warnings) reach the user instead of hitting Engine's no-op UI.
 */
export function bindExtensionNotify(
  session: {
    extensionRunner?: {
      getUIContext(): ExtensionUIContext;
      setUIContext(uiContext?: ExtensionUIContext, mode?: "tui" | "rpc" | "json" | "print"): void;
    };
  },
  ui: Pick<AgentUi, "writeSystem">,
): void {
  const runner = session.extensionRunner;
  if (!runner) return;
  const base = runner.getUIContext();
  runner.setUIContext(
    {
      ...base,
      notify(message: string): void {
        if (message.trim().length > 0) ui.writeSystem(message);
      },
    },
    "tui",
  );
}
