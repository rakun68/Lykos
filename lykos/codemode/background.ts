// P24 T318 (#78, D7, D14): background Code Mode scripts, adopted into the session's JobRegistry.
//
// When a script exceeds `engine.codemode.background_after_ms`, the engine unlinks it from the turn's abort
// signal, releases its foreground worker slot, and hands it here. We adopt it into `jobs` as `kind: "script"`,
// stream finished nested call rows into its log, classify its outcome for the breaker when it ends, append
// the D12 evidence footer, record its completion/cancellation in the transcript, and close the job with its
// capped result text so T319's wake delivers it.

import type { CodemodeBackgroundJob, CodemodeToolDetails } from "@lykos/coding-agent";
import type { JobRecord, JobRegistry } from "../tools/job-runner.js";
import type { CodemodeBreaker } from "./breaker.js";
import { formatEvidenceFooter } from "./footer.js";
import { extractToolResultText } from "./metrics.js";
import { classifyScript, type NestedRefusalTracker } from "./refusals.js";
import type { CodemodeSettings } from "./settings.js";

const COMMAND_PREVIEW_CHARS = 80;

/** First non-empty line of `code`, trimmed and truncated to 80 chars. */
export function scriptCommandLabel(code: string): string {
  const line =
    code
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "(empty)";
  const clipped = line.length > COMMAND_PREVIEW_CHARS ? `${line.slice(0, COMMAND_PREVIEW_CHARS - 1)}…` : line;
  return `codemode: ${clipped}`;
}

export function runningBackgroundScripts(jobs: JobRegistry): JobRecord[] {
  return jobs.list().filter((j) => j.kind === "script" && j.status === "running");
}

/**
 * D14: refuse starting a new script when `jobs.list()` already holds `max_background` running scripts.
 * Returns the refusal text, or undefined when capacity is available.
 */
export function checkBackgroundCapacity(jobs: JobRegistry, maxBackground: number): string | undefined {
  const running = runningBackgroundScripts(jobs);
  if (running.length === 0 || running.length < maxBackground) return undefined;
  const list = running.map((j) => `${j.id} (${j.command})`).join(", ");
  return `${running.length} background scripts are running: ${list}. Stop one with \`hub stop <id>\` or wait.`;
}

export interface BackgroundScriptCompletionRecord {
  toolCallId: string;
  jobId: string;
  state: "ok" | "error";
  cancelled: boolean;
  resultText: string;
  details: CodemodeToolDetails | undefined;
}

export interface AdoptBackgroundScriptOpts {
  jobs: JobRegistry;
  job: CodemodeBackgroundJob;
  settings: CodemodeSettings;
  breaker?: CodemodeBreaker;
  refusals?: NestedRefusalTracker;
  getSessionId?: () => string;
  onOnlyBreakerTrip?: (message: string) => void;
  onComplete?: (record: BackgroundScriptCompletionRecord) => void;
}

export function adoptBackgroundScript(opts: AdoptBackgroundScriptOpts): { jobId: string } {
  const { jobs, job, settings, breaker, refusals, getSessionId, onOnlyBreakerTrip, onComplete } = opts;
  let cancelledByHost = false;
  const adopted = jobs.adopt({
    kind: "script",
    command: scriptCommandLabel(job.code),
    kill: () => {
      cancelledByHost = true;
      job.cancel("stopped");
    },
  });
  const jobId = adopted.record.id;

  // Stream finished nested calls into the job log as they complete.
  const loggedCalls = new Set<string>();
  const unsubscribe = job.onUpdate((details) => {
    for (const call of details.calls) {
      if (call.status === "running" || loggedCalls.has(call.id)) continue;
      loggedCalls.add(call.id);
      const duration = call.durationMs !== undefined ? ` (${Math.round(call.durationMs)}ms)` : "";
      const err = call.error ? `: ${call.error}` : "";
      adopted.write(Buffer.from(`[nested] ${call.id} ${call.name} ${call.status}${duration}${err}\n`, "utf8"));
    }
  });

  void job.completion
    .then((res) => {
      unsubscribe();
      const details = res.details;
      const refusedTexts = refusals?.refusedErrorTexts(job.toolCallId) ?? [];
      if (breaker !== undefined) {
        const cls = classifyScript(details, refusedTexts, true);
        const { justTripped } = breaker.record(cls.outcome, cls.counts);
        if (justTripped && settings.mode === "only") {
          onOnlyBreakerTrip?.(breaker.message());
        }
      }

      const footer = formatEvidenceFooter({
        calls: details?.calls ?? [],
        refusedCallIds: refusals?.refusedCallIds(job.toolCallId) ?? new Set<string>(),
        argsByCallId: refusals?.argsSnapshot() ?? new Map<string, unknown>(),
        sessionId: getSessionId?.() || "(session)",
        toolCallId: job.toolCallId,
      });

      const baseText = extractToolResultText(res) ?? "";
      const fullText = footer !== undefined ? `${baseText}\n\n${footer}` : baseText;
      const cancelled = cancelledByHost || details?.outcome === "aborted";
      const finalText = cancelled ? `cancelled: ${fullText}` : fullText;

      adopted.write(Buffer.from(`${finalText}\n`, "utf8"));
      onComplete?.({
        toolCallId: job.toolCallId,
        jobId,
        state: res.isError ? "error" : "ok",
        cancelled,
        resultText: finalText,
        details,
      });
      adopted.end(res.isError ? 1 : 0, finalText);
    })
    .catch((err: unknown) => {
      unsubscribe();
      const msg = err instanceof Error ? err.message : String(err);
      const finalText = cancelledByHost ? `cancelled: ${msg}` : `Script failed: ${msg}`;
      adopted.write(Buffer.from(`${finalText}\n`, "utf8"));
      onComplete?.({
        toolCallId: job.toolCallId,
        jobId,
        state: "error",
        cancelled: cancelledByHost,
        resultText: finalText,
        details: undefined,
      });
      adopted.end(1, finalText);
    });

  return { jobId };
}
