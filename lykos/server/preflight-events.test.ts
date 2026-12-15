// What a tab is shown from a resume's preflight (`preflightEvents`): the fork's notice after its history, and a
// refused continuation that leaves the tab alone (PR #101 review finding 1).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptRecord } from "../session/replay.js";
import type { ResumePreflight } from "../session/resume-preflight.js";
import type { EventData } from "./protocol.js";
import { preflightEvents } from "./session-child.js";

const NOTICE = "leaving this session and continuing in a fork of it — this one is kept as it is";

function shown(overall: ResumePreflight["overall"], opts: { continued: boolean; endNotice?: string }): EventData[] {
  const out: EventData[] = [];
  const records: TranscriptRecord[] = [
    { ts_utc: "2026-12-15T00:00:00Z", turn_index: 0, kind: "user_message", text: "Say apple." },
    { ts_utc: "2026-12-15T00:00:01Z", turn_index: 0, kind: "assistant_message", text: "apple", final: false },
  ];
  preflightEvents({ sessionId: "s", checks: [], overall, branch: { records } }, opts, (d) => out.push(d));
  return out;
}

describe("preflightEvents", () => {
  it("a continued fork: a reset, its history, then the notice the reset cleared", () => {
    const out = shown("proceed", { continued: true, endNotice: NOTICE });
    assert.deepEqual(out[0], { type: "transcript.reset" });
    assert.deepEqual(out[1], { type: "message.user", text: "Say apple." }, "the history follows the reset");
    assert.ok(out.some((d) => d.type === "message.delta" && d.text === "apple"), JSON.stringify(out));
    assert.deepEqual(out.slice(-2), [{ type: "transcript.replayed" }, { type: "system", text: NOTICE }], "the history ends, then the notice");
    assert.equal(out.filter((d) => d.type === "transcript.reset").length, 1);
  });

  it("a refused resume shows nothing: no reset, no history, no notice", () => {
    assert.deepEqual(shown("refuse", { continued: true, endNotice: NOTICE }), []);
    assert.deepEqual(shown("refuse", { continued: false }), []);
  });

  it("a session opened from the list: its history, no reset and no notice", () => {
    const out = shown("proceed", { continued: false, endNotice: NOTICE });
    assert.deepEqual(out[0], { type: "message.user", text: "Say apple." });
    assert.ok(!out.some((d) => d.type === "transcript.reset" || d.type === "transcript.replayed" || d.type === "system"), JSON.stringify(out));
  });
});
