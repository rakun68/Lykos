// Live transcript capture.
//
// The blocking task of Phase 4. Before it, the only writer of a transcript
// was `ledger/ingest.ts`, working from a TERMINAL snapshot: one JSON
// object describing a run that had already finished. That shape is right for
// the ledger — "one ledger, one ingest path" — and wrong for a transcript,
// for two reasons the phase cannot live with:
//
//  1. **It contains no user message.** The snapshot never carried one, so a
//     resume replaying it would rebuild a context holding the agent's tool
//     calls and its last sentence with none of the human side. That is a
//     summary wearing a conversation's clothes.
//  2. **A crashed session leaves nothing at all**, because the whole file
//     was written at ingest time — so "nothing Lykos ever runs is deleted"
//     was false for exactly the sessions most worth keeping.
//
// This module is the second source. The standalone agent runs in Lykos's own
// process, so there IS an event stream to read: `attach()` subscribes to the
// same `AgentSessionEvent`s the UI already renders and appends each one
// through the existing `TranscriptWriter`, one `appendFileSync` per line, so
// a SIGKILL mid-turn leaves every earlier line intact and parseable.
//
// What it deliberately does NOT do:
//
//  - **It is not a second ledger writer.** No `sessions` or `calls` row is
//    touched here; `ingestDelegateSnapshot()` remains the only writer of
//    both, and still runs at session end from the same snapshot it always
//    did. This owns the transcript file and nothing else.
//  - **It does not write `usage` events.** A `usage` line's whole purpose is
//    its `call_id` join back to the ledger's `calls` row, and that id does
//    not exist until ingest. Writing one here with a fabricated id would
//    break the only join the transcript has, so ingest still appends them at
//    session end — through THIS recorder's writer, so there is still exactly
//    one writer on the file.
//  - **It does not touch the delegate/MCP path**, which has no event stream
//    to read and keeps its snapshot-derived subset — labelled `snapshot`, so
//    the difference is recorded rather than silently smoothed over.
//
// Redaction: every event goes through `TranscriptWriter.append()`, which
// runs `redactValue()` before it writes. This module adds no path around it.

import { continueNotice } from "../loop/silent-stop.js";
import {
  TranscriptWriter,
  transcriptDir,
  writeSessionMeta,
  type CaptureMode,
  type RecoveryEvent,
  type ResumeEvent,
  type RedoEvent,
  type RewindEvent,
  type SessionMeta,
  type TranscriptEventInput,
} from "./transcript.js";
import type { ResumePlan } from "./interactive.js";
import { isFileChangingCall, resolveActualToolArgs } from "../tools/tool-call-name.js";
import { readLiveSnapshot, recordLiveTool, recordLiveTurns } from "../ledger/live.js";
import { SELF_COMPACT_NOTE_TYPE, type CompactionRecord } from "../loop/self-compact.js";
import { PRUNE_ENTRY_TYPE, prunePartialFromEntry } from "../loop/tool-result-prune.js";
import { SHAKE_ENTRY_TYPE, shakeRecordFromData } from "../loop/shake.js";
import { ReplyClock, replyModel } from "./reply-clock.js";

/** The subset of `AgentSession` this module needs — narrow so tests can drive it with a fake emitter. */
export interface EventSource {
  subscribe(listener: (event: unknown) => void): () => void;
}

/**
 * What `session/interactive.ts`'s loop calls. Deliberately an interface rather
 * than the class: the loop is tested against a scripted session with no
 * ledger directory at all, and must not be made to construct a real writer
 * to run.
 */
export interface TranscriptRecorder {
  /** T264: `typed`, the prompt as typed, when `text` (as sent) differs from it. T319: `automatic` for job-wake turns. */
  userMessage(text: string, typed?: string, opts?: { automatic?: boolean }): void;
  steer(text: string, mode?: "steer" | "follow_up"): void;
  answer(question: string, answer: string): void;
  intervention(action: string, detail?: string): void;
  /** T263: optional, so a test's recorder need not write rewinds. */
  rewind?(event: Omit<RewindEvent, "kind">): void;
  /** P5 #42: optional for the same reason. */
  redo?(event: Omit<RedoEvent, "kind">): void;
  /** A provider failure the run ended in; optional for the same reason. */
  error?(message: string): void;
}

