// Interactive: turns, steering, the approval gate, abort. D3.1's second half:
// this changes the UX and not the execution path — the loop from T33/`boot()`
// becomes a conversation.
//
// T34.1 multi-turn: read a line, run a turn, print the result, read the
// next line. The session outlives the turn. The head is assembled once at
// boot and never again (T17.2/T17.3 do not suspend because the session is
// now interactive) — `boot()` is called exactly once, at
// the top of `runInteractiveStandaloneSession()`, and nothing in this file
// touches it again. T18's drift detector (`HeadContract.observe()`) is
// armed from the first call, the same as the one-shot path.
//
// T34.2 approval gate: every session booted here goes through the same
// `boot()` T33/T34 share, so `gate/approval.ts`'s gated
// write/edit/bash tools apply identically — nothing new to wire here.
//
// T34.3 steering and abort: `runInteractiveLoop()` races
// `session.waitForIdle()` against the next input line while a turn is
// running — a line that arrives before idle is a `steer()`, not a new
// prompt. A SIGINT during a running turn calls `session.abort()` and stays
// in the loop; a SIGINT while idle ends the session (`runState: "aborted"`,
// which `ingestDelegateSnapshot()` already maps to `outcome: "abandoned"`).
// `human_interventions` counts `steer()` calls only, per T34.3's own text —
// an abort is not counted as an intervention on top of ending the turn it
// already ended.
//
// The old specialist freeze, now superseded: `/specialist` used to
// be refused outright — there was no working multi-specialist system yet
// (Phase 8). It is not refused any more. Specialists have real discovery,
// resolution and a default ponytail head, and mid-session switching is this
// file's own half of it: `/specialist` bare lists what is
// discoverable, `/specialist <name>` switches — it rebuilds the resident tool
// surface via `AgentSession.setActiveToolsByName()` (a REAL prefix break
// under the head contract's own definition: `tools` is a `HEAD_FIELD_ORDER`
// member, `session/head-contract.ts`) and, where the surface allows it,
// applies the new model and thinking level too. Frozen `instructions` text
// stays frozen — Engine's `AgentSession` has no public setter for it
// (`_systemPromptOverride` is private, set once at construction), and T17.3's
// `HeadContract.rebase()` refusal is not a gap this ticket works around; the
// switch report says so rather than silently no-opping.
//
// The orchestration (`runInteractiveLoop`) is deliberately decoupled from
// session construction: it takes an `InteractiveSession` — the small
// structural subset of `AgentSession` it actually calls — so
// `interactive.test.ts` can drive the real state machine against a fake
// session with exact, scripted timing, with no network call and no real
// terminal.

import type { McpServerConfig } from "@lykos/mcp";
import { withClientMcpServers } from "../mcp-client/config.js";
import type { ExtensionUIContext } from "@lykos/coding-agent";
import { sessionRoleModel } from "../config/roles.js";
import { startContainment, type Containment } from "../containment/containment.js";
import { collectPathRules } from "../gate/path-rules.js";
import { isStoreTrusted, isWorkspaceTrusted } from "../gate/trust.js";
import { skippedLabel, withoutUntrustedProjectMcpServers, withoutUntrustedProjectSandbox } from "../config/project-extensions.js";
import { resolveContainmentRequest } from "../containment/request.js";
import type { ContainerRuntimeDriver } from "../containment/runtime.js";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  DEFAULT_INTERACTION_MODE,
  INTERACTION_MODES,
  MODE_INFO, parseInteractionMode, type InteractionMode
} from "../gate/modes.js";
import { type PermissionsOptions } from "../gate/permissions.js";
import { runPermissionsCommand } from "../gate/permissions-command.js";
import { initPrompt, skillPrompt } from "../surface/commands.js";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ResolvedConfig, ThinkingLevel } from "../config/types.js";
import { loadConfig } from "../config/load.js";
import { discoverGateCommand, resolveGatePolicy, renderGateOutcome, renderGateStart, runSessionGate, type GateOutcome } from "../gate/verify-gate.js";
import { createSealOrder } from "../seal/order.js";
import { transcriptDir, type RecoveryEvent } from "./transcript.js";
import { appendCallJournal, removeCallJournal, sweepCallJournals } from "./call-journal.js";
import { injectReplayIntoSession, type TranscriptRecord } from "./replay.js";
import type { ResumePreflight } from "./resume-preflight.js";
import { sessionMarkdown } from "./export-markdown.js";
import { builtinProviderDecls, cacheModelsPath, generateProviderConfig, specialistModelSpec, resolveBootModel } from "../config/providers.js";
import { assertHostProviderUsable, assertSpecialistProviderUsable } from "../config/specialist-credentials.js";
import { DEFAULT_SPECIALIST } from "../config/specialists.js";

/** T131: the three answers the exit-plan prompt offers. Named constants because the tool's caller has to compare against the exact strings `parseAskAnswer` returns. */
export const PLAN_CONTINUE_AUTO = "yes — continue in Auto";
export const PLAN_CONTINUE_MANUAL = "yes — continue in Manual, approving each step";
export const PLAN_STAY = "no — keep planning";

import { defaultLedgerPath, openLedger, type Ledger } from "../ledger/use.js";
import { localDayBounds } from "../ledger/live.js";
import { spendOf, usdSpend } from "../ledger/usd.js";
import { liveSpend } from "./spend.js";

// 2026-09-07 (UI feedback item 2): auto-naming reuses the browser's own
// derivation rather than growing a second one. Two rules that disagree about
// what a session is called is exactly the failure `session/preview.ts`'s
// header warns about, and this is a pure string function — no IO, nothing
// the hot-path scan cares about.
import { deriveSessionName } from "./preview.js";
import { gitStatus, resolveProject } from "./identity.js";
import { ingestDelegateSnapshot, parseProviderModel, writeBootRow, type DelegateSnapshot, type IngestOpts } from "../ledger/ingest.js";
import type { SessionOptions } from "./session-options.js";
import type { ModelRuntime } from "@lykos/coding-agent";
import { createLykosModelRuntime, forwardRotationsToSink, RotationRelay, type Provider } from "./model-runtime.js";
import {
  bindExtensionChildSessions,
  boot as bootSession,
  buildStandaloneSnapshot,
  endExtensionSession,
  checkStandaloneBudget, resolveHostModel,
  sessionEditedFiles,
  sessionEditedPaths, type BootedStandaloneSession,
  type PriorSessionUsage,
  type ImageAttachment,
  type StandaloneSessionState
} from "./session.js";
import {
  hasOpenItems, readTaskListFile, resumeTaskListState, type AskHuman
} from "../tools.js";
import { projectIdForCwd } from "../gate/project-id.js";
import { PostureGate, type ApprovalGate, type ReadOnlyPosture } from "../gate/approval.js";
import { ApprovalMetrics } from "../gate/approval-metrics.js";
import { stdoutWrite, stderrWrite } from "../io-mode.js";
import { extensionFailureNotice } from "../extensions/api.js";
import { hookFailureNotice } from "../loop/hooks.js";
import type { JobRegistry } from "../tools/job-runner.js";
import type { JobWakeQueue } from "./job-wake.js";
import type { LiveTranscriptRecorder, TranscriptRecorder } from "./live-capture.js";
import { promptIndex, promptIndexById, REWIND_RESTORES, rewindPointLabel, SUMMARIZE_NOTE_PROMPT, type EarlierPrompt, type LiveRewind, type PendingUndos, type RewindableSession, type RewindChoice, type RewindPoint } from "./rewind.js";
import { EFFORT_LEVELS, parseInteractiveInput, S0_HELP, type AgentUi, type AgentUiOptions, type SystemPart } from "../surface/s0.js";
import type { AsideAnswer, AsidePurpose } from "./aside.js";
import type { ShellNotes, ShellRun } from "./shell-mode.js";
import { runInteractiveSurface } from "../surface/interactive-surface.js";
import { effortToken } from "../surface/effort.js";
import { effortLabel, effortLevel, type ThinkingLevelMap } from "../config/model-efforts.js";
import { fmtUsd } from "../surface/format.js";
import { parseOutcomeAnswer, renderOutcomePrompt, renderOutcomeResult } from "../surface/outcome.js";
import { parseCompactArgs } from "../loop/compaction-chain.js";
import type { CompactionRecord } from "../loop/self-compact.js";
import { buildContinuationPrompt, decideContinuation, type ContinuationPlan } from "../loop/continuation.js";
import { listCheckpoints } from "../loop/checkpoint.js";
import { sessionChangedPaths } from "../loop/diff-summary.js";
import { contextBreakdown, type ContextBreakdown, type ContextTool } from "./context-breakdown.js";
import type { CustomProvider, ProviderAddIO, ProviderAddQuestion } from "../config/provider-add.js";

/** The subset of `AgentSession` this loop actually calls — the real class satisfies this structurally. */
export interface InteractiveSession extends RewindableSession {
  readonly sessionId: string;
  readonly systemPrompt: string;
  /** Synchronous truth, not a promise chain's accumulated flag — the loop's inner steering race checks this directly so a coincidental tie (idle and a new line arriving on the same microtask) can never leave a completed turn misread as still running. */
  readonly isIdle: boolean;
  /**
   * Engine resolves `prompt()` only when the run settles; `preflightResult("started")` fires once the run exists, which
   * is when the loop starts listening for steers. A session without it (a test's) is treated as started on return.
   */
  prompt(text: string, options?: { preflightResult?: (disposition: string) => void; images?: Array<{ type: "image"; mimeType: string; data: string }> }): Promise<void>;
  /** Engine resolves whether the line was handled or queued; this loop does not read it. */
  steer(text: string, images?: Array<{ type: "image"; mimeType: string; data: string }>): Promise<unknown>;
  abort(): Promise<void>;
  waitForIdle(): Promise<void>;
  getActiveToolNames(): string[];
  dispose(): void;
  subscribe?(listener: (ev: unknown) => void): () => void;
  /** T57: append to the context without starting a turn — how a replayed conversation gets in. */
  sendCustomMessage?(
    message: { customType: string; content: string; display: boolean },
    options?: { triggerTurn?: boolean },
  ): Promise<void>;
  followUp?(text: string): Promise<unknown>;
  compact?(instructions?: string): Promise<unknown>;
  /** Engine's in-progress compaction flag (manual or auto). */
  readonly isCompacting?: boolean;
  /** Cancel an in-progress manual or automatic compaction without aborting the turn. */
  abortCompaction?(): void;
  executeBash?(
    command: string,
    onChunk?: (chunk: string) => void,
    options?: { excludeFromContext?: boolean },
  ): Promise<{ output: string; exitCode: number | undefined }>;
  getLastAssistantText?(): string | undefined;
  /** The model in use; its `thinkingLevelMap` names Engine's levels as the person sees them (`config/model-efforts.ts`). */
  readonly model?: { provider: string; id: string; contextWindow?: number; thinkingLevelMap?: ThinkingLevelMap } | undefined;
  /** T-2026-09-02 item 6: Engine's reasoning-effort control. Absent on the fake session `interactive.test.ts` drives, which is why every caller is optional-chained. */
  readonly thinkingLevel?: string;
  setThinkingLevel?(level: string, options?: { persist?: boolean }): void;
  getAvailableThinkingLevels?(): string[];
  supportsThinking?(): boolean;
  getContextUsage?(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  /** Engine's extension runner, when present: surfaces bind `notify` here so extension notices reach the user (CMP-8). */
  readonly extensionRunner?: {
    getUIContext(): ExtensionUIContext;
    setUIContext(uiContext?: ExtensionUIContext, mode?: "tui" | "rpc" | "json" | "print"): void;
  };
  /** Every configured tool with its schema: what `/context` sizes the tools from. */
  getAllTools?(): ContextTool[];
  /** The conversation so far: what `/context` sizes the messages from before Engine has a total. */
  readonly messages?: readonly unknown[];
}

export interface LineSource {
  /** Resolves with the next line, or null at EOF/close. */
  next(): Promise<string | null>;
  /**
   * P14.6 ticket 06: the next line as a secret — shown masked while typed and
   * kept out of input history. Absent on a source that cannot mask (readline
   * in cooked mode), where `/login` says so before it asks.
   */
  nextSecret?(): Promise<string | null>;
  /**
   * A question in a dialog of its own, with choices when `options` has any. Absent on a source with no dialogs
   * (readline), where the loop prints the question and reads the next line.
   */
  ask?(q: ProviderAddQuestion): Promise<string | null>;
  /**
   * Lines arrive as a person types them (a terminal, the engine server's client): a line typed while a turn runs
   * steers that turn. Absent on a source whose lines may already be waiting (piped stdin, a script), where each line
   * waits for the turn before it to finish.
   */
  readonly live?: boolean;
  /**
   * Each line is a whole prompt, as a client with its own input box sends it (the engine server's): a trailing `\`
   * is part of it, not the terminal's line continuation. Absent on a terminal or piped source.
   */
  readonly whole?: boolean;
  /**
   * Opens the source again after a session's loop closed it, for a successor that reads the same lines (a context
   * continuation). Absent on a source that is closed for good once closed (a terminal's readline).
   */
  reopen?(): void;
  /**
   * The person closed what the lines come from for good (the engine server's tab): nothing more is run, a
   * successor's own first prompt (a context continuation's) included. Absent on a source that cannot tell.
   */
  readonly isEnded?: boolean;
  /** The loop took the line `next()` gave. Absent on a source nobody waits on. */
  taken?(): void;
  /** Every line taken so far is dealt with, the turn it started or steered included. */
  dealtWith?(): void;
  /** Wakes any pending `next()` with null — used by the idle-Ctrl-C handler. */
  close(): void;
  /**
   * The next line, for a question on screen: it goes ahead of a read that `next()` left waiting, which is the running
   * turn's read for a steer. Absent on a source whose questions have a channel of their own.
   */
  answer?(): Promise<string | null>;
  /**
   * T263: put text in the input box, to edit and send — a rewound prompt. Absent on a
   * source with no input box (readline), where the loop prints the text instead.
   */
  prefill?(text: string): void;
  /** Clipboard images attached to the line most recently returned by `next()`. */
  takeImages?(): ImageAttachment[];
}

/**
 * Real stdin, one shared `readline.Interface` for both the main prompt and
 * approval prompts (T34.2's `TerminalApprovalGate` reads from the SAME
 * source) — two independent `readline` interfaces on one stdin fight each
 * other for lines.
 */
export function createReadlineLineSource(input: NodeJS.ReadableStream = process.stdin): LineSource {
  const rl = createInterface({ input, terminal: false });
  const pending: Array<(v: string | null) => void> = [];
  /** Reads that wait for the answer to a question on screen: the next line is theirs. */
  const asking: Array<(v: string | null) => void> = [];
  const buffered: string[] = [];
  let closed = false;
  const drain = (): void => {
    for (const resolve of [...asking.splice(0), ...pending.splice(0)]) resolve(null);
  };
  const read = (queue: Array<(v: string | null) => void>): Promise<string | null> =>
    new Promise((resolve) => {
      if (buffered.length > 0) resolve(buffered.shift()!);
      else if (closed) resolve(null);
      else queue.push(resolve);
    });
  rl.on("line", (line) => {
    const resolve = asking.shift() ?? pending.shift();
    if (resolve) resolve(line);
    else buffered.push(line);
  });
  rl.on("close", () => {
    closed = true;
    drain();
  });
  return {
    // A terminal is typed into as the turn runs; piped input is read ahead and runs a turn per line.
    live: (input as { isTTY?: boolean }).isTTY === true,
    next: () => read(pending),
    answer: () => read(asking),
    close: () => {
      if (closed) return;
      closed = true;
      drain();
      rl.close();
    },
  };
}

/**
 * How long a first Ctrl-C stays armed. 2026-09-02 round seven, item 2:
 * "Ctrl + C now do not exit the session instantly, you have to do it 2
 * times... twice in a row in less than 3 seconds apart."
 */
export const CTRL_C_EXIT_WINDOW_MS = 3000;

/**
 * The two-press rule for the one gesture that cannot be undone. A single
 * Ctrl-C at an idle prompt used to end the session outright, which is a
 * lot of consequence for a key people also press to clear a line, to stop
 * something, or purely by reflex: "sometimes I just press Ctrl C and it
 * exit instantly, stop it."
 *
 * Deliberately its own object rather than two variables inline: it is the
 * only piece of `runInteractiveLoop`'s interrupt handling with a clock in
 * it, and a clock is the one thing a test cannot drive without an
 * injection point.
 */
export class DoublePressExit {
  private armedAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** True when this press is the SECOND one inside the window - i.e. the caller should actually exit. */
  press(): boolean {
    const at = this.now();
    if (this.armedAt !== null && at - this.armedAt <= CTRL_C_EXIT_WINDOW_MS) {
      this.armedAt = null;
      return true;
    }
    this.armedAt = at;
    return false;
  }

