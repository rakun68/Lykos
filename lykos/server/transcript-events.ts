/**
 * Transcript records as the events a live session sends for them (`event-ui.ts`): how a watched session (P5 #51)
 * and a resumed one show the conversation the archive holds.
 */
import type { TranscriptRecord } from "../session/replay.js";
import { activeBranch, lastAnsweredModel } from "../session/active-branch.js";
import { INTERRUPTED_OUTCOME, interruptedToolCalls, resumedSettings, spillPointer } from "../session/replay.js";
import { readSessionMeta, readTranscript, readTranscriptYielding, transcriptFilePath } from "../session/transcript.js";
import { toolSummary } from "../surface/tool-line.js";
import { toolEndData } from "./event-ui.js";
import type { EventData } from "./protocol.js";

/**
 * Emits all events for an already-computed active branch, assigning deterministic `turn:<n>` fallback prompt ids
 * to legacy user_message records that predate BFR-15's stored `id`.
 */
export function emitBranch(branch: readonly TranscriptRecord[], emit: (data: EventData) => void): void {
  for (const _ of branchSteps(branch, emit)) {
    // All at once.
  }
}

/** `emitBranch`, stopping after each record. */
function* branchSteps(branch: readonly TranscriptRecord[], emit: (data: EventData) => void): Generator<void> {
  const latest = new Map<number, number>();
  branch.forEach((r, i) => {
    if (r.kind === "turn_start") latest.set(r.turn, i);
  });
  const legacyIds = new Map<number, string>();
  let pendingIndex: number | undefined;
  branch.forEach((r, i) => {
    if (r.kind === "user_message") {
      pendingIndex = r.automatic === true ? undefined : i;
    } else if (r.kind === "turn_start" && pendingIndex !== undefined) {
      if (latest.get(r.turn) === i) {
        const msg = branch[pendingIndex]!;
        if (msg.kind === "user_message" && msg.id === undefined) legacyIds.set(pendingIndex, `turn:${r.turn}`);
      }
      pendingIndex = undefined;
    }
  });
  const events = new TranscriptEvents(emit);
  for (const [i, r] of branch.entries()) {
    events.record(r, legacyIds.get(i));
    yield;
  }
  events.endTurn();
  events.endInterrupted(branch);
}

/** What a session's resume goes on with: the model the last reply on its branch names, and the specialist and effort. */
export interface HistorySettings {
  model?: string;
  specialist?: string;
  effort?: string;
}

export interface LoadedHistory {
  events: EventData[];
  settings: HistorySettings;
}

/**
 * An archived session's conversation, as its resume would show it (the active branch, without the turns a rewind
 * undid), read from its transcript file. Returns false when there is no transcript to read.
 */
export function emitHistory(ledgerPath: string, sessionId: string, emit: (data: EventData) => void): false | HistorySettings {
  let records: TranscriptRecord[];
  try {
    records = readTranscript(transcriptFilePath(ledgerPath, sessionId)).events as TranscriptRecord[];
  } catch {
    return false;
  }
  const branch = activeBranch(records);
  emitBranch(branch, emit);
  return settingsOf(branch, ledgerPath, sessionId);
}

/** `emitHistory` for the engine server, which must keep the other tabs' events going while it reads a long one. */
export async function loadHistory(ledgerPath: string, sessionId: string): Promise<LoadedHistory | undefined> {
  let records: TranscriptRecord[];
  try {
    records = (await readTranscriptYielding(transcriptFilePath(ledgerPath, sessionId))).events as TranscriptRecord[];
  } catch {
    return undefined;
  }
  const branch = activeBranch(records);
  const events: EventData[] = [];
  await inSlices(branchSteps(branch, (data) => events.push(data)));
  return { events, settings: settingsOf(branch, ledgerPath, sessionId) };
}

/** Runs the steps a few milliseconds at a time, with everything else that waits in between. */
export async function inSlices(steps: Iterator<void>): Promise<void> {
  let until = performance.now() + SLICE_MS;
  while (steps.next().done !== true) {
    if (performance.now() < until) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    until = performance.now() + SLICE_MS;
  }
}

const SLICE_MS = 8;

function settingsOf(branch: readonly TranscriptRecord[], ledgerPath: string, sessionId: string): HistorySettings {
  const model = lastAnsweredModel(branch);
  return { ...(model !== undefined ? { model } : {}), ...resumedSettings(branch, readSessionMeta(ledgerPath, sessionId)) };
}

export class TranscriptEvents {
  private assistantOpen = false;
  private toolSeq = 0;
  /** Calls of a transcript from before calls had ids, whose result has not come. */
  private readonly unnamed: Array<{ toolId: string; name: string }> = [];
  /** Each open tool call's arguments, until its result: an edit's diff is read from them. */
  private readonly args = new Map<string, unknown>();
  /** Each open tool call's start time and parent, for the end's duration and nesting. */
  private readonly starts = new Map<string, { at: number | undefined; parentId: string | undefined }>();
  /** Compaction starts without a matching end yet; closed by `endInterrupted` for finished archives. */
  private openCompactions = 0;

