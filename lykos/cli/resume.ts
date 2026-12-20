// `lykos resume <session>` — T57 (docs/19-phase4-tasks.md), D4.2, and this
// phase's headline feature.
//
// The shape, in one sentence: **run T56's preflight, stop on any refusal,
// then start a NEW session that continues the old one.**
//
// Three rules it inherits and cannot bend:
//
//  1. **A resume continues the session it names.** Same id, same transcript,
//     same row — amended 2026-09-07 (UI feedback item 1). It used to mint a
//     new session linked back with `resumed_from`; the maintainer's
//     objection was that a chain of near-identical rows is a messier
//     workspace with no benefit a reader could point at, and there is no
//     counter-argument left once the metric is checked: a session's cost is
//     the sum of its `calls` rows, so continuing one recomputes the same
//     total over a strictly larger set, and the headline metric still
//     cannot be improved by giving up and restarting. What history is
//     rewritten is exactly three fields — `ended_utc`, `closed_utc` and an
//     unverified `outcome` — and every one of them was a statement that the
//     run was over, which is the thing that stopped being true.
//  2. **The task's cost is the sum over its sessions.** The resumed session
//     carries the ORIGINAL's `task_id`, so a task resumed four times is one
//     expensive task rather than four cheap ones — and the headline metric
//     can never be improved by giving up and restarting.
//  3. **Replay is appended after the head, never merged into it.** The
//     session boots through the ordinary `bootStandaloneSession()` path and
//     gets the ordinary frozen head; the conversation arrives afterwards as
//     a custom message. Nothing in this file touches prompt assembly.
//
// Two decisions this task makes rather than leaving open:
//
//  - **Mechanism flags are inherited by default, with an explicit override.**
//    `08` §8 left this open and leaned this way; the reasoning stands —
//    `--compare` is confounded either way, and inheritance is at least
//    predictable. `--prompt-diet` / `--no-prompt-diet` (and the output-diet
//    pair) override, and the override is RECORDED in the new session's
//    transcript marker, not just accepted.
//  - **The estimate is checked against reality.** T56's estimate goes into
//    the resume marker; the actual replay cost is the first `calls` row on
//    the new session. This command prints the comparison when the session
//    ends. That is Phase 4's own measurement (T62) and it costs nothing to
//    collect.
//
// What it explicitly does not do: resume a LIVE session (that is G13's
// problem and is not in this phase), or touch the original in any way.
//
// T266: `--fork` (and `/fork`, which ends its session and lands here) runs the
// same preflight on the session it names, then starts a NEW session that
// continues a copy of it: its own id and row, `forked_from` the parent and its
// last turn, the parent's task. The copy is the active branch — the turns a
// rewind undid stay behind — and goes into the fork's own transcript ahead of
// the marker. The parent's row is not reopened and its transcript is not
// written to.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { claimRefusal, claimSession } from "../session/claim.js";
import { AGENT_TOOL_NAME, canonicalToolName } from "../tools/tool-surface.js";

import { openLedgerSync, type Ledger } from "../ledger/use.js";
import { sessionModelPath } from "../delegate/session-base.js";

import { preflightResume, formatPreflight, type ResumePreflight } from "../session/resume-preflight.js";
import type { LaunchInput, LaunchResult, ResumePlan } from "../session/interactive.js";
import { earlierPrompts } from "../session/rewind.js";
import { lastNoticeStateFromRecords, resumedSettings } from "../session/replay.js";
import { readSessionMeta } from "../session/transcript.js";
import type { LineSource } from "../session/interactive.js";
import { stdoutWrite } from "../io-mode.js";

