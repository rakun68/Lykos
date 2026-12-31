/**
 * What a running session is doing, as it does it: the events `lykos run --events` prints and an MCP progress
 * notification names. A session's subagents report through it too, each event naming its session.
 */
import type { AgentSessionEvent } from "@lykos/coding-agent";
import { toolSummary } from "../surface/tool-line.js";

export type SessionProgressEvent =
  | { type: "turn"; session: string; turn: number }
  | { type: "tool_start"; session: string; id: string; tool: string; summary: string }
  | { type: "tool_end"; session: string; id: string; tool: string; ok: boolean }
  /** One whole assistant message, sent when it is complete. */
  | { type: "text"; session: string; text: string }
  | { type: "subagent_start"; session: string; parent: string; specialist: string; description: string }
  | { type: "subagent_end"; session: string; parent: string; status: string };

const EVENT_TYPES: ReadonlySet<unknown> = new Set(["turn", "tool_start", "tool_end", "text", "subagent_start", "subagent_end"]);

/** An event read from another process, or undefined when it is not one. */
export function asProgressEvent(value: unknown): SessionProgressEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as { type?: unknown; session?: unknown };
  return EVENT_TYPES.has(v.type) && typeof v.session === "string" ? (value as SessionProgressEvent) : undefined;
}

const LINE_CHARS = 200;

/** The event as one line, or undefined for one that says nothing a reader wants (a turn, a tool that worked). */
export function progressLine(event: SessionProgressEvent): string | undefined {
  const who = `[${event.session.slice(0, 8)}]`;
  const flat = (s: string): string => {
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > LINE_CHARS ? `${one.slice(0, LINE_CHARS - 1)}…` : one;
  };
  switch (event.type) {
    case "turn":
      return undefined;
    case "tool_start":
      return flat(`${who} ${event.tool} ${event.summary}`);
    case "tool_end":
      return event.ok ? undefined : `${who} ${event.tool} failed`;
    case "text":
      return event.text.trim() === "" ? undefined : flat(`${who} ${event.text}`);
    case "subagent_start":
      return flat(`${who} subagent started: ${event.specialist}, ${event.description}`);
    case "subagent_end":
      return `${who} subagent ${event.status}`;
  }
}

/** Reports a session's turns, tool calls and messages to `emit`. Returns the unsubscribe. */
export function watchProgress(
  session: { sessionId: string; subscribe(listener: (ev: AgentSessionEvent) => void): () => void },
  emit: (event: SessionProgressEvent) => void,
): () => void {
  let turn = 0;
  return session.subscribe((ev) => {
    const id = session.sessionId;
    if (ev.type === "turn_start") {
      turn += 1;
      emit({ type: "turn", session: id, turn });
    } else if (ev.type === "tool_execution_start") {
      emit({ type: "tool_start", session: id, id: ev.toolCallId, tool: ev.toolName, summary: toolSummary(ev.toolName, ev.args) });
    } else if (ev.type === "tool_execution_end") {
      emit({ type: "tool_end", session: id, id: ev.toolCallId, tool: ev.toolName, ok: !ev.isError });
    } else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_end") {
      emit({ type: "text", session: id, text: ev.assistantMessageEvent.content });
    }
  });
}
