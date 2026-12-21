/**
 * What an error no command handled prints: `lykos: ` and the message's first line, or the whole stack for LYKOS_DEBUG.
 * A parser's message goes on with its source and a caret, over blank lines. An error without a message (Node's
 * AggregateError for a refused connection) is named by its class and code.
 */
export function uncaughtLine(error: unknown, debug: boolean): string {
  if (debug && error instanceof Error && error.stack !== undefined) return prefixed(error.stack);
  const lines = (error instanceof Error ? error.message : String(error)).split("\n").filter((line) => line.trim() !== "");
  if (lines[0] === undefined) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return prefixed([error instanceof Error ? error.name : "unknown error", ...(typeof code === "string" ? [code] : [])].join(" "));
  }
  return prefixed(`${lines[0]}${lines.length > 1 ? " (LYKOS_DEBUG=1 shows the rest)" : ""}`);
}

/** Lykos's own errors already say `lykos: ...`. */
function prefixed(text: string): string {
  return text.startsWith("lykos") ? text : `lykos: ${text}`;
}
