/** What a tool call's line says: what it was given (`toolSummary`), and once it ended how it went (`toolNote`). */

type Args = Record<string, unknown>;

const SHELL_TOOLS = new Set(["bash", "powershell", "shell"]);
const VALUE_MAX = 60;

function str(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function oneLine(text: string, max = VALUE_MAX): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

/** `src/a.ts:40-59`, from read's 1-based `offset` and its `limit`. */
function readRange(path: string, args: Args): string {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return path;
  const from = offset ?? 1;
  return limit === undefined ? `${path}:${from}-` : `${path}:${from}-${from + limit - 1}`;
}

/** A tool with no shape of its own: its first arguments, as `key=value`. */
function firstArgs(args: Args): string | undefined {
  const parts: string[] = [];
  for (const [key, v] of Object.entries(args)) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    if (v === "") continue;
    parts.push(`${key}=${oneLine(String(v), 40)}`);
    if (parts.length === 3) break;
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export function toolSummary(name: string, args: unknown): string {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return name;
  const a = args as Args;
  const path = str(a, "path");
  const command = str(a, "command");
  const pattern = str(a, "pattern");
  if (name === "tool_call") {
    const inner = str(a, "name") ?? str(a, "tool");
    const given = a.arguments ?? a.args ?? a.input;
    if (inner !== undefined) {
      const said = toolSummary(inner, given);
      return said === inner ? inner : `${inner} ${said}`;
    }
  }
  if (name === "agent") {
    const kind = str(a, "subagent_type") ?? str(a, "type");
    const what = str(a, "description") ?? str(a, "prompt");
    const said = [kind, what !== undefined ? oneLine(what) : undefined].filter((p) => p !== undefined).join(": ");
    if (said !== "") return said;
  }
  if (pattern !== undefined) return path !== undefined && path !== "." ? `${pattern} in ${path}` : pattern;
  if (path !== undefined) return name === "read" ? readRange(path, a) : path;
  if (command !== undefined) return command;
  const target = str(a, "url") ?? str(a, "query");
  if (target !== undefined) return target;
  return firstArgs(a) ?? name;
}

const STATUS_LINE = /(?:^|\n+)(?:Command exited with code|exit code) (-?\d+|none)\s*$/;

/**
 * How a call went, in a few words, and its output without the line that said so. Read from what the tool reported:
 * nothing is counted that the output does not hold whole.
 */
export function toolNote(name: string, args: unknown, result: unknown, output: string | undefined, failed: boolean): { note?: string; output?: string } {
  const plain = output !== undefined ? { output } : {};
  if (output === undefined) return plain;
  if (SHELL_TOOLS.has(name)) {
    // A command that worked may print such a line itself (`npm test; echo "exit code $?"`): that is its output.
    const exit = failed ? STATUS_LINE.exec(output) : null;
    if (exit) return { note: exit[1] === "none" ? "stopped" : `exit ${exit[1]}`, output: output.slice(0, exit.index) };
    const timedOut = /(?:^|\n)Command timed out after (\d+(?:\.\d+)?) seconds[^\n]*\s*$/.exec(output);
    if (timedOut) return { ...plain, note: `timed out after ${timedOut[1]}s` };
    const aborted = /(?:^|\n+)Command aborted\s*$/.exec(output);
    if (aborted) return { note: "stopped", output: output.slice(0, aborted.index) };
    return plain;
  }
  if (name !== "grep" && name !== "find" && name !== "glob" && name !== "ast_grep") return plain;
  const details = (result as { details?: Record<string, unknown> } | null | undefined)?.details;
  const count = (n: number, more: boolean): { note: string; output: string } => {
    const [one, many] = name === "find" || name === "glob" ? ["file", "files"] : ["match", "matches"];
    return { note: `${n}${more ? "+" : ""} ${n === 1 && !more ? one : many}`, output };
  };
  if (/^No (?:matches|files) found/.test(output)) return { ...plain, note: name === "find" || name === "glob" ? "no files" : "no matches" };
  if (name === "ast_grep") {
    return typeof details?.matchCount === "number" ? count(details.matchCount, details.limitReached === true) : plain;
  }
  // Context lines cannot be told from matches for certain, so a grep that asked for them is not counted.
  const context = (args as Args | null | undefined)?.context;
  if (name === "grep" && typeof context === "number" && context > 0) return plain;
  const more = details?.matchLimitReached !== undefined || details?.resultLimitReached !== undefined || details?.truncation !== undefined;
  const lines = output.replace(/\n\n\[[^\n]*\]\s*$/, "").split("\n").filter((l) => l.trim() !== "");
  const kept = name === "grep" ? lines.filter((l) => /:\d+: ?/.test(l)) : lines;
  // A line of another shape (a refusal, a notice) means the output is not the list this counts.
  if (kept.length === 0 || kept.length !== lines.length) return plain;
  return count(kept.length, more);
}