export interface ResumeOptions {
  /** Skip the confirmation for cost and a moved working tree. Never skips a refusal. */
  yes?: boolean;
  /** Proceed past the "a file this session edited is gone" refusal. */
  force?: boolean;
  /** Ask through `confirm` about a file this session edited that is gone, instead of refusing. */
  askMissingFiles?: boolean;
  /** Explicit mechanism-flag overrides. Absent means inherit the original's. */
  promptDiet?: boolean;
  outputDiet?: boolean;
  /** Name a substitute model. Recorded as `caller_override`; a model is never substituted silently. */
  model?: string;
  /** Report the preflight and start nothing. */
  dryRun?: boolean;
  /** T266: `--fork` — continue in a copy of the session, a new one, and leave the session as it is. */
  fork?: boolean;
  /** With `fork`: the copy is cut before the prompt that started this turn (a client's fork from a message). */
  forkAt?: number;
  /** Injected by tests; production reads the real terminal. */
  lineSource?: LineSource;
  /** P5 #42: asks for the agreement a `confirm` preflight needs, given the preflight; the engine server asks its client. */
  confirm?: (preflight: string) => Promise<boolean>;
  /** Given the preflight once it is read and not refused, before anything is asked: the engine server shows the conversation from it. */
  onPreflight?: (preflight: ResumePreflight, endNotice?: string) => void;
  /** What the fork this resume continues said as it ended: given to `onPreflight`. */
  endNotice?: string;
  /** The files the session this continues edited and handed on ungated: the resumed session's gate verifies them. */
  carriedEdits?: readonly string[];
  /**
   * Asked once the preflight passes, before the conversation is shown or the row reopened: false (the engine server's
   * client closed the session meanwhile) stops the resume there, with nothing opened and nothing written. A fork or a
   * rewind this resume continues into asks it again.
   */
  stillWanted?: () => Promise<boolean>;
  /** Called with the reason, once, whenever resume refuses or is declined, in addition to saying it on stderr. A caller with no one reading stderr (an MCP continuation) reports it itself. */
  onRefusal?: (reason: string) => void;
  /** T264: what goes in the input box when the session starts: the prompt a rewind past a resume went back to. */
  inputText?: string;
  /** Injected by tests so no real agent is booted. */
  launch?: (input: LaunchInput) => Promise<LaunchResult>;
  now?: Date;
}

export type { LaunchInput, LaunchResult };

const FORK_TITLE_SUFFIX = /^(.*)\s+\(fork #(\d+)\)$/;

/** Names a fork from its parent's title, matching OpenCode's `(fork #N)` convention (BFR-9). */
export function forkTitle(parentTitle: string | null | undefined): string | undefined {
  const trimmed = parentTitle?.trim();
  if (!trimmed) return undefined;
  const match = FORK_TITLE_SUFFIX.exec(trimmed);
  if (match) {
    const base = match[1]!.trim();
    const next = Number(match[2]) + 1;
    return base ? `${base} (fork #${next})` : undefined;
  }
  return `${trimmed} (fork #1)`;
}

/**
 * Resolves a session id or unique prefix, the same way `lykos show` does.
 * Kept here rather than shared because the failure messages differ: `show`
 * lists recent sessions to pick from, and so should this. T267: `lykos
 * export` resolves through this too, naming itself in the refusal.
 */
export function resolveSessionId(
  ledger: Ledger,
  idOrPrefix: string,
  refuse: (message: string) => void,
  command = "resume",
): string | null {
  const exact = ledger.db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(idOrPrefix) as
    | { id: string }
    | undefined;
  if (exact) return exact.id;
  const matches = ledger.db
    .prepare(`SELECT id FROM sessions WHERE id LIKE ? ORDER BY started_utc DESC`)
    .all(`${idOrPrefix}%`) as Array<{ id: string }>;
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    refuse(`lykos ${command}: ambiguous session prefix — ${matches.length} sessions match "${idOrPrefix}"\n`);
    return null;
  }
  refuse(`lykos ${command}: no session matches "${idOrPrefix}"\n`);
  return null;
}

/**
 * The mechanism flags the resumed session boots with.
 *
 * The standalone boot path reads these off the environment
 * (`dietEnabledFromEnv` / `outputDietEnabledFromEnv`), so inheritance is
 * implemented by setting those variables before booting — which keeps ONE
 * reader of the flag rather than adding a second, parallel one that could
 * disagree with it.
 */
