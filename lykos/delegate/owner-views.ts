/**
 * The owner rows of delegated sessions, and how a process that does not own one steers or stops it. The engine server's
 * watch reads these every 250 ms, so they load neither Engine's tools nor what else the ledger holds of a session
 * (`views.ts` adds that).
 */
import { existsSync } from "node:fs";
import { defaultLedgerPath, withLedgerSync } from "../ledger/use.js";
import { ownerLiveness, ownerRow, ownerRows, postSteer, requestStop, settled, viewOf, type LivenessOf, type SessionView } from "./ownership.js";

/** How often a process waiting on another process's session reads the ledger. */
export const LEDGER_POLL_MS = 250;

/** The sessions' owner rows now, each with its liveness. */
export function ownerViews(workspace: string, ids?: readonly string[], livenessOf: LivenessOf = ownerLiveness): SessionView[] {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return [];
  return withLedgerSync(ledgerPath, (ledger) => ownerRows(ledger, ids).map((row) => viewOf(row, livenessOf, () => ownerRow(ledger, row.session_id))));
}

/** Reads the views until `done` says so or the timeout passes, and returns the last ones. */
export async function pollViews(read: () => SessionView[], done: (views: SessionView[]) => boolean, timeoutMs?: number): Promise<SessionView[]> {
  const until = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  for (;;) {
    const views = read();
    if (done(views) || (until !== undefined && Date.now() >= until)) return views;
    await new Promise((r) => setTimeout(r, LEDGER_POLL_MS));
  }
}

/** T244: posts a steer for a session another process owns. Undefined when the ledger has no such session. */
export function steerElsewhere(workspace: string, sessionId: string, message: string): { session_id: string; steered: boolean; state: string } | undefined {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return undefined;
  return withLedgerSync(ledgerPath, (ledger) => {
    const row = ownerRow(ledger, sessionId);
    if (row === undefined) return undefined;
    // A row still `running` whose owner is gone is crashed: nobody would read the inbox, so the steer is refused.
    const state = viewOf(row, ownerLiveness, () => ownerRow(ledger, sessionId)).state;
    const steered = state !== "crashed" && postSteer(ledger, sessionId, message);
    return { session_id: sessionId, steered, state };
  });
}

/**
 * T243: stops a session another process owns: the stop is asked in the ledger, which its owner polls. Waits up to
 * 10 s for it to end. Undefined when the ledger has no such session.
 */
export async function stopElsewhere(workspace: string, sessionId: string): Promise<{ session_id: string; state: string; next?: string } | undefined> {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return undefined;
  const asked = withLedgerSync(ledgerPath, (ledger) => (ownerRow(ledger, sessionId) === undefined ? undefined : requestStop(ledger, sessionId)));
  if (asked === undefined) return undefined;
  const read = (): SessionView[] => ownerViews(workspace, [sessionId]);
  const [view] = asked ? await pollViews(read, (views) => views.some(settled), 10_000) : read();
  if (view === undefined) return undefined;
  return { session_id: sessionId, state: view.state, ...(view.next !== undefined ? { next: view.next } : {}) };
}