interface AgentEventish {
  type?: string;
  toolCallId?: string;
  parentToolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  reason?: string;
  aborted?: boolean;
  assistantMessageEvent?: { type?: string; content?: string };
  message?: { role?: string; customType?: string; content?: unknown; provider?: string; model?: string };
}

/**
 * Owns one session's transcript file for the whole life of the session.
 *
 * Constructed at BOOT (not at ingest), which is what makes a crashed session
 * leave a readable directory behind: `meta.json` is written immediately, and
 * every event lands as it happens. `finalize()` — the hash — runs at session
 * end from ingest, so a session that dies never reaches it and its
 * `transcript_sha256` is legitimately NULL. That is a correct answer, not a
 * gap: `lykos doctor` distinguishes UNHASHED (the process died) from DAMAGED
 * (a hash is recorded and no longer matches), and only the second is a fault.
 */
/** T238: sessions whose process lost its parent; see `markCutOff`. */
const cutOffSessions = new WeakSet<object>();

/**
 * T238: the process running `session` lost its parent and is aborting it. A tool call still running then ends with
 * the abort's error ("Command aborted"), which says nothing true of what the call did; its result is not recorded, so
 * the call stays started with no result and a recovery replays it as `interrupted: outcome unknown`.
 */
export function markCutOff(session: object): void {
  cutOffSessions.add(session);
}

export class LiveTranscriptRecorder implements TranscriptRecorder {
  readonly captureMode: CaptureMode = "stream";
  readonly writer: TranscriptWriter;
  private toolCallNames = new Map<string, string>();
  /** T238: the session `markCutOff` names; once it is cut off, no tool result is written. */
  private cutOffKey: object | undefined;
  /** T146: each running call's arguments, so its result can say whether it changed a file. */
  private toolCallArgs = new Map<string, unknown>();
  /** P24 T312: each running nested call's parent id, carried onto its result. */
  private toolCallParents = new Map<string, string>();
  /** Times each reply and thinking block from the engine's events. */
  private readonly clock = new ReplyClock();
  /** T146: the next `turn_start`'s number — the same session-wide count the harness writes on checkpoints. T264: a resumed process continues it (`continues`). */
  private nextTurn = 0;
  /**
   * T264: the checkpoint turn `turn` started from (`LiveRewind.checkpointOf`). Engine tells the extensions of a
   * turn start before its subscribers, so the harness has taken it by the time this asks.
   */
  checkpointOf?: (turn: number) => string | undefined;
  /** T238: turns ended, written to `live.json` at each turn end. A resumed session continues its count. */
  private turnsEnded: number;

  constructor(
    readonly ledgerPath: string,
    readonly sessionId: string,
  ) {
    this.writer = new TranscriptWriter(ledgerPath, sessionId);
    this.turnsEnded = readLiveSnapshot(ledgerPath, sessionId)?.turns ?? 0;
  }

  /**
   * `:memory:` ledgers (every unit test that does not ask for a real path)
   * have no directory to write into — the same guard `live.ts` uses for
   * live.json and `ingest.ts` uses for its own writer.
   */
  static create(ledgerPath: string, sessionId: string): LiveTranscriptRecorder | undefined {
    if (ledgerPath === ":memory:") return undefined;
    return new LiveTranscriptRecorder(ledgerPath, sessionId);
  }

  /** Writes the session directory's `meta.json` at boot, so a session that never reaches ingest still describes itself. */
  writeMeta(meta: Omit<SessionMeta, "schemaVersion" | "sessionId" | "captureMode">): void {
    writeSessionMeta(this.ledgerPath, {
      schemaVersion: 2,
      sessionId: this.sessionId,
      captureMode: this.captureMode,
      ...meta,
    });
  }

  append(event: TranscriptEventInput): void {
    this.writer.append(event);
  }

  userMessage(text: string, typed?: string, opts?: { automatic?: boolean; id?: string }): void {
    this.append({
      kind: "user_message",
      text,
      ...(typed !== undefined && typed !== text ? { typed } : {}),
      ...(opts?.id !== undefined ? { id: opts.id } : {}),
      ...(opts?.automatic === true ? { automatic: true as const } : {}),
    });
  }

  steer(text: string, mode: "steer" | "follow_up" = "steer"): void {
    this.append({ kind: "steer", text, mode });
  }

