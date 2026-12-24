// A caller's signal ends a run: its tool, its loop and its row.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, reply, runScriptedSession, say } from "./scripted-session.js";

describe("a run stopped by its caller", () => {
  it("ends the tool under way, asks the model for nothing more, and writes its row", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const run = await runScriptedSession({
      script: [
        () => {
          setTimeout(() => controller.abort(), 1500);
          return reply(call("bash", { command: `node -e "setTimeout(() => {}, 60000)"` }));
        },
        reply(say("must not be asked")),
      ],
      extra: { signal: controller.signal },
    });
    assert.equal(run.result.status, "error");
    assert.match(run.result.status === "error" ? run.result.message : "", /stopped before it finished/);
    assert.ok(Date.now() - started < 45_000, "the command was not waited for");
    assert.equal(run.modelCalls, 1);
    const [row] = run.query<{ outcome: string | null; ended_utc: string | null }>("SELECT outcome, ended_utc FROM sessions");
    assert.notEqual(row?.ended_utc, null, "the row is ended");
  });

  it("starts nothing when it was stopped before it began", async () => {
    const run = await runScriptedSession({ script: [reply(say("must not be asked"))], extra: { signal: AbortSignal.abort() } });
    assert.equal(run.result.status, "error");
    assert.equal(run.modelCalls, 0);
  });
});
