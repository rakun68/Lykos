import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ReplyClock, replyModel } from "./reply-clock.js";

describe("PR 88 audit: reply and thinking time (findings 38, 39)", () => {
  it("times a reply from its turn's start and a thinking block from its own start", () => {
    let t = 1_000;
    const clock = new ReplyClock(() => t);
    assert.equal(clock.observe("turn_start", undefined), undefined);
    t = 1_200;
    assert.equal(clock.observe("message_update", "thinking_start"), undefined);
    t = 3_700;
    assert.equal(clock.observe("message_update", "thinking_end"), 2_500);
    t = 5_000;
    assert.equal(clock.observe("message_update", "text_end"), 4_000);
  });

  it("says nothing it did not see start, and drops an unfinished thinking start at the next turn", () => {
    let t = 10;
    const clock = new ReplyClock(() => t);
    assert.equal(clock.observe("message_update", "thinking_end"), undefined);
    assert.equal(clock.observe("message_update", "text_end"), undefined);
    clock.observe("turn_start", undefined);
    t = 20;
    clock.observe("message_update", "thinking_start");
    t = 500;
    clock.observe("turn_start", undefined);
    t = 600;
    assert.equal(clock.observe("message_update", "thinking_end"), undefined, "previous turn's aborted thinking does not leak");
  });

  it("names a model only when the message gives provider and model", () => {
    assert.equal(replyModel({ provider: "anthropic", model: "claude-sonnet-4-5" }), "anthropic/claude-sonnet-4-5");
    assert.equal(replyModel({ model: "x" }), undefined);
    assert.equal(replyModel(undefined), undefined);
  });
});
