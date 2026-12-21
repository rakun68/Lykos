// `!` shell mode: the person's command runs through the given operations, its output is kept from the end, and its
// note waits for the next prompt.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BashOperations } from "@lykos/coding-agent";
import { runShellLine, SHELL_OUTPUT_MAX, shellNote, ShellNotes } from "./shell-mode.js";

function ops(chunks: string[], exitCode: number | null, fail?: string): { ops: BashOperations; seen: { command: string; cwd: string }[] } {
  const seen: { command: string; cwd: string }[] = [];
  return {
    seen,
    ops: {
      exec: async (command, cwd, { onData }) => {
        seen.push({ command, cwd });
        for (const c of chunks) onData(Buffer.from(c));
        if (fail !== undefined) throw new Error(fail);
        return { exitCode };
      },
    },
  };
}

describe("runShellLine", () => {
  it("runs the command in the folder and returns its output and exit code", async () => {
    const { ops: o, seen } = ops(["a", "b\n"], 0);
    assert.deepEqual(await runShellLine(o, "/w", "echo ab"), { output: "ab\n", exitCode: 0, truncated: false });
    assert.deepEqual(seen, [{ command: "echo ab", cwd: "/w" }]);
  });

  it("keeps the end of a long output and says the start was cut", async () => {
    const { ops: o } = ops(["x".repeat(SHELL_OUTPUT_MAX * 3), "END"], 0);
    const run = await runShellLine(o, "/w", "yes");
    assert.equal(run.truncated, true);
    assert.equal(run.output.length, SHELL_OUTPUT_MAX);
    assert.ok(run.output.endsWith("END"));
    assert.match(shellNote("yes", run), /the first part of the output was cut/);
  });

  it("keeps the end of a long output without splitting an emoji at the cut (TC-1)", async () => {
    const { ops: o } = ops([`ab\u{1F600}${"y".repeat(SHELL_OUTPUT_MAX - 1)}`], 0);
    const run = await runShellLine(o, "/w", "yes");
    assert.equal(run.truncated, true);
    assert.equal(run.output, "y".repeat(SHELL_OUTPUT_MAX - 1));
  });

  it("a shell that throws (a timeout, a missing shell) is a failed run with its message", async () => {
    const { ops: o } = ops(["partial"], 0, "no bash found");
    assert.deepEqual(await runShellLine(o, "/w", "ls"), { output: "partial\nno bash found", exitCode: null, truncated: false });
  });
});

describe("ShellNotes", () => {
  it("takes every note once, joined, and puts back a note a refused prompt did not send", () => {
    const notes = new ShellNotes();
    assert.equal(notes.take(), undefined);
    notes.add("ls", { output: "a\n", exitCode: 0, truncated: false });
    notes.add("nope", { output: "not found\n", exitCode: 127, truncated: false });
    const all = notes.take();
    assert.equal(all, "<bash-input>ls</bash-input>\n<bash-stdout>a</bash-stdout>\n\n<bash-input>nope</bash-input>\n<bash-stdout>not found</bash-stdout>\n<bash-exit-code>127</bash-exit-code>");
    assert.equal(notes.take(), undefined);
    notes.restore(all!);
    assert.equal(notes.take(), all);
  });
});
