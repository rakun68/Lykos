// P24 T313 (#77): real-path acceptance tests for the per-session breaker (D3, D9) and evidence footer (D12).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

const ENABLED = "engine:\n  codemode:\n    enabled: true\n";
const ONLY = "engine:\n  codemode:\n    enabled: true\n    mode: only\n";

function script(code: string) {
  return reply(call("codemode", { code }));
}

describe("P24 T313: breaker and evidence footer on the real path", () => {
  it("mode on: 3 counted failures trip the breaker; refusal between them does not count; success resets", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "hello\n" },
      autoApprove: false,
      script: [
        // 1st counted failure (syntax error)
        script("const = ;"),
        // Refusal-caused uncaught failure (no human channel denies write) — must NOT count!
        script('await tools.write({ path: "nope.txt", content: "x\\n" });'),
        // Success — resets consecutive streak to 0!
        script('return await tools.read({ path: "a.txt" });'),
        // Now 3 counted failures in a row (with a refusal in the middle that does not count):
        script("throw new Error('fail-1')"),
        script('await tools.write({ path: "nope2.txt", content: "x\\n" });'),
        script("const = ;"),
        script("throw new Error('fail-3')"),
        // 4th call after trip must be refused immediately without running
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /fail-3/);
          return script('return "should-not-run"');
        },
        (ctx) => {
          const res = lastToolResult(ctx);
          assert.equal(res.isError, true);
          assert.match(res.text, /Code Mode is off for this session: 3 scripts failed in a row\. Use the direct tools\./);
          return reply(say("falling back to direct tools"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    const row = run.session();
    assert.equal(row.script_failures, 4, "4 counted failures total (1 before reset + 3 after); 2 refusals did not count");
    assert.equal(row.script_breaker_tripped, 1);
  });

  it("mode only: 3 counted failures abort the headless run with reason codemode_breaker and record it in the ledger", async () => {
    const run = await runScriptedSession({
      config: ONLY,
      files: { "a.txt": "hello\n" },
      script: [
        script("throw new Error('boom-1')"),
        script("const = ;"),
        script("throw new Error('boom-3')"),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "error");
    assert.equal(run.result.reason, "codemode_breaker");
    assert.match(run.result.message, /this model failed 3 scripts in a row in scripts-only mode/);
    assert.ok(run.result.sessionId, "error result carries sessionId");
    const row = run.query<Record<string, unknown>>("SELECT * FROM sessions WHERE id = ?", run.result.sessionId)[0]!;
    assert.equal(row.outcome, "fail");
    assert.equal(row.script_breaker_tripped, 1);
    assert.equal(row.script_failures, 3);
    assert.match(String(row.notes), /codemode_breaker/);
  });

  it("D12 evidence footer: a script that swallows two failed reads still reports 2 failed with both paths, and lykos show --call prints full results", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "present.txt": "ok-marker-line\n", "second.txt": "second-marker-line\n" },
      script: [
        // Clean script: NO footer
        script('return await tools.read({ path: "present.txt" })'),
        (ctx) => {
          const clean = lastToolResult(ctx).text;
          assert.match(clean, /ok-marker-line/);
          assert.doesNotMatch(clean, /Nested calls:/, "a clean script gets no footer");
          return script(
            [
              'const ok = await tools.read({ path: "second.txt" });',
              'try { await tools.read({ path: "src/a.ts" }); } catch {}',
              'try { await tools.read({ path: "src/b.ts" }); } catch {}',
              'return "all good: " + ok.trim();',
            ].join("\n"),
          );
        },
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /all good:.*second-marker-line/);
          assert.match(text, /Nested calls: 1 ok, 2 failed, 0 refused, 0 cancelled/);
          assert.match(text, /failed:.*read src\/a\.ts:.*read src\/b\.ts:/);
          const trace = /Trace: lykos show (\S+) --call (\S+)/.exec(text);
          assert.ok(trace, `expected Trace line in:\n${text}`);
          return reply(say(`trace=${trace[2]}`));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    const traceMatch = /trace=(\S+)/.exec(run.result.status === "ok" ? (run.result.text ?? "") : "");
    assert.ok(traceMatch?.[1], "captured trace call id");
    // Read back from a later session via `lykos show <session> --call <id>`
    const shown = run.show({ call: traceMatch[1] });
    assert.match(shown, /src\/a\.ts/);
    assert.match(shown, /src\/b\.ts/);
    assert.match(shown, /second-marker-line/);
  });
});