  answer(question: string, answer: string): void {
    this.append({ kind: "answer", question, answer });
  }

  intervention(action: string, detail?: string): void {
    this.append({ kind: "intervention", action, ...(detail !== undefined ? { detail } : {}) });
  }

  /** T57: written before anything else on a resumed session, so the file explains itself from its first line. */
  resumeMarker(event: Omit<ResumeEvent, "kind">): void {
    this.append({ kind: "resume", ...event });
  }

  /**
   * T57/T266: what a session continuing `plan` writes before anything of its own. A fork first copies its
   * parent's active branch, each record at the time it was first written, so its transcript reads like a
   * resumed one: the conversation it continues, the marker, then this process. The parent's `usage` and
   * `outcome` lines are not copied: they are facts about the parent's calls and row, which stay the parent's.
   */
  continues(plan: ResumePlan): void {
    if (plan.firstTurn !== undefined) this.nextTurn = plan.firstTurn;
    for (const { ts_utc, turn_index: _turnIndex, ...event } of plan.fork?.records ?? []) {
      if (event.kind === "usage" || event.kind === "outcome") continue;
      this.writer.copyFrom(transcriptDir(this.ledgerPath, plan.fromSessionId), event as TranscriptEventInput, new Date(ts_utc));
    }
    this.resumeMarker({
      from: plan.fromSessionId,
      ...(plan.fork !== undefined ? { fork: plan.fork.turn !== undefined ? { turn: plan.fork.turn } : {} } : {}),
      events: plan.replayEvents,
      user_turns: plan.replayUserTurns,
      estimate_tokens: plan.estimateTokens,
      estimate_usd: plan.estimateUsd,
      price_version: plan.priceVersion,
      ...(plan.flags !== undefined ? { inherited_flags: plan.flags } : {}),
    });
    if (plan.recovery !== undefined) this.recovery(plan.recovery);
  }

  /** T263: a rewind of this live session, at the moment it happened. */
  rewind(event: Omit<RewindEvent, "kind">): void {
    this.append({ kind: "rewind", ...event });
  }

  /** P5 #42: a redo of this live session's undos. */
  redo(event: Omit<RedoEvent, "kind">): void {
    this.append({ kind: "redo", ...event });
  }

  /** T238: the working tree a resume found, after the marker and before the replay. */
  recovery(event: Omit<RecoveryEvent, "kind">): void {
    this.append({ kind: "recovery", ...event });
  }

  error(message: string): void {
    this.append({ kind: "error", message });
  }

  /** T238: ties the recorder to the session `markCutOff` is called with. */
  watchCutOff(session: object): void {
    this.cutOffKey = session;
  }

  finalize(): { path: string; sha256: string; bytes: number } {
    return this.writer.finalize();
  }

