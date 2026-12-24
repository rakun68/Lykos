// A reply that ends with nothing to show for it.
//
// Two ways a turn used to end as "done" with no answer and no word about it: the reply hit the model's output limit
// (often while it was still thinking, so there was no text and no tool call), or the model stopped after thinking
// and wrote nothing. The harness extension asks it to go on, a bounded number of times, and what is left after that
// is an error the person reads.

import { SELF_COMPACT_TOOL_NAME } from "./self-compact.js";

/** The custom message that asks the model to go on. */
export const CONTINUE_TYPE = "lykos-continue";

/** Replies in a row that may be cut at the output limit before the turn is given up. */
export const CUT_OFF_TRIES = 3;
/** Empty replies in one prompt that are answered with a request to go on. */
const EMPTY_TRIES = 1;

/** The part of an assistant message this module reads. */
export interface EndedReply {
  role?: string;
  stopReason?: string;
  content?: unknown;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface SilentStopState {
  cutOffs: number;
  empties: number;
  /** The last tool that ran since the prompt: after `self_compact` an empty reply is what was asked for. */
  lastTool: string | undefined;
}

export function newSilentStopState(): SilentStopState {
  return { cutOffs: 0, empties: 0, lastTool: undefined };
}

export type SilentStop =
  /** `drop`: the reply holds only thinking, which a provider may refuse to be sent back on its own. */
  | { action: "continue"; ask: string; notice: string; drop: boolean }
  | { action: "give-up"; error: string; drop: boolean };

/** What the person is told when a session entry is a request to go on; undefined for any other entry. */
export function continueNotice(entry: unknown): string | undefined {
  const e = entry as { customType?: string; details?: { notice?: unknown } } | undefined;
  return e?.customType === CONTINUE_TYPE && typeof e.details?.notice === "string" ? e.details.notice : undefined;
}

/** What to do about a reply that ended the turn, or undefined when it ended it properly. */
export function judgeReply(state: SilentStopState, reply: EndedReply, contextWindow: number): SilentStop | undefined {
  const blocks = Array.isArray(reply.content) ? (reply.content as Array<{ type?: string; text?: string }>) : [];
  const said = blocks.some((b) => b.type === "text" && (b.text ?? "").trim() !== "");
  // The engine answers a cut-off tool call with an error the model reads, so that turn goes on by itself.
  if (reply.role !== "assistant" || blocks.some((b) => b.type === "toolCall")) {
    state.cutOffs = 0;
    return undefined;
  }
  if (reply.stopReason === "length") {
    const output = reply.usage?.output ?? 0;
    const used = output + (reply.usage?.input ?? 0) + (reply.usage?.cacheRead ?? 0) + (reply.usage?.cacheWrite ?? 0);
    // Cut because the context is full: the engine compacts and tries again.
    if (output === 0 || (contextWindow > 0 && used >= contextWindow * 0.95)) return undefined;
    state.cutOffs += 1;
    const limit = `the reply reached the model's output limit (${output.toLocaleString("en-US")} tokens)${said ? "" : " before it answered"}`;
    if (state.cutOffs > CUT_OFF_TRIES) {
      return {
        action: "give-up",
        error: `${limit}, ${state.cutOffs} times in a row. Ask for a smaller step, lower the effort, or set a higher maxTokens for this model in config.yaml.`,
        drop: !said,
      };
    }
    return {
      action: "continue",
      ask: said
        ? "[lykos] Your reply was cut off at the output token limit. Go on from exactly where it stopped, without repeating or summarising it. Do large work in several smaller tool calls."
        : `[lykos] Your last reply reached the output token limit (${output} tokens) while you were still thinking, so no answer and no tool call came through and that thinking is gone. Think briefly this time, then act. Do large work in several smaller tool calls, for example one edit per section instead of a whole file.`,
      notice: `${limit}; asked it to go on (${state.cutOffs} of ${CUT_OFF_TRIES})`,
      drop: !said,
    };
  }
  state.cutOffs = 0;
  if (reply.stopReason !== "stop" || said || state.lastTool === SELF_COMPACT_TOOL_NAME) return undefined;
  state.empties += 1;
  if (state.empties > EMPTY_TRIES) return { action: "give-up", error: "the model ended its turn without an answer, twice. Send a message to go on.", drop: true };
  return {
    action: "continue",
    ask: "[lykos] Your last reply held no text and no tool call. Go on with the task, or say what you did and what is left.",
    notice: "the model ended its turn without an answer; asked it to go on",
    drop: true,
  };
}
