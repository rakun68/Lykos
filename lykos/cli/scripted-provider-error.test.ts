// A model call that fails ends the session in error with the provider's own message. The engine does not
// throw from `prompt()` on a provider error: it ends the turn with an assistant message whose `stopReason` is
// "error". Read only as a thrown error, a 402 or 404 came back as an "ok" run with an empty answer.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, fail, reply, runScriptedSession, say } from "./scripted-session.js";

const BALANCE = '402: {"message":"Insufficient Balance","type":"insufficient_balance_error"}';

describe("a provider error ends the session in error", () => {
  it("the first model call failing returns status error with the provider's message", async () => {
    const run = await runScriptedSession({ prompt: "Reply OK.", script: [fail(BALANCE)] });
    assert.equal(run.result.status, "error", JSON.stringify(run.result));
    assert.match(run.result.status === "error" ? run.result.message : "", /Insufficient Balance/);
    assert.equal(run.modelCalls, 1);
  });

  it("a failure after tool work still returns status error, and the work stays on disk", async () => {
    const run = await runScriptedSession({
      prompt: "Write a.txt, then finish.",
      script: [reply(call("write", { path: "a.txt", content: "a\n" })), fail(BALANCE)],
    });
    assert.equal(run.result.status, "error", JSON.stringify(run.result));
    assert.equal(run.file("a.txt"), "a\n");
  });

  it("a session whose last call succeeds stays ok", async () => {
    const run = await runScriptedSession({ prompt: "Reply OK.", script: [reply(say("OK"))] });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
  });
});
