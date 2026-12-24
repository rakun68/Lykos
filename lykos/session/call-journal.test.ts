// PR 88 finding 37: a session's calls are journaled as they complete, and a journal a crashed session left behind is
// swept into the ledger by the next boot.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import { usageCallCostUsd, type DelegateUsageCall } from "../ledger/ingest.js";
import { sessionsDir } from "../ledger/live.js";
import { openLedgerSync } from "../ledger/use.js";
import type { ApprovalGate } from "../gate/approval.js";
import { reply, say, SCRIPTED_MODEL, scriptedWorld } from "../cli/scripted-session.js";
import { appendCallJournal, callJournalPath, readCallJournal, sweepCallJournals } from "./call-journal.js";
import { claimSession } from "./claim.js";
import { runInteractiveStandaloneSession, type LineSource } from "./interactive.js";
import { runStandaloneTask } from "./session.js";
import { readTranscript, transcriptFilePath, TranscriptWriter } from "./transcript.js";
import type { LiveTranscriptRecorder } from "./live-capture.js";

const allowAllGate: ApprovalGate = {
  async request() {
    return "allow";
  },
};

const call = (input: number): DelegateUsageCall => ({
  hop: "direct",
  source: "assistant_message",
  provider: "deepseek",
  model: "deepseek-v4-flash",
  input,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  reasoning: 0,
  costUsd: 0,
  ts: Date.parse("2026-12-07T00:00:00Z"),
});

function tempLedger(): { root: string; ledgerPath: string } {
  const root = mkdtempSync(join(tmpdir(), "lykos-journal-"));
  return { root, ledgerPath: join(root, ".lykos", "ledger.db") };
}

function callRows(ledgerPath: string, sessionId: string): { input_tokens: number }[] {
  const ledger = openLedgerSync(ledgerPath);
  try {
    return ledger.db.prepare(`SELECT input_tokens FROM calls WHERE session_id = ? ORDER BY input_tokens`).all(sessionId) as { input_tokens: number }[];
  } finally {
    ledger.close();
  }
}

