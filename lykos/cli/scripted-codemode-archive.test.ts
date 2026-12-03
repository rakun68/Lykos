// P24 T312 (#76): nested calls in the archive, `lykos show` (indented, --call, --json, crash unknown),
// and the ledger (`script_*` columns, exact UTF-8 byte counts, `tool_call_counts`, and `lykos stats`).

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { storedResultTextBytes } from "../codemode/metrics.js";
import { openLedgerSync } from "../ledger/use.js";
import { readTranscript, TranscriptWriter, type ToolCallEvent, type ToolResultEvent } from "../session/transcript.js";
import { runStats } from "./cost.js";
import { runShow } from "./show.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

const ENABLED = "engine:\n  codemode:\n    enabled: true\n";

function script(code: string) {
  return reply(call("codemode", { code }));
}

function captureStdout(fn: () => number): { code: number; stdout: string } {
  const orig = process.stdout.write.bind(process.stdout);
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return (orig as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    return { code: fn(), stdout };
  } finally {
    process.stdout.write = orig;
  }
}

describe("P24 T312: nested calls in archive, lykos show, and ledger", () => {
  it("records parent_tool_call_id, indents nested calls in lykos show, supports --call full output, exact byte columns, tool_call_counts, and lykos stats", async () => {
    const longContent = Array.from({ length: 30 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}-payload-marker`).join("\n") + "\n";
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "alpha.txt": longContent, "beta.txt": "beta-only\n" },
      script: [
        script(
          [
            'const a = await tools.read({ path: "alpha.txt" });',
            'const l = await tools.ls({ path: "." });',
            'return "summary:" + a.split("\\n").length + ":" + (l.includes("beta.txt") ? "yes" : "no");',
          ].join("\n"),
        ),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /summary:/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);

    // 1. Transcript has parent_tool_call_id on nested tool_call and tool_result events.
    const row = run.session();
    const transcriptPath = String(row.transcript_path);
    const { events } = readTranscript(transcriptPath);
    const parentCall = events.find((e): e is typeof e & ToolCallEvent => e.kind === "tool_call" && e.name === "codemode");
    assert.ok(parentCall?.tool_call_id, "codemode call has a tool_call_id");
    const parentId = parentCall.tool_call_id;

    const nestedCalls = events.filter(
      (e): e is typeof e & ToolCallEvent => e.kind === "tool_call" && e.parent_tool_call_id === parentId,
    );
    const nestedResults = events.filter(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.parent_tool_call_id === parentId,
    );
    assert.deepEqual(
      nestedCalls.map((e) => e.name),
      ["read", "ls"],
    );
    assert.deepEqual(
      nestedResults.map((e) => e.name),
      ["read", "ls"],
    );

    // 2. `lykos show` shows nested calls indented under their parent `codemode` call.
    const shown = run.show();
    assert.match(shown, /^\[\d+\] .*  tool_call  codemode  state=running/m, "parent codemode call is not indented");
    assert.match(shown, /^  \[\d+\] .*  tool_call  read  state=running/m, "nested read call is indented");
    assert.match(shown, /^  \[\d+\] .*  tool_result  read  state=ok/m, "nested read result is indented");
    assert.match(shown, /^  \[\d+\] .*  tool_call  ls  state=running/m, "nested ls call is indented");

    // 3. `lykos show --json` carries parent_tool_call_id.
    const shownJson = JSON.parse(run.show({ json: true })) as {
      events: Array<{ kind: string; name?: string; parent_tool_call_id?: string }>;
    };
    const jsonNested = shownJson.events.filter((e) => e.parent_tool_call_id === parentId);
    assert.equal(jsonNested.length, 4, "two nested tool_calls and two nested tool_results carry parent_tool_call_id");

    // 4. `lykos show --call <id>` prints one call with its nested calls and their FULL (untruncated) results.
    const shownCall = run.show({ call: parentId });
    assert.match(shownCall, new RegExp(`call ${parentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(shownCall, /line-30-payload-marker/, "full nested read result is printed without 200-char truncation");
    assert.match(shownCall, /^  \[\d+\] .*  tool_call  read/m);

    // 5. Byte columns equal the stored results' UTF-8 bytes exactly.
    const parentResult = events.find(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.tool_call_id === parentId,
    );
    assert.ok(parentResult, "parent codemode tool_result exists");
    const expectedOutputBytes = storedResultTextBytes(parentResult.result);
    const expectedNestedBytes = nestedResults.reduce((sum, r) => sum + storedResultTextBytes(r.result), 0);
    assert.ok(expectedOutputBytes > 0);
    assert.ok(expectedNestedBytes > 0);
    assert.equal(row.script_calls, 1);
    assert.equal(row.script_failures, 0);
    assert.equal(row.script_nested_calls, 2);
    assert.equal(row.script_output_bytes, expectedOutputBytes, "script_output_bytes equals stored text bytes exactly");
    assert.equal(row.script_nested_result_bytes, expectedNestedBytes, "script_nested_result_bytes equals stored nested text bytes exactly");
    assert.equal(row.script_breaker_tripped, 0);

    // 6. Nested calls appear in `tool_call_counts` under their own names.
    const counts = JSON.parse(String(row.tool_call_counts)) as Record<string, number>;
    assert.equal(counts.codemode, 1);
    assert.equal(counts.read, 1);
    assert.equal(counts.ls, 1);

    // 7. `lykos stats` reports script calls and failures per model.
    const stats = captureStdout(() => runStats(run.ledgerPath));
    assert.equal(stats.code, 0);
    assert.match(stats.stdout, /scripted-1/);
    assert.match(stats.stdout, /scripts=1/);
    assert.match(stats.stdout, /failures=0/);
    assert.match(stats.stdout, /nested=2/);
  });

  it("crash mid-script: finished nested calls are listed and the interrupted one is labelled unknown, as for direct calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-t312-crash-"));
    const ledgerPath = join(dir, ".lykos", "ledger.db");
    const sessionId = "crash-mid-script-1";

    const ledger = openLedgerSync(ledgerPath);
    try {
      ledger.startSession({
        id: sessionId,
        brief: "crashed script",
        model: "faux/scripted-1",
        captureMode: "stream",
        bootRow: true,
      });
    } finally {
      ledger.close();
    }

    // Simulate a crash mid-script: codemode started, nested read finished, nested bash started and process died before result.
    const writer = new TranscriptWriter(ledgerPath, sessionId);
    writer.append({ kind: "tool_call", name: "codemode", state: "running", tool_call_id: "call_cm_1", args: { code: "..." } });
    writer.append({
      kind: "tool_call",
      name: "read",
      state: "running",
      tool_call_id: "call_cm_1/1",
      parent_tool_call_id: "call_cm_1",
      args: { path: "a.txt" },
    });
    writer.append({
      kind: "tool_result",
      name: "read",
      state: "ok",
      tool_call_id: "call_cm_1/1",
      parent_tool_call_id: "call_cm_1",
      result: { content: [{ type: "text", text: "ok\n" }] },
    });
    writer.append({
      kind: "tool_call",
      name: "bash",
      state: "running",
      tool_call_id: "call_cm_1/2",
      parent_tool_call_id: "call_cm_1",
      args: { command: "sleep 60" },
    });
    // No tool_result for call_cm_1/2 and no tool_result for call_cm_1 (process crashed).

    const shown = captureStdout(() => runShow(ledgerPath, sessionId));
    assert.equal(shown.code, 0);
    assert.match(shown.stdout, /^\[\d+\] .*  tool_call  codemode  state=unknown/m, "interrupted direct codemode call is labelled unknown");
    assert.match(shown.stdout, /^  \[\d+\] .*  tool_call  read  state=running/m, "finished nested read call is listed");
    assert.match(shown.stdout, /^  \[\d+\] .*  tool_result  read  state=ok/m, "finished nested read result is listed");
    assert.match(shown.stdout, /^  \[\d+\] .*  tool_call  bash  state=unknown/m, "interrupted nested bash call is labelled unknown");
  });
});
