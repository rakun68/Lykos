/**
 * One process runs a session at a time (PR 88 findings 9 and 60): its first process, a CLI resume, or a TUI tab's
 * child. The claim is a lock in the session's own directory, so it holds across processes, and a holder that dies
 * leaves it to go stale. Within one process it is counted, so a resume that claims before it boots and the boot's
 * own claim are one claim.
 */
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { lockSync } from "proper-lockfile";
import { transcriptDir } from "./transcript.js";

/** A claim whose holder died lasts no longer than this; the holder refreshes it at half. */
export const CLAIM_STALE_MS = 30_000;

const held = new Map<string, { count: number; release: () => void }>();

/** Claims the session for this process. Returns its release, or null when another process holds it. */
export function claimSession(ledgerPath: string, sessionId: string): (() => void) | null {
  const dir = transcriptDir(ledgerPath, sessionId);
  const mine = held.get(dir);
  if (mine === undefined) {
    mkdirSync(dir, { recursive: true });
    let release: () => void;
    try {
      // A refresh that fails (the event loop blocked past the stale time) must not throw from a timer and kill the run.
      release = lockSync(join(dir, "resume"), { realpath: false, stale: CLAIM_STALE_MS, onCompromised: () => {} });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ELOCKED") return null;
      throw err;
    }
    held.set(dir, { count: 1, release });
  } else {
    mine.count += 1;
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const claim = held.get(dir);
    if (claim === undefined) return;
    claim.count -= 1;
    if (claim.count > 0) return;
    held.delete(dir);
    try {
      claim.release();
    } catch {
      // A claim already gone stale is released.
    }
  };
}

/** Whether this process holds the session's claim. */
export function claimedInThisProcess(ledgerPath: string, sessionId: string): boolean {
  return held.has(transcriptDir(ledgerPath, sessionId));
}

/**
 * Why a claim was refused, for the person (PR 88 finding 61): the holder may have died, and its claim then lapses
 * within `CLAIM_STALE_MS` of its last refresh, which the lock's age tells.
 */
export function claimRefusal(ledgerPath: string, sessionId: string): string {
  const base = `session ${sessionId} is already running in another process`;
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(join(transcriptDir(ledgerPath, sessionId), "resume.lock")).mtimeMs;
  } catch {
    return base;
  }
  const leftS = Math.min(CLAIM_STALE_MS / 1000, Math.max(1, Math.ceil((CLAIM_STALE_MS - ageMs) / 1000)));
  return `${base}. If that process has exited, its claim lapses within ${leftS}s; retry then`;
}

/**
 * Drops the claim a dead process left, so a recover that has confirmed the owner dead and taken the session over does
 * not wait out `CLAIM_STALE_MS` for it to lapse. Only a caller that took the session over may call it.
 */
export function breakDeadClaim(ledgerPath: string, sessionId: string): void {
  if (claimedInThisProcess(ledgerPath, sessionId)) return;
  rmSync(join(transcriptDir(ledgerPath, sessionId), "resume.lock"), { recursive: true, force: true });
}
