/**
 * What the ledger says of delegated sessions, with all it holds of each. Apart from the MCP server, whose SDK and zod
 * `lykos wait` would pay for.
 */
import { existsSync } from "node:fs";
import { defaultLedgerPath, withLedgerSync, type Ledger } from "../ledger/use.js";
import { baselineSummary } from "./baseline.js";
import { judgedClaimsOf } from "./claims.js";
import { contextPackSummary } from "./context-pack.js";
import { decisionsOf, findingDecisionsOf } from "./decisions.js";
import { openQuestions, ownerLiveness, ownerRow, ownerRows, settled, viewOf, type LivenessOf, type OpenQuestion, type SessionView } from "./ownership.js";
import { LEDGER_POLL_MS, pollViews } from "./owner-views.js";
import { specCheckOf } from "./spec-check.js";

/** What the ledger says of these sessions now. */
export function ledgerViews(workspace: string, ids?: readonly string[], livenessOf: LivenessOf = ownerLiveness): SessionView[] {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return [];
  return withLedgerSync(ledgerPath, (ledger) =>
    ownerRows(ledger, ids).map((row) => ({ ...viewOf(row, livenessOf, () => ownerRow(ledger, row.session_id)), ...ledgerDetails(ledger, row.session_id) })),
  );
}

/** What the ledger holds of a session beyond its owner row: what `lykos_status` returns for every session. */
export function ledgerDetails(ledger: Ledger, sessionId: string) {
  const pack = contextPackSummary(ledger, sessionId);
  const baseline = baselineSummary(ledger, sessionId);
  const decisions = decisionsOf(ledger, sessionId);
  const findings = findingDecisionsOf(ledger, sessionId);
  const claims = judgedClaimsOf(ledger, sessionId);
  const specCheck = specCheckOf(ledger, sessionId);
  return {
    ...(pack !== undefined ? { context_pack: pack } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
    ...(decisions.length > 0 ? { decisions } : {}),
    ...(findings.length > 0 ? { finding_decisions: findings } : {}),
    ...(claims.length > 0 ? { claims } : {}),
    ...(specCheck !== undefined ? { spec_check: specCheck } : {}),
  };
}

/**
 * Waits, through the ledger, until every session (or, with `any`, one) has settled: ended, or crashed with its owner
 * gone. A session that ends without a result still wakes it (R4). `timeoutMs` undefined waits as long as it takes.
 * `ready` replaces "settled" as what ends the wait (`lykos_status` also wakes on a session that asks a question).
 */
export async function waitForSessions(
  workspace: string,
  ids: readonly string[],
  any: boolean,
  timeoutMs?: number,
  ready: (view: SessionView) => boolean = settled,
): Promise<SessionView[]> {
  return pollViews(() => ledgerViews(workspace, ids), (views) => {
    const done = views.filter(ready).length;
    return any ? done > 0 : done === ids.length;
  }, timeoutMs);
}

/** T244: the open questions of these sessions, from the ledger. */
export function ledgerQuestions(workspace: string, ids: readonly string[]): OpenQuestion[] {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return [];
  return withLedgerSync(ledgerPath, (ledger) => openQuestions(ledger, ids));
}

/**
 * T244: waits until one of these sessions has a question nobody answered (never one already answered, G8), or all
 * of them have settled. Returns the open questions, empty when they settled or the timeout passed.
 */
export async function waitForQuestions(workspace: string, ids: readonly string[], timeoutMs?: number): Promise<{ questions: OpenQuestion[]; sessions: SessionView[] }> {
  const until = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  for (;;) {
    const questions = ledgerQuestions(workspace, ids);
    const sessions = ledgerViews(workspace, ids);
    if (questions.length > 0 || sessions.every(settled)) return { questions, sessions };
    if (until !== undefined && Date.now() >= until) return { questions, sessions };
    await new Promise((r) => setTimeout(r, LEDGER_POLL_MS));
  }
}
