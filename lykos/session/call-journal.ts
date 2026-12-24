/**
 * PR 88 finding 37: each model call a live session makes is appended here as it completes, so a session that is
 * killed before its own ingest still leaves its calls behind. The session-end ingest stays the one writer of the
 * ledger: it writes the calls from memory and then removes the journal. A journal still on disk belongs to a session
 * that never finished; the next session to boot in the workspace sweeps it into the ledger.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ingestJournalCalls, type DelegateUsageCall } from "../ledger/ingest.js";
import type { Ledger } from "../ledger/ledger.js";
import { sessionsDir } from "../ledger/live.js";
import type { ProvidersConfig } from "../config/types.js";
import { claimSession, claimedInThisProcess } from "./claim.js";
import type { LiveTranscriptRecorder } from "./live-capture.js";

const SUFFIX = ".calls.jsonl";

export function callJournalPath(ledgerPath: string, sessionId: string): string {
  return join(sessionsDir(ledgerPath), `${sessionId}${SUFFIX}`);
}

/** One completed call, one line, written before the next call starts. */
export function appendCallJournal(ledgerPath: string, sessionId: string, call: DelegateUsageCall): void {
  if (ledgerPath === ":memory:") return;
  mkdirSync(sessionsDir(ledgerPath), { recursive: true });
  appendFileSync(callJournalPath(ledgerPath, sessionId), `${JSON.stringify(call)}\n`, "utf8");
}

/** The journal's calls. A line cut short by a kill mid-write is the call that was in flight, and is skipped. */
export function readCallJournal(path: string): DelegateUsageCall[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const calls: DelegateUsageCall[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") calls.push(parsed as DelegateUsageCall);
    } catch {
      // A partial line.
    }
  }
  return calls;
}

export function removeCallJournal(ledgerPath: string, sessionId: string): void {
  if (ledgerPath === ":memory:") return;
  rmSync(callJournalPath(ledgerPath, sessionId), { force: true });
}

/**
 * Ingests every journal left by a session that is not running: one that this process holds, or that another process
 * still claims, is skipped. `own` is the session booting now, whose journal can only be from an earlier run of it.
 * Each swept journal is removed. Returns the swept session ids. `only` sweeps that one session's journal.
 */
export function sweepCallJournals(
  ledger: Ledger,
  opts?: { providers?: ProvidersConfig; workspace?: string; own?: string; ownTranscript?: LiveTranscriptRecorder; only?: string },
): string[] {
  if (ledger.path === ":memory:") return [];
  let names: string[];
  try {
    names = readdirSync(sessionsDir(ledger.path));
  } catch {
    return [];
  }
  const swept: string[] = [];
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue;
    const sessionId = name.slice(0, -SUFFIX.length);
    if (opts?.only !== undefined && sessionId !== opts.only) continue;
    const own = sessionId === opts?.own;
    if (!own && claimedInThisProcess(ledger.path, sessionId)) continue;
    const release = own ? () => {} : claimSession(ledger.path, sessionId);
    if (release === null) continue;
    try {
      ingestJournalCalls(ledger, sessionId, readCallJournal(join(sessionsDir(ledger.path), name)), {
        ...(opts?.providers !== undefined ? { providers: opts.providers } : {}),
        ...(opts?.workspace !== undefined ? { workspace: opts.workspace } : {}),
        ...(own && opts?.ownTranscript !== undefined ? { liveTranscript: opts.ownTranscript } : {}),
      });
      removeCallJournal(ledger.path, sessionId);
      swept.push(sessionId);
    } catch {
      // Left for the next boot: a sweep never stops a session from starting.
    } finally {
      release();
    }
  }
  return swept;
}
