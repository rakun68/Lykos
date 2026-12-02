// P24 T311 (#75): a Code Mode script reaches mounted tools through the dispatcher `tool_call` uses, and every
// nested call meets the same guards a direct call meets.
//
// Real path only (rule: a guard that is never given anything to guard is decorative): each case is a real
// standalone session against the engine's faux model, each script runs in the real QuickJS sandbox, and each
// refusal comes from the real gate, specialist guard or seal.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

const ENABLED = "engine:\n  codemode:\n    enabled: true\n";

function script(code: string) {
  return reply(call("codemode", { code }));
}

describe("P24 T311: mounted tools from scripts", () => {
  it("a script reads a file and returns its line count, and reaches a mounted tool", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\n", "b.txt": "x\n" },
      script: [
        script('const t = await tools.read({ path: "a.txt" }); return "lines=" + t.split("\\n").filter((l) => /l\\d/.test(l)).length'),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /lines=7/);
          return script('return await tools.ls({ path: "." })');
        },
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /b\.txt/, "ls is mounted, not declared, and a script reaches it");
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(
      (run.sent[0]!.tools ?? []).some((t) => t.name === "ls"),
      false,
      "the mounted tool is not declared",
    );
    assert.doesNotMatch(String((run.sent[0]!.tools ?? []).find((t) => t.name === "codemode")?.description), /### `ls`/);
  });

  it("an off-limits tool, by name and through tools.tool_call, is refused once each as specialist_restricted", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: {
        "a.txt": "x\n",
        ".lykos/specialists/narrow.yaml": "description: Reads only.\ntools: [read, grep, tool_call]\n",
      },
      extra: { specialist: "narrow" },
      script: [
        script(
          [
            "const out = [];",
            'try { await tools.ls({ path: "." }); out.push("ls ran"); } catch (e) { out.push("A:" + e.message); }',
            'try { await tools.tool_call({ name: "ls", arguments: { path: "." } }); out.push("tool_call ran"); } catch (e) { out.push("B:" + e.message); }',
            'return out.join("\\n");',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /A:.*narrow/);
          assert.match(text, /B:.*narrow/);
          assert.doesNotMatch(text, /ran/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.session().human_interventions, 2, "one refusal recorded per call");
  });
});
