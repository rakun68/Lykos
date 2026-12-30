// T85 — the stagnation brake (`docs/25-phase15-sharpening-tasks.md` T85).
//
// `loop/edit-retry.ts` has computed `countEditRetries()` since T24.3 — an
// edit on a path whose previous edit on that path failed. Nothing consumes
// it. It was built as a *metric* for T24's adoption question and never
// became a *behaviour*, so an agent retrying the same broken anchor runs
// until the budget kill switch stops it, which on a cheap model can be forty
// turns later.
//
// This module is the behaviour. It is deliberately not in `edit-retry.ts`:
// that file computes a number from a finished trace for the ledger, this one
// makes a decision from a live stream. Mixing them would make the metric
// depend on the intervention that changes it.
//
// WHY THIS CANNOT BE A SKILL. Prose telling the model "don't repeat a failing
// call" is read by a model that is already repeating a failing call — being
// stuck is precisely the state in which instructions stop being followed.
// Breaking a loop requires acting between turns, on state accumulated across
// them, which is the harness's job and nothing else's.

import { canonicalJson } from "../seal/crypto.js";

/** Consecutive identical failures before the brake trips. */
export const DEFAULT_STAGNATION_THRESHOLD = 3;

export interface StagnationToolCall {
  toolName: string;
  input?: unknown | undefined;
  isError?: boolean | undefined;
  /** What the call returned, or a digest of it. Compared with the last one to tell a repeat from progress. */
  result?: string | undefined;
  /** The call succeeded and changed a file: whatever failed before may pass now. */
  changedFiles?: boolean | undefined;
}

/**
 * The target a call acted on, as a stable string. Two calls collide only if
 * they are the same tool doing the same thing to the same thing.
 *
 * `bash` keys on the command text, so `npm test` failing three times trips
 * but three different failing commands do not — an agent working through a
 * list of genuinely different broken things is making progress, and stopping
 * it would be the brake causing the stall it exists to prevent.
 */
export function targetKey(call: StagnationToolCall): string | undefined {
  const target = targetOf(call);
  return target === undefined ? undefined : `${call.toolName}:${target}`;
}

/**
 * The same target, WITHOUT the tool name in front of it.
 *
 * Split out for T111.3, which needs the opposite collision rule from the
 * brake above: the brake asks "same tool, same thing" and the substrate
 * metric asks "DIFFERENT tool, same thing". Both questions have to be
 * answered from one definition of what a call's target is, or the two
 * disagree about a path the other cannot see — which is the same failure
 * `command-safety.ts` avoids by refusing to own a second parser.
 */
