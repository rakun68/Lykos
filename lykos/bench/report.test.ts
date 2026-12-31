// `lykos bench report` on ledgers real sessions wrote.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { runBench } from "../cli/bench.js";
import { call, mounted, reply, runScriptedSession, say, think, type ScriptedSession } from "../cli/scripted-session.js";
import { callJournalPath } from "../session/call-journal.js";
import type { AtifTrajectory, BenchReport } from "./report.js";

async function report(run: ScriptedSession, ...args: string[]): Promise<{ report: BenchReport; trajectory: AtifTrajectory }> {
  const out = mkdtempSync(join(tmpdir(), "lykos-bench-report-"));
  assert.equal(await runBench(tmpdir(), ["report", ...args, "--ledger", run.ledgerPath, "--out", out]), 0);
  const read = (name: string): unknown => JSON.parse(readFileSync(join(out, name), "utf8"));
  return { report: read("report.json") as BenchReport, trajectory: read("trajectory.json") as AtifTrajectory };
}

/** ATIF's own rules: steps count from 1, a result names a call of its step, agent fields are an agent's. */
function assertAtif(t: AtifTrajectory): void {
  assert.equal(t.schema_version, "ATIF-v1.8");
  assert.deepEqual(t.steps.map((s) => s.step_id), t.steps.map((_, i) => i + 1));
  const embedded = new Set((t.subagent_trajectories ?? []).map((c) => c.trajectory_id));
  for (const step of t.steps) {
    const ids = new Set((step.tool_calls ?? []).map((c) => c.tool_call_id));
    for (const r of step.observation?.results ?? []) {
      assert.ok(ids.has(r.source_call_id));
      for (const ref of r.subagent_trajectory_ref ?? []) assert.ok(embedded.has(ref.trajectory_id));
    }
    if (step.source !== "agent") assert.deepEqual([step.tool_calls, step.metrics, step.model_name, step.reasoning_content], [undefined, undefined, undefined, undefined]);
  }
  t.subagent_trajectories?.forEach(assertAtif);
}

it("a run with a subagent: its conversation, its tokens and what it looked up", async () => {
  const long = "x".repeat(9_000);
  const run = await runScriptedSession({
    config: "feedback:\n  enabled: false\ngate:\n  enabled: false\n",
    files: { "a.txt": "one\n" },
    prompt: "Do it",
    extra: { delegated: true, trustSource: "stored" },
    script: [
      reply(think("hmm"), say("Reading."), call("read", { path: "a.txt" }), call("bash", { command: "echo https://example.com/x" })),
      reply(mounted("agent", { prompt: "SUB", description: "d" })),
      reply(call("bash", { command: "curl --max-time 1 http://answers.invalid/x" })),
      reply(say("sub answer")),
      reply(call("write", { path: "b.txt", content: long })),
      reply(say("done")),
    ],
  });
  const { report: r, trajectory: t } = await report(run);
  assertAtif(t);
  assert.equal(t.session_id, run.sessionId);
  assert.deepEqual(t.steps.map((s) => s.source), ["user", "agent", "agent", "agent", "agent"]);
  const [, first, second, third] = t.steps;
  assert.equal(first!.reasoning_content, "hmm");
  assert.equal(first!.message, "Reading.");
  assert.equal(first!.model_name, "faux/scripted-1");
  assert.deepEqual(first!.observation!.results.map((x) => x.source_call_id).sort(), first!.tool_calls!.map((c) => c.tool_call_id).sort());
  assert.equal(second!.tool_calls![0]!.function_name, "agent", "a mounted tool goes by its own name");
  const child = t.subagent_trajectories![0]!;
  assert.deepEqual(second!.observation!.results[0]!.subagent_trajectory_ref, [{ trajectory_id: child.trajectory_id }]);
  assert.equal(third!.tool_calls![0]!.arguments.content, long, "an argument stored in a file of its own is whole here");

  // The totals are the ledger's, cache included, and the subagent's are its own in the trajectory and in the run's sum.
  const sums = run.query<{ session_id: string; prompt: number; output: number }>(
    "SELECT session_id, SUM(input_tokens + cache_read_tokens + cache_write_tokens) AS prompt, SUM(output_tokens) AS output FROM calls GROUP BY session_id",
  );
  const own = sums.find((s) => s.session_id === run.sessionId)!;
  assert.equal(t.final_metrics.total_prompt_tokens, own.prompt);
  assert.equal(t.steps.reduce((n, s) => n + (s.metrics?.prompt_tokens ?? 0), 0), own.prompt, "each model call's tokens are on its step");
  assert.equal(r.total.input_tokens, sums.reduce((n, s) => n + s.prompt, 0));
  assert.equal(r.total.output_tokens, sums.reduce((n, s) => n + s.output, 0));
  assert.equal(r.total.calls, 6);
  assert.equal(r.subagents, 1);
  assert.equal(r.ended, true);
  assert.equal(r.total.cost_usd, null, "no known price");
  assert.equal(r.total.unpriced_calls, 6);
  assert.deepEqual(
    r.network.map((n) => [n.kind, n.hosts, n.session === run.sessionId]),
    [["mention", ["example.com"], true], ["lookup", ["answers.invalid"], false]],
  );
});

it("a run killed by its time limit: the calls in its journal are counted, and it is not called ended", async () => {
  const run = await runScriptedSession({ prompt: "Do it", script: [reply(say("done"))] });
  // As a kill leaves it: no end, no calls in the ledger, one in the journal.
  const { withLedgerSync } = await import("../ledger/use.js");
  withLedgerSync(run.ledgerPath, (ledger) => {
    ledger.db.prepare("DELETE FROM calls").run();
    ledger.db.prepare("UPDATE sessions SET ended_utc = NULL").run();
  });
  writeFileSync(callJournalPath(run.ledgerPath, run.sessionId), `${JSON.stringify({ hop: "direct", source: "assistant_message", provider: "faux", model: "scripted-1", input: 5, output: 7, cacheRead: 11, cacheWrite: 0 })}\n`);
  const { report: r } = await report(run, run.sessionId.slice(0, 30));
  assert.equal(r.ended, false);
  assert.deepEqual([r.total.calls, r.total.input_tokens, r.total.cached_tokens, r.total.output_tokens], [1, 16, 11, 7]);
});

it("says what is missing instead of writing an empty report", async () => {
  const empty = mkdtempSync(join(tmpdir(), "lykos-bench-report-"));
  assert.equal(await runBench(empty, ["report"]), 1, "no --out");
  assert.equal(await runBench(empty, ["report", "--out", empty]), 1, "no ledger");
});
