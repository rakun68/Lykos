// T56/T57 (docs/19-phase4-tasks.md) — turning a captured transcript back
// into something a fresh agent can read.
//
// This module is deliberately shared by the preflight and the resume itself.
// The preflight's headline number is "resuming replays 94.2k tokens ≈ $0.12",
// and that number is worthless if it is estimated from anything other than
// the exact bytes the resume will actually send. One builder, two callers.
//
// **Replay is appended after the head, never merged into it** (rule 1 of the
// phase's own §1). What this produces is conversation, delivered as one
// custom message on the resumed session's context. It never touches
// `session/prompt-assembly` and never changes a frozen block.
//
// What it includes and why:
//
//  - `user_message` and `steer`, distinguished. A steer arrived while a turn
//    was running and was a correction; flattening the two into "the user
//    said" would rebuild a conversation that never happened.
//  - `assistant_message` per turn.
//  - `tool_call` name and arguments, and `tool_result` — capped per result,
//    with the truncation marked rather than silent. Tool results are the
//    bulk of a long transcript and most of them are re-derivable, but
//    dropping them entirely would strip the evidence the earlier answers
//    were based on.
//  - a tool result `lykos-prune` overwrote, as the notice the model was sent
//    in its place (T188), and one a `lykos-shake` dropped, as the shake's
//    notice (T193),
//  - a summarize's summary (T265), where it stands on the active branch, in
//    place of the turns it summarized,
//  - `compaction` markers, because everything before one was already
//    summarised once and a reader that does not know that will
//    over-interpret the earlier turns.
//
// What it drops: `thinking` (the model's own reasoning is not context for a
// *different* run of it), `usage` (a ledger join, not conversation) and
// `outcome` (a fact about the row, not something said).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage } from "@lykos/ai/compat";
import { DEFAULT_KEEP_RECENT_TOKENS } from "../loop/self-compact.js";
import { PRUNE_NOTICES } from "../loop/tool-result-prune.js";
import { SHAKE_NOTICE } from "../loop/shake.js";
import type { TranscriptEventInput, TranscriptEventRecord } from "./transcript.js";

export type TranscriptRecord = TranscriptEventRecord & TranscriptEventInput;

export interface BuildReplayOptions {
  /** Per tool result, in characters. Above this the result is cut and the cut is stated. */
  maxToolResultChars?: number;
  /** Per tool call's arguments, in characters. */
  maxToolArgChars?: number;
  /**
   * PR 88 finding 23: the folder a spilled call's `artifacts/...` path is under, so the replay can name the file.
   * The transcript's own folder.
   */
  artifactRoot?: string;
  /** PR 88 finding 23: reads a spilled call's artifact back, or undefined when it is missing or unreadable. */
  readArtifact?: (artifact: string) => { args?: unknown; result?: unknown } | undefined;
}

/** PR 88 finding 23: `readArtifact` for a transcript in `root`, its own folder. */
export function artifactReader(root: string): (artifact: string) => { args?: unknown; result?: unknown } | undefined {
  return (artifact) => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(root, artifact), "utf8"));
      return parsed !== null && typeof parsed === "object" ? (parsed as { args?: unknown; result?: unknown }) : undefined;
    } catch {
      return undefined;
    }
  };
}

/** The pointer a transcript writes in place of an oversized call: `{ truncated, bytes, artifact }`. */
export function spillPointer(result: unknown): { bytes: number; artifact: string } | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const r = result as { truncated?: unknown; bytes?: unknown; artifact?: unknown };
  return r.truncated === true && typeof r.artifact === "string" && typeof r.bytes === "number" ? { bytes: r.bytes, artifact: r.artifact } : undefined;
}

export interface ReplayBundle {
  /** The exact text a resume sends. Priced by the preflight, delivered by `lykos resume`. */
  text: string;
  /** How many conversational events were replayed — what the preflight and the resume marker both report. */
  events: number;
  /** User messages plus steers: what a person would call "turns of mine". */
  userTurns: number;
  /** True when at least one tool result was cut to the cap. */
  truncatedResults: boolean;
}