export function applyInheritedFlags(
  meta: { flags?: { promptDiet?: boolean; outputDiet?: boolean } } | null | undefined,
  opts: ResumeOptions,
  env: NodeJS.ProcessEnv = process.env,
): { promptDiet: boolean; outputDiet: boolean; overridden: boolean } {
  const inheritedPrompt = meta?.flags?.promptDiet;
  const inheritedOutput = meta?.flags?.outputDiet;
  const promptDiet = opts.promptDiet ?? inheritedPrompt ?? env.LYKOS_PROMPT_DIET !== "0";
  const outputDiet = opts.outputDiet ?? inheritedOutput ?? env.LYKOS_OUTPUT_DIET !== "0";
  env.LYKOS_PROMPT_DIET = promptDiet ? "1" : "0";
  env.LYKOS_OUTPUT_DIET = outputDiet ? "1" : "0";
  const overridden =
    (opts.promptDiet !== undefined && opts.promptDiet !== inheritedPrompt) ||
    (opts.outputDiet !== undefined && opts.outputDiet !== inheritedOutput);
  return { promptDiet, outputDiet, overridden };
}

/** Builds the plan the interactive session runs on, from a preflight that already passed. */
/**
 * T60: the tool surface a resumed session boots with.
 *
 * The original's, from T54's meta — **never the parent's**. A Lykos-spawned
 * child is denied the `Agent` tool at boot (`resolveStandaloneTools`'s
 * `isChild` branch), and a resume that put it back would let a subagent
 * spawn subagents through the back door. The strip is unconditional here
 * rather than trusting the recorded list, because the recorded list is data
 * and this is an invariant.
 */
export function inheritedTools(
  recorded: readonly string[] | undefined,
  isChild: boolean,
): string[] | undefined {
  if (!recorded || recorded.length === 0) return undefined;
  const names = recorded.map(canonicalToolName);
  return isChild ? names.filter((t) => t !== AGENT_TOOL_NAME) : names;
}

export function planFromPreflight(
  pre: ResumePreflight,
  flags: { promptDiet: boolean; outputDiet: boolean; overridden: boolean },
  taskIdentity: { taskId: string | null; projectId: string | null; isChild?: boolean },
): ResumePlan {
  const tools = inheritedTools(pre.meta?.tools?.active, taskIdentity.isChild === true);
  const noticeState = pre.branch !== undefined ? lastNoticeStateFromRecords(pre.branch.records) : undefined;
  const { specialist, effort } = resumedSettings(pre.branch?.records ?? [], pre.meta);
  return {
    ...(tools !== undefined ? { tools } : {}),
    fromSessionId: pre.sessionId,
    ...(taskIdentity.taskId !== null ? { taskId: taskIdentity.taskId } : {}),
    ...(taskIdentity.projectId !== null ? { projectId: taskIdentity.projectId } : {}),
    replayText: pre.replay?.text ?? "",
    replayEvents: pre.replay?.events ?? 0,
    replayUserTurns: pre.replay?.userTurns ?? 0,
    ...(noticeState !== undefined ? { noticeState } : {}),
    ...(specialist !== undefined ? { specialist } : {}),
    ...(effort !== undefined ? { effort } : {}),
    estimateTokens: pre.cost?.tokens ?? 0,
    estimateUsd: pre.cost?.usd ?? null,
    priceVersion: pre.cost?.priceVersion ?? null,
    flags: { promptDiet: flags.promptDiet, outputDiet: flags.outputDiet, overridden: flags.overridden },
    ...(pre.recovery !== undefined ? { recovery: pre.recovery } : {}),
    ...(pre.nextTurn !== undefined ? { firstTurn: pre.nextTurn } : {}),
    ...(pre.branch !== undefined ? { earlierPrompts: earlierPrompts(pre.branch.records) } : {}),
    ...(pre.branch?.undos !== undefined ? { undos: pre.branch.undos } : {}),
  };
}

/**
 * P5 #42: `sessions.model` is a bare id, and an interactive session records no model path, so a model of a provider
 * other than the default resolved against the default and the resume failed to boot. The session's own calls name the
 * provider that served it.
 */
