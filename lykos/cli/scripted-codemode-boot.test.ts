// P24 T310 (#74): Code Mode loads from config, fixed at boot.
//
// Every case runs a real standalone session (`runScriptedSession`) against the engine's faux model, so the
// `codemode` declaration checked is the one on the wire and every script runs in the real QuickJS sandbox.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resetIoMode, setIoMode } from "../io-mode.js";
import { call, lastToolResult, reply, runScriptedSession, say, type ModelContext } from "./scripted-session.js";

const DISABLED = "engine:\n  codemode:\n    enabled: false\n";
const ENABLED = "engine:\n  codemode:\n    enabled: true\n";
const ONLY = "engine:\n  codemode:\n    enabled: true\n    mode: only\n";

function tool(ctx: ModelContext, name: string): { name: string; description?: unknown; [k: string]: unknown } | undefined {
  return ctx.tools?.find((t) => t.name === name);
}

/** Records what reaches process stdout while `fn` runs, passing it through: the test reporter writes there too. */
async function stdoutOf<T>(fn: () => Promise<T>): Promise<{ value: T; stdout: string }> {
  const out = process.stdout.write.bind(process.stdout);
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return (out as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    return { value: await fn(), stdout };
  } finally {
    process.stdout.write = out;
  }
}

describe("P24 T310: Code Mode from config", () => {
  it("is on by default (D5, T326) and off when engine.codemode.enabled is false", async () => {
    const onDefault = await runScriptedSession({ files: { "a.txt": "one\n" }, script: [reply(say("done"))] });
    assert.equal(onDefault.unusedSteps, 0);
    assert.ok(tool(onDefault.sent[0]!, "codemode"), "codemode is declared by default");

    const off = await runScriptedSession({ config: DISABLED, files: { "a.txt": "one\n" }, script: [reply(say("done"))] });
    assert.equal(off.unusedSteps, 0);
    assert.equal(tool(off.sent[0]!, "codemode"), undefined);
  });

  it("on: scripts run, `models` is absent, console output stays in the result, and the declaration never changes", async () => {
    const { value: run, stdout } = await stdoutOf(() =>
      runScriptedSession({
        config: ENABLED,
        files: { "a.txt": "one\ntwo\n" },
        script: [
          reply(call("codemode", { code: "return 6 * 7" })),
          (ctx) => {
            assert.match(lastToolResult(ctx).text, /42/);
            return reply(call("codemode", { code: "return typeof models" }));
          },
          (ctx) => {
            assert.match(lastToolResult(ctx).text, /undefined/);
            return reply(call("codemode", { code: 'console.log("cm-stdout-marker"); return "ok"' }));
          },
          (ctx) => {
            assert.match(lastToolResult(ctx).text, /cm-stdout-marker/);
            return reply(call("read", { path: "a.txt" }));
          },
          reply(say("done")),
        ],
      }),
    );
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.sent.length, 5);
    const first = tool(run.sent[0]!, "codemode");
    assert.ok(first, "codemode is declared");
    assert.equal(JSON.stringify(tool(run.sent[4]!, "codemode")), JSON.stringify(first), "turn 5 declares the same bytes as turn 1");
    assert.match(String(first.description), /Mounted tools in the catalog are callable as `tools\.<name>\(args\)`/);
    assert.match(String(first.description), /use `eval` to compute with Node APIs/);
    assert.doesNotMatch(String(first.description), /\bmodels\b\./, "the model catalog is not offered to scripts");
    assert.equal(stdout.includes("cm-stdout-marker"), false, "a script's console never reaches stdout");
  });

  it("MCP mode: a script's console output reaches the tool result only, nothing reaches stdout", async () => {
    setIoMode("mcp");
    try {
      const { value: run, stdout } = await stdoutOf(() =>
        runScriptedSession({
          config: ENABLED,
          files: { "a.txt": "x\n" },
          script: [
            reply(call("codemode", { code: 'console.log("cm-mcp-marker"); console.error("cm-mcp-err"); return 1' })),
            (ctx) => {
              assert.match(lastToolResult(ctx).text, /cm-mcp-marker/);
              return reply(say("done"));
            },
          ],
        }),
      );
      assert.equal(run.unusedSteps, 0);
      assert.equal(stdout.includes("cm-mcp-marker") || stdout.includes("cm-mcp-err"), false, "stdout stays the transport's");
    } finally {
      resetIoMode();
    }
  });

  it("on: the tool list is the default one plus `codemode`, no other engine built-in", async () => {
    const off = await runScriptedSession({ config: DISABLED, files: { "a.txt": "x\n" }, script: [reply(say("done"))] });
    const on = await runScriptedSession({ config: ENABLED, files: { "a.txt": "x\n" }, script: [reply(say("done"))] });
    const names = (ctx: ModelContext): string[] => (ctx.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(names(on.sent[0]!), [...names(off.sent[0]!), "codemode"].sort());
  });

  it("mode on: the bytes it adds to the direct tools' descriptions, measured", async () => {
    const off = await runScriptedSession({ config: DISABLED, files: { "a.txt": "x\n" }, script: [reply(say("done"))] });
    const on = await runScriptedSession({ config: ENABLED, files: { "a.txt": "x\n" }, script: [reply(say("done"))] });
    let added = 0;
    const grew: string[] = [];
    for (const t of on.sent[0]!.tools ?? []) {
      const before = tool(off.sent[0]!, t.name);
      if (before === undefined) continue;
      const delta = Buffer.byteLength(String(t.description)) - Buffer.byteLength(String(before.description));
      if (delta > 0) grew.push(t.name);
      added += delta;
    }
    const own = Buffer.byteLength(JSON.stringify(tool(on.sent[0]!, "codemode")));
    // Measured 2026-12-02 on this branch: every declared direct tool gains its "Codemode: `tools.x(args)` resolves
    // to …" line. A change to either number is a change to what every request pays; update it on purpose.
    assert.deepEqual({ added, own, grew: grew.length }, { added: MODE_ON_ADDED_BYTES, own: CODEMODE_DECLARATION_BYTES, grew: MODE_ON_GREW });
  });

  it("mode only: direct declarations are hidden, tool_call among them, and a script still reaches them and mounted tools", async () => {
    const run = await runScriptedSession({
      config: ONLY,
      files: { "a.txt": "one\ntwo\n", "b.txt": "three\n" },
      script: [
        (ctx) => {
          const names = (ctx.tools ?? []).map((t) => t.name);
          assert.deepEqual(names, ["codemode"], "only codemode is declared");
          return reply(
            call("codemode", {
              code: 'const r = await tools.read({ path: "a.txt" }); const l = await tools.ls({ path: "." }); return JSON.stringify({ r, l })',
            }),
          );
        },
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /two/);
          assert.match(text, /b\.txt/, "mounted tools are reachable in mode only too");
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
  });

  it("a specialist's `codemode: off` turns off what the project turned on", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { ".lykos/specialists/plain.yaml": "description: No scripts.\ncodemode: off\n" },
      extra: { specialist: "plain" },
      script: [reply(say("done"))],
    });
    assert.equal(tool(run.sent[0]!, "codemode"), undefined);
  });

  it("a specialist's `codemode: only` turns it on where the project left it off", async () => {
    const run = await runScriptedSession({
      files: { ".lykos/specialists/scripter.yaml": "description: Scripts only.\ncodemode: only\n" },
      extra: { specialist: "scripter" },
      script: [reply(say("done"))],
    });
    assert.deepEqual((run.sent[0]!.tools ?? []).map((t) => t.name), ["codemode"]);
  });
});

const MODE_ON_ADDED_BYTES = 1124;
const CODEMODE_DECLARATION_BYTES = 1869;
const MODE_ON_GREW = 16;
