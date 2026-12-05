/**
 * One process runs a session at a time (PR 88 findings 9 and 60): its first process, a CLI resume, or a TUI tab's
 * child. The claim is a lock in the session's own directory, so it holds across processes, and a holder that dies
 * leaves it to go stale. Within one process it is counted, so a resume that claims before it boots and the boot's
 * own claim are one claim.
 */
import { mkdirSync } from "node:fs";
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
