// P24 T312 (#76): script metrics computed from a session's transcript for the ledger's `sessions` table.
//
// Bytes are UTF-8 bytes of the stored result text, never estimated tokens: for Engine's `{ content: [{ type: "text",
// text }] }` shape, the text blocks joined by "\n"; for a bare string, the string itself; for a spill stub
// (`{ truncated: true, bytes, artifact }`), the recorded uncompressed byte count.

import { CODEMODE_TOOL_NAME } from "@lykos/coding-agent";
import { toolResultBytes } from "../loop/exploration.js";
import type { TranscriptEventInput } from "../session/transcript.js";

export interface ScriptMetrics {
  scriptCalls: number;
  scriptFailures: number;
  scriptNestedCalls: number;
  scriptOutputBytes: number;
  scriptNestedResultBytes: number;
  scriptBreakerTripped: number;
}

/** Extract the stored text from a tool result (`{ content: [{ type: "text", text }] }` or bare string). */
export function extractToolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (typeof result !== "object" || result === null) return undefined;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const rec = block as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

/** UTF-8 byte length of a stored tool result's text (never tokens). */
export function storedResultTextBytes(result: unknown): number {
  if (result === undefined || result === null) return 0;
  if (typeof result === "string") return Buffer.byteLength(result, "utf8");
  if (typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (rec.truncated === true && typeof rec.bytes === "number" && Number.isFinite(rec.bytes)) {
      return Math.max(0, Math.trunc(rec.bytes));
    }
    const text = extractToolResultText(result);
    if (text !== undefined) return Buffer.byteLength(text, "utf8");
  }
  return toolResultBytes(result);
}

/**
 * Derive the six `sessions.script_*` columns from a session's transcript events.
 * Optional overrides let T313 pass D3's classified failure count and breaker trip state.
 */
export function summarizeScriptMetrics(
  events: ReadonlyArray<TranscriptEventInput>,
  overrides?: { failures?: number; breakerTripped?: boolean },
): ScriptMetrics {
  let scriptCalls = 0;
  let scriptFailures = 0;
  let scriptNestedCalls = 0;
  let scriptOutputBytes = 0;
  let scriptNestedResultBytes = 0;

  for (const ev of events) {
    if (ev.kind === "tool_call") {
      if (ev.parent_tool_call_id !== undefined) {
        scriptNestedCalls += 1;
      } else if (ev.name === CODEMODE_TOOL_NAME) {
        scriptCalls += 1;
      }
    } else if (ev.kind === "tool_result") {
      if (ev.parent_tool_call_id !== undefined) {
        scriptNestedResultBytes += storedResultTextBytes(ev.result);
      } else if (ev.name === CODEMODE_TOOL_NAME) {
        if (ev.state === "error") scriptFailures += 1;
        scriptOutputBytes += storedResultTextBytes(ev.result);
      }
    }
  }

  return {
    scriptCalls,
    scriptFailures: overrides?.failures ?? scriptFailures,
    scriptNestedCalls,
    scriptOutputBytes,
    scriptNestedResultBytes,
    scriptBreakerTripped: overrides?.breakerTripped === true ? 1 : 0,
  };
}