function qualifiedModel(
  ledger: Ledger,
  sessionId: string,
  model: string | null,
  metaModel?: string | null,
): string | null {
  if (model === null) return metaModel ?? null;
  // A gateway model id can itself contain `/` (e.g. `bpm/deepseek-r1` on `omniroute`),
  // so never assume `model.includes("/")` means it already carries its provider prefix.
  const row = ledger.db
    .prepare(
      `SELECT provider FROM calls WHERE session_id = ? AND model = ? AND provider IS NOT NULL AND provider != '' ORDER BY ts_utc DESC LIMIT 1`,
    )
    .get(sessionId, model) as { provider: string } | undefined;
  if (row !== undefined) {
    return model.startsWith(`${row.provider}/`) ? model : `${row.provider}/${model}`;
  }
  if (metaModel != null && metaModel !== "" && (metaModel === model || metaModel.endsWith(`/${model}`))) {
    return metaModel;
  }
  return model;
}

async function confirm(lineSource: LineSource | undefined, question: string): Promise<boolean> {
  if (!lineSource) return false;
  process.stderr.write(`${question} [y/N] `);
  const answer = await lineSource.next();
  return answer !== null && /^\s*y(es)?\s*$/i.test(answer);
}

/**
 * The actual cost of the replay, for comparison with the estimate the
 * marker recorded. It is the FIRST call on the resumed session: the replay
 * is the whole of that call's fresh context. Null when no call was made:
 * then nothing was measured.
 */
export function actualReplayCost(
  ledger: Ledger,
  sessionId: string,
  /** When this resume launched: a resume keeps its session's id, so the calls before it are the original run's. */
  sinceUtc: string,
): { tokens: number; cacheRead: number; usd: number | null } | null {
  const row = ledger.db
    .prepare(
      `SELECT input_tokens, cache_read_tokens, cache_write_tokens, cost_usd
         FROM calls WHERE session_id = ? AND ts_utc >= ? ORDER BY ts_utc ASC, rowid ASC LIMIT 1`,
    )
    .get(sessionId, sinceUtc) as
    | { input_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; cost_usd: number | null }
    | undefined;
  if (!row) return null;
  // Every input token was sent, the ones the provider read from its cache too: the ledger records them apart.
  const cacheRead = row.cache_read_tokens ?? 0;
  return {
    tokens: (row.input_tokens ?? 0) + cacheRead + (row.cache_write_tokens ?? 0),
    cacheRead,
    usd: row.cost_usd,
  };
}

/** The estimate against the first call, or against nothing when no call was made (AGENTS.md rule 4: unmeasured, never 0). */
export function describeReplayActual(
  estimate: { tokens: number; usd: number | null },
  actual: { tokens: number; cacheRead: number; usd: number | null } | null,
): string {
  const estimated =
    `lykos resume: replay estimated ${estimate.tokens} tokens` + (estimate.usd === null ? " (unpriced)" : ` ≈ $${estimate.usd.toFixed(4)}`);
  if (actual === null) return `${estimated}; no call was made, so what it sends is unmeasured`;
  return (
    `${estimated}; first call actually sent ${actual.tokens} tokens` +
    (actual.cacheRead > 0 ? ` (${actual.cacheRead} read from the cache)` : "") +
    (actual.usd === null ? " (unpriced)" : ` ≈ $${actual.usd.toFixed(4)}`)
  );
}

export async function runResume(
  cwd: string,
  ledgerPath: string,
  idOrPrefix: string,
  opts?: ResumeOptions,
): Promise<number> {
  const held: { release?: () => void } = {};
  try {
    return await resumeOnce(cwd, ledgerPath, idOrPrefix, opts, held);
  } finally {
    held.release?.();
  }
}

