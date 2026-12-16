/**
 * What the engine server keeps of a session's events, for a client that subscribes late or comes back (PR 88
 * finding 50). Each event keeps its seq. A run of text or thinking deltas is folded into one event once something
 * else follows it: the client that followed it live already has every piece, and one that comes back needs only the
 * text. A client that left mid-run is sent the part of the run after the last seq it saw, never the whole again.
 */
import type { Event, EventData } from "./protocol.js";

type DeltaType = "message.delta" | "thinking.delta";

function isDelta(data: EventData): data is Extract<EventData, { type: DeltaType }> {
  return data.type === "message.delta" || data.type === "thinking.delta";
}

/** A folded run: the seq of its first delta, and the text's length after each delta of the run, in order. */
interface Fold {
  firstSeq: number;
  ends: number[];
}

export class EventLog {
  private readonly kept: Event[] = [];
  private readonly folds = new WeakMap<Event, Fold>();
  private seq = 0;
  /** Where the deltas not folded yet start in `kept`. */
  private openFrom = 0;

  constructor(private readonly session: string) {}

  /** The seq of the newest event, 0 before the first. */
  get lastSeq(): number {
    return this.seq;
  }

  /** How many events are kept: folded runs count once. */
  get size(): number {
    return this.kept.length;
  }

  push(data: EventData): Event {
    if (!isDelta(data)) this.fold();
    const event: Event = { event: data.type, session: this.session, seq: ++this.seq, data };
    this.kept.push(event);
    if (!isDelta(data)) this.openFrom = this.kept.length;
    return event;
  }

  /** Every event after `seq`, oldest first; a folded run the seq falls inside is cut to what came after it. */
  after(seq: number): Event[] {
    let lo = 0;
    let hi = this.kept.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.kept[mid]!.seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    const out = this.kept.slice(lo);
    const first = out[0];
    const fold = first !== undefined ? this.folds.get(first) : undefined;
    if (first !== undefined && fold !== undefined && seq >= fold.firstSeq) {
      const data = first.data as Extract<EventData, { type: DeltaType }>;
      out[0] = { ...first, from: seq + 1, data: { ...data, text: data.text.slice(fold.ends[seq - fold.firstSeq]!) } };
    }
    return out;
  }

  /** Folds each run of one delta type since the last other event into one event, at the run's last seq. */
  private fold(): void {
    const open = this.kept.splice(this.openFrom);
    let i = 0;
    while (i < open.length) {
      const type = open[i]!.data.type;
      let j = i;
      while (j + 1 < open.length && open[j + 1]!.data.type === type) j += 1;
      if (j === i) {
        this.kept.push(open[i]!);
      } else {
        let text = "";
        let outputTokens: number | undefined;
        const ends: number[] = [];
        for (let k = i; k <= j; k += 1) {
          const d = open[k]!.data as Extract<EventData, { type: DeltaType }>;
          text += d.text;
          if (d.outputTokens !== undefined) outputTokens = d.outputTokens;
          ends.push(text.length);
        }
        const last = open[j]!;
        const folded: Event = {
          ...last,
          from: open[i]!.seq,
          data: { type: type as DeltaType, text, ...(outputTokens !== undefined ? { outputTokens } : {}) },
        };
        this.folds.set(folded, { firstSeq: open[i]!.seq, ends });
        this.kept.push(folded);
      }
      i = j + 1;
    }
    this.openFrom = this.kept.length;
  }
}
