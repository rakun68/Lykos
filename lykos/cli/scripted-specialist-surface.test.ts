// What a specialist's file says about its tools and prompt is what its session gets, as a subagent and by itself.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { call, mounted, reply, runScriptedSession, say, toolResults } from "./scripted-session.js";

const names = (sent: { tools?: ReadonlyArray<{ name: string }> | undefined }): string[] => (sent.tools ?? []).map((t) => t.name).sort();

describe("a specialist's tools and prompt", () => {
  for (const specialist of ["explore", "review"]) {
    it(`${specialist} as a subagent can find files by name, and runs no command`, async () => {
      const run = await runScriptedSession({
        files: { "src/deep/a.ts": "export {};\n" },
        extra: { subagents: true },
        script: [
          reply(mounted("agent", { prompt: "look", description: "look", subagent_type: specialist })),
          reply(call("glob", { pattern: "**/*.ts" })),
          reply(say("child done")),
          reply(say("done")),
        ],
      });
      assert.equal(run.unusedSteps, 0, JSON.stringify(run.result));
      const tools = names(run.sent[1]!);
      for (const name of ["read", "grep", "glob"]) assert.ok(tools.includes(name), `${name} is missing from ${tools.join(",")}`);
      assert.ok(!tools.includes("bash"));
      assert.match(toolResults(run.sent[2]!).at(-1)!.text, /src\/deep\/a\.ts/);
    });
  }

  it("tools_mode and prompt_mode override hold in a session of its own", async () => {
    const setup = (ws: string): void => {
      mkdirSync(join(ws, ".lykos", "specialists"), { recursive: true });
      const body = (mode: string): string =>
        `description: d\ntools: [read]\ntools_mode: ${mode}\nprompt_mode: ${mode}\ninstructions: ONLY-THIS-TEXT\n`;
      writeFileSync(join(ws, ".lykos", "specialists", "small.yaml"), body("override"));
      writeFileSync(join(ws, ".lykos", "specialists", "added.yaml"), body("append"));
    };
    const start = async (specialist: string) => {
      const run = await runScriptedSession({ files: { "a.txt": "x\n" }, setup, extra: { specialist }, script: [reply(say("done"))] });
      return run.sent[0]!;
    };
    const [small, added] = [await start("small"), await start("added")];
    assert.ok(names(small).length < names(added).length, `${names(small).join(",")} against ${names(added).join(",")}`);
    assert.ok(names(small).includes("read"));
    assert.ok(!names(small).includes("bash"));
    assert.match(small.systemPrompt ?? "", /ONLY-THIS-TEXT/);
    assert.ok((small.systemPrompt ?? "").length < (added.systemPrompt ?? "").length);
  });
});
