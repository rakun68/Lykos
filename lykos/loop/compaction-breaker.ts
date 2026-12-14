/**
 * CMP-10: session-scoped circuit breaker for automatic compaction.
 *
 * As Claude Code does, automatic compaction stops for the session after 3 consecutive failures so a
 * broken compaction call is not retried (and paid for) before every turn and after every run.
 * Manual `/compact` still runs (Engine's `compact()` does not gate on `compaction.enabled`) and, on
 * success, resets the counter and re-enables automatic compaction.
 */
import type { CompactionRecord } from "./self-compact.js";
import { resolveCompactionEnd } from "../session/live-capture.js";

export const AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES = 3;

export const AUTO_COMPACT_PAUSED_NOTICE =
  `Automatic compaction paused after ${AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES} consecutive failures. Run /compact manually when ready.`;

export interface CompactionBreakerSettings {
  getCompactionEnabled(): boolean;
  applyOverrides(overrides: { compaction?: { enabled?: boolean } }): void;
}

export interface CompactionBreakerSession {
  subscribe(listener: (event: unknown) => void): () => void;
  readonly settingsManager: CompactionBreakerSettings;
}

export interface AutoCompactionBreaker {
  readonly consecutiveFailures: number;
  readonly tripped: boolean;
  /** Attach or replace the user-facing notice sink once the surface exists. */
  setOnTrip(listener: (notice: string) => void): void;
  unsubscribe(): void;
}

export interface AutoCompactionBreakerOptions {
  maxFailures?: number;
  compactionRecords?: () => ReadonlyArray<CompactionRecord>;
  onTrip?: (notice: string) => void;
}

interface CompactionEventLike {
  type?: string;
  reason?: string;
  aborted?: boolean;
  result?: unknown;
  errorMessage?: string;
}

function inertBreaker(): AutoCompactionBreaker {
  return {
    get consecutiveFailures(): number {
      return 0;
    },
    get tripped(): boolean {
      return false;
    },
    setOnTrip(): void {},
    unsubscribe(): void {},
  };
}

export function attachAutoCompactionBreaker(
  session: CompactionBreakerSession,
  opts?: AutoCompactionBreakerOptions,
): AutoCompactionBreaker {
  const maxFailures = opts?.maxFailures ?? AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES;
  let onTrip = opts?.onTrip;
  let consecutiveFailures = 0;
  let tripped = false;
  let wasEnabledBeforeTrip = false;
  let notifiedCurrentTrip = false;
  let recordsBefore = 0;

  // A stand-in session (boot tests) has no event stream: nothing to watch, so the breaker never trips.
  if (typeof session.subscribe !== "function") return inertBreaker();
  const unsubscribe = session.subscribe((raw) => {
    const ev = raw as CompactionEventLike;
    if (ev.type === "compaction_start") {
      recordsBefore = opts?.compactionRecords?.().length ?? 0;
      return;
    }
    if (ev.type !== "compaction_end") return;

    const resolved = resolveCompactionEnd(ev, opts?.compactionRecords?.().slice(recordsBefore) ?? []);
    if (resolved.aborted) return;

    const succeeded = resolved.error === undefined && (ev.result !== undefined || resolved.fromShake === true);
    if (succeeded) {
      consecutiveFailures = 0;
      if (tripped) {
        tripped = false;
        notifiedCurrentTrip = false;
        if (wasEnabledBeforeTrip) {
          session.settingsManager.applyOverrides({ compaction: { enabled: true } });
        }
      }
      return;
    }

    if (ev.reason !== "threshold" && ev.reason !== "overflow") return;
    consecutiveFailures += 1;
    if (consecutiveFailures >= maxFailures && !tripped) {
      wasEnabledBeforeTrip = session.settingsManager.getCompactionEnabled();
      tripped = true;
      if (wasEnabledBeforeTrip) {
        session.settingsManager.applyOverrides({ compaction: { enabled: false } });
      }
      if (!notifiedCurrentTrip && onTrip !== undefined) {
        notifiedCurrentTrip = true;
        onTrip(AUTO_COMPACT_PAUSED_NOTICE);
      }
    }
  });

  return {
    get consecutiveFailures(): number {
      return consecutiveFailures;
    },
    get tripped(): boolean {
      return tripped;
    },
    setOnTrip(listener: (notice: string) => void): void {
      onTrip = listener;
      if (tripped && !notifiedCurrentTrip) {
        notifiedCurrentTrip = true;
        listener(AUTO_COMPACT_PAUSED_NOTICE);
      }
    },
    unsubscribe,
  };
}
