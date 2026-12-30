// What a session continues with: the plan built from its preflight, for `lykos resume`, a delegated continuation and
// a subagent its parent sends another message.

import type { Ledger } from "../ledger/use.js";
import { sessionModelPath } from "../delegate/session-base.js";
import { canonicalToolName } from "../tools/tool-surface.js";
import { claimRefusal, claimSession } from "./claim.js";
import type { ResumePlan } from "./interactive.js";
import { afterLastCompaction, lastNoticeStateFromRecords, resumedSettings } from "./replay.js";
import { formatPreflight, preflightResume, type ResumePreflight } from "./resume-preflight.js";
import { earlierPrompts } from "./rewind.js";
import { readSessionMeta } from "./transcript.js";

/** The tool surface a resumed session boots with: the one it ran with. Whether `agent` still works is the depth limit's to say (`session/boot.ts`). */
export function inheritedTools(recorded: readonly string[] | undefined): string[] | undefined {
  // An empty list is a surface too: a session that ran with no tools goes on with none.
  if (!recorded) return undefined;
  return recorded.map(canonicalToolName);
}

/** How many sessions are above this one: 0 for one nobody spawned, 1 for a subagent, 2 for its subagent. */
export function spawnDepthOf(ledger: Ledger, sessionId: string): number {
  const row = ledger.db
    .prepare(
      `WITH RECURSIVE up(id, parent, depth) AS (
         SELECT id, parent_session_id, 0 FROM sessions WHERE id = ?
         UNION SELECT s.id, s.parent_session_id, up.depth + 1 FROM sessions s JOIN up ON s.id = up.parent WHERE up.depth < 100
       ) SELECT MAX(depth) AS depth FROM up`,
    )
    .get(sessionId) as { depth: number | null };
  return row.depth ?? 0;
}

/** Builds the plan a continued session runs on, from a preflight that already passed. */
export function planFromPreflight(
  pre: ResumePreflight,
  flags: { promptDiet: boolean; outputDiet: boolean; overridden: boolean },
  taskIdentity: { taskId: string | null; projectId: string | null; spawnDepth?: number },
): ResumePlan {
  const tools = inheritedTools(pre.meta?.tools?.active);
  const subagents = pre.meta?.tools?.subagents;
  // Only what the replay carries was announced to the model: a notice a compaction took is given again.
  const noticeState = pre.branch !== undefined ? lastNoticeStateFromRecords(afterLastCompaction(pre.branch.records)) : undefined;
  const { specialist, effort } = resumedSettings(pre.branch?.records ?? [], pre.meta);
  return {
    ...(tools !== undefined ? { tools } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(taskIdentity.spawnDepth !== undefined ? { spawnDepth: taskIdentity.spawnDepth } : {}),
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
export function qualifiedModel(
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

/** A subagent's next run: its plan and model, and the claim on it, released when the run is over. */
export interface SubagentResume {
  plan: ResumePlan;
  model: string | undefined;
  release: () => void;
}

/**
 * Prepares a finished (or dead) subagent to go on in this process, as `lykos resume` does for a person: claimed,
 * preflighted and its row reopened. A file it edited that is gone does not stop it; it reads the tree again anyway.
 */
export function prepareSubagentResume(ledger: Ledger, input: { sessionId: string; workspace: string; model?: string }): SubagentResume | { refused: string; unreadable?: true } {
  const { sessionId, workspace } = input;
  const release = claimSession(ledger.path, sessionId);
  if (release === null) return { refused: claimRefusal(ledger.path, sessionId) };
  try {
    const row = ledger.db.prepare(`SELECT task_id, project_id, model FROM sessions WHERE id = ?`).get(sessionId) as
      | { task_id: string | null; project_id: string | null; model: string | null }
      | undefined;
    const recordedModel = sessionModelPath(ledger, sessionId) ?? qualifiedModel(ledger, sessionId, row?.model ?? null, readSessionMeta(ledger.path, sessionId)?.model);
    const pre = preflightResume({
      ledger,
      sessionId,
      workspace,
      allowMissingFiles: true,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(recordedModel !== null ? { recordedModel } : {}),
    });
    if (pre.overall === "refuse") {
      release();
      return { refused: formatPreflight(pre).split("\n").filter((l) => l.includes("✗")).map((l) => l.trim()).join("; "), unreadable: true };
    }
    const plan = planFromPreflight(
      pre,
      { promptDiet: process.env.LYKOS_PROMPT_DIET !== "0", outputDiet: process.env.LYKOS_OUTPUT_DIET !== "0", overridden: false },
      { taskId: row?.task_id ?? null, projectId: row?.project_id ?? null },
    );
    ledger.reopenSession(sessionId);
    return { plan, model: input.model ?? pre.model, release };
  } catch (err) {
    release();
    throw err;
  }
}
