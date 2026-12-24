// A second read of an unchanged file is answered with a pointer to the first. The pointer is only right while the model
// can still see the first: not after a compaction, and never for a read a script made.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, reply, runScriptedSession, say, toolResults } from "./scripted-session.js";

const RULES = `RULES: the port must be 4711\n${"line of text\n".repeat(200)}`;
const STUB = /unchanged; identical to earlier read/;

describe("a second read of an unchanged file", () => {
  it("carries the file again after a compaction, then points at it", async () => {
    const run = await runScriptedSession({
      files: { "spec.md": RULES },
      config: "self_compact:\n  models:\n    faux/scripted-1: { notice: 1000, warning: 100k, cutoff: 200k }\n",
      contextWindow: 400_000,
      script: [
        reply(call("read", { path: "spec.md" })),
        reply(call("write", { path: "pad.txt", content: "p".repeat(100_000) })),
        reply(call("self_compact", { note: "re-read spec.md, then go on" })),
        reply(say("SUMMARY: read spec.md")),
        reply(call("read", { path: "spec.md" })),
        reply(call("read", { path: "spec.md" })),
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0, JSON.stringify(run.result));
    const last = (i: number) => toolResults(run.sent.at(i)!).at(-1)!.text;
    assert.match(last(-2), /the port must be 4711/, "the compaction took the first read away");
    assert.match(last(-1), STUB, "the read after it is still there");
  });

  it("gives a script the file every time", async () => {
    const code = 'const t = await tools.read({ path: "spec.md" }); return JSON.stringify(t).slice(0, 300)';
    const run = await runScriptedSession({
      files: { "spec.md": RULES },
      script: [reply(call("read", { path: "spec.md" })), reply(call("codemode", { code })), reply(say("done"))],
    });
    assert.equal(run.unusedSteps, 0, JSON.stringify(run.result));
    assert.match(toolResults(run.sent.at(-1)!).at(-1)!.text, /the port must be 4711/);
  });
});
