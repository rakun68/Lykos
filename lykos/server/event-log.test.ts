import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventLog } from "./event-log.js";
import type { Event } from "./protocol.js";

function texts(events: Event[]): string[] {
  return events.map((e) => ("text" in e.data ? `${e.data.type}:${e.data.text}` : e.data.type));
}

describe("EventLog (PR 88 finding 50)", () => {
  function reply(log: EventLog): void {
    log.push({ type: "message.user", text: "hi" }); // 1
    log.push({ type: "thinking.delta", text: "th" }); // 2
    log.push({ type: "thinking.delta", text: "ink" }); // 3
    log.push({ type: "message.delta", text: "Hel" }); // 4
    log.push({ type: "message.delta", text: "lo " }); // 5
    log.push({ type: "message.delta", text: "there" }); // 6
    log.push({ type: "message.end" }); // 7
  }

  it("folds a finished run of deltas into one event at the run's last seq", () => {
    const log = new EventLog("s");
    reply(log);
    assert.equal(log.lastSeq, 7);
    assert.equal(log.size, 4);
    const all = log.after(0);
    assert.deepEqual(texts(all), ["message.user:hi", "thinking.delta:think", "message.delta:Hello there", "message.end"]);
    assert.deepEqual(
      all.map((e) => [e.from ?? e.seq, e.seq]),
      [
        [1, 1],
        [2, 3],
        [4, 6],
        [7, 7],
      ],
      "a folded event says which seqs it stands for",
    );
  });

  it("sends a client that left mid-run only the text after what it saw", () => {
    const log = new EventLog("s");
    reply(log);
    assert.deepEqual(texts(log.after(4)), ["message.delta:lo there", "message.end"]);
    assert.equal(log.after(4)[0]!.from, 5, "it stands for the seqs the client missed, so the client applies it");
    assert.deepEqual(texts(log.after(5)), ["message.delta:there", "message.end"]);
    assert.deepEqual(texts(log.after(6)), ["message.end"]);
    assert.deepEqual(texts(log.after(2)), ["thinking.delta:ink", "message.delta:Hello there", "message.end"]);
    assert.deepEqual(log.after(7), []);
  });

  it("keeps a run still streaming as its separate deltas", () => {
    const log = new EventLog("s");
    log.push({ type: "message.delta", text: "a" });
    log.push({ type: "message.delta", text: "b" });
    assert.deepEqual(texts(log.after(0)), ["message.delta:a", "message.delta:b"]);
    assert.deepEqual(texts(log.after(1)), ["message.delta:b"]);
    log.push({ type: "turn.end" });
    assert.deepEqual(texts(log.after(0)), ["message.delta:ab", "turn.end"]);
  });

  it("joined, a resumed client's pieces are exactly the text a live client saw", () => {
    const log = new EventLog("s");
    const pieces = Array.from({ length: 50 }, (_, i) => `w${i} `);
    for (const text of pieces) log.push({ type: "message.delta", text });
    log.push({ type: "message.end" });
    for (let seen = 0; seen <= pieces.length; seen++) {
      const missed = log
        .after(seen)
        .filter((e) => e.data.type === "message.delta")
        .map((e) => ("text" in e.data ? e.data.text : ""))
        .join("");
      assert.equal(pieces.slice(0, seen).join("") + missed, pieces.join(""), `after seq ${seen}`);
    }
  });

  it("keeps the latest outputTokens when folding a run of deltas", () => {
    const log = new EventLog("s");
    log.push({ type: "message.delta", text: "a" });
    log.push({ type: "message.delta", text: "b", outputTokens: 15 });
    log.push({ type: "message.delta", text: "c", outputTokens: 42 });
    log.push({ type: "message.end" });
    const first = log.after(0)[0]!;
    assert.deepEqual(first.data, { type: "message.delta", text: "abc", outputTokens: 42 });
  });

  it("keeps one copy of the history however often the transcript is reset, and a client can still follow", () => {
    const log = new EventLog("s");
    const status = { type: "session.status", session: {} } as unknown as Event["data"];
    log.push(status); // 1
    log.push({ type: "commands", commands: [] }); // 2
    for (let i = 0; i < 20; i += 1) {
      log.push({ type: "transcript.reset" });
      reply(log);
      log.push({ type: "transcript.replayed" });
    }
    assert.equal(log.size, 2 + 1 + 4 + 1);
    // As the client's store applies them: each starts right after the last.
    for (const from of [0, 1, 5, 100, log.lastSeq - 3]) {
      let last = from;
      for (const e of log.after(from)) {
        assert.equal(e.from ?? e.seq, last + 1, `after ${from}, seq ${e.seq}`);
        last = e.seq;
      }
      assert.equal(last, log.lastSeq);
    }
    assert.equal(log.after(0)[0]!.data.type, "session.status", "the first event makes the session known");
  });
});