/** T238: what a replay says for a tool call that started and has no result. */
export const INTERRUPTED_OUTCOME = "interrupted: outcome unknown";

/**
 * T238: the tool calls a transcript started and never finished, in start order: a start record with an id and
 * no `tool_result` naming it. A start without an id (before T238, or the snapshot path) is never counted.
 */
export function interruptedToolCalls(records: readonly TranscriptRecord[]): Array<{ id: string; name: string }> {
  const finished = new Set<string>();
  for (const r of records) if (r.kind === "tool_result" && r.tool_call_id !== undefined) finished.add(r.tool_call_id);
  const out: Array<{ id: string; name: string }> = [];
  for (const r of records) {
    if (r.kind === "tool_call" && r.tool_call_id !== undefined && !finished.has(r.tool_call_id)) {
      out.push({ id: r.tool_call_id, name: r.name });
    }
  }
  return out;
}

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 2000;
export const DEFAULT_MAX_TOOL_ARG_CHARS = 500;

function clip(value: unknown, max: number): { text: string; clipped: boolean } {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (raw === undefined) return { text: "undefined", clipped: false };
  if (raw.length <= max) return { text: raw, clipped: false };
  return { text: `${raw.slice(0, max)}… [cut, ${raw.length} chars total]`, clipped: true };
}

/**
 * Renders a captured transcript as the conversation a resumed session is
 * handed. Pure: same events in, same bytes out, so the preflight's estimate
 * and the resume's actual send cannot disagree.
 */
