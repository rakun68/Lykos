// A specialist's restriction belongs to its session. A subagent runs in the same process, so a restriction kept anywhere
// the process shares is replaced by the child's.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { call, mounted, reply, runScriptedSession, say, toolResults } from "./scripted-session.js";

const setup = (ws: string): void => {
  mkdirSync(join(ws, ".lykos", "specialists"), { recursive: true });
  writeFileSync(join(ws, ".lykos", "specialists", "nowrite.yaml"), "description: d\ntools_remove: [write, edit]\n");
};

/** Spawns `child`, which only answers, then writes b.txt; returns the result of that write and whether the file is there. */
async function writeAfterChild(child: string, specialist?: string): Promise<{ text: string; isError: boolean; written: boolean }> {
  const run = await runScriptedSession({
    files: { "a.txt": "hello\n" },
    setup,
    extra: { subagents: true, ...(specialist !== undefined ? { specialist } : {}) },
    script: [
      reply(mounted("agent", { prompt: "look", description: "look", subagent_type: child })),
      reply(say("child done")),
      reply(call("write", { path: "b.txt", content: "x" })),
      reply(say("done")),
    ],
  });
  assert.equal(run.unusedSteps, 0, JSON.stringify(run.result));
  const last = toolResults(run.sent.at(-1)!).at(-1)!;
  return { text: last.text, isError: last.isError === true, written: existsSync(join(run.workspace, "b.txt")) };
}

describe("a subagent's tool restriction", () => {
  it("does not bind the parent that spawned it", async () => {
    const res = await writeAfterChild("nowrite");
    assert.equal(res.isError, false, res.text);
    assert.equal(res.written, true);
  });

  it("does not lift the parent's own", async () => {
    const res = await writeAfterChild("general", "nowrite");
    assert.match(res.text, /"nowrite" specialist does not allow write/);
    assert.equal(res.written, false);
  });
});