  /**
   * Subscribes to the agent's event stream. Returns the unsubscribe.
   *
   * The mapping is deliberately narrow — only events that are part of the
   * conversation are recorded. Streaming deltas (`text_delta`,
   * `thinking_delta`, `bash_execution_update`) are not: they are the same
   * bytes as the matching `*_end` event that follows, and appending them
   * would multiply the size of a permanent, never-deleted file for nothing.
   */
  attach(source: EventSource, compactionRecords?: () => ReadonlyArray<CompactionRecord>): () => void {
    let compactionRecordsBefore = 0;
    return source.subscribe((raw) => {
      const ev = raw as AgentEventish;
      const took = this.clock.observe(ev.type, ev.assistantMessageEvent?.type);
      switch (ev.type) {
        case "turn_start": {
          const turn = this.nextTurn++;
          const checkpoint = this.checkpointOf?.(turn);
          this.append({ kind: "turn_start", turn, ...(checkpoint !== undefined ? { checkpoint } : {}) });
          break;
        }
        case "turn_end":
          this.turnsEnded += 1;
          recordLiveTurns(this.ledgerPath, this.sessionId, this.turnsEnded);
          break;
        case "tool_execution_start": {
          if (ev.toolCallId && ev.toolName) this.toolCallNames.set(ev.toolCallId, ev.toolName);
          if (ev.toolCallId && ev.args !== undefined) this.toolCallArgs.set(ev.toolCallId, ev.args);
          if (ev.toolCallId && ev.parentToolCallId !== undefined) this.toolCallParents.set(ev.toolCallId, ev.parentToolCallId);
          this.append({
            kind: "tool_call",
            name: ev.toolName ?? "(unknown)",
            state: "running",
            ...(ev.toolCallId !== undefined ? { tool_call_id: ev.toolCallId } : {}),
            ...(ev.parentToolCallId !== undefined ? { parent_tool_call_id: ev.parentToolCallId } : {}),
            ...(ev.args !== undefined ? { args: ev.args } : {}),
          });
          if (ev.toolName !== undefined) recordLiveTool(this.ledgerPath, this.sessionId, ev.toolName);
          break;
        }
        case "tool_execution_end": {
          const name =
            ev.toolName ?? (ev.toolCallId ? this.toolCallNames.get(ev.toolCallId) : undefined) ?? "(unknown)";
          const args = ev.toolCallId ? this.toolCallArgs.get(ev.toolCallId) : undefined;
          const parentId = ev.parentToolCallId ?? (ev.toolCallId ? this.toolCallParents.get(ev.toolCallId) : undefined);
          if (ev.toolCallId) {
            this.toolCallNames.delete(ev.toolCallId);
            this.toolCallArgs.delete(ev.toolCallId);
            this.toolCallParents.delete(ev.toolCallId);
          }
          if (this.cutOffKey !== undefined && cutOffSessions.has(this.cutOffKey)) break;
          // T146: marked here, from the registry's one declaration, so
          // `lykos show` reads which turns changed files instead of working
          // it out again from tool names.
          const changed = !ev.isError && isFileChangingCall(name, args, ev.result);
          const target = changed ? resolveActualToolArgs(name, args) : undefined;
          const path =
            target !== null && typeof target === "object"
              ? ((target as { path?: unknown }).path ?? (target as { file_path?: unknown }).file_path)
              : undefined;
          const detailsPaths =
            changed && ev.result !== null && typeof ev.result === "object"
              ? (ev.result as { details?: { paths?: unknown } }).details?.paths
              : undefined;
          const paths =
            Array.isArray(detailsPaths) && detailsPaths.every((p) => typeof p === "string")
              ? (detailsPaths as string[])
              : undefined;
          this.append({
            kind: "tool_result",
            name,
            state: ev.isError ? "error" : "ok",
            ...(ev.toolCallId !== undefined ? { tool_call_id: ev.toolCallId } : {}),
            ...(parentId !== undefined ? { parent_tool_call_id: parentId } : {}),
            ...(ev.result !== undefined ? { result: ev.result } : {}),
            ...(changed ? { changes_files: true as const } : {}),
            ...(changed && typeof path === "string" ? { path } : {}),
            ...(paths !== undefined && paths.length > 0 ? { paths } : {}),
          });
          break;
        }
        case "message_update": {
          const inner = ev.assistantMessageEvent;
          if (!inner) break;
          // `final: false` is the truth on this path, and is what tells a
          // reader the difference between one turn's reply and the snapshot
          // path's single closing blob.
          if (inner.type === "text_end" && inner.content) {
            const by = replyModel(ev.message);
            this.append({
              kind: "assistant_message",
              text: inner.content,
              final: false,
              ...(by !== undefined ? { model: by } : {}),
              ...(took !== undefined ? { duration_ms: took } : {}),
            });
          } else if (inner.type === "thinking_end" && inner.content) {
            this.append({ kind: "thinking", text: inner.content, ...(took !== undefined ? { duration_ms: took } : {}) });
          }
          break;
        }
        case "message_end": {
          // T152: the self-compact note, returned after compaction. Its
          // second text block is the note itself, byte for byte.
          const m = ev.message;
          if (m?.role === "custom" && m.customType === SELF_COMPACT_NOTE_TYPE && Array.isArray(m.content)) {
            const blocks = m.content as Array<{ type?: string; text?: string }>;
            const note = blocks[blocks.length - 1]?.text;
            if (typeof note === "string") this.append({ kind: "self_compact_note", note });
          }
          break;
        }
        case "entry_appended": {
          const entry = (ev as { entry?: { customType?: string; data?: unknown } }).entry;
          const notice = continueNotice(entry);
          if (notice !== undefined) this.append({ kind: "error", message: notice });
          if (entry?.customType === SHAKE_ENTRY_TYPE) {
            // T193: a `lykos-shake` record, as the transcript line a replay reads.
            const shake = shakeRecordFromData(entry.data);
            if (shake !== undefined) {
              this.append({ kind: "shake", tool_call_ids: shake.tool_call_ids, tokens_saved: shake.tokens_saved });
            }
            break;
          }
          // T188: a `lykos-prune` record, likewise.
          if (entry?.customType !== PRUNE_ENTRY_TYPE) break;
          const d = prunePartialFromEntry(entry.data);
          if (d.entries === undefined) break;
          this.append({
            kind: "prune",
            entries: d.entries.map((e) => ({ tool_call_id: e.id, notice: e.kind })),
            ...(d.tokens_saved !== undefined ? { tokens_saved: d.tokens_saved } : {}),
            ...(d.reason !== undefined ? { reason: d.reason } : {}),
          });
          break;
        }
        case "compaction_start":
          compactionRecordsBefore = compactionRecords?.().length ?? 0;
          this.append({ kind: "compaction", phase: "start", ...(ev.reason ? { reason: ev.reason } : {}) });
          break;
        case "compaction_end": {
          const resolved = resolveCompactionEnd(ev, compactionRecords?.().slice(compactionRecordsBefore) ?? []);
          this.append({
            kind: "compaction",
            phase: "end",
            ...(ev.reason ? { reason: ev.reason } : {}),
            ...(resolved.aborted ? { aborted: true } : ev.aborted !== undefined ? { aborted: false } : {}),
            ...(resolved.summary !== undefined ? { summary: resolved.summary } : {}),
            ...(resolved.error !== undefined ? { error: resolved.error } : {}),
          });
          break;
        }
        default:
          break;
      }
    });
  }
}