  /** Disarm - anything that handled a Ctrl-C as something OTHER than "exit" must not leave the next one primed to end the session. */
  reset(): void {
    this.armedAt = null;
  }

  get isArmed(): boolean {
    return this.armedAt !== null;
  }
}

/** Handed to `opts.onReady` before the loop starts consuming input — the CLI wires real SIGINT to it; tests call it directly at a scripted moment. */
export interface InteractiveHandle {
  /**
   * Ctrl-C or Esc. With `target: "compaction"` it cancels the running or queued compaction and nothing else: sent as a
   * compaction ended, it must not stop the turn that goes on.
   */
  interrupt: (target?: "compaction") => void;
  /**
   * The project's saved permissions changed elsewhere (the engine server's permissions popup): the gate reads its
   * remembered approvals again, and takes `mode` when one was set. Absent on a session with no modes.
   */
  reloadPermissions?: (mode?: InteractionMode) => void;
  /** P5 #48: the session's background jobs and running shell calls, for a client's composer. */
  jobs?: JobRegistry;
}

export interface InteractiveLoopResult {
  runState: "done" | "aborted" | "error";
  sawError?: string;
  /**
   * T58: `/resume` was typed. The loop ENDS and says so rather than
   * swapping this session's context for another one's — a resume is a new
   * session (T57's rule 1), and a command that quietly replaced the
   * conversation you were in would be a fork, which this phase deliberately
   * does not build.
   */
  resumeRequested?: boolean;
  /**
   * T114: the browser was used to pick WHICH session, so the caller does not
   * have to ask again. `resumeRequested` without this is `/resume`'s older
   * shape — end, then show the picker — and both still mean "a resume is a
   * new session", which is T57's rule and is not relaxed by having chosen
   * the row earlier.
   */
  resumeSessionId?: string;
  /** T266: `/fork` was typed. The loop ends this session; the caller continues in a copy of it, a new session. */
  forkRequested?: boolean;
  /** A fork from before one prompt (`/__fork`): the copy is cut before turn `turn`, and `inputText` is in its input box. */
  forkAt?: ForkAt;
  /**
   * T264: a rewind went back past this process's own prompts. The loop ends this session as `/exit` does; the
   * caller rebuilds it from its transcript, which the rewind event has cut, with `inputText` in the input box.
   */
  rewindRebuild?: { inputText: string };
  /** What a fork said as it ended this loop: the fork says it again under the history it shows. */
  endNotice?: string;
  /** T130: explicit browser action, not the refused `/new` command. */
  newRequested?: boolean;
  /** T129: close the current session after flushing its transcript. */
  closeRequested?: boolean;
  /**
   * 2026-09-07 (UI feedback item 2): what this session should be CALLED.
   *
   * Two sources, and the precedence is the same one `lykos task name` set:
   * a name a person typed with `/rename` outranks one derived from the
   * first thing they said. `nameIsHuman` is what tells the caller which of
   * the two it is holding, because a derived name may be recomputed later
   * and a human one may never be overwritten.
   */
  sessionName?: string;
  nameIsHuman?: boolean;
  /** T109: first human instruction, preserved verbatim for a successor. */
  originalPrompt?: string;
}

export interface RunInteractiveLoopOpts {
  session: InteractiveSession;
  lineSource: LineSource;
  state: StandaloneSessionState;
  ledgerPath: string;
  config: ResolvedConfig;
  modelSpec: string;
  /** T120: session-only model mutations supplied by the boot owner. */
  setModel?: (spec: string, persist: boolean) => Promise<string>;
  /**
   * Ticket 04: `/specialist` with no argument. Synchronous and free — the same
   * "these two commands must be local and cost nothing" rule `contextInfo`
   * above already follows, because it is nothing more than a filesystem
   * read (`discoverSpecialists`) formatted with the currently active name.
   */
  listSpecialists?: () => string;
  /**
   * Ticket 04: `/specialist <name>`. Resolves the specialist, applies whatever is
   * live-mutable on the real session (model, tool surface, thinking level,
   * and — on the surface that has one — interaction mode), records the
   * switch, and reports what changed. `ok: false` means the name did not
   * resolve (or its file was invalid) and the running session is untouched.
   */
  switchSpecialist?: (name: string) => Promise<{ ok: true; report: string } | { ok: false; message: string }>;
  /** T215: Drains a pending specialist-switch notice or initial specialist stream notice. */
  takeSpecialistNotice?: () => string | undefined;
  /** T217: `/output-style` with no argument. Lists available output styles. */
  listOutputStyles?: () => string;
  /** T217: `/output-style <name>`. Switches output style mid-session via stream notice. */
  switchOutputStyle?: (name: string) => Promise<{ ok: true; report: string } | { ok: false; message: string }> | { ok: true; report: string } | { ok: false; message: string };
  /** P24 T310: `/codemode [args]`. Shows the settings with their sources, or writes them; never changes this session. */
  codemode?: (args: string) => string;
  /** T217: Drains a pending output-style-switch notice and style text to prepend to next turn. */
  takeOutputStyleNotice?: () => string | undefined;
  /** `!` shell mode: the person's own shell runs since the last prompt, sent on the front of the next one. */
  shellNotes?: ShellNotes;
  /**
   * The images a typed prompt's `@path` mentions or clipboard chips name, sent as image input with it, and what kept
   * any from being attached, said to the person. When `refused` is set, the turn is refused and never sent to the model.
   */
  attachImages?: (
    text: string,
    inline?: readonly ImageAttachment[],
  ) => Promise<{ images: Array<{ type: "image"; mimeType: string; data: string }>; problems: string[]; refused?: string }>;
  /**
   * T131: the interaction mode, owned by whichever surface is driving. Both
   * the append-only and full-screen paths share this loop, and only one of
   * them has an approval modal to hold the mode in — so the loop asks rather
   * than reaching for a gate that may not exist.
   */
  currentMode?: () => InteractionMode;
  setMode?: (mode: InteractionMode) => void;
  /** T209 / ADR-0041: project id for permissions queries and adjustments. */
  projectId?: string;
  /** T209: options passed to the permissions store (e.g. custom permissionsPath for tests). */
  permissionsOpts?: PermissionsOptions | undefined;
  /** T209: hook called after a successful permissions change (e.g. reload allowlist). */
  onPermissionsChange?: () => void;
  /** T212: whether commands run in a container (enforced) or on host (best effort). */
  contained?: boolean | (() => boolean) | undefined;
  /** Drains a pending mode-switch notice, which is prepended to the next prompt so the model learns the new rule without a head rewrite. */
  takeModeNotice?: () => string | undefined;
  cycleModel?: () => Promise<string | undefined>;
  currentModel?: () => string;
  onReady?: (handle: InteractiveHandle) => void;
  /** Where the agent's own replies print. Default `stdoutWrite` (T32: standalone owns stdout). Chrome (prompts, refusals) always goes to stderr, matching the rest of the codebase. */
  writeReply?: (text: string) => void;
  /** T37: S0 conversation surface. When set, streaming, tools, diffs, the HUD line, and slash commands all go through it. */
  ui?: AgentUi;
  /**
   * Boot-time facts `/context` reports that the loop cannot reach on its
   * own — they live on `BootedStandaloneSession`, which is constructed one
   * layer up. Omitted (tests, any caller that has no booted session) leaves
   * `/context` reporting only what the live session knows.
   */
  contextInfo?: () => SessionContextFacts;
  /** Why the turn that just ended has no answer (`HarnessObservation.unanswered`). */
  unanswered?: () => string | undefined;
  /**
   * T191: the compactions `lykos-self-compact` has recorded so far, oldest first. `/compact <method>` reads
   * what its own run recorded to say how it went: a shake cancels Engine's compaction by design (Engine has no
   * "compacted in place"), so Engine's error is no report, and the extension cannot reach the person from
   * inside Engine. Omitted (tests, a strategy without the extension) and the command says only Engine's error.
   */
  compactionRecords?: () => ReadonlyArray<CompactionRecord>;
  /**
   * `/verbose`: the full-screen surface re-renders every folded block
   * (long diffs, long command output, a long approval body) at the new
   * setting. T51 tracked `toolsCollapsed` and changed no rendering with it;
   * this is the wire that finally makes the toggle do something
   * (2026-09-02 round three, item 12).
   */
  onExpandedChange?: (expanded: boolean) => void;
  /**
   * The reasoning effort changed through `/effort` (round thirteen, item
   * 4). The full-screen wiring repaints the composer, whose border rules
   * carry the level as a brightness. The footer half of the same fix does
   * not need a hook — `writeHud()` is on the `AgentUi` interface both
   * surfaces already share, so the loop calls it directly.
   */
  onEffortChange?: (level: string | null) => void;
  /**
   * `/copy`, and anything else that wants text on the system clipboard
   * (round thirteen, item 3). Omitted means no clipboard is reachable, and
   * `/copy` falls back to printing the text — which is all it ever did
   * before this round. T267: false means nothing reached the clipboard.
   */
  onCopyText?: (text: string, label: string) => boolean | void;
  /**
   * 2026-09-07 (UI feedback item 2): a name the user just chose, so the
   * surface that draws the session can show it immediately instead of
   * waiting for ingest to write `sessions.brief` at the end of the run.
   */
  onRename?: (name: string) => void;
  /** T109: a disk-backed successor should start immediately after the threshold abort. */
  initialPrompt?: string;
  continuationRequested?: () => boolean;
  /**
   * T53 (docs/19-phase4-tasks.md): where the human side of the conversation
   * is written down. The loop is the only place that knows a line was a
   * top-level prompt rather than a steer, and that distinction is not
   * recoverable afterwards from anything else — so it is recorded here, at
   * the moment it happens, or not at all.
   *
   * Optional because the loop is unit-tested against a scripted session with
   * no session directory to write into.
   */
  recorder?: TranscriptRecorder;
  /**
   * P10.9 (ticket 21, D5): run a slash command a Lykos extension registered.
   *
   * A callback rather than the host itself, for the reason every other entry
   * here is one: the loop is unit-tested against a scripted session and must
   * not need an extension host to exist. `surface/commands.ts` decides what
   * `/foo` IS; this decides what running it does, which is the half that
   * belongs to whoever owns the session.
   */
  runExtensionCommand?: (name: string, args: string) => Promise<string>;
  /**
   * P14.6 ticket 06: `/login <provider> [--api-key]`. The surface runs the
   * same flow `lykos login` runs (`credentials/login-flow.ts`); the loop hands
   * it the session's own line source to answer prompts from, and its system
   * channel to print on.
   */
  login?: (provider: string, apiKey: boolean, io: TuiLoginIO) => Promise<void>;
  /** `/provider add`: asks for a custom provider and writes it (`config/provider-add.ts`). */
  addProvider?: (io: ProviderAddIO) => Promise<{ provider: CustomProvider; path: string } | null>;
  /** P14.6 ticket 06: `/credential [label|auto]`. Returns the lines to print. */
  credential?: (arg: string) => string;
  /** T263: this session's rewind (`booted.rewind`). Absent, `/rewind` says it is not available. */
  rewind?: LiveRewind;
  /** T264: put in the input box before the first line is read (`ResumePlan.inputText`). */
  inputText?: string;
  /**
   * T263: the surface's own picker — the full-screen overlay. Absent, the loop
   * asks on its line source: a numbered prompt, then a numbered restore.
   */
  pickRewind?: (points: readonly RewindPoint[]) => Promise<RewindChoice | undefined>;
  /** P24 T319 (D13): wakes the idle loop when a background job finishes. */
  jobWake?: JobWakeQueue;
  /** P24 T319 (D16): session job registry so `/rewind` can confirm and stop running jobs. */
  jobs?: JobRegistry;
  /** P24 T319 (D13): consecutive automatic turns before waiting for a user message. Defaults to `config.jobs.max_automatic_turns`. */
  maxAutomaticTurns?: number;
}

/** What the loop gives `/login`: a prompt-and-read, and a line printer. */
export interface TuiLoginIO {
  /** Print one line on the session's system channel. */
  write: (line: string) => void;
  /** Read the next typed line; `secret` masks it where the surface can. Null at end of input. */
  read: (secret: boolean) => Promise<string | null>;
  /** Whether `read(true)` actually masks on this surface. */
  masks: boolean;
}

/**
 * What `/context` needs from the session's boot, in the shape the report
 * prints it. Every field is something Lykos already holds — the command
 * opens no file, calls no model and touches no ledger, which is the
 * maintainer's own condition for it ("these two command must be local and
 * cost nothing").
 */
export interface SessionContextFacts {
  systemPromptChars: number;
  contextFiles: Array<{ name: string; bytes: number }>;
  skills: string[];
  /** The skill list's share of the system prompt, estimated (`skillsHeadCost`). */
  skillTokens?: number;
  toolNames: string[];
}

/** T34.1/T34.3/T34.4's orchestration, decoupled from session construction — see this file's module doc. */
export async function runInteractiveLoop(opts: RunInteractiveLoopOpts): Promise<InteractiveLoopResult> {
  const { session, lineSource, state, ledgerPath, config } = opts;
  const writeReply = opts.writeReply ?? stdoutWrite;
  const ui = opts.ui;
  const chrome = (text: string, parts?: readonly SystemPart[]) => {
    if (ui) ui.writeSystem(text, parts);
    else stderrWrite(text.endsWith("\n") ? text : `${text}\n`);
  };

  const chromeError = (text: string) => {
    if (ui?.writeError) ui.writeError(text);
    else chrome(text);
  };

  let turnRunning = false;
  let compacting = false;
  let compactionAborted = false;
  let queuedCompact: { hint: string } | undefined;
  let endRequested = false;
  let resumeRequested = false;
  /** T114: set when the session browser chose the row, so the caller does not ask again. */
  let resumeSessionId: string | undefined;
  let forkRequested = false;
  let forkAt: ForkAt | undefined;
  let rewindRebuild: { inputText: string } | undefined;
  let endNotice: string | undefined;
  let newRequested = false;
  let closeRequested = false;
  /**
   * T2 (2026-09-07, UI feedback item 2) — auto-naming, computed once from
   * the first thing the user actually said and never from a model call.
   * `session/preview.ts` already derives a display name this way for the
   * browser; doing it here as well is what makes the name DURABLE — it
   * lands in `sessions.brief` at ingest, so `lykos sessions`, `lykos cost
   * --by task` and every other surface see the same name the browser does.
   */
  let derivedName: string | undefined;
  let humanName: string | undefined;
  let modelSpec = opts.modelSpec;
  let runState: "done" | "aborted" | "error" = "done";
  let sawError: string | undefined;
  // T34.3 (found live, docs/15-phase3-tasks.md's own acceptance discipline
  // — "run a real task, then query the row" applies to output too): an
  // aborted turn can leave `state.lastText` exactly as the PREVIOUS turn's
  // reply, because no new text ever arrived. Without tracking what was
  // already printed, the loop re-prints the prior turn's answer as if it
  // were this turn's — observed on a real DeepSeek call.
  let lastPrintedText = "";
  let pending = "";
  let originalPrompt: string | undefined;

  const exitArm = new DoublePressExit();
  const handle: InteractiveHandle = {
    interrupt: (target) => {
      if (compacting || session.isCompacting === true) {
        // Cancelling a running compaction never arms the double-press exit or aborts the session.
        exitArm.reset();
        if (compacting) {
          if (compactionAborted) return;
          compactionAborted = true;
        }
        session.abortCompaction?.();
        return;
      }
      if (queuedCompact !== undefined) {
        exitArm.reset();
        queuedCompact = undefined;
        ui?.writeCompactionQueued?.(false);
        chrome("Queued compaction cancelled");
        return;
      }
      if (target === "compaction") return;
      if (turnRunning) {
        // A runaway turn is still stopped by ONE press: the double-press
        // rule below is about ending the SESSION, which is the
        // irreversible half, and making an abort cost two presses would
        // slow down the one thing Ctrl-C is most urgently for.
        exitArm.reset();
        opts.recorder?.intervention("abort_turn");
        void session.abort();
        stderrWrite(
          "\nlykos: aborted the current turn (session still open) — press Ctrl-C twice at the prompt to end the session\n",
        );
      } else if (exitArm.press()) {
        endRequested = true;
        lineSource.close();
      } else {
        stderrWrite(`
lykos: press Ctrl-C again within ${Math.round(CTRL_C_EXIT_WINDOW_MS / 1000)}s to end the session
`);
      }
    },
  };
  opts.onReady?.(handle);

  // One pending read at a time, reused across both the top-level "read the
  // next prompt" wait and the inner steering race — `lineSource.next()` is
  // called again only once a line has actually been consumed. Calling it
  // fresh on every race iteration (the first cut of this loop did) leaves
  // an earlier still-pending read orphaned every time `waitForIdle` wins
  // the race instead, and a later real line then resolves that ORPHAN
  // rather than the read the loop is actually about to await — the input
  // silently vanishes and the loop hangs. `pendingRead` is what prevents a
  // second concurrent registration from ever existing.
  let pendingRead: Promise<string | null> | undefined;
  let initialPrompt = opts.initialPrompt;
  function nextLine(): Promise<string | null> {
    if (!pendingRead) pendingRead = lineSource.next();
    return pendingRead;
  }
  function consumeLine(): void {
    pendingRead = undefined;
    lineSource.taken?.();
  }

  /** T263: a prompt back in the input box; the append-only surface, which has none, prints it. */
  function putBack(text: string): void {
    if (lineSource.prefill) lineSource.prefill(text);
    else chrome(`your prompt, to send again or change:\n${text}`);
  }

  function sessionInfo(): string {
    const g = state.usage;
    return `session ${session.sessionId}\nmodel  ${modelSpec}\nturns  ${state.turns}  interventions ${state.humanInterventions}\ntokens ↑ ${g.input}  ⚡ ${g.cacheRead}  ✎ ${g.cacheWrite}  ↓ ${g.output}\ncost   ${usdSpend(spendOf(g.calls))}`;
  }

  /**
   * `/effort [level]` — 2026-09-02 item 6.
   *
   * Unlike `/model` and `/specialist`, this is NOT refused, and the difference
   * is worth being explicit about: reasoning effort is a per-request
   * parameter, not part of the system prompt, so changing it does not
   * rewrite the frozen head and cannot cold-start the cache prefix. T18's
   * drift detector is armed on every call and would say so if that were
   * ever wrong on some provider — which is the check, rather than a promise.
   *
   * With no argument it reports the current level and what this model
   * supports rather than cycling: a command whose only feedback is a
   * changed number in the corner should not change anything by accident.
   */
  function effortReport(lead: string, current: string | null, available: readonly string[]): { text: string; parts: SystemPart[] } {
    const parts: SystemPart[] = [{ text: lead, token: "dim" }];
    if (current) parts.push({ text: current, token: effortToken(current) });
    parts.push({ text: " — available: ", token: "dim" });
    available.forEach((lvl, i) => {
      if (i > 0) parts.push({ text: ", ", token: "faint" });
      parts.push({ text: lvl, token: effortToken(lvl) });
    });
    return { text: parts.map((p) => p.text).join(""), parts };
  }

  function setEffort(level: string): { text: string; parts?: SystemPart[] } {
    if (!session.setThinkingLevel || session.supportsThinking?.() === false) {
      return { text: "lykos: this model has no reasoning-effort control" };
    }
    // Engine's levels, named as the person sees them: `auto` and `none` on a model whose efforts are Lykos's.
    const shown = (l: string): string => effortLabel(session.model, l);
    const available = (session.getAvailableThinkingLevels?.() ?? [...EFFORT_LEVELS]).map(shown);
    if (level.length === 0) {
      return effortReport("current effort is ", session.thinkingLevel !== undefined ? shown(session.thinkingLevel) : null, available);
    }
    if (!available.includes(level)) {
      return effortReport(`lykos: unknown effort "${level}"`, null, available);
    }
    session.setThinkingLevel(effortLevel(session.model, level));
    // Read back rather than echo: Engine clamps to what the model actually
    // supports, and reporting the requested level when it was clamped is
    // the kind of small lie the footer would then repeat all session.
    const now = session.thinkingLevel !== undefined ? shown(session.thinkingLevel) : level;
    // A resume goes on at the effort the session last ran at (PR 88 finding 12).
    if (session.thinkingLevel !== undefined) opts.recorder?.intervention("effort", session.thinkingLevel);
    return {
      text: `effort is set to ${now}`,
      parts: [
        { text: "effort is set to ", token: "dim" },
        { text: now, token: effortToken(now) },
      ],
    };
  }

  /**
   * `/usage` — 2026-09-02 round three, item 8. Every number here is summed
   * from `state.usage`, the in-process accumulator the footer already
   * draws from, so this is a second VIEW of the run's accounting and never
   * a second accounting path (07-ui-and-hud.md §1.1). It opens nothing and
   * costs nothing.
   *
   * Cache read and cache write stay separate lines, never a combined
   * "input" — the one number that would destroy both is the trap this
   * project's own orientation names first.
   */
  function usageReport(): string {
    const u = state.usage;
    const billedIn = u.input + u.cacheRead + u.cacheWrite;
    const hit = billedIn > 0 ? u.cacheRead / billedIn : 0;
    const byModel = new Map<string, typeof u.calls>();
    for (const call of u.calls) {
      const key = `${call.provider ?? "unknown"}/${call.model ?? "unknown"}`;
      byModel.set(key, [...(byModel.get(key) ?? []), call]);
    }
    const lines = [
      `usage — ${state.turns} turn${state.turns === 1 ? "" : "s"}, ${u.calls.length} call${u.calls.length === 1 ? "" : "s"}`,
      `  fresh input   ${u.input}`,
      `  cache read    ${u.cacheRead}   (${Math.round(hit * 100)}% of billed input)`,
      `  cache write   ${u.cacheWrite}`,
      `  output        ${u.output}`,
      `  reasoning     ${u.reasoning}`,
      `  spent         ${usdSpend(spendOf(u.calls))}`,
    ];
    for (const [key, calls] of byModel) lines.push(`  ${key}  ${calls.length} call${calls.length === 1 ? "" : "s"}  ${usdSpend(spendOf(calls))}`);
    if (u.calls.length === 0) lines.push("  (no calls yet — nothing has been sent to the model)");
    return lines.join("\n");
  }

  /**
   * `/context` — the other half of item 8: "how much context is used and
   * how much used by each thing (memory, skill, messages, ...)".
   *
   * Two honesty rules run this. Engine's `getContextUsage()` is the only
   * measured number — it is what Engine compacts against, and it is reported
   * rather than derived. Everything underneath it is a byte-count estimate
   * at 4 bytes per token, and every such line says `~` so nobody reads it
   * as a measurement; the tool schemas are the one component Lykos genuinely
   * cannot size (Engine builds them and never exposes the serialised form), and
   * that line says so instead of guessing a number.
   */
  /** `/context`'s parts for a surface that draws them (the TUI's Context window); the report says the same in text. */
  function contextData(): ContextBreakdown | undefined {
    const facts = opts.contextInfo?.();
    if (!facts) return undefined;
    const active = new Set(session.getActiveToolNames());
    return contextBreakdown({
      model: opts.currentModel?.() ?? state.currentModel ?? null,
      systemPrompt: session.systemPrompt,
      tools: (session.getAllTools?.() ?? []).filter((t) => active.has(t.name)),
      contextFiles: facts.contextFiles,
      skillTokens: facts.skillTokens ?? 0,
      skillCount: facts.skills.length,
      messages: session.messages ?? [],
      usage: session.getContextUsage?.(),
    });
  }

  function contextReport(): string {
    const est = (bytes: number) => `~${Math.ceil(bytes / 4)}`;
    const usage = session.getContextUsage?.();
    const facts = opts.contextInfo?.();
    const lines: string[] = [];
    if (usage) {
      const pct = usage.percent !== null ? ` (${Math.round(usage.percent)}%)` : ""; // D28: Engine's percent is already 0-100
      lines.push(`context ${usage.tokens ?? "?"} / ${usage.contextWindow}${pct}  — measured by Engine`);
    } else {
      lines.push("context — this session exposes no usage figure");
    }
    if (!facts) {
      lines.push("  (no boot facts available on this surface)");
      return lines.join("\n");
    }
    lines.push(`  system prompt   ${est(facts.systemPromptChars)} tokens   frozen at boot (T17.2)`);
    for (const file of facts.contextFiles) lines.push(`    ${file.name}      ${est(file.bytes)} tokens`);
    if (facts.contextFiles.length === 0) lines.push("    (no context files ingested)");
    lines.push(`  skills          ${facts.skills.length === 0 ? "(none)" : facts.skills.join(", ")}`);
    lines.push(`  tools           ${facts.toolNames.length} registered — schema size not measurable from here`);
    if (usage?.tokens !== null && usage?.tokens !== undefined) {
      const rest = usage.tokens - Math.ceil(facts.systemPromptChars / 4);
      lines.push(`  conversation    ~${Math.max(0, rest)} tokens   (measured total minus the estimate above)`);
    }
    return lines.join("\n");
  }

  async function runBash(command: string, sendToModel: boolean): Promise<void> {
    if (!command) return;
    if (!session.executeBash) {
      chrome("lykos: !cmd needs executeBash on the session (Engine AgentSession).");
      return;
    }
    chrome(`$ ${command}`);
    let streamed = false;
    const result = await session.executeBash(
      command,
      (chunk) => {
        streamed = true;
        chrome(chunk);
      },
      { excludeFromContext: !sendToModel },
    );
    if (!streamed && result.output) chrome(result.output);
  }

  /** T263: the picker on the line source, for a surface with no overlay. Empty or unknown input cancels. */
  async function pickOnLines(points: readonly RewindPoint[]): Promise<RewindChoice | undefined> {
    const ask = async (): Promise<number | undefined> => {
      const line = await nextLine();
      consumeLine();
      const n = Number((line ?? "").trim());
      return Number.isInteger(n) && n >= 1 ? n - 1 : undefined;
    };
    chrome(
      ["rewind to before which prompt? (Enter cancels)", ...points.map((p, i) => `  ${i + 1}  ${rewindPointLabel(p)}`)].join("\n"),
    );
    const index = await ask();
    if (index === undefined || index >= points.length) return undefined;
    chrome(["restore what? (Enter cancels)", ...REWIND_RESTORES.map((r, i) => `  ${i + 1}  ${r.label}`)].join("\n"));
    const which = await ask();
    const restore = which !== undefined ? REWIND_RESTORES[which]?.restore : undefined;
    if (restore !== "summarize") return restore === undefined ? undefined : { index, restore };
    // T265: the note is optional, so an empty line here is no note rather than a cancel.
    chrome(`${SUMMARIZE_NOTE_PROMPT}; Enter for none`);
    const note = (await nextLine())?.trim();
    consumeLine();
    return { index, restore, ...(note ? { note } : {}) };
  }

  async function runCompact(hint: string, report: (text: string) => void): Promise<void> {
    if (!session.compact) {
      report("lykos: compact is not available on this session");
      return;
    }
    // T191: `/compact shake <text>` is refused here, before anything runs; the extension refuses it too
    // (a surface that is not this one), but its notice reaches nobody in this session.
    const asked = parseCompactArgs(hint);
    if ("error" in asked) {
      report(asked.error);
      return;
    }
    const seen = opts.compactionRecords?.().length ?? 0;
    let failure: Error | undefined;
    compacting = true;
    compactionAborted = false;
    try {
      await session.compact(hint || undefined);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    } finally {
      compacting = false;
    }
    if (compactionAborted) return;
    const made = opts.compactionRecords?.().slice(seen);
    const last = made?.[made.length - 1];
    if (asked.method !== undefined && last !== undefined) {
      const figures =
        last.tokens_before !== null && last.tokens_after !== null
          ? `, about ${last.tokens_before} to ${last.tokens_after} tokens (an estimate)`
          : "";
      report(
        last.result === "ok"
          ? `compacted by ${last.method ?? asked.method}${figures}`
          : `lykos: /compact ${asked.method} did not compact (${last.result}${last.error !== undefined ? `: ${last.error}` : ""})`,
      );
    } else if (last?.method === "shake" && last.result === "ok") {
      // CMP-7: a plain `/compact` that ended in a shake succeeded by cancelling Engine's compaction;
      // do not report Engine's cancellation as an error.
    } else if (failure !== undefined) {
      report(`lykos: compact: ${failure.message}`);
    }
    // CMP-5: refresh the HUD immediately after manual `/compact` on surfaces that do not emit usage on `compaction_end`.
    if (ui) ui.writeHud(state, session.sessionId);
  }

  /**
   * P24 T319 (D16) / BFR-11: with running background jobs, ask once, stop them (recorded stopped), then proceed.
   * Uses `lineSource.ask` when available (TUI question dialog), falling back to a `(y/N)` line prompt.
   */
  async function confirmStopRunningJobs(action: string, say: (text: string) => void): Promise<boolean> {
    if (opts.jobs === undefined) return true;
    const running = opts.jobs.list().filter((j) => j.status === "running");
    if (running.length === 0) return true;
    const question = `Stop ${running.length} running job${running.length === 1 ? "" : "s"} and ${action}?`;
    let answer: string | null;
    if (lineSource.ask !== undefined) {
      answer = await lineSource.ask({
        title: question,
        detail: running.map((j) => `${j.id}: ${j.command}`).join("\n"),
        options: [
          { value: "y", label: `Stop jobs and ${action}` },
          { value: "n", label: "Cancel" },
        ],
      });
    } else {
      chrome(`${question} (y/N)`);
      answer = await nextLine();
      consumeLine();
    }
    if (!/^y(es)?$/i.test((answer ?? "").trim())) {
      say(`${action} cancelled; nothing was changed`);
      return false;
    }
    // A job that did not exit can still write the files a revert restores: nothing is restored under it.
    const { notStopped } = await opts.jobs.stopAll();
    if (notStopped.length > 0) {
      say(`${action} cancelled; nothing was changed: ${notStopped.map((j) => `${j.id} (${j.command})`).join(", ")} did not stop`);
      return false;
    }
    return true;
  }

  async function handleOwned(
    parsed: Exclude<ReturnType<typeof parseInteractiveInput>, { kind: "prompt" } | { kind: "empty" } | { kind: "continue" } | { kind: "init" }>,
  ): Promise<"exit" | "ok"> {
    // P5 #58: a command's answer goes where the surface shows answers; the line surface keeps it in the transcript.
    const say = (text: string, parts?: readonly SystemPart[]): void => {
      if (ui?.writeReport) ui.writeReport(parsed.kind, text);
      else chrome(text, parts);
    };
    // A fork's notice: a client's tab gets it from the fork, as a line under the fork's history (`endNotice`), so a
    // fork that is refused never claims one; the line surface prints it as it leaves.
    const sayForking = (text: string): void => {
      if (!ui?.writeReport) chrome(text);
    };
    switch (parsed.kind) {
      case "exit":
        return "exit";
      case "unknown-command": {
        const hint = parsed.suggestions.length > 0 ? ` — did you mean ${parsed.suggestions.join(", ")}?` : "";
        chrome(`Unknown command ${parsed.command}${hint}`);
        return "ok";
      }
      case "help":
        say(S0_HELP);
        return "ok";
      case "session":
        say(sessionInfo());
        return "ok";
      case "resume":
        // Ends this session cleanly and hands the picker back to the
        // caller.
        //
        // 2026-09-07 (UI feedback item 1): what the caller then does is no
        // longer "start a new row that links back". A resume REOPENS the
        // session it names — same id, same transcript, same row — so the
        // wording here stopped promising a second session that will not be
        // created. This session is still finalised on the way out exactly
        // as `/exit` finalises it; that has not changed and is what makes
        // its numbers correct if it is never resumed.
        resumeRequested = true;
        if (parsed.sessionId !== undefined) {
          resumeSessionId = parsed.sessionId;
          say(`leaving this session and reopening ${parsed.sessionId.slice(0, 8)} — it continues as itself`);
        } else {
          say("leaving this session and opening the session browser");
        }
        return "exit";
      case "fork":
        // T266: the same shape as `/resume` — this session is finalised on the
        // way out, so the copy is of a session whose transcript and numbers are
        // complete, and the caller starts the fork as a new row.
        if (!session.isIdle) {
          say("lykos: /fork cannot run while a turn is in flight");
          return "ok";
        }
        if (!(await confirmStopRunningJobs("fork", say))) return "ok";
        forkRequested = true;
        endNotice = "leaving this session and continuing in a fork of it — this one is kept as it is";
        sayForking(endNotice);
        return "exit";
      case "fork-at": {
        if (!session.isIdle) {
          say("lykos: /fork cannot run while a turn is in flight");
          return "ok";
        }
        const points = opts.rewind?.points() ?? [];
        const index = "id" in parsed ? promptIndexById(points, parsed.id) : promptIndex(points, parsed.text, parsed.nth);
        const point = index === undefined ? undefined : points[index];
        if (point?.turn === undefined) {
          say("lykos: that prompt is not in this session's conversation; nothing was changed");
          return "ok";
        }
        if (!(await confirmStopRunningJobs("fork", say))) return "ok";
        forkRequested = true;
        forkAt = { turn: point.turn, inputText: point.text };
        endNotice = "leaving this session and continuing in a fork of it from before that prompt — this one is kept as it is";
        sayForking(endNotice);
        return "exit";
      }
      case "rename": {
        const wanted = parsed.name.trim();
        if (wanted.length === 0) {
          const current = humanName ?? derivedName;
          say(
            current === undefined
              ? "this session has no name yet — it gets one from the first thing you say, or type /rename <name>"
              : `this session is called "${current}" (${humanName !== undefined ? "you named it" : "derived from what you said first"})`,
          );
          return "ok";
        }
        humanName = wanted;
        opts.onRename?.(wanted);
        say(`this session is now called "${wanted}"`);
        return "ok";
      }
      case "new-session":
        newRequested = true;
        say("ending this session and starting a new session");
        return "exit";
      case "close-session":
        closeRequested = true;
        say("closing this session");
        return "exit";
      case "copy": {
        const text = session.getLastAssistantText?.() ?? state.lastText;
        if (!text) {
          say("lykos: no assistant message to copy");
          return "ok";
        }
        // Round thirteen, item 3: `/copy` now actually copies. It used to
        // PRINT the last answer back into the transcript, which on the
        // full-screen surface is the one place a reader still could not
        // select it from — the command was named for the thing it was the
        // least able to do. Where no clipboard hook is wired (the
        // append-only surface, and any caller that passes none), printing
        // it remains the only thing that can be done and still is.
        if (opts.onCopyText) opts.onCopyText(text, "last answer");
        else say(text);
        return "ok";
      }
      case "export": {
        // T267: from the transcript on disk, the same reader `lykos export` uses.
        let markdown: string;
        try {
          markdown = sessionMarkdown(ledgerPath, session.sessionId);
        } catch (err) {
          say(`lykos: cannot export this session: ${(err as Error).message}`);
          return "ok";
        }
        if (parsed.file.length > 0) {
          const path = resolve(process.cwd(), parsed.file);
          try {
            writeFileSync(path, markdown, "utf8");
          } catch (err) {
            say(`lykos: cannot write ${path}: ${(err as Error).message}`);
            return "ok";
          }
          say(`exported this session to ${path}`);
          return "ok";
        }
        // Printing a whole session into the transcript would help nobody, so with no clipboard the file form is named instead.
        if (!opts.onCopyText) {
          say("lykos: no clipboard on this surface — /export <file> writes the session to a file");
          return "ok";
        }
        if (opts.onCopyText(markdown, "session as Markdown") === false) {
          say("lykos: /export <file> writes the session to a file instead");
        }
        return "ok";
      }
      case "rewind": {
        // T263: the person's, never the agent's — there is no tool for it.
        if (!opts.rewind) {
          say("lykos: /rewind is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: /rewind cannot run while a turn is in flight");
          return "ok";
        }
        const points = opts.rewind.points();
        if (points.length === 0) {
          say("lykos: nothing to rewind yet — no prompt has been sent in this session");
          return "ok";
        }
        // The target first: cancelling the picker must leave the jobs running.
        const choice = await (opts.pickRewind ?? pickOnLines)(points);
        if (choice === undefined) {
          say("rewind cancelled; nothing was changed");
          return "ok";
        }
        if (!(await confirmStopRunningJobs("rewind", say))) return "ok";
        const report = await opts.rewind.rewind(session, choice.index, choice.restore, opts.recorder, choice.note);
        if (report.ok && report.rebuild !== true && choice.restore !== "code") ui?.conversationReplaced?.();
        say(report.lines.join("\n"));
        // T264: the conversation is the transcript's now; the session that continues it puts the prompt back.
        if (report.rebuild === true && report.inputText !== undefined) {
          rewindRebuild = { inputText: report.inputText };
          return "exit";
        }
        if (report.inputText !== undefined) putBack(report.inputText);
        return "ok";
      }
      case "rewind-to": {
        if (!opts.rewind) {
          say("lykos: revert is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: revert cannot run while a turn is in flight");
          return "ok";
        }
        const points = opts.rewind.points();
        const index = "id" in parsed ? promptIndexById(points, parsed.id) : promptIndex(points, parsed.text, parsed.nth);
        if (index === undefined) {
          say("lykos: that prompt is not in this session's conversation; nothing was changed");
          return "ok";
        }
        if (!(await confirmStopRunningJobs("revert", say))) return "ok";
        const report = await opts.rewind.rewind(session, index, "both", opts.recorder);
        if (report.ok && report.rebuild !== true) ui?.conversationReplaced?.();
        say(report.lines.join("\n"));
        if (report.rebuild === true && report.inputText !== undefined) {
          rewindRebuild = { inputText: report.inputText };
          return "exit";
        }
        if (report.inputText !== undefined) putBack(report.inputText);
        return "ok";
      }
      case "undo":
      case "redo": {
        // P5 #42: the person's, as /rewind is.
        if (!opts.rewind) {
          say(`lykos: /${parsed.kind} is not available on this session`);
          return "ok";
        }
        if (!session.isIdle) {
          say(`lykos: /${parsed.kind} cannot run while a turn is in flight`);
          return "ok";
        }
        const hasWork = parsed.kind === "undo" ? opts.rewind.points().length > 0 : opts.rewind.canRedo();
        if (hasWork && !(await confirmStopRunningJobs(parsed.kind, say))) return "ok";
        const report =
          parsed.kind === "undo" ? await opts.rewind.undo(session, opts.recorder) : await opts.rewind.redo(session, opts.recorder);
        if (report.ok && report.rebuild !== true) ui?.conversationReplaced?.();
        say(report.lines.join("\n"));
        if (report.rebuild === true) {
          rewindRebuild = { inputText: report.inputText ?? "" };
          return "exit";
        }
        if (report.inputText !== undefined) putBack(report.inputText);
        return "ok";
      }
      case "verbose": {
        if (ui) ui.view.toolsCollapsed = !ui.view.toolsCollapsed;
        const collapsed = ui?.view.toolsCollapsed ?? true;
        opts.onExpandedChange?.(!collapsed);
        say(collapsed ? "tool results collapsed" : "tool results expanded");
        return "ok";
      }
      case "thinking":
        if (ui) ui.view.thinkingCollapsed = !ui.view.thinkingCollapsed;
        say(ui?.view.thinkingCollapsed ? "thinking hidden" : "thinking shown");
        return "ok";
      case "compact": {
        if (!session.compact) {
          say("lykos: compact is not available on this session");
          return "ok";
        }
        const asked = parseCompactArgs(parsed.hint);
        if ("error" in asked) {
          say(asked.error);
          return "ok";
        }
        if (compacting || session.isCompacting === true) {
          say("lykos: compaction is already running");
          return "ok";
        }
        if (turnRunning || !session.isIdle) {
          // CMP-4: never abort an in-flight turn; queue compaction until the turn ends.
          queuedCompact = { hint: parsed.hint };
          ui?.writeCompactionQueued?.(true);
          say("Compaction queued until this turn ends");
          return "ok";
        }
        await runCompact(parsed.hint, say);
        return "ok";
      }
      case "effort": {
        const report = setEffort(parsed.level);
        say(report.text, report.parts);
        // 2026-09-02 round thirteen, item 4: "after I type the command
        // effort <level> and it switches effort, the bar should change
        // colour instantly... furthermore, no matter what effort i change,
        // the effort showing at the bottom right corner does not change."
        //
        // Both halves were the same omission — nothing redrew anything
        // that reads the effort. The composer's border rules take their
        // brightness from `session.thinkingLevel` at PAINT time, and the
        // only thing that painted the composer was a keystroke; the
        // footer's model/effort badge comes from the view model, which
        // only `writeHud()` builds, and until this round nothing called
        // that outside a finished turn or boot. So the level changed
        // immediately and every surface showing it kept the old value
        // until something unrelated happened to repaint.
        if (ui) ui.writeHud(state, session.sessionId);
        opts.onEffortChange?.(session.thinkingLevel !== undefined ? effortLabel(session.model, session.thinkingLevel) : null);
        return "ok";
      }
      case "usage":
        say(usageReport());
        return "ok";
      case "context":
        if (ui?.writeReport) ui.writeReport("context", contextReport(), contextData());
        else say(contextReport());
        return "ok";
      case "specialist-list":
        if (!opts.listSpecialists) {
          say("lykos: specialist listing is not available on this session");
          return "ok";
        }
        say(opts.listSpecialists());
        return "ok";
      case "specialist-switch": {
        if (!opts.switchSpecialist) {
          say("lykos: specialist switching is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: specialist cannot change while a turn is in flight");
          return "ok";
        }
        const outcome = await opts.switchSpecialist(parsed.name);
        say(outcome.ok ? outcome.report : `lykos: specialist switch refused — ${outcome.message}`);
        return "ok";
      }
      case "codemode":
        say(opts.codemode ? opts.codemode(parsed.args) : "lykos: /codemode is not available on this session");
        return "ok";
      case "output-style-list":
        if (!opts.listOutputStyles) {
          say("lykos: output style listing is not available on this session");
          return "ok";
        }
        say(opts.listOutputStyles());
        return "ok";
      case "output-style-switch": {
        if (!opts.switchOutputStyle) {
          say("lykos: output style switching is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: output style cannot change while a turn is in flight");
          return "ok";
        }
        const outcome = await opts.switchOutputStyle(parsed.name);
        say(outcome.ok ? outcome.report : `lykos: output style switch refused — ${outcome.message}`);
        return "ok";
      }
      case "refuse-model":
        if (!opts.setModel) {
          say("lykos: model switching is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: model cannot change while a turn is in flight");
          return "ok";
        }
        if (parsed.kind !== "refuse-model") return "ok";
        if (parsed.spec) {
          try {
            modelSpec = await opts.setModel(parsed.spec, parsed.persist === true);
            say(`model is now ${modelSpec}`);
          } catch (err) {
            say(`lykos: model switch refused — ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          say(`current model is ${opts.currentModel?.() ?? modelSpec}; use /model <provider/model> to switch`);
        }
        return "ok";
      case "mode": {
        if (parsed.mode.length === 0) {
          const current = opts.currentMode?.() ?? DEFAULT_INTERACTION_MODE;
          say(`interaction mode is ${MODE_INFO[current].label} — ${MODE_INFO[current].description}`);
          say(`  switch with /mode <${INTERACTION_MODES.join("|")}>`);
          return "ok";
        }
        const parsedMode = parseInteractionMode(parsed.mode);
        if (!parsedMode.ok) {
          say(`lykos: ${parsedMode.error}`);
          return "ok";
        }
        if (!opts.setMode) {
          say("lykos: this session shape cannot change interaction mode");
          return "ok";
        }
        opts.setMode(parsedMode.mode);
        return "ok";
      }
      case "permissions": {
        const projectId = opts.projectId ?? projectIdForCwd(process.cwd(), opts.permissionsOpts);
        const liveMode = opts.currentMode?.();
        const contained = typeof opts.contained === "function" ? opts.contained() : (opts.contained ?? false);
        const res = runPermissionsCommand(parsed.args, {
          projectId,
          ...(opts.permissionsOpts !== undefined ? { opts: opts.permissionsOpts } : {}),
          ...(liveMode !== undefined ? { liveMode } : {}),
          contained,
        });
        say(res.report);
        if (res.ok) {
          if (res.mode !== undefined) {
            opts.setMode?.(res.mode);
          }
          opts.onPermissionsChange?.();
        }
        return "ok";
      }
      case "login": {
        if (!opts.login) {
          say("lykos: /login is not available on this session");
          return "ok";
        }
        if (parsed.provider.length === 0) {
          say("usage: /login <provider> [--api-key]");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: /login cannot run while a turn is in flight");
          return "ok";
        }
        await opts.login(parsed.provider, parsed.apiKey, {
          // A surface with popups shows the login's lines (a sign-in URL among them) in one.
          write: (line) => (ui?.writeReport ? ui.writeReport("login", line) : chrome(line)),
          // Top level only (refused mid-turn above), so no read is pending
          // and these answers cannot be taken for prompts.
          read: async (secret) => {
            if (secret && lineSource.nextSecret) return lineSource.nextSecret();
            const line = await nextLine();
            consumeLine();
            return line;
          },
          masks: lineSource.nextSecret !== undefined,
        });
        return "ok";
      }
      case "provider": {
        if (parsed.action !== "add") {
          say("usage: /provider add");
          return "ok";
        }
        if (!opts.addProvider) {
          say("lykos: /provider is not available on this session");
          return "ok";
        }
        if (!session.isIdle) {
          say("lykos: /provider cannot run while a turn is in flight");
          return "ok";
        }
        const report = (line: string): void => (ui?.writeReport ? ui.writeReport("provider", line) : chrome(line));
        // Top level only (refused mid-turn above), so no read is pending and these answers cannot be taken for prompts.
        const ask =
          lineSource.ask?.bind(lineSource) ??
          (async (q: ProviderAddQuestion): Promise<string | null> => {
            chrome(`${q.title}: ${q.detail}${q.options ? ` (${q.options.map((o) => o.value).join(" | ")})` : ""}`);
            const line = await nextLine();
            consumeLine();
            return line;
          });
        const added = await opts.addProvider({ ask, say: report });
        if (added === null) return "ok";
        const { provider, path } = added;
        report(`${provider.id} (${provider.models.join(", ")}) is in ${path}; a new session can use ${provider.id}/${provider.models[0]}.`);
        if (opts.login) {
          await opts.login(provider.id, true, {
            write: report,
            read: async (secret) => {
              if (secret && lineSource.nextSecret) return lineSource.nextSecret();
              const line = await nextLine();
              consumeLine();
              return line;
            },
            masks: lineSource.nextSecret !== undefined,
          });
        }
        return "ok";
      }
      case "credential":
        if (!opts.credential) {
          say("lykos: /credential is not available on this session");
          return "ok";
        }
        say(opts.credential(parsed.arg));
        return "ok";
      case "extension-command": {
        // The host catches whatever the extension throws and returns a
        // sentence about it (D3), so there is nothing to guard here — and a
        // session with no host at all says so rather than doing nothing
        // visible, which is what a person typing a slash command would read
        // as the command being broken.
        if (!opts.runExtensionCommand) {
          say(`lykos: /${parsed.command} is an extension command and this session shape has no extension host`);
          return "ok";
        }
        say(await opts.runExtensionCommand(parsed.command, parsed.args));
        return "ok";
      }
      case "skill":
      case "followup":
      case "bash":
        return "ok";
    }
  }

  /** Notices a blocked prompt took: they ride on the next prompt that is sent, unless a newer one replaced them. */
  const heldNotices: { specialist?: string; mode?: string; outputStyle?: string } = {};
  /** The running turn's `prompt()`, settled to its error (or undefined): read when the turn goes idle. */
  let runSettled: Promise<unknown> | undefined;

  async function startTurn(rawText: string, turnOpts?: { automatic?: boolean }): Promise<boolean> {
    if (originalPrompt === undefined) originalPrompt = rawText;
    // T131: a mode change since the last turn rides in on the front of this
    // one. It is an ordinary conversation message, so the frozen head (T17)
    // and the cache prefix are both untouched.
    const specialistNotice = opts.takeSpecialistNotice?.() ?? heldNotices.specialist;
    const modeNotice = opts.takeModeNotice?.() ?? heldNotices.mode;
    const outputStyleNotice = opts.takeOutputStyleNotice?.() ?? heldNotices.outputStyle;
    const notices = [specialistNotice, modeNotice, outputStyleNotice].filter(Boolean).join("\n\n");
    // A job's wake is not the person's turn: their shell runs wait for the prompt they type.
    const shellNotice = turnOpts?.automatic === true ? undefined : opts.shellNotes?.take();
    const text = [shellNotice, notices ? `<system-reminder>\n${notices}\n</system-reminder>` : undefined, rawText].filter((p) => p !== undefined).join("\n\n");
    // The live session's calls are ingested at close, so the ledger's day total does not hold them yet: they are
    // added here, and the estimate prices the model in use now, not the one the session booted with.
    const verdict = checkStandaloneBudget({
      prompt: text,
      ledgerPath,
      config,
      modelSpec: opts.currentModel?.() ?? modelSpec,
      live: { sessionId: session.sessionId, spend: liveSpend(state) },
    });
    if (!verdict.tripped && verdict.warning !== undefined) chromeError(`lykos: warning: ${verdict.warning}`);
    if (verdict.tripped) {
      chromeError(`lykos: blocked — ${verdict.reason}`);
      if (shellNotice !== undefined) opts.shellNotes?.restore(shellNotice);
      if (specialistNotice !== undefined) heldNotices.specialist = specialistNotice;
      if (modeNotice !== undefined) heldNotices.mode = modeNotice;
      if (outputStyleNotice !== undefined) heldNotices.outputStyle = outputStyleNotice;
      return false;
    }
    const inline = turnOpts?.automatic === true ? [] : (lineSource.takeImages?.() ?? []);
    const attached = turnOpts?.automatic === true || opts.attachImages === undefined ? undefined : await opts.attachImages(rawText, inline);
    for (const problem of attached?.problems ?? []) chromeError(`lykos: ${problem}`);
    if (attached?.refused !== undefined) {
      if (shellNotice !== undefined) opts.shellNotes?.restore(shellNotice);
      if (specialistNotice !== undefined) heldNotices.specialist = specialistNotice;
      if (modeNotice !== undefined) heldNotices.mode = modeNotice;
      if (outputStyleNotice !== undefined) heldNotices.outputStyle = outputStyleNotice;
      chromeError(`lykos: ${attached.refused}`);
      return false;
    }
    delete heldNotices.specialist;
    delete heldNotices.mode;
    delete heldNotices.outputStyle;
    // T263 / BFR-15: register the prompt as typed (with a stable id) so rewind/fork can target it reliably.
    const promptId = turnOpts?.automatic === true ? undefined : (opts.rewind?.promptSent(session, rawText) ?? `p_${randomUUID().slice(0, 12)}`);
    ui?.writeUser(text, rawText, promptId);
    // T53: recorded after the budget guard, because a blocked turn is not a
    // turn — nothing was sent, and a transcript that claimed otherwise would
    // replay a prompt the model never saw.
    opts.recorder?.userMessage(text, rawText, {
      ...(turnOpts?.automatic === true ? { automatic: true } : {}),
      ...(promptId !== undefined ? { id: promptId } : {}),
    });
    turnRunning = true;
    // Engine's `prompt()` resolves when the run settles, tools and retries included. Awaiting it here would hold
    // every line typed meanwhile until the turn ended, so a steer would run as a turn of its own: the loop waits
    // only for the run to start, and the steering race below runs while it works.
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const run = session.prompt(text, {
      preflightResult: (disposition) => {
        if (disposition === "started") markStarted();
      },
      ...(attached !== undefined && attached.images.length > 0 ? { images: attached.images } : {}),
    });
    runSettled = run.then(
      () => undefined,
      (err: unknown) => err,
    );
    try {
      if (lineSource.live === true) await Promise.race([started, run]);
      else await run;
      return true;
    } catch (err) {
      runSettled = undefined;
      turnRunning = false;
      runState = "error";
      sawError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  /** The last assistant message's provider failure, said once: Engine ends a failed call in `stopReason`, never a throw. */
  let reportedFailure: unknown;
  function reportProviderFailure(): void {
    const unanswered = opts.unanswered?.();
    if (unanswered !== undefined) {
      chromeError(`error: ${unanswered}`);
      opts.recorder?.error?.(unanswered);
      return;
    }
    const messages = session.messages;
    if (messages === undefined) return;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (m?.role === "user") return;
      if (m?.role !== "assistant") continue;
      if (m.stopReason !== "error" || m === reportedFailure) return;
      reportedFailure = m;
      const message = m.errorMessage ?? "the model call failed";
      chromeError(`error: ${message}`);
      opts.recorder?.error?.(message);
      return;
    }
  }

  // T264: a session rebuilt by a rewind past a resume starts with the prompt it went back to.
  if (opts.inputText !== undefined && opts.inputText !== "") putBack(opts.inputText);

  const maxAutomaticTurns = opts.maxAutomaticTurns ?? config.jobs?.max_automatic_turns ?? 5;
  let consecutiveAutomaticTurns = 0;
  let reportedWaitingNotices = 0;

  while (true) {
    let line: string | null = null;
    let automaticWakeText: string | undefined;
    // A successor's first prompt goes on with the work of the line before it.
    if (initialPrompt === undefined) lineSource.dealtWith?.();

    if (initialPrompt !== undefined) {
      // A closed tab sends no prompt, not even the one a continuation's successor starts with: it would be a paid
      // call nobody is there to read.
      line = lineSource.isEnded === true ? null : initialPrompt;
      initialPrompt = undefined;
      consecutiveAutomaticTurns = 0;
    } else if (opts.jobWake !== undefined && consecutiveAutomaticTurns < maxAutomaticTurns) {
      const raced = await Promise.race([
        nextLine().then((l) => ({ kind: "line" as const, line: l })),
        opts.jobWake.waitNext().then((notices) => ({ kind: "wake" as const, notices })),
      ]);
      if (raced.kind === "wake" && raced.notices !== null && raced.notices.length > 0) {
        automaticWakeText = raced.notices.join("\n\n");
        consecutiveAutomaticTurns += 1;
        reportedWaitingNotices = 0;
      } else if (raced.kind === "line") {
        opts.jobWake.cancelWait();
        line = raced.line;
        if (line !== null) consumeLine();
        consecutiveAutomaticTurns = 0;
        reportedWaitingNotices = 0;
      } else {
        // Queue closed without notices — fall back to reading nextLine().
        line = await nextLine();
        if (line !== null) consumeLine();
        consecutiveAutomaticTurns = 0;
      }
    } else {
      const reportWaiting = (count: number) => {
        if (count > 0 && count !== reportedWaitingNotices) {
          reportedWaitingNotices = count;
          chrome(`${reportedWaitingNotices} job result${reportedWaitingNotices === 1 ? "" : "s"} waiting`);
        }
      };
      if (opts.jobWake !== undefined) reportWaiting(opts.jobWake.pendingCount);
      const stopListening = opts.jobWake?.onQueued((count) => reportWaiting(count));
      try {
        line = await nextLine();
      } finally {
        stopListening?.();
      }
      if (line !== null) consumeLine();
      consecutiveAutomaticTurns = 0;
      reportedWaitingNotices = 0;
    }

    let promptText: string | undefined;
    let isAutomaticTurn = false;

    if (automaticWakeText !== undefined) {
      promptText = automaticWakeText;
      isAutomaticTurn = true;
    } else {
      if (line === null) {
        runState = endRequested ? "aborted" : "done";
        break;
      }
      const physical = pending + line;
      const whole = lineSource.whole === true;
      if (!whole && line.endsWith("\\") && !line.trim().startsWith("!")) {
        pending = physical.slice(0, -1);
        continue;
      }
      pending = "";
      const parsed = parseInteractiveInput(physical, { continuation: !whole });
      if (parsed.kind === "empty") continue;
      if (parsed.kind === "continue") {
        pending = parsed.prefix;
        continue;
      }
      if (parsed.kind === "exit") {
        runState = "done";
        break;
      }
      if (parsed.kind !== "prompt" && parsed.kind !== "followup" && parsed.kind !== "bash" && parsed.kind !== "skill" && parsed.kind !== "init") {
        const owned = await handleOwned(parsed);
        if (owned === "exit") {
          runState = "done";
          break;
        }
        continue;
      }

      if (parsed.kind === "bash") {
        await runBash(parsed.command, parsed.sendToModel);
        continue;
      } else if (parsed.kind === "skill") {
        // T131: `/handoff` becomes an instruction to read and follow the
        // skill. Before this, the literal text `/skill:review` was posted to
        // the model as prose and nothing loaded the skill at all.
        promptText = skillPrompt(parsed.skill, parsed.args);
        chrome(`skill: ${parsed.skill}`);
      } else if (parsed.kind === "init") {
        promptText = initPrompt(parsed.args);
        chrome("lykos: /init — inspecting project to create or update AGENTS.md");
      } else if (parsed.kind === "followup") {
        promptText = parsed.text;
        if (!promptText) {
          chrome("lykos: /followup needs some text");
          continue;
        }
        ui?.writeFollowup?.(promptText);
      } else {
        promptText = parsed.text;
      }

      if (derivedName === undefined && parsed.kind === "prompt" && promptText) {
        derivedName = deriveSessionName(promptText) ?? undefined;
      }
    }

    const started = await startTurn(promptText, isAutomaticTurn ? { automatic: true } : undefined);
    if (!started) {
      if (sawError !== undefined) break;
      continue;
    }

    // T34.3: the outer guard is `session.isIdle` itself — synchronous truth
    // checked fresh on every iteration — never a boolean fed by a promise
    // chain. A promise-chain flag can lose a genuine tie (idle settling and
    // a line arriving on the same microtask) to whichever chain happens to
    // be shallower; `isIdle` cannot, because it is re-read, not accumulated.
    try {
      while (!session.isIdle) {
        const raced = await Promise.race([
          session.waitForIdle().then(() => ({ kind: "idle" as const })),
          nextLine().then((l) => ({ kind: "line" as const, line: l })),
        ]);
        if (raced.kind === "idle") break;
        consumeLine();
        if (raced.line === null) {
          endRequested = true;
          break;
        }
        // The engine server's lines are whole prompts mid-turn too: one ending in a backslash is not half of one.
        const mid = parseInteractiveInput(raced.line, { continuation: lineSource.whole !== true });
        if (mid.kind === "empty") continue;
        if (mid.kind === "exit") {
          endRequested = true;
          break;
        }
        if (mid.kind === "followup") {
          if (mid.text) ui?.writeFollowup?.(mid.text);
          const usedFollowUp = Boolean(session.followUp) && Boolean(mid.text);
          if (usedFollowUp) await session.followUp!(mid.text);
          else await session.steer(mid.text);
          opts.recorder?.steer(mid.text, usedFollowUp ? "follow_up" : "steer");
          state.humanInterventions += 1;
          continue;
        }
        if (mid.kind !== "prompt" && mid.kind !== "bash" && mid.kind !== "continue" && mid.kind !== "init" && mid.kind !== "skill") {
          if ((await handleOwned(mid)) === "exit") {
            endRequested = true;
            break;
          }
          continue;
        }
        const steerText = mid.kind === "prompt" ? mid.text : mid.kind === "init" ? initPrompt(mid.args) : mid.kind === "skill" ? skillPrompt(mid.skill, mid.args) : raced.line.trim();
        if (steerText.length === 0) continue;
        // T34.3: a line arriving while the turn is running is a steer, not a
        // new prompt — but it was never shown anywhere before this, which
        // read as "I typed something and it silently vanished." ui.writeUser()
        // is the same call startTurn() makes for a fresh prompt; the flat,
        // chronological scrollback places it right where it happened, next
        // to whatever tool/thinking block the running turn produces next,
        // rather than as a disconnected new conversation entry.
        // A clipboard image pasted with a steer goes with it, as with a prompt.
        const inline = lineSource.takeImages?.() ?? [];
        const attached = inline.length > 0 && opts.attachImages !== undefined ? await opts.attachImages(steerText, inline) : undefined;
        for (const problem of attached?.problems ?? []) chromeError(`lykos: ${problem}`);
        if (attached?.refused !== undefined) {
          chromeError(`lykos: ${attached.refused}`);
          continue;
        }
        ui?.writeUser(steerText);
        await session.steer(steerText, attached !== undefined && attached.images.length > 0 ? attached.images : undefined);
        opts.recorder?.steer(steerText, "steer");
        state.humanInterventions += 1;
      }
      // The run went idle: its `prompt()` has settled or is about to.
      const thrown = endRequested ? undefined : await runSettled;
      if (thrown !== undefined) throw thrown;
    } catch (err) {
      runState = "error";
      sawError = err instanceof Error ? err.message : String(err);
    }
    runSettled = undefined;
    turnRunning = false;
    reportProviderFailure();
    ui?.endTurn?.();

    if (opts.continuationRequested?.()) {
      if (queuedCompact !== undefined) {
        queuedCompact = undefined;
        ui?.writeCompactionQueued?.(false);
      }
      // The idle branch of the steering race may have left one top-level
      // `next()` pending. A successor gets a fresh interactive surface, so
      // close this source to release that read before returning.
      lineSource.close();
      runState = "done";
      break;
    }
    if (endRequested) {
      if (queuedCompact !== undefined) {
        queuedCompact = undefined;
        ui?.writeCompactionQueued?.(false);
      }
      await session.abort();
      runState = "aborted";
      break;
    }
    if (sawError !== undefined) {
      if (queuedCompact !== undefined) {
        queuedCompact = undefined;
        ui?.writeCompactionQueued?.(false);
      }
      break;
    }
    if (ui) ui.writeHud(state, session.sessionId);
    if (!ui?.streamed && state.lastText && state.lastText !== lastPrintedText) {
      writeReply(`\n${state.lastText}\n`);
      lastPrintedText = state.lastText;
    }
    if (queuedCompact !== undefined) {
      const next = queuedCompact;
      queuedCompact = undefined;
      ui?.writeCompactionQueued?.(false);
      await runCompact(next.hint, chrome);
    }
  }

  return {
    runState,
    ...(sawError !== undefined ? { sawError } : {}),
    ...(resumeRequested ? { resumeRequested: true } : {}),
    ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
    ...(forkRequested ? { forkRequested: true } : {}),
    ...(forkAt !== undefined ? { forkAt } : {}),
    ...(rewindRebuild !== undefined ? { rewindRebuild } : {}),
    ...(endNotice !== undefined ? { endNotice } : {}),
    ...(humanName !== undefined
      ? { sessionName: humanName, nameIsHuman: true }
      : derivedName !== undefined
        ? { sessionName: derivedName, nameIsHuman: false }
        : {}),
    ...(newRequested ? { newRequested: true } : {}),
    ...(closeRequested ? { closeRequested: true } : {}),
    ...(originalPrompt !== undefined ? { originalPrompt } : {}),
  };
}

/**
 * T57 (docs/19-phase4-tasks.md): everything a resumed session needs that an
 * ordinary one does not.
 *
 * Assembled by `cli/resume.ts` from T56's preflight — never recomputed here,
 * so the number the person confirmed is the number that gets sent and the
 * number the transcript records.
 */
/** What one process of a resumed session reports to `lykos resume` (`cli/resume.ts`). */
/** A fork cut before one prompt: the turn that prompt started, and the prompt, for the fork's input box. */
export interface ForkAt {
  turn: number;
  inputText: string;
}

export interface LaunchResult {
  status: "ok" | "error";
  sessionId?: string;
  message?: string;
  forkRequested?: boolean;
  forkAt?: ForkAt;
  /** T264: a rewind went back past this process's prompts: rebuild the session from its transcript. */
  rewindRebuild?: { inputText: string };
  /** What a fork said as it ended this loop: the fork says it again under the history it shows. */
  endNotice?: string;
  /** The files the ended session (and those it continued) edited: its successor's gate verifies them. */
  carriedEdits?: readonly string[];
}

export interface LaunchInput {
  workspace: string;
  ledgerPath: string;
  model: string | undefined;
  resume: ResumePlan;
}

/**
 * `lykos resume`'s `runResume`, as the engine server's session child calls it (P5 #42). The CLI hands it in, so
 * `server/` does not import `cli/` (dependency rule 1).
 */
export type ResumeRunner = (
  cwd: string,
  ledgerPath: string,
  idOrPrefix: string,
  opts: {
    fork?: boolean;
    /** With `fork`: the copy is cut before the prompt that started this turn. */
    forkAt?: number;
    inputText?: string;
    /** Given each preflight once it is read, with what the fork it continues said as it ended. */
    onPreflight?: (preflight: ResumePreflight, endNotice?: string) => void;
    /** What the fork this resume continues said as it ended. */
    endNotice?: string;
    /** The files the session it continues edited, ungated: this one's gate verifies them. */
    carriedEdits?: readonly string[];
    /** Asked before the conversation is shown or the row reopened: false stops the resume with nothing opened. */
    stillWanted?: () => Promise<boolean>;
    /** Ask through `confirm` about a file the session edited that is gone, instead of refusing. */
    askMissingFiles?: boolean;
    confirm?: (preflight: string) => Promise<boolean>;
    onRefusal?: (reason: string) => void;
    launch?: (input: LaunchInput) => Promise<LaunchResult>;
  },
) => Promise<number>;

export interface ResumePlan {
  /** The session being continued. Written to `resumed_from`; the original is never touched. */
  fromSessionId: string;
  /** The SAME task as the original. This is the clause with the metric consequence: a task resumed four times is one expensive task. */
  taskId?: string;
  projectId?: string;
  /** The exact bytes T56 priced, from the one shared `buildReplay()`. */
  replayText: string;
  replayEvents: number;
  replayUserTurns: number;
  /** The specialist and mode the earlier prompts' notices last announced, read from its records (`lastNoticeStateFromRecords`). */
  noticeState?: { specialist?: string; modeLabel?: string };
  /** The specialist the session last ran as, and the engine effort it last ran at: the resume boots with both. */
  specialist?: string;
  effort?: string;
  estimateTokens: number;
  estimateUsd: number | null;
  priceVersion: string | null;
  /** Mechanism flags in force, and whether the caller overrode the original's. Recorded, not just accepted. */
  flags?: { promptDiet?: boolean; outputDiet?: boolean; overridden?: boolean };
  /**
   * T60: the original's tool surface, from T54's meta. Absent means the
   * session predates meta.json v2 and the resume boots the default surface
   * — which T56 warns about rather than passing off as inherited.
   */
  tools?: string[];
  /** Whether the session could start subagents. Absent on one recorded before that was. */
  subagents?: boolean;
  /** How many sessions are above this one, for `delegation.subagent_depth`. Absent: none. */
  spawnDepth?: number;
  /**
   * T238: the working tree as the preflight found it, when the earlier run did not end cleanly (killed, or a
   * tool call with no result). Written after the marker; its text is already in `replayText`.
   */
  recovery?: Omit<RecoveryEvent, "kind">;
  /**
   * T266: set when this is a fork — a NEW session, with its own id and row, that continues a copy of
   * `fromSessionId`, which is left exactly as it was. `records` is the parent's active branch, copied into
   * the fork's transcript ahead of the marker so the fork's archive holds the conversation it continues
   * (and a resume or a fork of the fork replays it); `turn` is the parent's last turn on that branch.
   * `sessionId` is the fork's own, minted with the plan: a session continuing a plan boots with
   * `fork?.sessionId ?? fromSessionId`.
   */
  fork?: { sessionId: string; turn?: number; records: readonly TranscriptRecord[]; title?: string };
  /**
   * T264: the turn this process starts at, one past the highest in the transcript it continues, so a turn
   * number names one turn across the session's processes. Absent, it starts at 0, as before T264.
   */
  firstTurn?: number;
  /** T264: the prompts on the active branch before this process, which the rewind picker offers too. */
  earlierPrompts?: readonly EarlierPrompt[];
  /** P5 #42: the undos the transcript ends with, which `/redo` can take back. */
  undos?: PendingUndos;
  /** T264: what goes back in the input box when the session starts: a rewind past a resume's prompt. */
  inputText?: string;
  /**
   * The files a fork's parent or a rewind's ended process edited. It handed on without its gate: this session's
   * gate verifies them with its own, so an edit is never left unverified by a hand-off.
   */
  carriedEdits?: readonly string[];
}

export interface RunInteractiveStandaloneSessionInput {
  workspace: string;
  model?: string;
  /** T209 / ADR-0041: explicit starting permission mode passed on startup (e.g. via --mode). */
  mode?: InteractionMode;
  /**
   * P5 #55: apply the interaction modes (`/mode`, Plan's exit, remembered approvals) in front of the approval
   * gate. The engine server's session child sets it; a line session and a test that injects its own gate do not.
   */
  interactionModes?: boolean;
  /** T209: options passed to the permissions store (e.g. custom permissionsPath for tests). */
  permissionsOpts?: PermissionsOptions | undefined;
  tools?: string[];
  /** T39: enable the Lykos-owned Agent tool. */
  subagents?: boolean;
  /** How many sessions are above this one (`delegation.subagent_depth`). Absent: the resumed session's, else none. */
  spawnDepth?: number;
  ledgerPath?: string;
  label?: string;
  /** Default: a shared `readline` interface on real stdin. */
  lineSource?: LineSource;
  /** Default: `TerminalApprovalGate` sharing `lineSource`. */
  approvalGate?: ApprovalGate;
  /** P5 #35: the engine server's session asks over its own channel, not on `lineSource`. Default: `TerminalAsk` on `lineSource`. */
  askHuman?: AskHuman;
  /** P5 #35: the engine server's session turns what the surface shows into protocol events. Default: `createAgentUi`. */
  /** P5 #38: `aside` answers a side question from this session's context, its call counted in the session's usage. */
  /** P5 #41: `options` is what the client's pickers list for this session, read when called. */
  /** `shell` runs a `!` line in the session's folder through its executor; its note waits for the next prompt. */
  createUi?: (
    opts: AgentUiOptions,
    session: InteractiveSession,
    aside: (question: string, purpose?: AsidePurpose) => Promise<AsideAnswer>,
    options: () => SessionOptions,
    shell: (command: string, signal?: AbortSignal) => Promise<ShellRun>,
  ) => AgentUi;
  /**
   * T162: native providers registered on this run's model runtime — tests
   * only, as for `runStandaloneTask`. The scripted-model session's faux
   * provider, so the terminal UI's end of session runs at no model cost.
   * A model whose provider is one of these skips the credential check.
   */
  /** T173: the container runtimes to consider — tests only. See `RunStandaloneTaskInput.containmentDrivers`. */
  containmentDrivers?: readonly ContainerRuntimeDriver[];
  nativeProviders?: readonly Provider[];
  /**
   * `lykos run --interactive --yes`: every gated action is allowed without a
   * prompt, as `--yes` already does for a one-shot run. It was accepted on
   * the command line and dropped here, so an interactive session asked anyway.
   */
  autoApprove?: boolean;
  onReady?: (handle: InteractiveHandle) => void;
  /**
   * T52.1: ask "did that work?" when the session ends normally.
   *
   * **Opt-in as of 2026-09-07 (UI feedback item 4).** It used to default to
   * true, so every ordinary session ended by interrogating the person who
   * had just closed it. The maintainer's objection is the correct one:
   * asking is not free — a question nobody wants is answered by whatever
   * dismisses it fastest, and `s`/skip on every session is a column full of
   * NULLs bought at the price of an irritating prompt.
   *
   * Nothing about the ledger's honesty rules changes. T100's mechanical
   * gate still runs on every editing session and still writes
   * `outcome = 'success'` from an exit code, which is the *better* writer
   * and the one CLAUDE.md named as the cheapest available; `lykos verify`
   * is still there for a human who wants to record a verdict deliberately.
   * What was removed is only the unsolicited question.
   *
   * Turn it back on per-run with `lykos run --ask-outcome`, or for a shell
   * with `LYKOS_ASK_OUTCOME=1`.
   */
  askOutcome?: boolean;
  /** T57: when set, this session continues another one. */
  resume?: ResumePlan;
  /**
   * T61: `lykos run --task <id>` — join an EXISTING task rather than letting
   * ingest auto-create a rival one from this session's brief. Two attempts
   * at one piece of work are one task, or the headline metric quietly turns
   * a task that took three tries into three cheap tasks.
   */
  taskId?: string;
  projectId?: string;
  /** T117: trust source established before config/head loading. */
  trustSource?: "stored" | "flag" | "prompt";
  /** MCP servers the client gives this session, over the configured ones. They are the person's, so no trust is asked. */
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** T109: internal successor-session state; absent on the root run. */
  continuation?: ContinuationPlan;
  /**
   * Ticket 04: `lykos run --interactive --specialist <name>`. Handoff 01 left
   * this dormant — `runStandaloneTask` threaded `input.specialist` through
   * `loadConfig`/`boot` from ticket 01 on, but nothing wired the same path
   * for the interactive shape. Wired here the same way: resolved into the
   * sixth config layer before boot, and into `boot()`'s `specialistName` for
   * the session record (`sessions.specialist`) — exactly `runStandaloneTask`'s
    * own two call sites, mirrored.
   */
  specialist?: string;
  /** T217: `lykos run --interactive --output-style <name>`. */
  outputStyle?: string;
}

export type RunInteractiveStandaloneSessionResult =
  | {
      status: "ok";
      sessionId: string;
      snapshot: DelegateSnapshot;
      /** T58: the session ended because `/resume` was typed. The caller opens the picker. */
      resumeRequested?: boolean;
      /** T114: ...unless the browser already chose one, in which case the caller skips straight to it. */
      resumeSessionId?: string;
      /** T266: the session ended because `/fork` was typed. The caller forks it. */
      forkRequested?: boolean;
      /** `/__fork`: the fork is cut before a prompt. */
      forkAt?: ForkAt;
      /** T264: a rewind went back past this process's prompts. The caller resumes the session, `inputText` in its input box. */
      rewindRebuild?: { inputText: string };
      endNotice?: string;
      carriedEdits?: readonly string[];
      newRequested?: boolean;
      closeRequested?: boolean;
      /** T109: the context threshold requested a disk-rebuilt successor. */
      continuation?: ContinuationPlan;
    }
  | { status: "error"; message: string };

/** What both render-mode branches need after model resolution — computed once so neither branch re-derives it, and so they can never disagree about which model a session boots with. Flags and the tool surface are read inside `boot`. */
export interface StandaloneBootInputs {
  cwd: string;
  ledgerPath: string;
  config: ResolvedConfig;
  boot: ReturnType<typeof resolveBootModel>;
  modelSpec: string;
  model: Awaited<ReturnType<typeof resolveHostModel>>;
  modelRuntime: ModelRuntime;
  input: RunInteractiveStandaloneSessionInput;
  /**
   * Ticket 06: the runtime's rotation callback, late-bound. `bootInteractiveSession`
   * forwards it to the session's extension sink (`credential_rotated`); the
   * surface subscribes for its one-line notice. Absent = nothing rotates visibly.
   */
  rotations?: RotationRelay;
  /** T173: where this session's commands run; started by `runInteractiveStandaloneSession` and disposed by it. */
  containment?: Containment;
  /** T176: the id the contained session carries, which labels its container. Pinned at boot when a container is used. */
  containedSessionId?: string;
}

/**
 * A specialist with `read_only: true` is read-only by a posture enforced on the
 * gate, not by boot's read-only-child tool cut, so the session keeps `bash` and
 * `exit_plan`. A plan the human accepts lifts the posture for the rest of the session (T214, ADR-0043).
 */
export function readOnlyPosture(
  config: Pick<ResolvedConfig, "readOnly">,
  extras: { gate: ApprovalGate; requestPlanExit?: (plan: string) => Promise<InteractionMode | null> },
): {
  gate: ApprovalGate;
  isPlanning: () => boolean;
  requestPlanExit: ((plan: string) => Promise<InteractionMode | null>) | undefined;
  posture: ReadOnlyPosture;
} {
  const posture: ReadOnlyPosture = { readOnly: config.readOnly === true };
  const requestExit = extras.requestPlanExit;
  return {
    posture,
    gate: new PostureGate(extras.gate, posture),
    isPlanning: () => posture.readOnly,
    requestPlanExit:
      requestExit === undefined
        ? undefined
        : async (plan) => {
            const next = await requestExit(plan);
            if (next !== null) posture.readOnly = false;
            return next;
          },
  };
}

/** What a run that began as a resume hands its continuation: the tools, subagents and depth the resume settled. */
export function inheritedFromResume(
  input: { tools?: string[]; subagents?: boolean; spawnDepth?: number },
  resume: ResumePlan | undefined,
): { tools?: string[]; subagents?: boolean; spawnDepth?: number } {
  const tools = input.tools ?? resume?.tools;
  const subagents = input.subagents ?? resume?.subagents;
  const spawnDepth = input.spawnDepth ?? resume?.spawnDepth;
  return {
    ...(tools !== undefined ? { tools } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(spawnDepth !== undefined ? { spawnDepth } : {}),
  };
}

export async function bootInteractiveSession(
  shared: StandaloneBootInputs,
  extras: {
    gate: ApprovalGate;
    askHuman?: AskHuman;
    requestPlanExit?: (plan: string) => Promise<InteractionMode | null>;
    currentMode?: () => InteractionMode;
  },
): Promise<BootedStandaloneSession> {
  const { cwd, ledgerPath, config, modelSpec, model, modelRuntime, input } = shared;
  const posture = readOnlyPosture(config, extras);
  const booted = await bootSession({
    cwd,
    config,
    model,
    modelRuntime,
    gate: posture.gate,
    isPlanning: posture.isPlanning,
    ledgerPath,
    modelSpec,
    parentBrief: input.label ?? "(interactive)",
    neutralHead: true,
    ...(shared.containment !== undefined
      ? { executor: shared.containment.executor, containment: shared.containment.record }
      : {}),
    ...((input.tools ?? input.resume?.tools) !== undefined ? { tools: (input.tools ?? input.resume?.tools)! } : {}),
    ...((input.subagents ?? input.resume?.subagents) !== undefined ? { subagents: (input.subagents ?? input.resume?.subagents) === true } : {}),
    ...((input.spawnDepth ?? input.resume?.spawnDepth) !== undefined ? { spawnDepth: (input.spawnDepth ?? input.resume?.spawnDepth)! } : {}),
    ...(input.specialist !== undefined ? { specialistName: input.specialist } : {}),
    ...(input.trustSource !== undefined ? { trustSource: input.trustSource } : {}),
    ...(extras.askHuman !== undefined ? { askHuman: extras.askHuman } : {}),
    ...(posture.requestPlanExit !== undefined && extras.currentMode !== undefined
      ? { requestPlanExit: posture.requestPlanExit, currentMode: extras.currentMode }
      : {}),
    ...(input.resume !== undefined
      ? {
          // T266: a fork carries the parent's task list and handoff too; both are only read.
          resumeTaskListFrom: transcriptDir(ledgerPath, input.resume.fromSessionId),
          // T152: an unfinished self-compact handoff finishes in the resumed session.
          resumeHandoffFrom: transcriptDir(ledgerPath, input.resume.fromSessionId),
          sessionIdOverride: input.resume.fork?.sessionId ?? input.resume.fromSessionId,
          ...(input.resume.firstTurn !== undefined ? { firstTurn: input.resume.firstTurn } : {}),
        }
      : shared.containment !== undefined && shared.containment.record.used !== "off" && shared.containedSessionId !== undefined
        ? { sessionIdOverride: shared.containedSessionId }
        : {}),
    ...(input.continuation !== undefined
      ? {
          continuationIndex: input.continuation.index,
          resumeTaskListFrom: transcriptDir(ledgerPath, input.continuation.predecessorSessionId),
        }
      : {}),
  });
  // Ticket 06: the sink exists now. The relay lives exactly as long as the
  // runtime it belongs to, which is this session's, so nothing unsubscribes.
  if (shared.rotations !== undefined) forwardRotationsToSink(shared.rotations, booted.extensionHost.sink);
  // P4 T149: this session's extensions may run read-only child sessions. The
  // id is read when a child starts, since a resume pins it after boot.
  bindExtensionChildSessions(booted, {
    cwd,
    ledgerPath,
    sessionId: () => booted.session.sessionId,
    config,
    gate: posture.gate,
    ...(booted.mcp !== undefined ? { mcpHub: booted.mcp.hub } : {}),
    ...(input.nativeProviders !== undefined ? { nativeProviders: input.nativeProviders } : {}),
  });
  booted.readOnlyPosture = posture.posture;
  return booted;
}

/** The production entry point: boots one session, runs `runInteractiveLoop()` on it, ingests exactly once at the end (T33's "one ledger, one ingest path" — see DECISIONS.md). */
export async function runInteractiveStandaloneSession(
  input: RunInteractiveStandaloneSessionInput,
): Promise<RunInteractiveStandaloneSessionResult> {
  input = { ...input, specialist: input.specialist ?? input.resume?.specialist ?? DEFAULT_SPECIALIST };
  const cwd = input.workspace;
  const ledgerPath = input.ledgerPath ?? defaultLedgerPath(cwd);
  // T113: a booted project is visible globally even if the session later
  // fails before ingest can write its ledger row.
  resolveProject(cwd);
  let config;
  let layers;
  try {
    ({ resolved: config, layers } = loadConfig({
      cwd,
      ...(input.specialist !== undefined ? { specialistName: input.specialist } : {}),
      ...(input.outputStyle !== undefined ? { flags: { output_style: input.outputStyle } } : {}),
    }));
  } catch (err) {
    // Same treatment `runStandaloneTask` gives a specialist that does not
    // exist or whose content is invalid — before a model call, a ledger
    // row, or a boot.
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
  // T180: the floor applies to a conversation too; only the delegated default and the caller's argument are not here.
  const request = resolveContainmentRequest({ config, layers, delegated: false });
  if (!request.ok) return { status: "error", message: request.message };
  const trusted = isStoreTrusted(input.trustSource);
  const runtime = withoutUntrustedProjectSandbox({ config: request.config, layers, cwd, trusted });
  const mcp = withoutUntrustedProjectMcpServers({ config: runtime.config, layers, cwd, trusted });
  config = input.mcpServers === undefined ? mcp.config : { ...mcp.config, mcp_servers: withClientMcpServers(mcp.config.mcp_servers, input.mcpServers) };
  for (const item of [...runtime.skipped, ...mcp.skipped]) stderrWrite(`lykos: ${skippedLabel(item)}: this project is not trusted\n`);
  // PR 88 finding 12: a resume runs at the effort the session last ran at, not the configured default.
  const resumedEffort = input.resume?.effort;
  if (resumedEffort !== undefined && (EFFORT_LEVELS as readonly string[]).includes(resumedEffort)) {
    config = { ...config, thinkingLevel: resumedEffort as ThinkingLevel };
  }

  // Specialists ticket 02: `provider`+`model`, resolved through the config
  // layers — `runStandaloneTask`'s own seam (`session.ts`'s `specialistModel`),
  // mirrored here rather than left dormant.
  const specialistModel = specialistModelSpec(config);
  const roleModel = sessionRoleModel(config.models.roles, input.specialist);
  const boot = resolveBootModel({
    ...(input.model !== undefined ? { callerModel: input.model } : {}),
    ...(specialistModel !== undefined ? { specialistModel } : {}),
    defaultModel: config.models.default,
    ...(roleModel !== undefined ? { roleModel } : {}),
  });
  const modelSpec = boot.spec;

  const specialistLayer = layers?.find((l) => l.name === "specialist");
  const specialistProvider = specialistLayer?.value?.provider;
  if (input.specialist !== undefined && specialistProvider !== undefined) {
    try {
      assertSpecialistProviderUsable({
        specialistName: input.specialist,
        specialistProvider,
        providers: config.providers,
        env: process.env,
      });
    } catch (err) {
      return { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  } else if (!(input.nativeProviders ?? []).some((p) => p.id === parseProviderModel(modelSpec).provider)) {
    try {
      const { provider: hostProvider } = parseProviderModel(modelSpec);
      assertHostProviderUsable({
        provider: hostProvider,
        providers: config.providers,
        env: process.env,
      });
    } catch (err) {
      return { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  }

  const generated = generateProviderConfig({
    providers: config.providers,
    builtins: builtinProviderDecls(),
    targetPath: cacheModelsPath(cwd),
  });
  if (generated.errors.length > 0) {
    return { status: "error", message: generated.errors.join("; ") };
  }

  // Ticket 06: built before boot() and the surface, so rotation reaches both through a relay.
  const rotations = new RotationRelay();
  const modelRuntime = await createLykosModelRuntime({
    ...(generated.written ? { modelsPath: generated.targetPath } : {}),
    providerConfig: config.providers,
    onRotation: rotations.emit,
    ...(input.nativeProviders !== undefined ? { nativeProviders: input.nativeProviders } : {}),
  });
  const model = await resolveHostModel(modelSpec, modelRuntime);

  // T173: the same decision `runStandaloneTask` makes, before anything boots.
  let containment: Containment;
  const containedSessionId = input.resume !== undefined ? (input.resume.fork?.sessionId ?? input.resume.fromSessionId) : randomUUID();
  try {
    containment = await startContainment({
      config: config.containment,
      workspace: cwd,
      rules: collectPathRules(config.path_rules, isWorkspaceTrusted(cwd)),
      sessionId: containedSessionId,
      ...(request.floor !== undefined ? { minimum: request.floor } : {}),
      ...(input.containmentDrivers !== undefined ? { drivers: input.containmentDrivers } : {}),
      log: (line) => stderrWrite(`${line}
`),
    });
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
  if (containment.notice !== undefined) stderrWrite(`${containment.notice}
`);

  const shared: StandaloneBootInputs = { cwd, ledgerPath, config, boot, modelSpec, model, modelRuntime, input, rotations, containment, containedSessionId };

  let result: Awaited<ReturnType<typeof runInteractiveSurface>>;
  try {
    result = await runInteractiveSurface(shared, finishInteractiveSession);
  } finally {
    // After the surface has finished, which runs the gate in the container.
    await containment.dispose();
  }
  if (result.status === "ok" && result.continuation !== undefined) {
    // A terminal's source was closed with the surface and the successor opens its own. A source that can be read
    // again (the engine server's) is the only way lines reach the successor, and its gate the only one with someone
    // to ask: both are kept. The successor is a new session: not the resume this one began as (its id and replay are
    // this session's), and in the project's mode now, not the one this session started in (`/mode` may have changed it).
    // What the resume settled for the whole run goes with it.
    const { lineSource, approvalGate, resume, mode: _startMode, ...freshInput } = input;
    const kept = lineSource?.reopen !== undefined ? lineSource : undefined;
    // Closed while this session ran to its boundary: no successor is booted.
    if (kept?.isEnded === true) return result;
    kept?.reopen?.();
    return runInteractiveStandaloneSession({
      ...freshInput,
      ...inheritedFromResume(input, resume),
      ...(kept !== undefined ? { lineSource: kept, ...(approvalGate !== undefined ? { approvalGate } : {}) } : {}),
      continuation: result.continuation,
      ...(result.continuation.taskId !== undefined ? { taskId: result.continuation.taskId } : {}),
      ...(result.continuation.projectId !== undefined ? { projectId: result.continuation.projectId } : {}),
    });
  }
  return result;
}

/**
 * T57: put the replayed conversation into a booted session's context.
 *
 * `sendCustomMessage(..., { triggerTurn: false })` appends to the session's
 * message state without starting a turn — so the conversation is APPENDED
 * AFTER the ordinary frozen head, never merged into it (rule 1 of the
 * phase's §1), and no model call happens until the person says something.
 * The resume marker goes into the new transcript first, so the archive
 * explains itself from its first line.
 */
export async function injectReplay(
  session: InteractiveSession,
  recorder: LiveTranscriptRecorder | undefined,
  plan: ResumePlan,
  rewind?: LiveRewind,
): Promise<void> {
  recorder?.continues(plan);
  // T264: the prompts before this process, so the rewind picker reaches them too.
  rewind?.continues(plan);
  await injectReplayIntoSession(session, plan.replayText);
}

/**
 * T33's "one ledger, one ingest path" for real: both render-mode branches
 * end here, so ingest and the T52.1 outcome question can never diverge
 * between them. `outcomeLineSource`/`outcomeWrite` are the one thing each
 * branch supplies differently — the append-only path reuses its own
 * `lineSource`/`ui`; the full-screen path hands in a fresh `readline`
 * source and a plain stderr writer, because by the time this runs its own
 * `RawLineSource` and the terminal it needed have already been torn down.
 */
/** What an interactive session's ingest is told, at boot (T238's boot row) and at the end alike. */
type InteractiveIngestInput = Pick<
  Parameters<typeof finishInteractiveSession>[0],
  "booted" | "boot" | "config" | "cwd" | "recorder" | "resume" | "taskId" | "projectId" | "continuation"
>;

function interactiveIngestOpts(opts: InteractiveIngestInput): IngestOpts {
  return {
    workspace: opts.cwd,
    executionShape: "standalone",
    runtime: "host",
    modelSource: opts.boot.source,
    providers: opts.config.providers,
    // T57: the resume's task wins over the spawn context's, because
    // sharing the ORIGINAL's task_id is the clause with the metric
    // consequence — a task resumed four times is one expensive task, not
    // four cheap ones.
    // Precedence, worst-consequence-first: a resume's task wins over an
    // explicit --task, which wins over a spawn context's. All three are
    // deliberate statements about which task this session belongs to; the
    // resume's is the one whose absence would silently split a task.
    ...(opts.resume?.taskId !== undefined
      ? { taskId: opts.resume.taskId }
      : opts.taskId !== undefined
        ? { taskId: opts.taskId }
        : opts.booted.spawnContext?.taskId !== undefined
          ? { taskId: opts.booted.spawnContext.taskId }
          : {}),
    ...(opts.resume?.projectId !== undefined
      ? { projectId: opts.resume.projectId }
      : opts.projectId !== undefined
        ? { projectId: opts.projectId }
        : opts.booted.spawnContext?.projectId !== undefined
          ? { projectId: opts.booted.spawnContext.projectId }
          : {}),
    ...(opts.continuation !== undefined
      ? {
          resumedFrom: opts.continuation.predecessorSessionId,
          continuationsUsed: opts.continuation.index,
        }
      : {}),
    // Item 1: no `resumed_from`. The row this ingest lands on IS the
    // original — `sessionAlreadyExists` in `ingest.ts` sees it and
    // updates rather than inserting — so an edge from a session to itself
    // is neither needed nor meaningful.
    // T266: a fork's row is new, and says which session and turn it was copied from.
    ...(opts.resume?.fork !== undefined
      ? { forkedFrom: { sessionId: opts.resume.fromSessionId, ...(opts.resume.fork.turn !== undefined ? { turn: opts.resume.fork.turn } : {}) } }
      : {}),
    ...(opts.recorder !== undefined ? { liveTranscript: opts.recorder } : {}),
  };
}

/**
 * LIVE-5: reads a resumed session's earlier call totals from the ledger once at boot,
 * so live session cost, tokens and call counts continue where the earlier process left off.
 */
export function loadPriorSessionUsage(ledger: Ledger, sessionId: string, now = new Date()): PriorSessionUsage | undefined {
  const row = ledger.db
    .prepare(
      `SELECT COUNT(*) AS calls,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced_calls,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens
         FROM calls
        WHERE session_id = ?`,
    )
    .get(sessionId) as
    | {
        calls: number;
        cost_usd: number;
        unpriced_calls: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        reasoning_tokens: number;
      }
    | undefined;
  if (!row || row.calls <= 0) return undefined;
  // R4: compute how much of this session's prior spend for today is NOT yet included in `today.json`
  // (e.g., a crashed session whose journal was swept into `calls` while `sessions.total_cost_usd` is still NULL).
  const { date: todayDate, startUtc: todayStartUtc, endUtc: tomorrowStartUtc } = localDayBounds(now);
  const sessionRow = ledger.db
    .prepare(`SELECT started_utc, total_cost_usd FROM sessions WHERE id = ?`)
    .get(sessionId) as { started_utc: string; total_cost_usd: number | null } | undefined;
  let unrecordedTodayCostUsd = 0;
  if (sessionRow !== undefined) {
    if (sessionRow.started_utc >= todayStartUtc && sessionRow.started_utc < tomorrowStartUtc) {
      unrecordedTodayCostUsd = Math.max(0, row.cost_usd - (sessionRow.total_cost_usd ?? 0));
    } else if (sessionRow.started_utc < todayStartUtc && sessionRow.total_cost_usd === null) {
      const todayRow = ledger.db
        .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS today_cost_usd FROM calls WHERE session_id = ? AND ts_utc >= ? AND ts_utc < ?`)
        .get(sessionId, todayStartUtc, tomorrowStartUtc) as { today_cost_usd: number };
      unrecordedTodayCostUsd = todayRow.today_cost_usd;
    }
  }
  return {
    calls: row.calls,
    costUsd: row.cost_usd,
    unpricedCalls: row.unpriced_calls,
    input: row.input_tokens,
    output: row.output_tokens,
    cacheRead: row.cache_read_tokens,
    cacheWrite: row.cache_write_tokens,
    reasoning: row.reasoning_tokens,
    unrecordedTodayCostUsd,
    unrecordedTodayDate: todayDate,
  };
}

/**
 * T238: the interactive session's row, written once capture has started and before anything runs, so a
 * session killed before its ingest is a row that can be found and resumed.
 */
export async function writeInteractiveBootRow(
  opts: InteractiveIngestInput & {
    session: InteractiveSession;
    state: StandaloneSessionState;
    model: Awaited<ReturnType<typeof resolveHostModel>>;
    ledgerPath: string;
    label?: string;
  },
): Promise<void> {
  const ledger = await openLedger(opts.ledgerPath);
  try {
    writeBootRow(
      ledger,
      buildStandaloneSnapshot({
        booted: opts.booted,
        state: opts.state,
        sessionId: opts.session.sessionId,
        label: opts.label,
        runState: "done",
        sawError: undefined,
        modelRef: `${opts.model.provider}/${opts.model.id}`,
        activeTools: opts.session.getActiveToolNames(),
      }),
      interactiveIngestOpts(opts),
    );
    // PR 88 finding 37: calls a crashed session left in its journal reach the ledger now, this session's own from
    // an earlier run included; from here on each call this session makes is journaled as it completes.
    const ingestOpts = interactiveIngestOpts(opts);
    sweepCallJournals(ledger, {
      ...(ingestOpts.providers !== undefined ? { providers: ingestOpts.providers } : {}),
      ...(ingestOpts.workspace !== undefined ? { workspace: ingestOpts.workspace } : {}),
      own: opts.session.sessionId,
      ...(ingestOpts.liveTranscript !== undefined ? { ownTranscript: ingestOpts.liveTranscript } : {}),
    });
    // LIVE-5: a resumed session's totals include its earlier calls from the ledger (read once at boot).
    // A fork starts its own totals at zero.
    if (opts.resume !== undefined && opts.resume.fork === undefined) {
      const prior = loadPriorSessionUsage(ledger, opts.session.sessionId);
      if (prior !== undefined) opts.state.priorUsage = prior;
    }
    const sessionId = opts.session.sessionId;
    opts.state.onCall = (call) => appendCallJournal(opts.ledgerPath, sessionId, call);
  } finally {
    ledger.close();
  }
}

/** Whether the session can change files now: its posture (a plan the human accepted lifts it), else the config. */
export function sessionIsReadOnly(booted: Pick<BootedStandaloneSession, "readOnlyPosture">, config: Pick<ResolvedConfig, "readOnly">): boolean {
  return booted.readOnlyPosture !== undefined ? booted.readOnlyPosture.readOnly : config.readOnly === true;
}

export async function finishInteractiveSession(opts: {
  booted: BootedStandaloneSession;
  session: InteractiveSession;
  state: StandaloneSessionState;
  loopResult: InteractiveLoopResult;
  /** T53: present whenever this session was captured live; its writer holds the transcript and ingest finalizes the hash through it. */
  recorder?: LiveTranscriptRecorder;
  model: Awaited<ReturnType<typeof resolveHostModel>>;
  boot: ReturnType<typeof resolveBootModel>;
  config: ResolvedConfig;
  cwd: string;
  ledgerPath: string;
  label: string | undefined;
  askOutcome: boolean | undefined;
  outcomeLineSource: LineSource;
  outcomeWrite: (text: string) => void;
  /** T57: written onto the NEW row only. The original's numbers stand exactly as they were. */
  resume?: ResumePlan;
  /** T61: an explicit `--task`, joined rather than auto-created. */
  taskId?: string;
  projectId?: string;
  /** T109: this is a disk-rebuilt successor session. */
  continuation?: ContinuationPlan;
  /** T117: how this session crossed the trust boundary. */
  trustSource?: "stored" | "flag" | "prompt";
  /**
   * T111.2: the gate's own tally. Absent on the append-only path, which
   * uses a gate that has no interaction mode to attribute a count to.
   */
  approvals?: ApprovalMetrics;
}): Promise<RunInteractiveStandaloneSessionResult> {
  const { booted, session, state, loopResult, model, boot, config, cwd, ledgerPath } = opts;
  const activeTools = session.getActiveToolNames();
  const sessionId = session.sessionId;
  session.dispose();
  // ADR-0070: first, with nothing awaited between: a tool that arrives now must not reach a disposed session.
  await booted.mcp?.close();
  // P10.4 (ticket 15, D5): the session's language servers die with the
  // session, beside `dispose()` rather than in a lifecycle of their own. A
  // server that outlives its session is a process the user has to find and
  // kill by hand.
  await booted.lsp.shutdownAll();
  // P10.5 (ticket 16, D6): and so do its background jobs, in the same place
  // and for the same reason. A job that outlives its session is an orphan
  // nobody will ever stop.
  const jobs = await booted.jobs.stopAll();
  // T256: a job that did not stop is said, never dropped.
  for (const job of jobs.notStopped) stderrWrite(`lykos: background job ${job.id} (pid ${String(job.pid)}) did not stop: ${job.command}\n`);
  // P10.6 (ticket 19, D5): and so do its evaluation runtimes. A retained cell
  // runtime is a Node process holding the session's variables; nothing ever
  // printed its pid, so if it is not killed here it is not killed at all.
  await booted.evalRuntimes.disposeAll();
  // P10.5 (ticket 17, D4): and this agent comes off its family's roster, so a
  // peer's `send` to it fails honestly instead of queueing for an agent that
  // has stopped reading.
  booted.mailbox.leave();

  // P10.9 (ticket 21, D3): a broken extension or a broken hook is said out
  // loud at the end of the session it was broken in. A counter nobody prints
  // is the swallowed exception in a slower form — the author still never
  // learns their policy did not run.
  for (const notice of [
    extensionFailureNotice(booted.extensionHost.counters),
    hookFailureNotice(booted.hooks.counters),
  ]) {
    if (notice !== undefined) stderrWrite(`${notice}\n`);
  }

  // 2026-09-07 (UI feedback items 2 and 9): the session's NAME reaches the
  // ledger through the same field the MCP shapes have always used for it.
  // An explicit caller label still wins — `lykos_implement` and friends are
  // naming the job, not guessing at it — and the auto-derived name only
  // fills the gap that used to be filled with the literal "(delegate)".
  const label = opts.label ?? opts.loopResult.sessionName;
  const snapshot = buildStandaloneSnapshot({
    booted,
    state,
    sessionId,
    label,
    runState: loopResult.runState,
    sawError: loopResult.sawError,
    modelRef: `${model.provider}/${model.id}`,
    activeTools,
    // T111: both are absent unless something actually observed them, so a
    // shape without a gate or without a live transcript records NULL rather
    // than a zero it did not measure.
    ...(opts.approvals !== undefined ? { approvals: opts.approvals } : {}),
    ...(opts.recorder !== undefined ? { artifactBytes: opts.recorder.writer.artifactBytes } : {}),
  });

  const ledger = await openLedger(ledgerPath);
  try {
    ingestDelegateSnapshot(ledger, snapshot, {
      ...interactiveIngestOpts(opts),
      ...(loopResult.closeRequested ? { closedUtc: new Date().toISOString() } : {}),
    });
    // PR 88 finding 37: the calls are in the ledger, so the journal kept for a crash is done.
    delete state.onCall;
    removeCallJournal(ledgerPath, sessionId);
    // A CONTINUED session (UI feedback item 1) already had a row, so
    // `startSession()` was skipped and the brief above never landed. A name
    // the human typed is not allowed to be lost to that: write it directly.
    // A merely DERIVED name does not overwrite what the session is already
    // called — the first thing said in the original run named it, and the
    // first thing said in the continuation is not a better answer.
    if (opts.loopResult.nameIsHuman === true && opts.loopResult.sessionName !== undefined) {
      ledger.renameSession(sessionId, opts.loopResult.sessionName);
    }
  } finally {
    ledger.close();
  }

  // T100, granularity 3: the mechanical gate runs BEFORE the human is asked,
  // and when it produces a verdict the question is not asked at all.
  //
  // That ordering is the substance of the task. An exit code is a better
  // answer than an opinion, and asking afterwards would invite overwriting a
  // fact with a recollection -- `recordOutcome` would happily take it. The
  // question survives for every case the gate cannot answer: no test script,
  // a read-only session, a command that would not start.
  let gateAnswered = false;
  let gateGreen = false;
  let gateOutcome: GateOutcome | undefined;
  // A fork or a rewind's rebuild is not the end of the work: it goes on in the successor, at once, and the
  // successor's own end is gated and reviewed. Gating here would run the verification command (and the reviewer)
  // on work that is still going on, and hold the successor up while it ran.
  const handedOn = loopResult.forkRequested === true || loopResult.rewindRebuild !== undefined;
  // What the sessions this one continues edited and handed on ungated: this session's gate covers them. A list is
  // handed on only by a session that edited, so an empty one still says there are edits, made where no path was named
  // (an extension tool that only says it changed the tree).
  const carriedEdits = opts.resume?.carriedEdits;
  const carried = carriedEdits ?? [];
  const edited = sessionEditedFiles(state.toolCalls) || carriedEdits !== undefined;
  if (loopResult.runState === "done" && !handedOn) {
    const gatePolicy = resolveGatePolicy(cwd, config.gate);
    const changedPaths = sessionChangedPaths(cwd, booted.bootArtifacts.gitHeadAtBoot);
    const gate = await runSessionGate({
      policy: gatePolicy,
      sessionId,
      ledgerPath,
      edited,
      editedFiles: sessionEditedPaths(state.toolCalls, [...changedPaths, ...carried]),
      // P10.9 (ticket 21, D2): `verification_verdict` fires inside
      // `runSessionGate`, which is where the outcome exists.
      events: booted.extensionHost.sink,
      executor: booted.executor,
      extensionHost: booted.extensionHost,
      startCommit: booted.bootArtifacts.gitHeadAtBoot,
      specialist: booted.extensionHost.getSpecialist(),
      // T232: a sealed session is verified in the seal's order.
      sealOrder: createSealOrder({
        cwd,
        ledgerPath,
        sessionId,
        specialist: booted.extensionHost.getSpecialist(),
        readOnly: sessionIsReadOnly(booted, config),
        closeWriters: () => booted.jobs.close(),
      }),
      onStart: (cmd) => opts.outcomeWrite(renderGateStart(cmd, gatePolicy.timeoutMs)),
    });
    gateOutcome = gate;
    // A skip is said too: a gate that silently did not run reads as one that passed.
    opts.outcomeWrite(renderGateOutcome(gate));
    if (gate.status === "recorded") {
      gateAnswered = true;
      gateGreen = gate.outcome === "success";
    }
  }

  // P4 T149: `session_end` after the gate, then the extensions' counters.
  // The reviewer (`lykos-reviewer`) runs from here now.
  await endExtensionSession(booted, {
    cwd,
    ledgerPath,
    sessionId,
    isChild: false,
    model: `${model.provider}/${model.id}`,
    state: loopResult.runState,
    edited,
    ...(gateOutcome !== undefined ? { gateOutcome } : {}),
    report: opts.outcomeWrite,
    ...(handedOn ? { handedOn: true } : {}),
  });

  if (loopResult.runState === "done" && booted.contextStrategy.active === "continue") {
    const predecessorDir = transcriptDir(ledgerPath, sessionId);
    const persistedTaskList = readTaskListFile(predecessorDir);
    const persistedTaskState = resumeTaskListState(persistedTaskList);
    const decision = decideContinuation({
      // T150: continuation is the active strategy, or this block is never reached.
      enabled: booted.contextStrategy.active === "continue",
      thresholdReached: booted.continuationState.requested,
      openItems: persistedTaskList !== null && hasOpenItems(persistedTaskState),
      gateGreen,
      continuationsUsed: opts.continuation?.index ?? 0,
      cap: config.continuation.max,
      fileChanged: gitStatus(cwd) !== booted.continuationState.gitStatusAtBoot,
      taskListMoved: booted.taskList.version > booted.continuationState.taskListVersionAtBoot,
    });
    if (decision.action === "continue") {
      const checkpoint = listCheckpoints({ cwd })[0];
      const gatePolicy = resolveGatePolicy(cwd, config.gate);
      const continuationIndex = (opts.continuation?.index ?? 0) + 1;
      const next = await openLedger(ledgerPath);
      let taskId: string | undefined = opts.continuation?.taskId ?? opts.taskId;
      let projectId: string | undefined = opts.continuation?.projectId ?? opts.projectId;
      try {
        const identity = next.db
          .prepare(`SELECT task_id, project_id FROM sessions WHERE id = ?`)
          .get(sessionId) as { task_id: string | null; project_id: string | null } | undefined;
        taskId = identity?.task_id ?? taskId;
        projectId = identity?.project_id ?? projectId;
      } finally {
        next.close();
      }
      const prompt = buildContinuationPrompt({
        predecessorSessionId: sessionId,
        continuationIndex,
        taskListPath: join(predecessorDir, "tasks.json"),
        taskList: persistedTaskState,
        checkpointRef: "refs/lykos/checkpoints",
        ...(checkpoint !== undefined ? { checkpointCommit: checkpoint.commit } : {}),
        ...(gatePolicy.command !== undefined ? { verificationCommand: gatePolicy.command } : {}),
        contextFiles: booted.frozenContextFiles.map((file) => ({ path: file.path, bytes: file.bytes })),
        ...(opts.continuation?.originalPrompt !== undefined
          ? { originalPrompt: opts.continuation.originalPrompt }
          : opts.loopResult.originalPrompt !== undefined
            ? { originalPrompt: opts.loopResult.originalPrompt }
            : {}),
      });
      opts.outcomeWrite(`lykos: context boundary reached; starting continuation ${continuationIndex}/${config.continuation.max}`);
      const continuation = {
        predecessorSessionId: sessionId,
        index: continuationIndex,
        prompt,
        originalPrompt: opts.continuation?.originalPrompt ?? opts.loopResult.originalPrompt ?? prompt,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      };
      opts.outcomeLineSource.close();
      return {
        status: "ok",
        sessionId,
        snapshot,
        continuation,
      };
    }
  }

  // T52.1: the session-end outcome block. AFTER ingest, because ingest is
  // what ends the row, and only for a session that ended normally -- an
  // abort or an error already has an outcome (`abandoned` / `fail`) that
  // `ingest.ts` wrote from what actually happened, and asking "did that
  // work?" about a run the user interrupted invites a wrong answer over a
  // right one the ledger already holds.
  if (loopResult.runState === "done" && opts.askOutcome === true && !gateAnswered && !handedOn) {
    await askSessionOutcome({
      sessionId,
      workspace: cwd,
      ledgerPath,
      lineSource: opts.outcomeLineSource,
      write: opts.outcomeWrite,
    });
  }
  opts.outcomeLineSource.close();

  if (loopResult.runState === "error") {
    return { status: "error", message: loopResult.sawError ?? "interactive session ended in error" };
  }
  return {
    status: "ok",
    sessionId,
    snapshot,
    ...(loopResult.resumeRequested ? { resumeRequested: true } : {}),
    ...(loopResult.resumeSessionId !== undefined ? { resumeSessionId: loopResult.resumeSessionId } : {}),
    ...(loopResult.forkRequested ? { forkRequested: true } : {}),
    ...(loopResult.forkAt !== undefined ? { forkAt: loopResult.forkAt } : {}),
    ...(loopResult.rewindRebuild !== undefined ? { rewindRebuild: loopResult.rewindRebuild } : {}),
    ...(loopResult.endNotice !== undefined ? { endNotice: loopResult.endNotice } : {}),
    ...(handedOn && edited
      ? { carriedEdits: sessionEditedPaths(state.toolCalls, [...sessionChangedPaths(cwd, booted.bootArtifacts.gitHeadAtBoot), ...carried]) }
      : {}),
    ...(loopResult.newRequested ? { newRequested: true } : {}),
    ...(loopResult.closeRequested ? { closeRequested: true } : {}),
  };
}

/**
 * T52.1's flow, extracted so `interactive.test.ts` can drive it against a
 * scripted `LineSource` and a temp ledger with no session and no terminal.
 *
 * The division of labour is `07-ui-and-hud.md` §1.1, unchanged by Phase 3.5:
 * `surface/outcome.ts` renders the question and parses the answer and touches no
 * ledger; `cli/verify.ts` runs the command and performs the single write.
 * Nothing here can produce `outcome_source = 'agent_claim'` -- it is not an
 * option on screen, and the ledger writer rejects the value outright.
 */
export async function askSessionOutcome(opts: {
  sessionId: string;
  workspace: string;
  ledgerPath: string;
  lineSource: LineSource;
  write: (text: string) => void;
  /** Overridable for tests; production derives it from the project's package.json. */
  suggestedCmd?: string | undefined;
}): Promise<void> {
  const suggested = opts.suggestedCmd !== undefined ? opts.suggestedCmd : suggestedVerificationCommand(opts.workspace);
  opts.write(
    renderOutcomePrompt({
      sessionId: opts.sessionId,
      ...(suggested !== undefined ? { suggestedCmd: suggested } : {}),
    }),
  );
  // Three attempts, then treat it as a skip. An unparseable answer should
  // not become an interrogation at the end of a session the user is trying
  // to leave, and a skip is a legitimate row.
  let choice = parseOutcomeAnswer(await opts.lineSource.next(), suggested);
  for (let attempt = 0; choice === null && attempt < 2; attempt++) {
    opts.write("lykos: answer c, y, n, or s (or type the command to run)");
    choice = parseOutcomeAnswer(await opts.lineSource.next(), suggested);
  }
  if (choice === null) choice = { kind: "skip" };

  const { runVerify } = await import("./verify-outcome.js");
  const result = await runVerify(opts.sessionId, {
    ledgerPath: opts.ledgerPath,
    cwd: opts.workspace,
    answer: choice,
  });
  opts.write(
    renderOutcomeResult(
      result.status === "recorded"
        ? {
            status: "recorded",
            outcome: result.outcome,
            outcomeSource: result.outcomeSource,
            ...(result.run !== undefined ? { exitCode: result.run.exitCode, cmd: result.run.cmd } : {}),
          }
        : result,
    ),
  );
}

/**
 * The command offered as the default, derived from the project rather than
 * from configuration: `npm test` when package.json declares a `test` script,
 * and nothing when it does not. No new config key -- a session-end block that
 * requires typing the command every time gets skipped every time, and a
 * config key nobody sets would have the same effect with more surface.
 */
export function suggestedVerificationCommand(workspace: string): string | undefined {
  return discoverGateCommand(workspace);
}
