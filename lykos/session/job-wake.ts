// P24 T319 (#79, D13, D15): one wake mechanism for every background job (scripts and shell jobs alike).
//
// Listens to `job_end`. Jobs stopped by `hub stop`, `/rewind`, or session end (`status === "stopped"`) do NOT
// wake. Others become a notice: a moved script's capped result text, or for a shell job:
//   "job `<id>` (`<command>`) exited with code N; `hub logs <id>` reads its output"
//
// - While a turn runs: notices are drained onto the next tool result (`harness-extension.ts`).
// - While idle, interactive (`interactive.ts`): `waitNext()` races against `nextLine()` to start an automatic
//   turn, up to `jobs.max_automatic_turns` consecutive automatic turns without a user message.
// - Headless (`session.ts`, D15): after `prompt` settles, while jobs run, waits on `waitNext()` and continues.

import type { JobRecord } from "../tools/job-runner.js";

/** Formats the wake notice for a job that ended on its own (not stopped by user/rewind/session-end). */
export function formatJobNotice(job: JobRecord): string | undefined {
  if (job.status === "stopped") return undefined;
  if (job.kind === "script" || job.kind === "agent") {
    const text = job.result?.trim();
    if (text && text.length > 0) return text;
    return `background ${job.kind === "agent" ? "subagent" : "script"} \`${job.id}\` (${job.command}) exited with code ${job.exitCode ?? "?"}; \`hub logs ${job.id}\` reads its output`;
  }
  return `job \`${job.id}\` (\`${job.command}\`) exited with code ${job.exitCode ?? "?"}; \`hub logs ${job.id}\` reads its output`;
}

export class JobWakeQueue {
  private readonly notices: string[] = [];
  private waiter: ((notices: string[] | null) => void) | undefined;
  private readonly queuedListeners = new Set<(pendingCount: number) => void>();
  private closed = false;

  get pendingCount(): number {
    return this.notices.length;
  }

  /** Subscribes to notices queued while no `waitNext()` is actively listening (e.g., past `max_automatic_turns`). */
  onQueued(listener: (pendingCount: number) => void): () => void {
    this.queuedListeners.add(listener);
    return () => this.queuedListeners.delete(listener);
  }

  /** Called from `boot.ts`'s `onJobEnd` whenever any job in `JobRegistry` finishes. */
  onJobEnd(job: JobRecord): void {
    if (this.closed) return;
    const notice = formatJobNotice(job);
    if (notice === undefined) return;
    if (this.waiter !== undefined) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve([notice]);
      return;
    }
    this.notices.push(notice);
    for (const listener of this.queuedListeners) listener(this.notices.length);
  }

  /** Drains all currently queued notices without waiting. */
  drain(): string[] {
    if (this.notices.length === 0) return [];
    return this.notices.splice(0, this.notices.length);
  }

  /**
   * Resolves immediately if notices are queued, otherwise waits for the next job end.
   * Returns `null` if closed or aborted.
   */
  waitNext(signal?: AbortSignal): Promise<string[] | null> {
    if (this.notices.length > 0) {
      return Promise.resolve(this.drain());
    }
    if (this.closed || signal?.aborted) {
      return Promise.resolve(null);
    }
    return new Promise<string[] | null>((resolve) => {
      const onAbort = () => {
        if (this.waiter === finish) this.waiter = undefined;
        resolve(null);
      };
      const finish = (items: string[] | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(items);
      };
      this.waiter = finish;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Cancels any pending `waitNext` with `null` without closing the queue (e.g. when a user line won the race). */
  cancelWait(): void {
    if (this.waiter !== undefined) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(null);
    }
  }

  close(): void {
    this.closed = true;
    this.cancelWait();
  }
}