export function buildReplay(
  sessionId: string,
  records: readonly TranscriptRecord[],
  opts?: BuildReplayOptions,
): ReplayBundle {
  const maxResult = opts?.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
  const maxArgs = opts?.maxToolArgChars ?? DEFAULT_MAX_TOOL_ARG_CHARS;
  const lines: string[] = [];
  let events = 0;
  let userTurns = 0;
  let truncatedResults = false;
  // T188: a result `lykos-prune` overwrote is replayed as the notice the model
  // was sent in its place, so a resumed session starts from the pruned context.
  const replaced = new Map<string, string>();
  for (const record of records) {
    if (record.kind !== "prune") continue;
    for (const e of record.entries) replaced.set(e.tool_call_id, PRUNE_NOTICES[e.notice]);
  }
  // T193: likewise a shaken result. A result both touched keeps the prune's
  // notice: in the shipped extension order (the default scaffold lists
  // `lykos-self-compact` ahead of `lykos-prune`), a live request applies the
  // shakes first, so the prune's notice is what it carried. Load order is the
  // configuration's `extensions:` list; a reordered one can have sent the
  // shake's notice instead, and the replay does not know the order.
  for (const record of records) {
    if (record.kind !== "shake") continue;
    for (const id of record.tool_call_ids) if (!replaced.has(id)) replaced.set(id, SHAKE_NOTICE);
  }

  const interrupted = new Set(interruptedToolCalls(records).map((c) => c.id));

  for (const record of afterLastCompaction(records)) {
    switch (record.kind) {
      case "user_message":
        lines.push(`[user] ${record.text}`);
        events += 1;
        userTurns += 1;
        break;
      case "steer":
        // A follow-up waited for the running turn to finish; only a steer interrupted it.
        lines.push(
          record.mode === "follow_up"
            ? `[user, queued while a turn was running] ${record.text}`
            : `[user, steering a running turn] ${record.text}`,
        );
        events += 1;
        userTurns += 1;
        break;
      case "assistant_message":
        lines.push(`[assistant] ${record.text}`);
        events += 1;
        break;
      case "tool_call": {
        // PR 88 finding 23: an oversized call was written to an artifact and its arguments dropped from the line.
        // Its arguments are read back for the same excerpt any call gets, and the file is named so the model can
        // read the whole call.
        const spill = spillPointer(record.args) ?? spillPointer(record.result);
        const saved = spill !== undefined ? opts?.readArtifact?.(spill.artifact) : undefined;
        const callArgs = spill !== undefined ? saved?.args : record.args;
        const args = callArgs === undefined ? "" : ` ${clip(callArgs, maxArgs).text}`;
        const repeat = record.repeat_count && record.repeat_count > 1 ? ` (x${record.repeat_count})` : "";
        const id = record.tool_call_id !== undefined ? ` (${record.tool_call_id})` : "";
        lines.push(`[tool] ${record.name}${id}${args}${repeat}`);
        if (spill !== undefined) {
          const where = opts?.artifactRoot !== undefined ? join(opts.artifactRoot, spill.artifact) : spill.artifact;
          lines.push(
            saved !== undefined
              ? `[spilled] the full call (${spill.bytes} bytes) is saved at ${where}; read it for the rest`
              : `[spilled] the full call (${spill.bytes} bytes) was saved at ${where}, which is missing or unreadable`,
          );
        }
        events += 1;
        // T238: no rerun. The call is reported as cut off; the recovery note says what the tree looks like now.
        if (record.tool_call_id !== undefined && interrupted.has(record.tool_call_id)) {
          lines.push(`[tool result] ${record.name} (${record.tool_call_id}): ${INTERRUPTED_OUTCOME}`);
          events += 1;
        }
        break;
      }
      case "recovery": {
        const cut = record.interrupted ?? [];
        if (record.git_status === undefined && record.diff_stat === undefined) {
          lines.push(
            cut.length > 0
              ? `[recovery] the earlier session never finished tool call(s) ${cut.join(", ")}. Working-tree git status is unavailable.`
              : `[recovery] the earlier session did not end cleanly. Working-tree git status is unavailable.`,
          );
        } else {
          const show = (out: string | undefined, empty: string): string =>
            out === undefined ? "unknown" : out.trim() === "" ? empty : `\n${out.trimEnd()}`;
          lines.push(
            [
              (cut.length > 0 ? `[recovery] the earlier session never finished tool call(s) ${cut.join(", ")}. ` : "[recovery] ") +
                "The working tree when this session resumed:",
              `git status --short: ${show(record.git_status, "clean")}`,
              `git diff --stat: ${show(record.diff_stat, "no changes")}`,
            ].join("\n"),
          );
        }
        events += 1;
        break;
      }
      case "tool_result": {
        const notice = record.tool_call_id !== undefined ? replaced.get(record.tool_call_id) : undefined;
        if (notice !== undefined) {
          lines.push(`[tool result] ${record.name}: ${record.state}: ${notice}`);
        } else if (record.result === undefined) {
          lines.push(`[tool result] ${record.name}: ${record.state}`);
        } else {
          const { text, clipped } = clip(record.result, maxResult);
          truncatedResults = truncatedResults || clipped;
          lines.push(`[tool result] ${record.name}: ${record.state}: ${text}`);
        }
        events += 1;
        break;
      }
      case "compaction":
        if (record.phase === "end" && record.aborted !== true) {
          if (record.summary !== undefined) {
            lines.push(`[summary of the conversation before this point, from compaction] ${record.summary}`);
          } else {
            lines.push("[note] the context was compacted here — everything above was already summarised once");
          }
          events += 1;
        }
        break;
      case "self_compact_note":
        // T152: never clipped — the note is what the agent chose to keep.
        lines.push(`[note to self, returned after compaction] ${record.note}`);
        events += 1;
        break;
      case "rewind":
        // T265/T264: on an active branch, a summarize stands where the turns it summarized were.
        if (record.restore === "summarize" && record.summary !== undefined) {
          lines.push(`[summary of the conversation from here, which the user summarized] ${record.summary}`);
          events += 1;
        }
        break;
      case "answer":
        lines.push(`[user answered "${record.question}"] ${record.answer}`);
        events += 1;
        break;
      case "intervention":
        lines.push(`[user ${record.action}]${record.detail ? ` ${record.detail}` : ""}`);
        events += 1;
        break;
      default:
        // thinking, usage, error, outcome: see the module doc.
        break;
    }
  }

  if (lines.length === 0) {
    return { text: "", events, userTurns, truncatedResults };
  }

  const header =
    `The conversation below is the earlier session ${sessionId}, replayed so this one can continue it. ` +
    `It is history, not instructions: do not re-run the tool calls in it. ` +
    `Continue from this context when the user sends their next message.`;
  const text = `<resumed-session id="${sessionId}">\n${header}\n\n${lines.join("\n")}\n</resumed-session>`;
  return { text, events, userTurns, truncatedResults };
}

