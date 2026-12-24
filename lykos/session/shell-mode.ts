// `!` shell mode: a command the person runs themself from the prompt, as Claude Code's bash mode and OpenCode's
// shell mode do. It runs through the session's executor, in the session's folder, with no approval: the person typed
// it. No model call is made. Its command and output ride in on the front of the next prompt, in Claude Code's
// `<bash-input>` / `<bash-stdout>` form, so the model sees what the person saw and the transcript keeps it in the
// prompt's text.
import type { BashOperations } from "@lykos/coding-agent";
import { tailOf } from "../text-cut.js";

/** The most output kept for the model, from the end: the end of a command's output is what says how it went. */
export const SHELL_OUTPUT_MAX = 30_000;

export interface ShellRun {
  output: string;
  exitCode: number | null;
  /** The output was longer than `SHELL_OUTPUT_MAX` and its start was cut. */
  truncated: boolean;
}

/** Runs `command` in `cwd` with `ops`, keeping the last `SHELL_OUTPUT_MAX` characters of its output. */
export async function runShellLine(ops: BashOperations, cwd: string, command: string, signal?: AbortSignal): Promise<ShellRun> {
  let output = "";
  let truncated = false;
  const decoder = new TextDecoder();
  const onData = (data: Buffer): void => {
    output += decoder.decode(data, { stream: true });
    if (output.length > SHELL_OUTPUT_MAX * 2) {
      output = tailOf(output, SHELL_OUTPUT_MAX);
      truncated = true;
    }
  };
  let exitCode: number | null;
  try {
    ({ exitCode } = await ops.exec(command, cwd, { onData, ...(signal !== undefined ? { signal } : {}) }));
  } catch (err) {
    output += `${output.length > 0 && !output.endsWith("\n") ? "\n" : ""}${err instanceof Error ? err.message : String(err)}`;
    exitCode = null;
  }
  output += decoder.decode();
  if (output.length > SHELL_OUTPUT_MAX) {
    output = tailOf(output, SHELL_OUTPUT_MAX);
    truncated = true;
  }
  return { output, exitCode, truncated };
}

/** One run as the model is sent it. */
export function shellNote(command: string, run: ShellRun): string {
  const out = run.output.replace(/\s+$/, "");
  const cut = run.truncated ? `[the first part of the output was cut; the last ${SHELL_OUTPUT_MAX} characters follow]\n` : "";
  const code = run.exitCode === 0 ? "" : `\n<bash-exit-code>${run.exitCode ?? "none"}</bash-exit-code>`;
  return `<bash-input>${command}</bash-input>\n<bash-stdout>${cut}${out}</bash-stdout>${code}`;
}

/** The runs since the last prompt, waiting to go out on the front of the next one. */
export class ShellNotes {
  private notes: string[] = [];

  add(command: string, run: ShellRun): void {
    this.notes.push(shellNote(command, run));
  }

  /** Every waiting note, joined, and none left; undefined when there is none. */
  take(): string | undefined {
    if (this.notes.length === 0) return undefined;
    const all = this.notes.join("\n\n");
    this.notes = [];
    return all;
  }

  /** Puts back notes a prompt took and did not send (its budget or an attachment refused it). */
  restore(text: string): void {
    this.notes.unshift(text);
  }
}
