// Malformed tool input from a model, in a real session: what is repaired, what is refused, and that the gate judges the
// repaired call. The repairs are the engine's (`packages/ai` `validateToolArguments`, `packages/schema` coercion).

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { call, mounted, reply, runScriptedSession, say, toolResults, type ModelContext } from "./scripted-session.js";

const link = (path: string): string => `[${path}](http://${path})`;

function resultsOf(sent: ModelContext[]) {
  return toolResults(sent[sent.length - 1]!);
}

describe("malformed tool input in a session", () => {
  it("writes the file a self-linked path names, and commits the paths of a list sent as text", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "one\n", "b.txt": "one\n" },
      script: [
        reply(call("write", { path: link("notes.md"), content: link("notes.md") })),
        reply(call("write", { path: "a.txt", content: "two\n" })),
        reply(call("write", { path: "b.txt", content: "two\n" })),
        reply(call("commit", { message: "Change a and add notes", paths: '["a.txt","notes.md"]' })),
        reply(say("done")),
      ],
    });
    const results = resultsOf(run.sent);
    assert.deepEqual(results.map((r) => r.isError), [false, false, false, false], JSON.stringify(results));
    assert.equal(run.file("notes.md"), link("notes.md"), "the content is written as it was sent");
    assert.match(results[3]!.text, /a\.txt|2 files/);
    assert.deepEqual(readdirSync(run.workspace).filter((f) => f.includes("[")), []);
  });

  it("refuses a null path instead of writing a file named null", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "one\n" },
      script: [
        reply(call("write", { path: null, content: "x" })),
        reply(mounted("ast_edit", { rules: [{ pattern: "a", replacement: "b" }], paths: [null] })),
        reply(say("done")),
      ],
    });
    const [write, astEdit] = resultsOf(run.sent);
    assert.equal(write!.isError, true);
    assert.match(write!.text, /path: expected string, got null/);
    assert.equal(astEdit!.isError, true);
    assert.match(astEdit!.text, /paths\.0: expected string, got null/);
    assert.equal(existsSync(join(run.workspace, "null")), false);
  });

  it("holds a repaired path to the project's path rules", async () => {
    const run = await runScriptedSession({
      files: { "secrets/key.txt": "hidden-value\n" },
      config: 'path_rules:\n  read:\n    "secrets/**": "deny"\n  write:\n    "secrets/**": "deny"\n',
      script: [
        reply(call("read", { path: `secrets/${link("key.txt")}` })),
        reply(call("write", { path: `secrets/${link("key.txt")}`, content: "x" })),
        reply(say("done")),
      ],
    });
    const results = resultsOf(run.sent);
    for (const r of results) {
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /denied/, r.text);
      assert.doesNotMatch(r.text, /hidden-value/);
    }
    assert.equal(run.file("secrets/key.txt"), "hidden-value\n");
  });
});
