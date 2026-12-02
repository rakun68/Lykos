// P24 T313 (#77, D3, D9): per-session Code Mode breaker.
//
// Counts consecutive counted script failures. A successful script resets the streak to 0; a non-counted
// outcome (guard refusal, abort, sandbox failure, session-end kill) leaves the streak unchanged.
// At `breaker_failures`:
// - mode `on`: refuses later scripts this session and tells the model to use the direct tools.
// - mode `only`: trips the breaker, aborts the current turn, and ends a headless run with reason `codemode_breaker`.

import type { CodemodeOutcome } from "@lykos/coding-agent";
import type { CodemodeSettings } from "./settings.js";

export const CODEMODE_BREAKER_REASON = "codemode_breaker";

export class CodemodeBreaker {
  private consecutive = 0;
  private totalFailures = 0;
  private tripped = false;

  constructor(
    readonly limit: number,
    readonly mode: CodemodeSettings["mode"],
  ) {}

  get isTripped(): boolean {
    return this.tripped;
  }

  get consecutiveFailures(): number {
    return this.consecutive;
  }

  get countedFailures(): number {
    return this.totalFailures;
  }

  /** Text returned by the `codemode` tool once tripped, or when aborting in `only` mode. */
  message(): string {
    if (this.mode === "only") {
      return `this model failed ${this.limit} scripts in a row in scripts-only mode`;
    }
    return `Code Mode is off for this session: ${this.limit} scripts failed in a row. Use the direct tools.`;
  }

  /** Status line text for the TUI once tripped in `on` mode; undefined before trip. */
  statusLine(): string | undefined {
    if (!this.tripped) return undefined;
    return `codemode off: ${this.limit} failed`;
  }

  /** Record one script's outcome and classification. Returns `{ justTripped: true }` on the exact call that trips it. */
  record(outcome: CodemodeOutcome, counts: boolean): { justTripped: boolean } {
    if (outcome === "ok") {
      this.consecutive = 0;
      return { justTripped: false };
    }
    if (!counts) {
      return { justTripped: false };
    }
    this.totalFailures += 1;
    this.consecutive += 1;
    if (!this.tripped && this.consecutive >= this.limit) {
      this.tripped = true;
      return { justTripped: true };
    }
    return { justTripped: false };
  }
}
