// P24 T318 (#78): background Code Mode scripts on the real path.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readTranscript, type ToolCallEvent, type ToolResultEvent } from "../session/transcript.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

function bgConfig(bgAfterMs: number, maxBackground = 4): string {
  return [
    "engine:",
    "  codemode:",
    "    enabled: true",
    `    background_after_ms: ${bgAfterMs}`,
    `    max_background: ${maxBackground}`,
    "",
  ].join("\n");
}

function script(code: string) {
  return reply(call("codemode", { code }));
}

function sleepCmd(ms: number): string {
  return `node -e "setTimeout(() => console.log('slept-${ms}'), ${ms})"`;
}

// The D14 tests need a quick script to finish in the foreground. Starting its worker can take over 500 ms on a
// busy machine. The held scripts outlast every step, and each test stops them.
const FOREGROUND_MS = 5_000;
const HELD_MS = 60_000;

describe("P24 T318: background scripts", () => {
  it("with background_after_ms: 200, a ~1s script returns still running, the session continues, the job ends with its result, and nested ids never repeat", async () => {
    const run = await runScriptedSession({
      config: bgConfig(200),
      files: { "a.txt": "alpha\n", "b.txt": "beta\n" },
      script: [
        script(
          [
            // 1st nested call in foreground (<parent>/1)
            'const a = await tools.read({ path: "a.txt" });',
            // 2nd nested call spans past 200 ms so the script moves to the background
            `const s = await tools.bash({ command: ${JSON.stringify(sleepCmd(900))} });`,
            // 3rd nested call runs in the background (<parent>/3 — must never reuse /1)
            'const b = await tools.read({ path: "b.txt" });',
            'return "BG_DONE:" + a.trim() + ":" + (typeof s === "string" ? s : s.output).trim() + ":" + b.trim();',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /Script still running in the background as job `job-[^`]+`/);
          assert.match(text, /hub stop job-/);
          // Session continues while background script runs; wait ~2.5s via bash so the bg script finishes before session end.
          return reply(call("bash", { command: sleepCmd(2500) }));
        },
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));

    const row = run.session();
    const { events } = readTranscript(String(row.transcript_path));
    const parentCall = events.find((e): e is typeof e & ToolCallEvent => e.kind === "tool_call" && e.name === "codemode");
    assert.ok(parentCall?.tool_call_id);
    const parentId = parentCall.tool_call_id;

    // Nested call ids never repeat between foreground and background parts.
    const nestedIds = events
      .filter((e): e is typeof e & ToolCallEvent => e.kind === "tool_call" && e.parent_tool_call_id === parentId)
      .map((e) => e.tool_call_id);
    assert.equal(nestedIds.length, 3, `expected 3 nested calls, got ${JSON.stringify(nestedIds)}`);
    assert.equal(new Set(nestedIds).size, 3, `nested call ids must be unique: ${JSON.stringify(nestedIds)}`);

    // The moved script's completion result landed in the transcript with `job_id`.
    const bgResult = events.find(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.name === "codemode" && e.job_id !== undefined,
    );
    assert.ok(bgResult, "moved script completion recorded in transcript with job_id");
    assert.equal(bgResult.state, "ok", JSON.stringify(bgResult.result));
    assert.match(JSON.stringify(bgResult.result), /BG_DONE:.*alpha.*slept-900.*beta/);
  });

  it("D14: two moved scripts do not block a new foreground script, and at max_background a new script is refused with job ids", async () => {
    let job1 = "";
    let job2 = "";
    const run = await runScriptedSession({
      config: bgConfig(FOREGROUND_MS, 2),
      files: { "a.txt": "ok\n" },
      script: [
        // 1st script moves to background
        script(`await tools.bash({ command: ${JSON.stringify(sleepCmd(HELD_MS))} }); return "bg1"`),
        (ctx) => {
          const m = /job `(job-[^`]+)`/.exec(lastToolResult(ctx).text);
          assert.ok(m?.[1], lastToolResult(ctx).text);
          job1 = m[1];
          // 2nd script moves to background (now 2/2 running)
          return script(`await tools.bash({ command: ${JSON.stringify(sleepCmd(HELD_MS))} }); return "bg2"`);
        },
        (ctx) => {
          const m = /job `(job-[^`]+)`/.exec(lastToolResult(ctx).text);
          assert.ok(m?.[1], lastToolResult(ctx).text);
          job2 = m[1];
          // At max_background=2: 3rd script is refused at start with both job ids
          return script('return "should-be-refused"');
        },
        (ctx) => {
          const res = lastToolResult(ctx);
          assert.equal(res.isError, true);
          assert.match(res.text, /2 background scripts are running:/);
          assert.match(res.text, new RegExp(job1));
          assert.match(res.text, new RegExp(job2));
          assert.match(res.text, /hub stop <id>/);
          // Stop one so we're below max_background, then run a foreground script to prove moved scripts released their worker slots!
          return reply(call("tool_call", { name: "hub", arguments: { op: "stop", id: job1 } }));
        },
        // Now 1 moved script is still running, and a new foreground script runs immediately without blocking.
        script('return "FG_OK:" + (10 + 32)'),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /FG_OK:42/);
          // Stop the remaining background script so D15 headless wait finishes cleanly.
          return reply(call("tool_call", { name: "hub", arguments: { op: "stop", id: job2 } }));
        },
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
  });

  it("D14: two moved scripts do not block a third foreground script when max_background allows it", async () => {
    let job1 = "";
    let job2 = "";
    const run = await runScriptedSession({
      config: bgConfig(FOREGROUND_MS, 4),
      files: { "a.txt": "ok\n" },
      script: [
        script(`await tools.bash({ command: ${JSON.stringify(sleepCmd(HELD_MS))} }); return "bg1"`),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /still running in the background/);
          job1 = /job `(job-[^`]+)`/.exec(text)?.[1] ?? "";
          assert.ok(job1);
          return script(`await tools.bash({ command: ${JSON.stringify(sleepCmd(HELD_MS))} }); return "bg2"`);
        },
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /still running in the background/);
          job2 = /job `(job-[^`]+)`/.exec(text)?.[1] ?? "";
          assert.ok(job2);
          // Both foreground worker slots (pool size 2) would be blocked if moving hadn't released them.
          return script('return "THIRD_FG_RAN"');
        },
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /THIRD_FG_RAN/);
          return reply(
            call("tool_call", { name: "hub", arguments: { op: "stop", id: job1 } }),
            call("tool_call", { name: "hub", arguments: { op: "stop", id: job2 } }),
          );
        },
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
  });

  it("timeout_ms stops a moved script and counts toward the breaker", async () => {
    const run = await runScriptedSession({
      config: bgConfig(150, 4),
      files: { "a.txt": "ok\n" },
      script: [
        script(`// @options: {"timeout_ms": 500}\nawait tools.bash({ command: ${JSON.stringify(sleepCmd(4000))} }); return "never"`),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /still running in the background/);
          // Wait for the 500ms timeout to fire on the moved script before session ends.
          return reply(call("bash", { command: sleepCmd(900) }));
        },
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    const row = run.session();
    assert.equal(row.script_failures, 1, "timeout_ms on a moved script counts toward the breaker / script_failures");
  });

  it("session end kills a moved script and records it as cancelled in the transcript", async () => {
    const run = await runScriptedSession({
      config: bgConfig(150, 4),
      files: { "a.txt": "ok\n" },
      script: [
        script(`await tools.bash({ command: ${JSON.stringify(sleepCmd(15000))} }); return "never"`),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /still running in the background/);
          // Start a fast shell job so D15 wakes after ~150ms, hits end-of-script error, and triggers session-end `stopAll()` while the 15s script is still running.
          return reply(call("tool_call", { name: "hub", arguments: { op: "start", command: sleepCmd(150) } }));
        },
        reply(say("ending now")),
      ],
    });
    assert.equal(run.result.status, "error");
    const row = run.query(
      "SELECT transcript_path, script_failures FROM sessions WHERE id = ?",
      run.result.sessionId,
    )[0] as { transcript_path: string; script_failures: number };
    assert.ok(row?.transcript_path);
    const { events } = readTranscript(String(row.transcript_path));
    const cancelled = events.find(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.name === "codemode" && e.job_id !== undefined,
    );
    assert.ok(cancelled, "cancelled moved script recorded in transcript");
    assert.match(JSON.stringify(cancelled.result), /cancelled/i);
    assert.equal(row.script_failures, 0, "session-end kill does not count toward script_failures");
  });
});