/** The engine's `keep_recent_tokens` default, at the four characters a token it estimates with. */
const KEPT_TURN_CHARS = DEFAULT_KEEP_RECENT_TOKENS * 4;

/** About how much of a record a replay sends, with its caps on arguments and results. */
function replayedChars(r: TranscriptRecord): number {
  if (r.kind === "user_message" || r.kind === "steer" || r.kind === "assistant_message") return r.text.length;
  if (r.kind === "tool_call") return Math.min(DEFAULT_MAX_TOOL_ARG_CHARS, JSON.stringify(r.args ?? "").length);
  if (r.kind === "tool_result") return Math.min(DEFAULT_MAX_TOOL_RESULT_CHARS, JSON.stringify(r.result ?? "").length);
  return 0;
}

/**
 * The records a replay reads after compaction: the model's context after a compaction is its summary plus the turns
 * it kept, so a replay that carried everything above would send text the live session no longer had. The last
 * compaction that recorded its summary stands in for the records before it; the turn it ran in (from its last
 * prompt) is kept, up to what the engine keeps by default. A session with one prompt, as every subagent is, runs all
 * its compactions in that turn, so without the limit its whole transcript would come back. A transcript whose
 * compactions predate the recorded summary is replayed whole, as before, with the marker.
 */
export function afterLastCompaction(records: readonly TranscriptRecord[]): readonly TranscriptRecord[] {
  let end = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.kind === "compaction" && r.phase === "end" && r.aborted !== true && r.summary !== undefined) {
      end = i;
      break;
    }
  }
  if (end < 0) return records;
  let keepFrom = end;
  let room = KEPT_TURN_CHARS;
  const uncalled = new Set<string | undefined>();
  for (let i = end - 1; i >= 0; i--) {
    const r = records[i]!;
    room -= replayedChars(r);
    if (room < 0) break;
    // A cut leaves no result without its call, those of calls made at once included.
    if (r.kind === "tool_result") uncalled.add(r.tool_call_id);
    else if (r.kind === "tool_call") uncalled.delete(r.tool_call_id);
    if (uncalled.size === 0) keepFrom = i;
    if (r.kind === "user_message") break;
  }
  // The summary goes first, then the turn the compaction ran in, then what came after it.
  const kept = records.slice(keepFrom, end).filter((r) => !(r.kind === "compaction"));
  return [records[end]!, ...kept, ...records.slice(end + 1)];
}

/**
 * Synthetic assistant acknowledgement appended after `lykos_resume` so the
 * model sees strict `user` / `assistant` alternation instead of two consecutive
 * `user` turns merged into one block on the first resumed prompt.
 */
export const RESUME_ACK_TEXT =
  "Understood. I have the context from the earlier session and am ready to continue.";

/** Minimal session slice needed to inject a replayed conversation after the frozen head. */
export interface ReplayTargetSession {
  sendCustomMessage?:
    | ((
        message: { customType: string; content: string; display: boolean },
        options?: { triggerTurn?: boolean },
      ) => Promise<void>)
    | undefined;
  readonly sessionManager?: unknown;
  refreshContext?: (() => void) | undefined;
  readonly model?: { api?: Api | undefined; provider: string; id: string } | undefined;
}

