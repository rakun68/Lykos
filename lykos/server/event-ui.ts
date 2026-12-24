/**
 * The surface a server session draws on (P5 #35): the old TUI's `AgentUi`, with every block it would print
 * turned into a protocol event instead. Engine's events are read the way `surface/s0.ts`'s `attach` reads them, and the
 * status line's numbers come from the same `deriveHud` the old footer uses.
 */
import { continueNotice } from "../loop/silent-stop.js";
import type { ApprovalRequest } from "../gate/approval.js";
import type { InteractiveSession } from "../session/interactive.js";
import { effortLabel } from "../config/model-efforts.js";
import { bindExtensionNotify, deriveHud, previewResult, type AgentUi, type AgentUiOptions, type StreamEvent } from "../surface/s0.js";
import { ownRunCostUsd, ownRunCostUsdForDate, priorUnrecordedTodayCostUsd } from "../session/spend.js";
import { extractDiff, type ConversationView } from "../surface/renderers/conversation.js";
import { toolNote, toolSummary } from "../surface/tool-line.js";
import { renderJson } from "../surface/renderers/json.js";
import type { EventData, SessionStatus, UsageData } from "./protocol.js";
import { headTokens } from "../session/context-breakdown.js";
import { resolveCompactionEnd } from "../session/live-capture.js";
import { ReplyClock, replyModel } from "../session/reply-clock.js";
import { liveSnapshotTodaySpend, readLiveSnapshot, readTodayWithRunning, recordLiveUsage } from "../ledger/live.js";
import type { TodaySnapshot } from "../surface/types.js";
import { headOf, tailOf } from "../text-cut.js";

/** A tool's output is shown, not stored, here: the transcript keeps all of it. */
const PREVIEW_MAX = 8 * 1024;
const SHELL_TOOLS = new Set(["bash", "powershell", "shell"]);
const RETRY_REASON_MAX = 48;
/** The transcript's row holds more than the footer. */
const RETRY_DETAIL_MAX = 300;