describe("call journal", () => {
  it("a live session journals each call as it completes, and its own ingest removes the journal", async () => {
    const world = await scriptedWorld({ script: [reply(say("hello"))] });
    let midRun: string[] | undefined;
    const queue = ["hi"];
    const lines: LineSource = {
      async next() {
        const line = queue.shift();
        if (line !== undefined) return line;
        if (midRun === undefined) {
          const dir = sessionsDir(world.ledgerPath);
          midRun = readdirSync(dir).filter((n) => n.endsWith(".calls.jsonl")).map((n) => readFileSync(join(dir, n), "utf8"));
          return "/exit";
        }
        return null;
      },
      close() {},
    };
    const result = await runInteractiveStandaloneSession({
      workspace: world.workspace,
      ledgerPath: world.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [world.provider],
      lineSource: lines,
      approvalGate: allowAllGate,
      askOutcome: false,
    });
    assert.equal(result.status, "ok");
    assert.equal(midRun?.length, 1, "one journal while the session ran");
    const journaled = midRun![0]!.trim().split("\n").map((l) => JSON.parse(l) as DelegateUsageCall);
    assert.equal(journaled.length, 1, "the turn's one call, written before the session ended");
    assert.equal(journaled[0]!.source, "assistant_message");
    assert.equal(existsSync(callJournalPath(world.ledgerPath, result.sessionId)), false, "removed once ingested");
    assert.equal(callRows(world.ledgerPath, result.sessionId).length, 1);
  });

  it("the next session to boot in the workspace sweeps a crashed session's journal", async () => {
    const world = await scriptedWorld({ script: [] });
    const ledger = openLedgerSync(world.ledgerPath);
    const crashed = ledger.startSession({ harnessCommit: "journal" });
    ledger.close();
    appendCallJournal(world.ledgerPath, crashed, call(42));
    const queue = ["/exit"];
    const result = await runInteractiveStandaloneSession({
      workspace: world.workspace,
      ledgerPath: world.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [world.provider],
      lineSource: { next: async () => queue.shift() ?? null, close() {} },
      approvalGate: allowAllGate,
      askOutcome: false,
    });
    assert.equal(result.status, "ok");
    assert.deepEqual(callRows(world.ledgerPath, crashed).map((r) => r.input_tokens), [42]);
    assert.equal(existsSync(callJournalPath(world.ledgerPath, crashed)), false);
  });

  it("a crashed session's journal becomes its calls and usage lines, and its row stays open", () => {
    const { root, ledgerPath } = tempLedger();
    try {
      const ledger = openLedgerSync(ledgerPath);
      const id = ledger.startSession({ harnessCommit: "journal" });
      appendCallJournal(ledgerPath, id, call(100));
      appendCallJournal(ledgerPath, id, call(200));
      // The call in flight when the process died: half a line.
      appendFileSync(callJournalPath(ledgerPath, id), '{"hop":"direct","inp', "utf8");
      assert.equal(readCallJournal(callJournalPath(ledgerPath, id)).length, 2);

      assert.deepEqual(sweepCallJournals(ledger), [id]);
      const ended = ledger.db.prepare(`SELECT ended_utc FROM sessions WHERE id = ?`).get(id) as { ended_utc: string | null };
      ledger.close();

      assert.deepEqual(callRows(ledgerPath, id).map((r) => r.input_tokens), [100, 200]);
      assert.equal(ended.ended_utc, null, "the resume preflight still sees a run that did not end cleanly");
      assert.equal(existsSync(callJournalPath(ledgerPath, id)), false);
      const usage = readTranscript(transcriptFilePath(ledgerPath, id)).events.filter((e) => e.kind === "usage");
      assert.equal(usage.length, 2);
      assert.ok(usage.every((e) => typeof (e as { call_id?: unknown }).call_id === "string"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a live call costs what its ledger row will, and one with no verified price costs nothing known in either", () => {
    const { root, ledgerPath } = tempLedger();
    try {
      const ledger = openLedgerSync(ledgerPath);
      const id = ledger.startSession({ harnessCommit: "journal" });
      const calls = [
        { ...call(120_000), cacheRead: 80_000, output: 900 },
        { ...call(7), provider: "nobody", model: "unknown-model" },
      ];
      for (const c of calls) appendCallJournal(ledgerPath, id, c);
      sweepCallJournals(ledger, { own: id });
      const rows = ledger.db.prepare(`SELECT cost_usd FROM calls WHERE session_id = ? ORDER BY input_tokens DESC`).all(id) as { cost_usd: number | null }[];
      const live = calls.map((c) => usageCallCostUsd(c, SHIPPED_DEFAULTS.providers) ?? null);
      assert.ok(live[0]! > 0);
      assert.deepEqual(rows.map((r) => r.cost_usd), live);
      assert.equal(live[1], null);
      ledger.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a session still claimed is left alone, its own session's journal is not, and an ended row with calls writes nothing more", () => {
    const { root, ledgerPath } = tempLedger();
    try {
      const ledger = openLedgerSync(ledgerPath);
      const running = ledger.startSession({ harnessCommit: "journal" });
      const mine = ledger.startSession({ harnessCommit: "journal" });
      const ended = ledger.startSession({ harnessCommit: "journal" });
      const stopped = ledger.startSession({ harnessCommit: "journal" });
      appendCallJournal(ledgerPath, ended, call(1));
      sweepCallJournals(ledger, { only: ended });
      for (const id of [ended, stopped]) ledger.endSession({ id });
      for (const id of [running, mine, ended, stopped]) appendCallJournal(ledgerPath, id, call(1));
      const releaseRunning = claimSession(ledgerPath, running)!;
      const releaseMine = claimSession(ledgerPath, mine)!;
      try {
        assert.deepEqual(sweepCallJournals(ledger, { own: mine }).sort(), [ended, mine, stopped].sort());
      } finally {
        releaseRunning();
        releaseMine();
      }
      ledger.close();
      assert.equal(existsSync(callJournalPath(ledgerPath, running)), true, "a running session keeps its journal");
      assert.equal(callRows(ledgerPath, running).length, 0);
      assert.equal(callRows(ledgerPath, mine).length, 1);
      assert.equal(callRows(ledgerPath, ended).length, 1, "an ended session's own ingest already wrote its calls");
      assert.equal(callRows(ledgerPath, stopped).length, 1, "one ended by a stop before its ingest keeps its spend");
      assert.equal(existsSync(callJournalPath(ledgerPath, ended)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweeping own journal through the live writer keeps transcript turn_index monotonic", () => {
    const { root, ledgerPath } = tempLedger();
    try {
      const ledger = openLedgerSync(ledgerPath);
      const id = ledger.startSession({ harnessCommit: "journal" });
      appendCallJournal(ledgerPath, id, call(10));
      appendCallJournal(ledgerPath, id, call(20));

      const writer = new TranscriptWriter(ledgerPath, id);
      writer.append({ kind: "user_message", text: "before crash" });
      const liveTranscript = { writer } as LiveTranscriptRecorder;
      assert.deepEqual(sweepCallJournals(ledger, { own: id, ownTranscript: liveTranscript }), [id]);
      writer.append({ kind: "user_message", text: "after resume" });
      ledger.close();

      const events = readTranscript(transcriptFilePath(ledgerPath, id)).events;
      assert.deepEqual(
        events.map((e) => e.turn_index),
        [0, 1, 2, 3],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweeping a crashed subagent session records hop=1 and its agent_role", () => {
    const { root, ledgerPath } = tempLedger();
    try {
      const ledger = openLedgerSync(ledgerPath);
      const parent = ledger.startSession({ harnessCommit: "journal" });
      const child = ledger.startSession({ harnessCommit: "journal", parentSessionId: parent, agentRole: "reviewer" });
      appendCallJournal(ledgerPath, child, call(77));

      assert.deepEqual(sweepCallJournals(ledger), [child]);
      const rows = ledger.db
        .prepare(`SELECT hop, agent, input_tokens FROM calls WHERE session_id = ?`)
        .all(child) as { hop: number; agent: string; input_tokens: number }[];
      ledger.close();

      assert.deepEqual(rows, [{ hop: 1, agent: "reviewer", input_tokens: 77 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a one-shot session sweeps leftover journals and removes its own journal once ingested", async () => {
    const world = await scriptedWorld({ script: [reply(say("done"))] });
    const ledger = openLedgerSync(world.ledgerPath);
    const crashed = ledger.startSession({ harnessCommit: "journal" });
    ledger.close();
    appendCallJournal(world.ledgerPath, crashed, call(99));

    const result = await runStandaloneTask({
      prompt: "do it",
      workspace: world.workspace,
      ledgerPath: world.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [world.provider],
      approvalGate: allowAllGate,
    });
    assert.equal(result.status, "ok");
    assert.deepEqual(callRows(world.ledgerPath, crashed).map((r) => r.input_tokens), [99]);
    assert.equal(existsSync(callJournalPath(world.ledgerPath, crashed)), false);
    assert.equal(existsSync(callJournalPath(world.ledgerPath, result.sessionId)), false);
    assert.equal(callRows(world.ledgerPath, result.sessionId).length, 1);
  });
});