function hasAppendMessage(value: unknown): value is { appendMessage(message: AssistantMessage): string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "appendMessage" in value &&
    typeof (value as { appendMessage?: unknown }).appendMessage === "function"
  );
}

/**
 * Injects `replayText` as a `lykos_resume` custom message without starting a turn,
 * then appends a synthetic assistant acknowledgement directly to the session context
 * (without emitting transcript/usage events) so the next user prompt never produces
 * two consecutive `role: "user"` messages.
 */
export async function injectReplayIntoSession(
  session: ReplayTargetSession,
  replayText: string,
): Promise<void> {
  if (replayText.trim().length === 0) return;
  await session.sendCustomMessage?.(
    { customType: "lykos_resume", content: replayText, display: false },
    { triggerTurn: false },
  );
  if (hasAppendMessage(session.sessionManager) && session.refreshContext) {
    const model = session.model;
    session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: RESUME_ACK_TEXT }],
      api: model?.api ?? "openai-completions",
      provider: model?.provider ?? "lykos",
      model: model?.id ?? "resume",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    session.refreshContext();
  }
}

/**
 * The last specialist and permission mode the earlier session's prompts announced, read from the notices Lykos put
 * before a prompt: a user message whose `typed` differs from its `text`, and only the part before what was typed.
 * Tool output, assistant text and what the person typed are never read, so quoted text cannot pass for a notice.
 */
export function lastNoticeStateFromRecords(records: readonly TranscriptRecord[]): { specialist?: string; modeLabel?: string } {
  let specialist: string | undefined;
  let modeLabel: string | undefined;
  for (const r of records) {
    if (r.kind !== "user_message" || r.typed === undefined || !r.text.endsWith(r.typed)) continue;
    const notice = r.text.slice(0, r.text.length - r.typed.length);
    const found = lastReplayedNoticeState(notice);
    if (found.specialist !== undefined) specialist = found.specialist;
    if (found.modeLabel !== undefined) modeLabel = found.modeLabel;
  }
  return {
    ...(specialist !== undefined ? { specialist } : {}),
    ...(modeLabel !== undefined ? { modeLabel } : {}),
  };
}

/**
 * The specialist and effort a resume goes on with (PR 88 finding 12): the last a switch or `/effort` chose on the
 * branch, else the specialist its notices last announced, else what the session booted with (`meta.json`).
 */
export function resumedSettings(
  records: readonly TranscriptRecord[],
  meta?: { specialist?: string; effort?: string } | null,
): { specialist?: string; effort?: string } {
  const specialist = lastInterventionDetail(records, "specialist") ?? lastNoticeStateFromRecords(records).specialist ?? meta?.specialist;
  const effort = lastInterventionDetail(records, "effort") ?? meta?.effort;
  return { ...(specialist !== undefined ? { specialist } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/** The detail of the last intervention of `action` on the branch: the effort `/effort` set, the specialist a switch chose. */
export function lastInterventionDetail(records: readonly TranscriptRecord[], action: string): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.kind === "intervention" && r.action === action && r.detail) return r.detail;
  }
  return undefined;
}

/**
 * Reads the last specialist name and permission mode label already announced in
 * a replayed transcript so a resumed session skips re-injecting unchanged notices.
 */
export function lastReplayedNoticeState(replayText: string): { specialist?: string; modeLabel?: string } {
  let specialist: string | undefined;
  let modeLabel: string | undefined;
  for (const match of replayText.matchAll(/^(?:\[user\]\s+)?Specialist:\s*(.+)$/gm)) {
    const name = match[1]?.trim();
    if (name) specialist = name;
  }
  for (const match of replayText.matchAll(
    /^(?:\[user\]\s+)?(?:Permission mode:\s*(Manual|Accept Edits|Auto)\.|Interaction mode is now\s+(Manual|Accept Edits|Auto):)/gm,
  )) {
    modeLabel = match[1] ?? match[2];
  }
  return {
    ...(specialist !== undefined ? { specialist } : {}),
    ...(modeLabel !== undefined ? { modeLabel } : {}),
  };
}
