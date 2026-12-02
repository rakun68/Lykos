// P24 T313 (#77): tracks per-session nested calls refused by a guard (seal, specialist guard, spec check,
// gate denial, user "No") and classifies each script outcome for the breaker and ledger (D3).

import type { CodemodeOutcome, CodemodeToolDetails } from "@lykos/coding-agent";

/**
 * Per-session tracker of nested calls refused by Lykos guards and of each nested call's raw arguments
 * (used by the evidence footer to print file paths rather than truncated JSON).
 */
export class NestedRefusalTracker {
  private readonly refusedByParent = new Map<string, Map<string, string>>();
  private readonly argsByCallId = new Map<string, unknown>();
  private readonly scriptCodeByCallId = new Map<string, string>();

  recordParentCode(toolCallId: string, code: string): void {
    this.scriptCodeByCallId.set(toolCallId, code);
  }

  parentCodeForNested(nestedCallId: string): string | undefined {
    const slash = nestedCallId.lastIndexOf("/");
    if (slash <= 0) return undefined;
    return this.scriptCodeByCallId.get(nestedCallId.slice(0, slash));
  }

  recordArgs(callId: string, args: unknown): void {
    this.argsByCallId.set(callId, args);
  }

  getArgs(callId: string): unknown {
    return this.argsByCallId.get(callId);
  }

  recordRefusal(parentToolCallId: string, callId: string, reason: string): void {
    let map = this.refusedByParent.get(parentToolCallId);
    if (map === undefined) {
      map = new Map<string, string>();
      this.refusedByParent.set(parentToolCallId, map);
    }
    map.set(callId, reason);
  }

  refusedCallIds(parentToolCallId: string): ReadonlySet<string> {
    const map = this.refusedByParent.get(parentToolCallId);
    return map !== undefined ? new Set(map.keys()) : new Set<string>();
  }

  refusedErrorTexts(parentToolCallId: string): readonly string[] {
    const map = this.refusedByParent.get(parentToolCallId);
    return map !== undefined ? [...map.values()] : [];
  }

  refusedReason(parentToolCallId: string, callId: string): string | undefined {
    return this.refusedByParent.get(parentToolCallId)?.get(callId);
  }

  argsSnapshot(): ReadonlyMap<string, unknown> {
    return this.argsByCallId;
  }
}

export interface ScriptClassification {
  outcome: CodemodeOutcome;
  /** Whether this script failure counts toward the per-session breaker and `sessions.script_failures` (D3). */
  counts: boolean;
}

/**
 * D3 classification:
 * - `ok` → does not count.
 * - `syntax` → counts (parseCodemodeSource failure or QuickJS SyntaxError).
 * - `timeout` → counts when the agent set `timeout_ms` (in Lykos there is no default script deadline, so a
 *   timeout is always the agent's own unless `agentSetTimeout` is explicitly false).
 * - `script` → counts UNLESS `details.errorText` matches a refused nested call's error text.
 * - `aborted`, `sandbox`, and session-end kills → do not count.
 */
export function classifyScript(
  details: Pick<CodemodeToolDetails, "outcome" | "errorText"> | undefined,
  refusedErrorTexts: readonly string[],
  agentSetTimeout: boolean,
): ScriptClassification {
  const outcome: CodemodeOutcome = details?.outcome ?? "ok";
  switch (outcome) {
    case "ok":
      return { outcome, counts: false };
    case "syntax":
      return { outcome, counts: true };
    case "timeout":
      return { outcome, counts: agentSetTimeout };
    case "aborted":
    case "sandbox":
      return { outcome, counts: false };
    case "script": {
      const err = details?.errorText?.trim();
      if (err !== undefined && err.length > 0) {
        const causedByRefusal = refusedErrorTexts.some((refused) => {
          const norm = refused.trim();
          return norm.length > 0 && (err === norm || err.includes(norm) || norm.includes(err));
        });
        if (causedByRefusal) return { outcome, counts: false };
      }
      return { outcome, counts: true };
    }
  }
}
