/**
 * How long a reply and a thinking block took, timed from the engine's own events. The live event stream and the
 * transcript both read it, so the time a live session shows is the time its archive keeps.
 */
export class ReplyClock {
  private turnAt: number | undefined;
  private thinkingAt: number | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** Reads one engine event; returns the duration it closes: a reply's (`text_end`) or a thinking block's (`thinking_end`). */
  observe(type: string | undefined, inner: string | undefined): number | undefined {
    if (type === "turn_start") {
      this.turnAt = this.now();
      this.thinkingAt = undefined;
      return undefined;
    }
    if (type !== "message_update") return undefined;
    if (inner === "thinking_start") this.thinkingAt = this.now();
    else if (inner === "thinking_end") {
      const at = this.thinkingAt;
      this.thinkingAt = undefined;
      return at !== undefined ? Math.max(0, this.now() - at) : undefined;
    } else if (inner === "text_end") return this.turnAt !== undefined ? Math.max(0, this.now() - this.turnAt) : undefined;
    return undefined;
  }
}

/** `provider/model` from an engine message, when it names both. */
export function replyModel(message: { provider?: string; model?: string } | undefined): string | undefined {
  return message?.provider && message.model ? `${message.provider}/${message.model}` : undefined;
}
