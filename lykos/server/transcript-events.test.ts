import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptRecord } from "../session/replay.js";
import type { EventData } from "./protocol.js";
import { TranscriptEvents } from "./transcript-events.js";

const at = { ts_utc: "2026-12-07T00:00:00.000Z", turn_index: 0 };

describe("PR 88 audit: an archived reply keeps its model and time (findings 38, 39)", () => {
  it("ends each reply with the model and duration its record holds, and closes each thinking block", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    events.record({ ...at, kind: "thinking", text: "hm", duration_ms: 1_500 } as TranscriptRecord);
    events.record({ ...at, kind: "assistant_message", text: "a", final: false, model: "p/m", duration_ms: 4_200 } as TranscriptRecord);
    events.record({ ...at, kind: "assistant_message", text: "b", final: false } as TranscriptRecord);
    events.endTurn();
    assert.deepEqual(out, [
      { type: "thinking.delta", text: "hm" },
      { type: "thinking.end", durationMs: 1_500 },
      { type: "message.delta", text: "a" },
      { type: "message.end", model: "p/m", durationMs: 4_200 },
      { type: "message.delta", text: "b" },
      { type: "message.end" },
    ]);
  });

  it("ends an interrupted compaction in a finished archive, while leaving completed and cancelled ones alone", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    const records: TranscriptRecord[] = [
      { ...at, kind: "compaction", phase: "start" } as TranscriptRecord,
      { ...at, kind: "compaction", phase: "end", summary: "## Goal" } as TranscriptRecord,
      { ...at, kind: "compaction", phase: "start" } as TranscriptRecord,
      { ...at, kind: "compaction", phase: "end", aborted: true } as TranscriptRecord,
      { ...at, kind: "compaction", phase: "start" } as TranscriptRecord,
    ];
    for (const r of records) events.record(r);
    events.endInterrupted(records);
    assert.deepEqual(out, [
      { type: "compaction", phase: "start" },
      { type: "compaction", phase: "end", summary: "## Goal" },
      { type: "compaction", phase: "start" },
      { type: "compaction", phase: "end", aborted: true },
      { type: "compaction", phase: "start" },
      { type: "compaction", phase: "end", error: "Compaction did not finish" },
    ]);
  });
});
