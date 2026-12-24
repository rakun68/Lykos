// A reply cut at the output limit, or an empty one, must not end the turn in silence.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, cutOff, reply, runScriptedSession, say, think, type ModelContext } from "../cli/scripted-session.js";
import { readTranscript } from "../session/transcript.js";
import { judgeReply, newSilentStopState } from "./silent-stop.js";

const lastText = (ctx: ModelContext): string => JSON.stringify(ctx.messages[ctx.messages.length - 1]);

describe("a reply that ends with nothing to show", () => {
  it("cut at the output limit while thinking: the model is asked to go on, and its answer is the result", async () => {
    const run = await runScriptedSession({
      script: [
        cutOff(think("a very long plan ".repeat(50))),
        (ctx) => {
          assert.match(lastText(ctx), /output token limit/);
          assert.ok(!JSON.stringify(ctx.messages).includes("a very long plan"), "the thinking-only reply is not sent back");
          return reply(say("the answer"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(JSON.stringify(run.result), /the answer/);
    const { events } = readTranscript(String(run.session().transcript_path));
    assert.ok(events.some((e) => e.kind === "error" && /output limit.*asked it to go on \(1 of 3\)/.test(e.message)));
  });

  it("cut in the middle of a text: the text stays, and the model goes on from it", async () => {
    const run = await runScriptedSession({
      script: [
        cutOff(say("first half")),
        (ctx) => {
          assert.match(JSON.stringify(ctx.messages), /first half/);
          assert.match(lastText(ctx), /Go on from exactly where it stopped/);
          return reply(say("second half"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
  });

  it("cut again and again: the run ends as an error that says why, not as done", async () => {
    const run = await runScriptedSession({ script: Array.from({ length: 4 }, () => cutOff(think("still thinking about it"))) });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "error");
    assert.match(JSON.stringify(run.result), /output limit .*4 times in a row/);
  });

  it("stopped by the stagnation brake: the run ends as an error that says what it repeated, not as done", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "a\n" },
      script: Array.from({ length: 12 }, () => reply(call("read", { path: "a.txt" }))),
    });
    assert.equal(run.result.status, "error", JSON.stringify(run.result));
    assert.match(JSON.stringify(run.result), /returned the same result 6 times in a row/);
  });

  it("an empty reply is asked once to go on, and a second one is an error", async () => {
    const fine = await runScriptedSession({ script: [reply(think("hm")), reply(say("here it is"))] });
    assert.equal(fine.result.status, "ok", JSON.stringify(fine.result));
    assert.equal(fine.unusedSteps, 0);
    const never = await runScriptedSession({ script: [reply(think("hm")), reply(think("hm"))] });
    assert.equal(never.result.status, "error");
    assert.match(JSON.stringify(never.result), /without an answer/);
  });

  it("counts cut replies in a row: a tool call between them starts the count again", async () => {
    const run = await runScriptedSession({
      files: { "a.txt": "x\n" },
      script: [
        cutOff(think("1")),
        cutOff(think("2")),
        reply(call("read", { path: "a.txt" })),
        cutOff(think("3")),
        cutOff(think("4")),
        reply(say("done")),
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
  });

  it("leaves alone what ends a turn properly, and a full context, which the engine compacts", () => {
    const usage = { input: 10, output: 5 };
    const text = [{ type: "text", text: "hi" }];
    assert.equal(judgeReply(newSilentStopState(), { role: "assistant", stopReason: "stop", content: text, usage }, 1000), undefined);
    assert.equal(judgeReply(newSilentStopState(), { role: "assistant", stopReason: "error", content: [], usage }, 1000), undefined);
    assert.equal(judgeReply({ ...newSilentStopState(), lastTool: "self_compact" }, { role: "assistant", stopReason: "stop", content: [], usage }, 1000), undefined);
    assert.equal(judgeReply(newSilentStopState(), { role: "assistant", stopReason: "length", content: [], usage: { input: 990, output: 5 } }, 1000), undefined);
    assert.equal(judgeReply(newSilentStopState(), { role: "assistant", stopReason: "length", content: [], usage: { input: 10, output: 0 } }, 1000), undefined);
  });
});
