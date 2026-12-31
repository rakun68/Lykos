/**
 * The line a project's subagents wait in when `delegation.max_sessions` caps them. With no cap nobody waits.
 *
 * The ledger decides whether a session fits (`delegate/ownership.ts` `admit`): it sees every process's sessions. The
 * line decides who asks it next, in arrival order, and when waiting is pointless. A session frees its slot when it
 * ends, and a subagent whose own subagent is waiting here cannot end. When every running one is in that state the cap
 * is full of parents, and the first of those waiting subagents is refused so its parent can go on without it.
 */
interface Place {
  /** The session that asked for this subagent. */
  parent: string;
  wake: () => void;
}

/** `full`: the cap is reached and no session here can free a slot. `aborted`: the caller's signal ended the wait. */
export type LineRefusal = "full" | "aborted";

export class ChildLine {
  /** Subagents admitted and not finished. */
  private readonly running = new Set<string>();
  private readonly places: Place[] = [];
  private releases = 0;
  /** `releases` when the first in line last found the cap reached. Equal to it now: still reached, as far as is known. */
  private fullAt = -1;

  get runningCount(): number {
    return this.running.size;
  }

  /**
   * Waits for `child`'s turn and calls `ask`, again after each finished sibling, until it answers something other than
   * `full`. The child counts as running once `ask` says it was admitted, until its `release`.
   */
  async enter<T>(child: string, parent: string, ask: () => Promise<{ admitted: boolean; value: T } | "full">, signal?: AbortSignal): Promise<T | LineRefusal> {
    const place: Place = { parent, wake: () => undefined };
    this.places.push(place);
    // Its parent now waits on it, which may leave nobody running that can finish: those already here look again.
    this.wakeAll();
    const onAbort = (): void => place.wake();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal?.aborted === true) return "aborted";
        // Made before the checks, so a release during them is not missed.
        const changed = new Promise<void>((resolve) => (place.wake = resolve));
        if (this.places[0] === place && this.fullAt !== this.releases) {
          const before = this.releases;
          const answer = await ask();
          if (answer !== "full") {
            if (answer.admitted) this.running.add(child);
            return answer.value;
          }
          if (this.releases !== before) continue;
          this.fullAt = before;
          this.wakeAll();
        }
        if (this.hopeless(place)) return "full";
        await changed;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.places.splice(this.places.indexOf(place), 1);
      this.wakeAll();
    }
  }

  release(child: string): void {
    if (!this.running.delete(child)) return;
    this.releases += 1;
    this.wakeAll();
  }

  /** No slot will come free here, and `place` is the one to give up. */
  private hopeless(place: Place): boolean {
    if (this.fullAt !== this.releases) return false;
    if (this.running.size === 0) return this.places[0] === place;
    const waitingFor = new Set(this.places.map((p) => p.parent));
    for (const id of this.running) if (!waitingFor.has(id)) return false;
    return this.places.find((p) => this.running.has(p.parent)) === place;
  }

  private wakeAll(): void {
    for (const place of this.places) place.wake();
  }
}

const lines = new Map<string, ChildLine>();

/** The one line of a project in this process. */
export function childLineOf(project: string): ChildLine {
  let line = lines.get(project);
  if (line === undefined) {
    line = new ChildLine();
    lines.set(project, line);
  }
  return line;
}