/** Condenses a provider error into a single short phrase for the retry footer (LIVE-3). */
export function shortRetryReason(raw: string | undefined, max = RETRY_REASON_MAX): string {
  const firstLine = (raw ?? "").split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine.replace(/^(?:Error|APIError|ProviderError):\s*/i, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "provider error";
  if (cleaned.length <= max) return cleaned;
  return `${headOf(cleaned, max - 1).trimEnd()}…`;
}

/** A long tool output as the TUI shows it: the tail for a shell command (its end says how it went), else the head. */
function cutPreview(full: string, tail: boolean): string {
  if (tail) {
    const kept = tailOf(full, PREVIEW_MAX);
    return `… ${full.length - kept.length} earlier characters in the transcript\n${kept}`;
  }
  const kept = headOf(full, PREVIEW_MAX);
  return `${kept}\n… ${full.length - kept.length} more characters in the transcript`;
}

/** A tool call's end as the TUI draws it: its output's head (or tail for shell commands) and, for a succeeded edit, its diff. */
export function toolEndData(
  toolId: string,
  name: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  extra?: { parentId?: string; durationMs?: number },
): EventData {
  const diff = isError ? undefined : extractDiff(name, args, result);
  const { note, output: full } = toolNote(name, args, result, previewResult(result), isError);
  const preview = full !== undefined && full.length > PREVIEW_MAX ? cutPreview(full, SHELL_TOOLS.has(name)) : full;
  return {
    type: "tool.end",
    toolId,
    name,
    ok: !isError,
    ...(note !== undefined ? { note } : {}),
    ...(preview !== undefined ? { preview } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(extra?.parentId !== undefined ? { parentId: extra.parentId } : {}),
    ...(extra?.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
  };
}

export interface EventUiHooks {
  emit: (data: EventData) => void;
  status: (status: SessionStatus) => void;
}

export function createEventUi(opts: AgentUiOptions, session: InteractiveSession, hooks: EventUiHooks): AgentUi {
  const view: ConversationView = { blocks: [], hud: null, toolsCollapsed: true, thinkingCollapsed: false };
  const toolNames = new Map<string, string>();
  const toolArgs = new Map<string, unknown>();
  const toolParents = new Map<string, string>();
  const toolStarts = new Map<string, number>();
  let streamed = false;
  let assistantOpen = false;
  const clock = new ReplyClock();
  let toolSeq = 0;
  // Live mid-stream provider output tokens (LIVE-1): accumulated across assistant calls in one turn, emitted only when
  // a provider actually advances `message.usage.output` during streaming (never a frozen `message_start` stub).
  let turnBaseOutput = 0;
  let msgInitialOutput: number | undefined;
  let msgLiveOutput = false;
  const resetMessageOutput = (): void => {
    msgInitialOutput = undefined;
    msgLiveOutput = false;
  };
  const resetTurnOutput = (): void => {
    turnBaseOutput = 0;
    resetMessageOutput();
  };
  const liveOutputTokens = (message: StreamEvent["message"]): number | undefined => {
    const raw = message?.usage?.output;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
    if (msgInitialOutput === undefined) {
      msgInitialOutput = raw;
      return undefined;
    }
    if (raw > msgInitialOutput) msgLiveOutput = true;
    if (!msgLiveOutput) return undefined;
    const total = Math.round(turnBaseOutput + raw);
    return total > 0 ? total : undefined;
  };

  // The head's estimate, worked out again only when the prompt or the tool set changes.
  let head: { key: string; tokens: number } | undefined;
  // CMP-6: post-compaction token estimate from Engine's `estimatedTokensAfter` (or a shake record),
  // kept until the next model response supplies provider-measured context usage.
  let postCompactionEstimate: { tokens: number; fromShake: boolean } | null = null;
  const headNow = (): number | null => {
    if (!session.getAllTools) return null;
    const active = session.getActiveToolNames();
    const key = `${session.systemPrompt.length}:${active.join(",")}`;
    if (head?.key !== key) {
      const on = new Set(active);
      head = { key, tokens: headTokens(session.systemPrompt, session.getAllTools().filter((t) => on.has(t.name))) };
    }
    return head.tokens;
  };

  /** The effort as the person names it: `auto` and `none` on a model whose efforts are Lykos's. */
  const effort = (): string | undefined => (session.thinkingLevel !== undefined ? effortLabel(session.model, session.thinkingLevel) : undefined);
  // LIVE-15: cache Today across usage events; refresh from disk at most once per model call.
  let cachedToday: TodaySnapshot | null | undefined;
  let lastTodayRefreshCalls = -1;
  let usageEmittedForCall = false;
  let lastEmittedCalls = -1;
  // R4(a): capture any un-ended live.json spend left by an earlier crashed process of this session
  // once before our first recordLiveUsage write, so resuming never overwrites or drops it.
  let priorLiveBaseline: { date: string; todayCostUsd: number; totalCostUsd: number } | undefined;
  const callCountOf = (state: Parameters<AgentUi["writeHud"]>[0] | undefined): number =>
    (state?.usage?.calls?.length ?? 0) + (state?.usage?.subagentCalls ?? 0);

  const usage = (state: Parameters<AgentUi["writeHud"]>[0], sessionId: string): ReturnType<AgentUi["writeHud"]> => {
    const callsNow = callCountOf(state);
    const now = new Date();
    const todayDate = now.toISOString().slice(0, 10);
    if (priorLiveBaseline === undefined) {
      const existing = readLiveSnapshot(opts.ledgerPath, sessionId);
      const todayCostUsd = liveSnapshotTodaySpend(existing, todayDate);
      const totalCostUsd =
        existing !== null &&
        existing.endedUtc === null &&
        typeof existing.totals.costUsd === "number" &&
        Number.isFinite(existing.totals.costUsd) &&
        existing.totals.costUsd > 0
          ? existing.totals.costUsd
          : 0;
      priorLiveBaseline = { date: todayDate, todayCostUsd, totalCostUsd };
    }
    const priorLiveToday = priorLiveBaseline.date === todayDate ? priorLiveBaseline.todayCostUsd : 0;
    const priorToday = Math.max(priorUnrecordedTodayCostUsd(state, todayDate), priorLiveToday);
    const ownSpend = priorToday + ownRunCostUsdForDate(state, todayDate, opts.startedUtc);
    const totalLiveCost = Math.max(state.priorUsage?.costUsd ?? 0, priorLiveBaseline.totalCostUsd) + ownRunCostUsd(state);
    if (cachedToday === undefined || (cachedToday !== null && cachedToday.date !== todayDate) || callsNow !== lastTodayRefreshCalls) {
      if (callsNow > 0) {
        const prior = state.priorUsage;
        recordLiveUsage(
          opts.ledgerPath,
          sessionId,
          {
            costUsd: totalLiveCost,
            input: (prior?.input ?? 0) + state.usage.input,
            output: (prior?.output ?? 0) + state.usage.output,
            cacheRead: (prior?.cacheRead ?? 0) + state.usage.cacheRead,
            cacheWrite: (prior?.cacheWrite ?? 0) + state.usage.cacheWrite,
            reasoning: (prior?.reasoning ?? 0) + state.usage.reasoning,
            calls: (prior?.calls ?? 0) + state.usage.calls.length,
          },
          { todaySpend: { date: todayDate, costUsd: ownSpend } },
        );
      }
      const rollup = readTodayWithRunning(opts.ledgerPath, { excludeSessionId: sessionId, now });
      cachedToday = rollup
        ? {
            date: rollup.date,
            spentUsd: rollup.spentUsd,
            sessions: rollup.sessions,
            successes: rollup.successes,
          }
        : null;
      lastTodayRefreshCalls = callsNow;
    }
    const countsSessionToday = opts.startedUtc.slice(0, 10) === todayDate || ownSpend > 0;
    const todayWithCurrent: TodaySnapshot | null =
      cachedToday !== null
        ? {
            ...cachedToday,
            spentUsd: cachedToday.spentUsd + ownSpend,
            sessions: Math.max(cachedToday.sessions, countsSessionToday ? 1 : 0),
          }
        : ownSpend > 0
          ? { date: todayDate, spentUsd: ownSpend, sessions: 1, successes: 0 }
          : null;
    const contextUsage = session.getContextUsage?.();
    const model = opts.header.model;
    const vm = deriveHud({
      ledgerPath: opts.ledgerPath,
      config: opts.config,
      sessionId,
      startedUtc: opts.startedUtc,
      state,
      live: { contextUsage, thinkingLevel: effort(), model: state.currentModel ?? model },
      todayOverride: todayWithCurrent,
    });
    lastEmittedCalls = callsNow;
    view.hud = vm;
    const contextWindow =
      contextUsage?.contextWindow !== undefined && contextUsage.contextWindow > 0
        ? contextUsage.contextWindow
        : session.model?.contextWindow !== undefined && session.model.contextWindow > 0
          ? session.model.contextWindow
          : null;
    const hasRealUsage = contextUsage?.tokens !== null && contextUsage?.tokens !== undefined;
    const useEstimate = postCompactionEstimate !== null && (postCompactionEstimate.fromShake || !hasRealUsage);
    if (!useEstimate && hasRealUsage) postCompactionEstimate = null;
    const contextTokens = useEstimate ? postCompactionEstimate!.tokens : (contextUsage?.tokens ?? null);
    const contextPercent = useEstimate
      ? contextWindow !== null
        ? (contextTokens! / contextWindow) * 100
        : null
      : (contextUsage?.percent ?? null);
    const data: UsageData = {
      model: vm.session.model ?? state.currentModel ?? model,
      effort: effort() ?? null,
      contextTokens,
      contextWindow,
      contextPercent,
      ...(useEstimate ? { contextEstimated: true } : {}),
      headTokens: headNow(),
      runUsd: vm.cost.runUsd,
      ...(vm.cost.runCostPartial ? { runCostPartial: true } : {}),
      todayUsd: vm.cost.todayUsd,
      cacheHitRatio: vm.tokens.hitRatio,
      calls: vm.tokens.calls,
      tokens: vm.tokens.counters,
      cache: vm.cache?.[0] ?? null,
      alerts: vm.alerts,
      outcome: vm.outcome,
      ...(() => {
        const s = opts.codemodeStatus?.();
        return s !== undefined ? { codemodeStatus: s } : {};
      })(),
    };
    hooks.emit({ type: "usage", usage: data });
    return vm;
  };

  const ui: AgentUi = {
    view,
    get streamed() {
      return streamed;
    },
    writeUser(text, typed, promptId) {
      assistantOpen = false;
      hooks.emit({ type: "message.user", text: typed ?? text, ...(promptId !== undefined ? { promptId } : {}) });
    },
    endTurn() {
      if (assistantOpen) hooks.emit({ type: "message.end" });
      assistantOpen = false;
      resetTurnOutput();
      hooks.emit({ type: "turn.end" });
    },
    writeSystem(text) {
      hooks.emit({ type: "system", text });
    },
    writeError(text) {
      hooks.emit({ type: "system", text, level: "error" });
    },
    writeReport(command, text, context) {
      hooks.emit({ type: "report", command, text, ...(context !== undefined ? { context } : {}) });
    },
    writeFollowup(text) {
      hooks.emit({ type: "message.followup", text });
    },
    writeCompactionQueued(queued) {
      hooks.emit({ type: "compaction", phase: queued ? "queued" : "dequeued" });
    },
    writeHud: usage,
    renderApproval(req: ApprovalRequest) {
      return `${req.kind}: ${req.summary}`;
    },
    attach(source, getState) {
      let compactionRecordsBefore = 0;
      const attachedState = getState();
      const prevOnSubagentCall = attachedState?.onSubagentCall;
      if (attachedState) {
        attachedState.onSubagentCall = () => {
          prevOnSubagentCall?.();
          try {
            usage(getState(), session.sessionId);
          } catch {
            // Next turn_end or writeHud draws it again.
          }
        };
      }
      const unsub = source.subscribe((ev: StreamEvent) => {
        const took = clock.observe(ev.type, ev.assistantMessageEvent?.type);
        switch (ev.type) {
          case "agent_start":
            resetTurnOutput();
            hooks.status("running");
            break;
          case "agent_end":
            if (assistantOpen) hooks.emit({ type: "message.end" });
            assistantOpen = false;
            resetTurnOutput();
            hooks.status("idle");
            break;
          case "turn_start":
          case "message_start":
            resetMessageOutput();
            usageEmittedForCall = false;
            break;
          case "entry_appended": {
            const notice = continueNotice(ev.entry);
            if (notice !== undefined) hooks.emit({ type: "system", text: notice });
            break;
          }
          case "message_end": {
            const out = ev.message?.usage?.output;
            if (typeof out === "number" && Number.isFinite(out) && out > 0) turnBaseOutput += out;
            resetMessageOutput();
            // LIVE-2: emit usage immediately when an assistant model call completes, before tools run.
            if (ev.message?.role === "assistant" && ev.message?.usage !== undefined) {
              postCompactionEstimate = null;
              try {
                usage(getState(), session.sessionId);
                usageEmittedForCall = true;
              } catch {
                // turn_end or writeHud draws it again.
              }
            }
            break;
          }
          case "message_update": {
            const ame = ev.assistantMessageEvent;
            if (!ame) break;
            const outputTokens = liveOutputTokens(ev.message);
            if (ame.type === "text_delta" && typeof ame.delta === "string") {
              streamed = true;
              assistantOpen = true;
              hooks.emit({ type: "message.delta", text: ame.delta, ...(outputTokens !== undefined ? { outputTokens } : {}) });
            } else if (ame.type === "text_end") {
              if (assistantOpen) {
                const model = replyModel(ev.message);
                hooks.emit({ type: "message.end", ...(model !== undefined ? { model } : {}), ...(took !== undefined ? { durationMs: took } : {}) });
              }
              assistantOpen = false;
            } else if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
              hooks.emit({ type: "thinking.delta", text: ame.delta, ...(outputTokens !== undefined ? { outputTokens } : {}) });
            } else if (ame.type === "thinking_end") {
              hooks.emit({ type: "thinking.end", ...(took !== undefined ? { durationMs: took } : {}) });
            }
            break;
          }
          case "tool_execution_start": {
            const name = ev.toolName ?? "tool";
            const toolId = ev.toolCallId ?? `tool-${++toolSeq}`;
            toolNames.set(toolId, name);
            if (ev.args !== undefined) toolArgs.set(toolId, ev.args);
            toolStarts.set(toolId, Date.now());
            if (ev.parentToolCallId !== undefined) toolParents.set(toolId, ev.parentToolCallId);
            hooks.emit({
              type: "tool.start",
              toolId,
              name,
              summary: toolSummary(name, ev.args),
              args: ev.args ?? null,
              ...(ev.parentToolCallId !== undefined ? { parentId: ev.parentToolCallId } : {}),
            });
            break;
          }
          case "tool_execution_update": {
            const toolId = ev.toolCallId;
            const toolCount = ev.partialResult?.details?.toolCount;
            if (toolId && typeof toolCount === "number" && Number.isFinite(toolCount)) {
              hooks.emit({ type: "tool.update", toolId, toolCount });
            }
            break;
          }
          case "tool_execution_end": {
            const toolId = ev.toolCallId ?? [...toolNames.keys()].reverse().find((id) => toolNames.get(id) === ev.toolName) ?? `tool-${toolSeq}`;
            const name = toolNames.get(toolId) ?? ev.toolName ?? "tool";
            const args = ev.args ?? toolArgs.get(toolId);
            const parentId = ev.parentToolCallId ?? toolParents.get(toolId);
            const startedAt = toolStarts.get(toolId);
            const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
            toolNames.delete(toolId);
            toolArgs.delete(toolId);
            toolParents.delete(toolId);
            toolStarts.delete(toolId);
            hooks.emit(
              toolEndData(toolId, name, args, ev.result, ev.isError === true, {
                ...(parentId !== undefined ? { parentId } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
              }),
            );
            break;
          }
          case "turn_end": {
            // A completed model turn supersedes any post-compaction estimate (CMP-6).
            postCompactionEstimate = null;
            const state = getState();
            // Avoid duplicating an identical usage event already emitted at message_end unless calls changed.
            if (!usageEmittedForCall || callCountOf(state) !== lastEmittedCalls) {
              try {
                usage(state, session.sessionId);
              } catch {
                // The run's own end draws it again.
              }
            }
            usageEmittedForCall = false;
            break;
          }
          case "compaction_start":
            compactionRecordsBefore = opts.compactionRecords?.().length ?? 0;
            hooks.emit({ type: "compaction", phase: "start" });
            break;
          case "compaction_end": {
            const end = ev as { aborted?: boolean; result?: unknown; errorMessage?: string };
            const resolved = resolveCompactionEnd(end, opts.compactionRecords?.().slice(compactionRecordsBefore) ?? []);
            if (resolved.estimatedTokensAfter !== undefined) {
              postCompactionEstimate = {
                tokens: resolved.estimatedTokensAfter,
                fromShake: resolved.fromShake === true,
              };
            }
            hooks.emit({
              type: "compaction",
              phase: "end",
              ...(resolved.aborted ? { aborted: true } : {}),
              ...(resolved.error !== undefined ? { error: resolved.error } : {}),
              ...(resolved.summary !== undefined ? { summary: resolved.summary } : {}),
            });
            // CMP-5: emit usage immediately after every compaction end so context %, tokens and cost update right away.
            try {
              usage(getState(), session.sessionId);
            } catch {
              // A later turn_end or writeHud draws it again.
            }
            break;
          }
          case "auto_retry_start":
          case "summarization_retry_scheduled":
            hooks.emit({
              type: "retry",
              phase: "start",
              attempt: typeof ev.attempt === "number" ? ev.attempt : 1,
              maxAttempts: typeof ev.maxAttempts === "number" ? ev.maxAttempts : 1,
              delayMs: typeof ev.delayMs === "number" && Number.isFinite(ev.delayMs) ? Math.max(0, Math.round(ev.delayMs)) : 0,
              reason: shortRetryReason(ev.errorMessage),
              detail: shortRetryReason(ev.errorMessage, RETRY_DETAIL_MAX),
            });
            break;
          case "auto_retry_end":
            hooks.emit({
              type: "retry",
              phase: "end",
              attempt: typeof ev.attempt === "number" ? ev.attempt : 0,
              success: ev.success === true,
              ...(ev.finalError !== undefined ? { error: shortRetryReason(ev.finalError) } : {}),
            });
            break;
          case "summarization_retry_attempt_start":
          case "summarization_retry_finished":
            hooks.emit({ type: "retry", phase: "end", attempt: 0, success: true });
            break;
          default:
            break;
        }
      });
      return () => {
        unsub();
        if (attachedState) {
          if (prevOnSubagentCall !== undefined) attachedState.onSubagentCall = prevOnSubagentCall;
          else delete attachedState.onSubagentCall;
        }
      };
    },
    snapshotJson() {
      return view.hud ? renderJson(view.hud) : "{}";
    },
  };
  bindExtensionNotify(session, ui);
  return ui;
}