/** The summary a successful compaction's result carries, when it carries one. */
export function compactionSummary(result: unknown): string | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const summary = (result as { summary?: unknown }).summary;
  return typeof summary === "string" && summary.length > 0 ? summary : undefined;
}

/** Engine's post-compaction message token estimate, when `compaction_end.result` carries one (CMP-6). */
export function compactionEstimatedTokensAfter(result: unknown): number | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const tokens = (result as { estimatedTokensAfter?: unknown }).estimatedTokensAfter;
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? tokens : undefined;
}

export interface ResolvedCompactionEnd {
  aborted: boolean;
  summary?: string;
  error?: string;
  /** Post-compaction token estimate from Engine's result or a shake record (CMP-6). */
  estimatedTokensAfter?: number;
  /** True when the estimate came from a shake (Engine's `getContextUsage` still reflects pre-shake). */
  fromShake?: boolean;
}

/**
 * Normalizes Engine's `compaction_end` against any `lykos-self-compact` record written during that compaction (CMP-7).
 * A shake works by cancelling Engine's compaction (`aborted: true`), so without checking the shake record a
 * successful shake would be reported as "Compaction cancelled".
 */
export function resolveCompactionEnd(
  ev: { aborted?: boolean; result?: unknown; errorMessage?: string },
  addedRecords: ReadonlyArray<CompactionRecord>,
): ResolvedCompactionEnd {
  if (ev.aborted === true) {
    const last = addedRecords[addedRecords.length - 1];
    if (last?.method === "shake" && last.result === "ok") {
      const summary =
        last.tokens_before !== null && last.tokens_after !== null
          ? `Shook out old tool results (~${Math.max(0, last.tokens_before - last.tokens_after).toLocaleString("en-US")} tokens saved, ~${last.tokens_after.toLocaleString("en-US")} remaining, estimated)`
          : "Shook out old tool results";
      return {
        aborted: false,
        summary,
        ...(last.tokens_after !== null ? { estimatedTokensAfter: last.tokens_after, fromShake: true } : {}),
      };
    }
    if (last?.method === "shake" && last.result === "failed") {
      return { aborted: false, error: last.error ?? "shake dropped nothing" };
    }
    return { aborted: true };
  }
  const summary = compactionSummary(ev.result);
  const estimatedTokensAfter = compactionEstimatedTokensAfter(ev.result);
  return {
    aborted: false,
    ...(summary !== undefined ? { summary } : {}),
    ...(ev.errorMessage !== undefined ? { error: ev.errorMessage } : {}),
    ...(estimatedTokensAfter !== undefined ? { estimatedTokensAfter } : {}),
  };
}
