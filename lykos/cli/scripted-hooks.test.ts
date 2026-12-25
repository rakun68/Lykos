// The project's hooks in a real session: every event runs, a hook sees the tool that really runs, and what it prints
// cannot fill the context.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HOOK_OUTPUT_MAX_BYTES } from "../loop/hooks.js";
import { call, mounted, reply, runScriptedSession, say, toolResults } from "./scripted-session.js";

/** Appends the event and the tool to `hooks.log`, prints `says` and exits 1, so its text is a note. */
const hookScript = `
const { appendFileSync } = require("node:fs");
appendFileSync("hooks.log", process.env.LYKOS_HOOK_EVENT + " " + process.env.LYKOS_HOOK_TOOL + " " + process.env.LYKOS_HOOK_PATH + "\\n");
console.log("note from " + process.env.LYKOS_HOOK_EVENT + (process.argv[2] ? "x".repeat(Number(process.argv[2])) : ""));
process.exit(1);
`;
const hook = (event: string, extra = "", arg = ""): string => `  - event: ${event}\n    command: node hook.cjs ${arg}\n${extra}`;
const setup = (ws: string): void => writeFileSync(join(ws, "hook.cjs"), hookScript);
const textOf = (value: unknown): string => JSON.stringify(value);

describe("project hooks in a session", () => {
  it("session_start, turn_start and session_end run, and each note reaches its reader once", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "hello\n" },
      config: `hooks:\n${hook("session_start")}${hook("turn_start")}${hook("session_end")}`,
      setup,
      extra: { trustSource: "stored" },
      script: [reply(call("read", { path: "a.txt" })), reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    const log = readFileSync(join(run.workspace, "hooks.log"), "utf8").trim().split("\n").map((l) => l.trim());
    assert.deepEqual(log, ["session_start", "turn_start", "turn_start", "session_end"]);
    assert.match(textOf(run.sent[0]!.messages), /note from session_start/, "beside the first prompt");
    assert.equal(textOf(run.sent[1]!.messages).match(/note from session_start/g)?.length, 1);
    assert.match(toolResults(run.sent[1]!).at(-1)!.text, /note from turn_start/);
    assert.match(run.stderr, /config:session_end\[2\]: note from session_end/);
  });

  it("a subagent fires neither session_start nor session_end", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "hello\n" },
      config: `hooks:\n${hook("session_start")}${hook("session_end")}`,
      setup,
      extra: { trustSource: "stored", subagents: true },
      script: [
        reply(mounted("agent", { prompt: "look", description: "look", subagent_type: "general" })),
        reply(say("child done")),
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    const log = readFileSync(join(run.workspace, "hooks.log"), "utf8").trim().split("\n").map((l) => l.trim());
    assert.deepEqual(log, ["session_start", "session_end"]);
  });

  it("a pre_tool hook that names a mounted tool stops it, and is told its path", async () => {
    const run = await runScriptedSession({
      files: { "a.ts": "const a = 1;\n" },
      config: `hooks:\n${hook("pre_tool", "    tools: [ast_edit]\n")}`,
      setup,
      extra: { trustSource: "stored" },
      script: [
        reply(mounted("ast_edit", { pattern: "const a = 1", rewrite: "const a = 2", path: "a.ts", language: "ts" })),
        reply(call("read", { path: "a.ts" })),
        reply(say("done")),
      ],
    });
    assert.equal(run.file("a.ts"), "const a = 1;\n", "the refused edit did not run");
    assert.equal(readFileSync(join(run.workspace, "hooks.log"), "utf8"), "pre_tool ast_edit a.ts\n");
    assert.match(toolResults(run.sent[1]!).at(-1)!.text, /note from pre_tool/);
  });

  it("a hook on tool_call itself still sees every mounted call", async () => {
    const run = await runScriptedSession({
      files: { "a.ts": "const a = 1;\n" },
      config: `hooks:\n${hook("pre_tool", "    tools: [tool_call]\n")}`,
      setup,
      extra: { trustSource: "stored" },
      script: [
        reply(mounted("ast_edit", { pattern: "const a = 1", rewrite: "const a = 2", path: "a.ts", language: "ts" })),
        reply(say("done")),
      ],
    });
    assert.equal(run.file("a.ts"), "const a = 1;\n");
    assert.ok(existsSync(join(run.workspace, "hooks.log")));
  });

  it("a hook that prints a lot is cut, and the cut is said", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "hello\n" },
      config: `hooks:\n${hook("post_tool", "", "2000000")}`,
      setup,
      extra: { trustSource: "stored" },
      script: [reply(call("read", { path: "a.txt" })), reply(say("done"))],
    });
    const text = toolResults(run.sent[1]!).at(-1)!.text;
    assert.match(text, /note from post_tool/);
    assert.match(text, /lykos-trunc/);
    assert.ok(text.length < HOOK_OUTPUT_MAX_BYTES + 500, `${text.length} characters`);
  });
});