async function resumeOnce(
  cwd: string,
  ledgerPath: string,
  idOrPrefix: string,
  opts: ResumeOptions | undefined,
  held: { release?: () => void },
): Promise<number> {
  const refuse = (message: string, reason: string = message): void => {
    process.stderr.write(message);
    opts?.onRefusal?.(reason.trim());
  };
  if (!existsSync(ledgerPath)) {
    refuse(`lykos resume: no ledger at ${ledgerPath} — nothing has been recorded yet.\n`);
    return 1;
  }
  const ledger = openLedgerSync(ledgerPath);
  let plan: ResumePlan;
  let model: string | undefined;
  try {
    const sessionId = resolveSessionId(ledger, idOrPrefix, refuse);
    if (!sessionId) return 1;
    // A fork leaves the session as it is and writes its own; only a continuation claims it.
    if (opts?.fork !== true) {
      const release = claimSession(ledgerPath, sessionId);
      if (release === null) {
        refuse(`lykos resume: ${claimRefusal(ledgerPath, sessionId)}.\n`, claimRefusal(ledgerPath, sessionId));
        return 1;
      }
      held.release = release;
    }

    const identity = ledger.db
      .prepare(
        `SELECT s.task_id, s.project_id, s.model, s.execution_shape, s.parent_session_id,
                s.brief, t.brief AS task_brief
           FROM sessions s
           LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.id = ?`,
      )
      .get(sessionId) as {
      task_id: string | null;
      project_id: string | null;
      model: string | null;
      execution_shape: string | null;
      parent_session_id: string | null;
      brief: string | null;
      task_brief: string | null;
    };
    // The full path (`provider/model`) when one was recorded: the row's bare id can resolve to another provider.
    const recordedModel = sessionModelPath(ledger, sessionId) ?? qualifiedModel(ledger, sessionId, identity?.model ?? null, readSessionMeta(ledgerPath, sessionId)?.model);
    const pre = preflightResume({
      ledger,
      sessionId,
      workspace: cwd,
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(recordedModel !== null ? { recordedModel } : {}),
      ...(opts?.force ? { allowMissingFiles: true } : {}),
      ...(opts?.askMissingFiles === true ? { askMissingFiles: true } : {}),
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
      ...(opts?.fork === true ? { fork: true } : {}),
      ...(opts?.fork === true && opts.forkAt !== undefined ? { forkAt: opts.forkAt } : {}),
    });

    stdoutWrite(`lykos resume${opts?.fork === true ? " --fork" : ""}  ${sessionId}\n`);
    stdoutWrite(`${formatPreflight(pre)}\n`);

    if (pre.overall === "refuse") {
      refuse(
        "lykos resume: refused — see the ✗ line(s) above. Nothing was started and nothing was spent.\n",
        `refused: ${formatPreflight(pre).split("\n").filter((l) => l.includes("✗")).map((l) => l.trim()).join("; ")}`,
      );
      return 1;
    }
    // Nothing is shown and the row is not reopened for a session closed while this was on its way: a reopened row
    // whose session never boots would never be ended.
    if (opts?.stillWanted !== undefined && !(await opts.stillWanted())) return 0;
    // Only a preflight that can go on is shown: the engine server replaces the tab's conversation with it, and a
    // refusal leaves the conversation the person was looking at.
    opts?.onPreflight?.(pre, opts.endNotice);
    if (opts?.dryRun) return 0;

    // Never resume a paid context without showing the price first. The
    // preflight has already printed it; this is the agreement.
    if (pre.overall === "confirm" && opts?.yes !== true) {
      const ok = opts?.confirm ? await opts.confirm(formatPreflight(pre)) : await confirm(opts?.lineSource, "lykos resume: proceed?");
      if (!ok) {
        refuse("lykos resume: cancelled. Nothing was spent.\n");
        return 1;
      }
    }

    const flags = applyInheritedFlags(pre.meta, opts ?? {});
    plan = planFromPreflight(pre, flags, {
      taskId: identity.task_id,
      projectId: identity.project_id,
      // T60: a Lykos-spawned child resumes with the CHILD's surface. The
      // parent's `Agent` tool is never restored.
      isChild: identity.execution_shape === "subagent" || identity.parent_session_id !== null,
    });
    if (opts?.inputText !== undefined) plan.inputText = opts.inputText;
    if (opts?.carriedEdits !== undefined) plan.carriedEdits = opts.carriedEdits;
    if (opts?.fork === true) {
      // T266: the parent's task is kept, so the task's cost sums both sessions.
      // BFR-9: title the fork from its parent's title so the tab and session list agree.
      const title = forkTitle(identity.brief ?? identity.task_brief);
      plan.fork = {
        sessionId: randomUUID(),
        ...(pre.branch?.turn !== undefined ? { turn: pre.branch.turn } : {}),
        records: pre.branch?.records ?? [],
        ...(title !== undefined ? { title } : {}),
      };
    }
    // A substitute model is always the caller's explicit choice — the
    // preflight refuses rather than picking one. Otherwise the session goes on
    // with the model that last answered on its branch, the one the preflight priced.
    model = pre.model;

    // 2026-09-07 (UI feedback item 1): reopen the row this resume is about
    // to continue. `endSession()` refuses to end a session that has already
    // ended — correctly, that is the append-only rule — so a continuation
    // could not be ingested at all until the row is live again.
    //
    // This is the last thing done before booting and the first thing that
    // could be undone by a failed boot, which is the right order: every
    // check above can still refuse, and none of them has written anything.
    // T266: a fork never reopens its parent: the parent stays as it ended.
    if (opts?.fork !== true) ledger.reopenSession(sessionId);
  } finally {
    ledger.close();
  }

  const launch =
    opts?.launch ??
    (async (input: LaunchInput): Promise<LaunchResult> => {
      const { runInteractiveStandaloneSession } = await import("../session/interactive.js");
      const result = await runInteractiveStandaloneSession({
        workspace: input.workspace,
        ledgerPath: input.ledgerPath,
        ...(input.model !== undefined ? { model: input.model } : {}),
        // T60: inherited, not re-derived. A session booted with a different
        // surface from the one the conversation used is a different
        // experiment wearing the same id.
        ...(input.resume.tools !== undefined ? { tools: input.resume.tools } : {}),
        // No label. It used to say `resumed from <id>`, which was the brief
        // of the NEW row a resume used to create; there is no new row now
        // (item 1), and overwriting the session's own name with a sentence
        // about how it was reopened would lose the name it already has.
        resume: input.resume,
      });
      return result.status === "ok"
        ? {
            status: "ok",
            sessionId: result.sessionId,
            ...(result.forkRequested ? { forkRequested: true } : {}),
            ...(result.forkAt !== undefined ? { forkAt: result.forkAt } : {}),
            ...(result.rewindRebuild !== undefined ? { rewindRebuild: result.rewindRebuild } : {}),
            ...(result.endNotice !== undefined ? { endNotice: result.endNotice } : {}),
            ...(result.carriedEdits !== undefined ? { carriedEdits: result.carriedEdits } : {}),
          }
        : { status: "error", message: result.message };
    });

  const launchedUtc = new Date().toISOString();
  const result = await launch({ workspace: cwd, ledgerPath, model, resume: plan });
  if (result.status === "error") {
    // Said where the caller reads it too: the engine server's client has no stderr to read.
    refuse(`lykos resume: ${result.message ?? "the resumed session ended in error"}\n`, result.message ?? "the resumed session ended in error");
    return 1;
  }

  // The estimate against reality — free to collect, and the only number this
  // phase produces about itself.
  if (result.sessionId) {
    const after = openLedgerSync(ledgerPath);
    try {
      const actual = actualReplayCost(after, result.sessionId, launchedUtc);
      stdoutWrite(`${describeReplayActual({ tokens: plan.estimateTokens, usd: plan.estimateUsd }, actual)}\n`);
    } finally {
      after.close();
    }
  }
  // T266: `/fork` typed in the session this started: fork it, as `lykos run` does.
  held.release?.();
  delete held.release;
  if (result.forkRequested === true && result.sessionId !== undefined) {
    const { forkAt: _cut, inputText: _text, endNotice: _said, carriedEdits: _edits, ...rest } = opts ?? {};
    const at = result.forkAt !== undefined ? { forkAt: result.forkAt.turn, inputText: result.forkAt.inputText } : {};
    return runResume(cwd, ledgerPath, result.sessionId, {
      ...rest,
      fork: true,
      ...at,
      ...(result.endNotice !== undefined ? { endNotice: result.endNotice } : {}),
      ...(result.carriedEdits !== undefined ? { carriedEdits: result.carriedEdits } : {}),
    });
  }
  // T264: a rewind past the resume wrote its event and ended the session; it continues as itself, from there.
  if (result.rewindRebuild !== undefined && result.sessionId !== undefined) {
    const { endNotice: _said, carriedEdits: _edits, ...rest } = opts ?? {};
    return runResume(cwd, ledgerPath, result.sessionId, {
      ...rest,
      fork: false,
      inputText: result.rewindRebuild.inputText,
      ...(result.carriedEdits !== undefined ? { carriedEdits: result.carriedEdits } : {}),
    });
  }
  return 0;
}