  constructor(private readonly emit: (data: EventData) => void) {}

  /** The call a result without an id belongs to: the oldest open one of its tool. */
  private takeUnnamed(name: string): string | undefined {
    const at = this.unnamed.findIndex((c) => c.name === name);
    return at === -1 ? undefined : this.unnamed.splice(at, 1)[0]!.toolId;
  }

  endTurn(): void {
    if (this.assistantOpen) this.emit({ type: "message.end" });
    this.assistantOpen = false;
  }

  /**
   * A finished archive's tool calls that never got a result end as the replay says they did: interrupted, outcome
   * unknown. Not for a session still running (a watched one), whose open calls are still working.
   */
  endInterrupted(records: readonly TranscriptRecord[]): void {
    for (const { id, name } of interruptedToolCalls(records)) {
      const parentId = this.starts.get(id)?.parentId;
      this.starts.delete(id);
      this.args.delete(id);
      this.emit({ type: "tool.end", toolId: id, name, ok: false, preview: INTERRUPTED_OUTCOME, ...(parentId !== undefined ? { parentId } : {}) });
    }
    while (this.openCompactions > 0) {
      this.openCompactions -= 1;
      this.emit({ type: "compaction", phase: "end", error: "Compaction did not finish" });
    }
  }

  record(r: TranscriptRecord, fallbackPromptId?: string): void {
    switch (r.kind) {
      case "user_message": {
        this.endTurn();
        // BFR-15: automatic job-wake turns are not rewind/fork points, so they carry no promptId.
        const promptId = r.automatic === true ? undefined : (r.id ?? fallbackPromptId);
        this.emit({ type: "message.user", text: r.typed ?? r.text, ...(promptId !== undefined ? { promptId } : {}) });
        return;
      }
      case "steer":
        // As the live session showed it: a steer as the person's line, a follow-up as queued.
        // Steers are not rewind/fork points, so they carry no promptId.
        this.endTurn();
        this.emit(r.mode === "steer" ? { type: "message.user", text: r.text } : { type: "message.followup", text: r.text });
        return;
      case "turn_start":
        this.endTurn();
        return;
      case "thinking":
        this.emit({ type: "thinking.delta", text: r.text });
        this.emit({ type: "thinking.end", ...(r.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}) });
        return;
      case "assistant_message":
        this.emit({ type: "message.delta", text: r.text });
        this.assistantOpen = false;
        this.emit({
          type: "message.end",
          ...(r.model !== undefined ? { model: r.model } : {}),
          ...(r.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}),
        });
        return;
      case "tool_call": {
        this.endTurn();
        const toolId = r.tool_call_id ?? `tool-${++this.toolSeq}`;
        // One that only started has no result, or had its large arguments spilled where a result goes.
        if (r.tool_call_id === undefined && (r.result === undefined || r.state === "running")) this.unnamed.push({ toolId, name: r.name });
        // Arguments kept in a file of their own are not shown: the pointer to it is not what the call was given.
        const args = spillPointer(r.args) === undefined ? r.args : undefined;
        this.args.set(toolId, args);
        const at = Date.parse(r.ts_utc);
        this.starts.set(toolId, { at: Number.isNaN(at) ? undefined : at, parentId: r.parent_tool_call_id });
        this.emit({
          type: "tool.start",
          toolId,
          name: r.name,
          summary: toolSummary(r.name, args),
          args: args ?? null,
          ...(r.parent_tool_call_id !== undefined ? { parentId: r.parent_tool_call_id } : {}),
        });
        return;
      }
      case "tool_result": {
        const toolId = r.tool_call_id ?? this.takeUnnamed(r.name) ?? `tool-${this.toolSeq}`;
        const args = this.args.get(toolId);
        this.args.delete(toolId);
        const start = this.starts.get(toolId);
        this.starts.delete(toolId);
        const end = Date.parse(r.ts_utc);
        const durationMs = start?.at !== undefined && !Number.isNaN(end) ? Math.max(0, end - start.at) : undefined;
        const parentId = r.parent_tool_call_id ?? start?.parentId;
        this.emit(
          toolEndData(toolId, r.name, args, r.result, r.state === "error", {
            ...(parentId !== undefined ? { parentId } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          }),
        );
        return;
      }
      case "compaction":
        if (r.phase === "start") this.openCompactions += 1;
        else if (r.phase === "end" && this.openCompactions > 0) this.openCompactions -= 1;
        this.emit({
          type: "compaction",
          phase: r.phase,
          ...(r.aborted === true ? { aborted: true } : {}),
          ...(r.error !== undefined ? { error: r.error } : {}),
          ...(r.summary !== undefined ? { summary: r.summary } : {}),
        });
        return;
      case "rewind":
        // A summarize stays on the active branch in place of the turns it cut: show what the model is sent there.
        if (r.restore === "summarize" && r.summary !== undefined) {
          this.endTurn();
          this.emit({ type: "system", text: `summary of the earlier conversation:
${r.summary}` });
        }
        return;
      case "error":
        this.emit({ type: "system", text: `error: ${r.message}`, level: "error" });
        return;
      default:
        return;
    }
  }
}
