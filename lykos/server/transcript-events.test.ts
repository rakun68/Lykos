import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptRecord } from "../session/replay.js";
import type { EventData } from "./protocol.js";
import { emitBranch, TranscriptEvents } from "./transcript-events.js";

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

  it("BFR-15: carries promptId on human user_message events, never on steers or automatic job-wake turns", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    events.record({ ...at, kind: "user_message", text: "continue", id: "p_1" } as TranscriptRecord);
    events.record({ ...at, kind: "steer", text: "continue", mode: "steer" } as TranscriptRecord);
    events.record({ ...at, kind: "user_message", text: "job exited", automatic: true } as TranscriptRecord);
    events.record({ ...at, kind: "user_message", text: "continue", id: "p_2" } as TranscriptRecord);
    assert.deepEqual(out, [
      { type: "message.user", text: "continue", promptId: "p_1" },
      { type: "message.user", text: "continue" },
      { type: "message.user", text: "job exited" },
      { type: "message.user", text: "continue", promptId: "p_2" },
    ]);
  });

  it("BFR-15: emitBranch assigns deterministic turn:<n> fallback promptIds for legacy transcripts without stored id", () => {
    const out: EventData[] = [];
    const branch: TranscriptRecord[] = [
      { ...at, kind: "user_message", text: "continue" } as TranscriptRecord,
      { ...at, kind: "turn_start", turn: 0 } as TranscriptRecord,
      { ...at, kind: "steer", text: "continue", mode: "steer" } as TranscriptRecord,
      { ...at, kind: "user_message", text: "job exited", automatic: true } as TranscriptRecord,
      { ...at, kind: "turn_start", turn: 1 } as TranscriptRecord,
      { ...at, kind: "user_message", text: "continue" } as TranscriptRecord,
      { ...at, kind: "turn_start", turn: 2 } as TranscriptRecord,
    ];
    emitBranch(branch, (d) => out.push(d));
    assert.deepEqual(out, [
      { type: "message.user", text: "continue", promptId: "turn:0" },
      { type: "message.user", text: "continue" },
      { type: "message.user", text: "job exited" },
      { type: "message.user", text: "continue", promptId: "turn:2" },
    ]);
  });
});

describe("a transcript from before calls had ids", () => {
  it("ends each parallel call with its own result", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    for (const name of ["read", "bash"]) events.record({ ...at, kind: "tool_call", name, state: "running", args: { of: name } } as TranscriptRecord);
    for (const name of ["read", "bash"]) events.record({ ...at, kind: "tool_result", name, state: "ok", result: name } as TranscriptRecord);
    const ends = out.filter((e) => e.type === "tool.end") as Array<{ toolId: string; name: string }>;
    assert.deepEqual(ends.map((e) => [e.toolId, e.name]), [["tool-1", "read"], ["tool-2", "bash"]]);
  });
});

describe("a call whose large arguments are kept in a file", () => {
  it("shows its name, not the pointer to the file", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    const args = { truncated: true, bytes: 90_000, artifact: "artifacts/0001-write.json" };
    events.record({ ...at, kind: "tool_call", name: "write", state: "running", tool_call_id: "c", args } as TranscriptRecord);
    const start = out.find((e) => e.type === "tool.start") as { summary: string; args: unknown };
    assert.deepEqual([start.summary, start.args], ["write", null]);
  });
});

describe("a transcript from before calls had ids, with large arguments", () => {
  it("ends the call whose arguments were spilled with its own result", () => {
    const out: EventData[] = [];
    const events = new TranscriptEvents((d) => out.push(d));
    const spilled = { truncated: true, bytes: 90_000, artifact: "artifacts/1-args.json" };
    events.record({ ...at, kind: "tool_call", name: "write", state: "running", result: spilled } as TranscriptRecord);
    events.record({ ...at, kind: "tool_call", name: "bash", state: "running", args: {} } as TranscriptRecord);
    for (const name of ["write", "bash"]) events.record({ ...at, kind: "tool_result", name, state: "ok", result: name } as TranscriptRecord);
    const ends = out.filter((e) => e.type === "tool.end") as Array<{ toolId: string; name: string }>;
    assert.deepEqual(ends.map((e) => [e.toolId, e.name]), [["tool-1", "write"], ["tool-2", "bash"]]);
  });
});
