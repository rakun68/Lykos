// A fork's copied records keep pointing at their own call's arguments, whatever the fork writes after them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { artifactReader } from "./replay.js";
import { readTranscript, transcriptDir, transcriptFilePath, TranscriptWriter } from "./transcript.js";

it("copies a spilled call's file, and numbers the fork's own after it", () => {
  const root = mkdtempSync(join(tmpdir(), "lykos-fork-artifacts-"));
  try {
    const ledger = join(root, "ledger.db");
    const call = (id: string, path: string) =>
      ({ kind: "tool_call", name: "write", state: "running", tool_call_id: id, args: { path, content: path.repeat(3000) } }) as const;
    new TranscriptWriter(ledger, "parent").append(call("p1", "a.txt"));

    const fork = (from: string, to: string, own: ReturnType<typeof call>) => {
      const writer = new TranscriptWriter(ledger, to);
      for (const { ts_utc, turn_index: _, ...event } of readTranscript(transcriptFilePath(ledger, from)).events) {
        writer.copyFrom(transcriptDir(ledger, from), event as never, new Date(ts_utc));
      }
      writer.append(own);
    };
    const written = (session: string) => {
      const read = artifactReader(transcriptDir(ledger, session));
      return readTranscript(transcriptFilePath(ledger, session)).events.map((e) => {
        const pointer = (e as { result?: { artifact?: string } }).result?.artifact;
        return (read(pointer!)?.args as { path?: string } | undefined)?.path;
      });
    };
    fork("parent", "fork", call("f1", "b.txt"));
    assert.deepEqual(written("fork"), ["a.txt", "b.txt"]);
    fork("fork", "again", call("g1", "c.txt"));
    assert.deepEqual(written("again"), ["a.txt", "b.txt", "c.txt"]);

    // A parent file that is gone never becomes the fork's own call.
    rmSync(join(transcriptDir(ledger, "parent"), "artifacts"), { recursive: true });
    fork("parent", "late", call("l1", "d.txt"));
    assert.deepEqual(written("late"), [undefined, "d.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