export function targetOf(call: StagnationToolCall): string | undefined {
  const input = call.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const rec = input as Record<string, unknown>;
  if (call.toolName === "bash" || call.toolName === "powershell") {
    const cmd = rec.command;
    return typeof cmd === "string" && cmd.length > 0 ? cmd.trim() : undefined;
  }
  for (const field of ["path", "file", "target", "file_path"]) {
    const v = rec[field];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export type StagnationVerdict =
  | { action: "none" }
  /** Inject a note naming the failure. The model may still choose its next move. */
  | { action: "warn"; key: string; failures: number; note: string }
  /** Second trip in one session: stop and hand back to the human. */
  | { action: "stop"; key: string; failures: number; note: string };

export interface StagnationState {
  /** Consecutive failures per target with one result, reset by another result, a success on that target, or a changed file. */
  failures: Map<string, number>;
  /** What each target's last failure returned. */
  lastResult: Map<string, string>;
  /** Last error text seen per target, quoted back in the note. */
  lastError: Map<string, string>;
  /** Targets already warned about, so one target warns once and then stops. */
  warned: Set<string>;
  trips: number;
  stopped: boolean;
  /** The last call when it succeeded, and how many times in a row it ran with the same arguments and result. */
  repeat?: { key: string; result: string; count: number };
}

export function newStagnationState(): StagnationState {
  return { failures: new Map(), lastResult: new Map(), lastError: new Map(), warned: new Set(), trips: 0, stopped: false };
}

/** A repeat's key: the whole call, so a read of one file with two offsets is two calls. */
function repeatKey(call: StagnationToolCall): string {
  return `repeat|${call.toolName}:${call.toolName} ${canonicalJson(call.input ?? {})}`;
}

/** How much of a call's arguments a note quotes. */
const NOTE_WHAT_MAX = 200;

/**
 * The brake's key for a call: its target, or, for a call with none (a web search, an extension's tool), the call
 * itself, so only the same tool with the same arguments collides (PR 88 finding 29). Not `targetKey`, which the
 * substrate metric shares and which must stay a target.
 */
function brakeKey(call: StagnationToolCall): string | undefined {
  const key = targetKey(call);
  if (key !== undefined) return key;
  if (call.toolName.length === 0) return undefined;
  return `${call.toolName}:${call.toolName} ${canonicalJson(call.input ?? {})}`;
}

function buildNote(key: string, failures: number, error: string | undefined, stopping: boolean): string {
  const full = key.slice(key.indexOf(":") + 1);
  const what = full.length > NOTE_WHAT_MAX ? `${full.slice(0, NOTE_WHAT_MAX)}…` : full;
  if (key.startsWith("repeat|")) {
    if (stopping) {
      return (
        `[lykos-stagnation] Second stall this session. \`${what}\` has now returned the same result ${failures} times in a row.\n` +
        `Stopping and handing back to the human rather than spending more of the budget on the same call.`
      );
    }
    return (
      `[lykos-stagnation] \`${what}\` has returned the same result ${failures} times in a row.\n` +
      `Running it again will not change it. Act on the result, try a different approach, or say plainly that you are stuck and why.`
    );
  }
  const quoted = error && error.trim().length > 0 ? `\nThe error was: ${error.trim()}` : "";
  if (stopping) {
    return (
      `[lykos-stagnation] Second stall this session. \`${what}\` has now failed ${failures} times in a row.${quoted}\n` +
      `Stopping and handing back to the human rather than spending more of the budget on the same call.`
    );
  }
  return (
    `[lykos-stagnation] \`${what}\` has failed ${failures} times in a row with the same result.${quoted}\n` +
    `A bare retry is not available. Change something first: re-read the file to get the current text, ` +
    `try a different approach, or say plainly that you are stuck and why.`
  );
}

/**
 * Fold one finished tool call into the state and decide what to do.
 *
 * A success on a target clears its counter completely — an agent that fails
 * twice and then succeeds has recovered, and carrying that history forward
 * would make an unrelated later failure trip early. A changed file, or a failure
 * that returned something else, starts the count over too: fixing one failing
 * test at a time runs one command many times, and every run is progress.
 */
export function observeToolCall(
  state: StagnationState,
  call: StagnationToolCall,
  errorText: string | undefined,
  threshold: number = DEFAULT_STAGNATION_THRESHOLD,
): StagnationVerdict {
  const key = brakeKey(call);
  // A call with no tool name is not counted: claiming a repeat needs to know what was repeated.
  if (key === undefined) return { action: "none" };

  if (call.isError !== true) {
    if (call.changedFiles === true) {
      state.failures.clear();
      // A write repeated with the same result is a loop like any other: its own warning stays, so its stop can come.
      const repeated = state.repeat?.key;
      const warned = repeated !== undefined && state.warned.has(repeated);
      state.warned.clear();
      if (warned) state.warned.add(repeated);
    }
    state.failures.delete(key);
    state.lastError.delete(key);
    state.warned.delete(key);
    return observeRepeat(state, call, threshold);
  }
  if (state.repeat !== undefined) state.warned.delete(state.repeat.key);
  delete state.repeat;

  const result = call.result ?? "";
  if (state.lastResult.get(key) !== result) {
    state.failures.delete(key);
    state.warned.delete(key);
  }
  state.lastResult.set(key, result);
  const failures = (state.failures.get(key) ?? 0) + 1;
  state.failures.set(key, failures);
  if (errorText !== undefined && errorText.length > 0) state.lastError.set(key, errorText);
  if (failures < threshold) return { action: "none" };
  // Already warned about this exact target and it is STILL failing after a
  // second full threshold's worth of attempts: the note did not work, so
  // escalate. The grace window matters — stopping on the very next failure
  // would punish an agent that read the note and is mid-way through a
  // genuinely different approach that happens to fail once more.
  if (state.warned.has(key)) {
    if (state.stopped || failures < threshold * 2) return { action: "none" };
    state.stopped = true;
    state.trips += 1;
    return {
      action: "stop",
      key,
      failures,
      note: buildNote(key, failures, state.lastError.get(key), true),
    };
  }
  state.warned.add(key);
  state.trips += 1;
  return {
    action: "warn",
    key,
    failures,
    note: buildNote(key, failures, state.lastError.get(key), false),
  };
}

/**
 * PR 88 finding 29: a call that succeeds with the same arguments and the same result, back to back, is a loop as
 * surely as one that fails. Any other call in between resets it, so polling interleaved with work never counts.
 * Escalation matches a failure's: a note at the threshold, a stop at twice it, once a note has not worked.
 */
function observeRepeat(state: StagnationState, call: StagnationToolCall, threshold: number): StagnationVerdict {
  const key = repeatKey(call);
  const result = call.result ?? "";
  const prev = state.repeat;
  const count = prev !== undefined && prev.key === key && prev.result === result ? prev.count + 1 : 1;
  // A broken run is over: the next run of the same call starts with a note again, not a stop.
  if (count === 1 && prev !== undefined) state.warned.delete(prev.key);
  state.repeat = { key, result, count };
  if (count < threshold) return { action: "none" };
  if (state.warned.has(key)) {
    if (state.stopped || count < threshold * 2) return { action: "none" };
    state.stopped = true;
    state.trips += 1;
    return { action: "stop", key, failures: count, note: buildNote(key, count, undefined, true) };
  }
  state.warned.add(key);
  state.trips += 1;
  return { action: "warn", key, failures: count, note: buildNote(key, count, undefined, false) };
}

/** Threshold from the environment, so a session can widen it without a rebuild. */
export function stagnationThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.LYKOS_STAGNATION_THRESHOLD);
  return Number.isFinite(raw) && raw >= 2 ? Math.floor(raw) : DEFAULT_STAGNATION_THRESHOLD;
}

/** `LYKOS_STAGNATION_BRAKE=0` turns it off entirely. On by default: it is a defect fix, not an experiment. */
export function stagnationEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LYKOS_STAGNATION_BRAKE !== "0";
}
