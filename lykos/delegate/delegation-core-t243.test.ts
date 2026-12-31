// T243: one delegation core under `lykos run` and the MCP tools. Sessions are owned in the project ledger, so any
// process sees them: `lykos wait` from another process returns a run's result, a crashed owner wakes `wait` with
// `next recover`, a retried request finds its session, one writer per tree across MCP and the CLI, and the project
// cap names its holders. The session runner is a stand-in (as in the P7 tests); the owners are real processes
// where the lesson is about processes.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { recordLiveUsage, writeLiveSnapshot } from "../ledger/live.js";
import { defaultLedgerPath, openLedgerSync } from "../ledger/use.js";
import { TranscriptWriter } from "../session/transcript.js";
import { parseFlags } from "../cli/delegation.js";
import { unknownFlag, unknownRunFlag } from "../cli/args.js";
import { createMcpServer, runDelegated } from "./mcp-server.js";
import { ledgerViews, waitForSessions } from "./views.js";
import { steerElsewhere } from "./owner-views.js";
import type { SessionRunner } from "./session-protocol.js";
import { admit, askQuestion, viewOf, type OwnerRow } from "./ownership.js";
import { watchStepCap, type StepCappable } from "./step-cap.js";

const saved: Record<string, string | undefined> = {};
before(() => {
  const home = mkdtempSync(join(tmpdir(), "lykos-t243-home-"));
  for (const k of ["HOME", "USERPROFILE", "LYKOS_TRUST_WORKSPACE", "NODE_TEST_CONTEXT"]) saved[k] = process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.LYKOS_TRUST_WORKSPACE = "1";
  delete process.env.NODE_TEST_CONTEXT;
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function workspace(config?: string): string {
  // A space in the path: arguments pass as arrays (F6).
  const ws = mkdtempSync(join(tmpdir(), "lykos t243 "));
  if (config !== undefined) {
    mkdirSync(join(ws, ".lykos"), { recursive: true });
    writeFileSync(join(ws, ".lykos", "config.yaml"), config);
  }
  return ws;
}

/** A stand-in session held until `release()`. */
function held(): { run: SessionRunner; release: () => void; calls: () => number } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  return {
    run: async ({ request, signal }) => {
      calls += 1;
      await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
      return { outcome: "ok", sessionId: request.newSessionId ?? request.sessionId!, answer: "done", steps: 2 };
    },
    release: () => release(),
    calls: () => calls,
  };
}

async function untilViews(ws: string, n: number): Promise<string[]> {
  const until = Date.now() + 30_000;
  for (;;) {
    const views = ledgerViews(ws);
    if (views.length >= n) return views.map((v) => v.session_id);
    if (Date.now() > until) throw new Error(`no ${n} owner rows in ${ws}`);
    await sleep(50);
  }
}

const tsx = import.meta.resolve("tsx");
const fixture = resolve("lykos", "delegate", "delegation-core.fixture.ts");
function owner(ws: string, releaseFile: string, requestId?: string): ChildProcess {
  return spawn(process.execPath, ["--import", tsx, fixture, ws, releaseFile, ...(requestId !== undefined ? [requestId] : [])], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
    windowsHide: true,
  });
}

async function mcpClient(ws: string, run: SessionRunner): Promise<Client> {
  const server = createMcpServer({ workspace: ws, version: "test", run });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t243", version: "1" });
  await client.connect(b);
  return client;
}

function json(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe("T243: sessions are owned in the project ledger", () => {
  it("`wait` from another process returns the result of a `lykos run` when it ends", async () => {
    const ws = workspace();
    const releaseFile = join(ws, "release");
    const child = owner(ws, releaseFile);
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    const [id] = await untilViews(ws, 1);
    assert.equal(ledgerViews(ws, [id!])[0]!.state, "running");
    assert.equal(ledgerViews(ws, [id!])[0]!.owner, "run");
    const waiting = waitForSessions(ws, [id!], false);
    await sleep(300);
    writeFileSync(releaseFile, "go");
    const [view] = await waiting;
    assert.equal(view!.state, "done");
    assert.equal((view!.result as { sessionId?: string }).sessionId, id);
    assert.equal(await exited, 0);
    assert.equal((JSON.parse(out.trim()) as { sessionId: string }).sessionId, id, "the run printed the same result");
  });

  it("`wait` wakes for a session whose owner died without a result, with next recover (R4)", async () => {
    const ws = workspace();
    const child = owner(ws, join(ws, "never"));
    const [id] = await untilViews(ws, 1);
    const waiting = waitForSessions(ws, [id!], false, 60_000);
    child.kill("SIGKILL");
    const [view] = await waiting;
    assert.equal(view!.state, "crashed");
    assert.equal(view!.next, "recover");
    assert.equal(view!.result, undefined);
  });

  it("`wait --any` returns when the first of several ends", async () => {
    const ws = workspace();
    const a = held();
    const b = held();
    const first = runDelegated(ws, { brief: "a" }, { trustSource: "flag", run: a.run });
    const second = runDelegated(ws, { brief: "b" }, { trustSource: "flag", run: b.run });
    const ids = await untilViews(ws, 2);
    const waiting = waitForSessions(ws, ids, true);
    a.release();
    const views = await waiting;
    assert.equal(views.filter((v) => v.state === "done").length, 1);
    assert.equal(views.filter((v) => v.state === "running").length, 1);
    b.release();
    await Promise.all([first, second]);
  });

  it("a session started over MCP is visible to `lykos status`, and a `lykos run` session to lykos_status", async () => {
    const ws = workspace();
    const m = held();
    const client = await mcpClient(ws, m.run);
    const started = json(await client.callTool({ name: "lykos_start", arguments: { specialist: "general", brief: "over mcp" } }));
    const mcpId = started.session_id as string;
    const cliStatus = spawnSync(process.execPath, ["--import", tsx, resolve("lykos", "cli.ts"), "status", mcpId], { cwd: ws, encoding: "utf8", windowsHide: true });
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    const seen = JSON.parse(cliStatus.stdout) as { sessions: Array<{ session_id: string; owner: string; state: string }>; next: string };
    assert.equal(seen.sessions[0]!.session_id, mcpId);
    assert.equal(seen.sessions[0]!.owner, "mcp");
    assert.equal(seen.next, "wait");

    const r = held();
    const run = runDelegated(ws, { brief: "over the cli" }, { trustSource: "flag", run: r.run });
    const runId = (await untilViews(ws, 2)).find((id) => id !== mcpId)!;
    const status = json(await client.callTool({ name: "lykos_status", arguments: { session_id: runId } })) as { sessions: Array<{ session_id: string; owner: string }> };
    assert.equal(status.sessions[0]!.session_id, runId);
    assert.equal(status.sessions[0]!.owner, "run");
    // One call naming this server's session and another process's answers for both.
    const mixed = json(await client.callTool({ name: "lykos_status", arguments: { session_ids: [mcpId, runId] } })) as { sessions: Array<{ session_id: string; owner: string }> };
    assert.deepEqual(mixed.sessions.map((s) => [s.session_id, s.owner]), [[mcpId, "mcp"], [runId, "run"]]);
    m.release();
    r.release();
    await run;
    await client.close();
  });

  it("a retried request with the same request id returns the existing session", async () => {
    const ws = workspace();
    const s = held();
    const first = runDelegated(ws, { brief: "once", request_id: "cycle-1/step-1" }, { trustSource: "flag", run: s.run });
    const [id] = await untilViews(ws, 1);
    const retry = runDelegated(ws, { brief: "once", request_id: "cycle-1/step-1" }, { trustSource: "flag", run: s.run });
    await sleep(200);
    s.release();
    const [a, b] = await Promise.all([first, retry]);
    assert.equal(s.calls(), 1, "one session ran");
    assert.equal(a.sessionId, id);
    assert.equal(b.sessionId, id);
    assert.equal(b.duplicate, true);
    assert.equal(ledgerViews(ws).length, 1);
  });

  it("a retried continuation with its own request id finds the session, not a second continuation", async () => {
    const ws = workspace();
    const s = held();
    const first = runDelegated(ws, { brief: "step 1", request_id: "cycle-2/step-1" }, { trustSource: "flag", run: s.run });
    const [id] = await untilViews(ws, 1);
    s.release();
    await first;
    const c = held();
    const continued = runDelegated(ws, { brief: "step 2", session_id: id!, request_id: "cycle-2/step-2" }, { trustSource: "flag", run: c.run });
    await sleep(200);
    // While the continuation runs, the retry waits on it and answers with it.
    const retrying = runDelegated(ws, { brief: "step 2", session_id: id!, request_id: "cycle-2/step-2" }, { trustSource: "flag", run: c.run });
    await sleep(200);
    c.release();
    const [, retry] = await Promise.all([continued, retrying]);
    assert.equal(retry.duplicate, true, JSON.stringify(retry));
    assert.equal(retry.sessionId, id);
    const late = await runDelegated(ws, { brief: "step 2", session_id: id!, request_id: "cycle-2/step-2" }, { trustSource: "flag", run: c.run });
    assert.equal(late.duplicate, true, JSON.stringify(late));
    assert.equal(c.calls(), 1, "one continuation ran");
  });

  it("two write-in-place sessions on one tree, from the CLI and MCP: the second is refused, naming the first", async () => {
    const ws = workspace();
    const releaseFile = join(ws, "release");
    const child = owner(ws, releaseFile);
    const [cliId] = await untilViews(ws, 1);
    const m = held();
    const client = await mcpClient(ws, m.run);
    const refused = await client.callTool({ name: "lykos_general", arguments: { brief: "second writer", write_in_place: true } });
    assert.equal(refused.isError, true);
    const body = json(refused);
    assert.match(String(body.reason), new RegExp(cliId!));
    assert.equal(body.holder, cliId);
    writeFileSync(releaseFile, "go");
    await new Promise((r) => child.on("exit", r));
    // The lock went with the session.
    const after = json(await client.callTool({ name: "lykos_start", arguments: { specialist: "general", brief: "now", write_in_place: true } }));
    assert.equal(after.state, "running");
    m.release();
    await client.close();
  });

  it("delegation.max_sessions: 1 runs a project serially, and the refusal names the holder (R2)", async () => {
    const ws = workspace("delegation:\n  max_sessions: 1\n");
    const s = held();
    const first = runDelegated(ws, { brief: "first" }, { trustSource: "flag", run: s.run });
    const [id] = await untilViews(ws, 1);
    const second = await runDelegated(ws, { brief: "second" }, { trustSource: "flag", run: s.run });
    assert.equal(second.outcome, "blocked");
    assert.match(String(second.reason), /delegation\.max_sessions \(1\)/);
    assert.deepEqual(second.running, [id]);
    s.release();
    await first;
  });

  it("the result is built from the ledger and the session file: a last step the runner lost is still there (F5)", async () => {
    const ws = workspace();
    const run: SessionRunner = async ({ request }) => {
      const id = request.newSessionId!;
      const ledgerPath = defaultLedgerPath(ws);
      mkdirSync(dirname(ledgerPath), { recursive: true });
      const ledger = openLedgerSync(ledgerPath);
      try {
        ledger.startSession({ id, brief: "x", executionShape: "mcp_worker", runtime: "host", workspace: ws, captureMode: "stream" });
        const transcript = new TranscriptWriter(ledgerPath, id);
        transcript.append({ kind: "assistant_message", text: "the last step", final: true });
        const file = transcript.finalize();
        ledger.endSession({ id, transcriptPath: file.path, transcriptSha256: file.sha256, transcriptBytes: file.bytes } as Parameters<typeof ledger.endSession>[0]);
      } finally {
        ledger.close();
      }
      // The report the child sent lost its answer.
      return { outcome: "ok", sessionId: id };
    };
    const result = await runDelegated(ws, { brief: "x" }, { trustSource: "flag", run });
    assert.equal(result.answer, "the last step");
  });

  it("a provider error after the session ended is the run's outcome, with the provider's message", async () => {
    const ws = workspace();
    const run: SessionRunner = async ({ request }) => {
      const id = request.newSessionId!;
      const ledgerPath = defaultLedgerPath(ws);
      mkdirSync(dirname(ledgerPath), { recursive: true });
      const ledger = openLedgerSync(ledgerPath);
      try {
        ledger.startSession({ id, brief: "x", executionShape: "mcp_worker", runtime: "host", workspace: ws, captureMode: "stream" });
        const file = new TranscriptWriter(ledgerPath, id).finalize();
        ledger.endSession({ id, transcriptPath: file.path, transcriptSha256: file.sha256, transcriptBytes: file.bytes } as Parameters<typeof ledger.endSession>[0]);
      } finally {
        ledger.close();
      }
      return { outcome: "error", message: "402: Insufficient Balance", provider_error: true, sessionId: id };
    };
    const result = await runDelegated(ws, { brief: "x" }, { trustSource: "flag", run });
    assert.equal(result.outcome, "error", JSON.stringify(result));
    assert.equal(result.message, "402: Insufficient Balance");
    assert.equal(result.next, "fix_environment");
  });
});

describe("T243: the step cap is enforced and reported from one count (R13)", () => {
  it("the cap aborts at the count, and the count is what the result reports", async () => {
    const listeners: Array<(e: { type: string }) => void> = [];
    let aborted = 0;
    const session = {
      subscribe: (fn: (e: { type: string }) => void) => {
        listeners.push(fn);
        return () => {};
      },
      abort: async () => {
        aborted += 1;
      },
    } as unknown as StepCappable;
    const counter = { turns: 0 };
    let capped = 0;
    watchStepCap(session, 3, () => (capped += 1), counter);
    // A turn already under way when the abort lands still ends: it is not counted past the cap.
    for (let i = 0; i < 4; i++) for (const fn of listeners) fn({ type: "turn_end" });
    assert.equal(capped, 1);
    assert.equal(aborted, 1);
    assert.equal(counter.turns, 3);

    const ws = workspace();
    const run: SessionRunner = async ({ request }) => ({ outcome: "ok", sessionId: request.newSessionId!, steps: 3 });
    const result = await runDelegated(ws, { brief: "x", max_steps: 3 }, { trustSource: "flag", run });
    assert.equal(result.steps, 3);
    assert.equal(result.max_steps, 3);
  });
});

describe("T243: the commands", () => {
  const cli = resolve("lykos", "cli.ts");
  const lykos = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", tsx, cli, ...args], { cwd, encoding: "utf8", windowsHide: true, input: "" });

  it("every command with no arguments prints its usage (G12)", () => {
    const ws = workspace();
    for (const cmd of ["status", "wait", "stop"]) {
      const r = lykos(ws, cmd);
      assert.equal(r.status, 2, `${cmd}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`usage: lykos ${cmd}`));
    }
  });

  it("unknown flags are errors (R19)", () => {
    assert.equal(unknownRunFlag(["--model", "x", "--bogus", "brief"]), "--bogus");
    assert.equal(unknownRunFlag(["--max-steps", "3", "--in-place", "brief"]), undefined);
    assert.equal(unknownRunFlag(["--", "--not-a-flag"]), undefined);
    assert.equal(unknownRunFlag(["-m", "x", "brief"]), "-m", "a short option is not taken as the brief");
    assert.equal(unknownRunFlag(["-", "brief"]), undefined, "- is stdin");
    for (const brief of ["- fix the login bug\n- add a test", "-5 is parsed wrong", "-- keep the comment"]) {
      assert.equal(unknownRunFlag([brief]), brief.startsWith("--") ? brief : undefined, brief);
    }
    assert.equal(unknownFlag(["use", "--force", "here"], ["scope"], ["all"]), "--force");
    assert.equal(unknownFlag(["--scope", "--force", "--", "--force"], ["scope"], ["all"]), undefined);
    const parsed = parseFlags(["a", "--since", "1"], "wait", ["timeout"], ["any"]);
    assert.ok("error" in parsed && /unknown flag --since/.test(parsed.error));
    const ws = workspace();
    const r = lykos(ws, "wait", "abc", "--since", "1");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown flag --since/);
    const run = lykos(ws, "run", "--bogus", "brief");
    assert.equal(run.status, 1);
    assert.match(run.stderr, /lykos run: unknown flag --bogus/);
  });

  it("several ids pass as separate arguments in a path with spaces (F6)", async () => {
    const ws = workspace();
    const a = held();
    const b = held();
    const runs = [runDelegated(ws, { brief: "a" }, { trustSource: "flag", run: a.run }), runDelegated(ws, { brief: "b" }, { trustSource: "flag", run: b.run })];
    const ids = await untilViews(ws, 2);
    a.release();
    b.release();
    await Promise.all(runs);
    const r = lykos(ws, "wait", ...ids);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { sessions: Array<{ session_id: string; state: string }> };
    assert.deepEqual(out.sessions.map((s) => s.session_id).sort(), [...ids].sort());
    assert.ok(out.sessions.every((s) => s.state === "done"));
  });

  it("`lykos stop` from another process stops a `lykos run` session, and its owner ends with the result", async () => {
    const ws = workspace();
    const child = owner(ws, join(ws, "never"));
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    try {
      const [id] = await untilViews(ws, 1);
      const r = spawnSync(process.execPath, ["--import", tsx, cli, "stop", id!], { cwd: ws, encoding: "utf8", windowsHide: true, input: "", timeout: 60_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const stopped = JSON.parse(r.stdout) as { session_id: string; state: string };
      assert.equal(stopped.session_id, id);
      assert.notEqual(stopped.state, "running", "the owner in the other process saw the stop");
      assert.equal(await exited, 0, "the owner ended on its own, not killed");
      assert.equal((JSON.parse(out.trim()) as { sessionId: string }).sessionId, id);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("a 200 KB prompt runs: it travels on the child's stdin, never as an argument (G19)", async () => {
    const ws = workspace();
    const brief = "x".repeat(200 * 1024);
    let got = 0;
    const run: SessionRunner = async ({ request }) => {
      got = request.prompt.length;
      return { outcome: "ok", sessionId: request.newSessionId! };
    };
    const result = await runDelegated(ws, { brief }, { trustSource: "flag", run });
    assert.ok(got >= brief.length);
    assert.notEqual(result.outcome, "blocked");
  });
});

describe("T243: an owner that ends and exits while its liveness is read is not a crash", () => {
  it("re-reads the row after a dead verdict", () => {
    const running: OwnerRow = {
      session_id: "s1",
      request_id: null,
      owner: "run",
      owner_pid: 999_999,
      owner_recorded_at_ms: 0,
      specialist: "general",
      write_in_place: 0,
      state: "running",
      started_at: "2026-11-07T00:00:00.000Z",
      ended_at: null,
      stop_requested: 0,
      question: null,
      result_json: null,
      crashes: 0,
    };
    const done: OwnerRow = { ...running, state: "done", ended_at: "2026-11-07T00:00:01.000Z", result_json: JSON.stringify({ outcome: "ok", next: "review_or_accept" }) };
    const dead = () => "dead" as const;
    assert.equal(viewOf(running, dead, () => done).state, "done");
    assert.equal(viewOf(running, dead, () => running).state, "crashed");
    assert.equal(viewOf(running, dead).state, "crashed");
  });
});

describe("T243/T244: status and steer read another process's session as they read this server's", () => {
  function seed(ws: string, id: string, edit?: (l: ReturnType<typeof openLedgerSync>) => void): void {
    const l = openLedgerSync(defaultLedgerPath(ws));
    try {
      const r = admit(l, { sessionId: id, owner: "run", specialist: "general", projectCap: 100 });
      assert.equal(r.ok, true, JSON.stringify(r));
      edit?.(l);
    } finally {
      l.close();
    }
  }

  it("a steer for a crashed session (row running, owner gone) is refused, and nothing waits in its inbox", () => {
    const ws = workspace();
    seed(ws, "sess-crashed", (l) => l.db.prepare("UPDATE owners SET owner_pid = ?, owner_recorded_at_ms = 1 WHERE session_id = ?").run(2147483000, "sess-crashed"));
    const r = steerElsewhere(ws, "sess-crashed", "hello");
    assert.deepEqual(r, { session_id: "sess-crashed", steered: false, state: "crashed" });
    const l = openLedgerSync(defaultLedgerPath(ws));
    try {
      assert.equal((l.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE session_id = ?").get("sess-crashed") as { n: number }).n, 0);
    } finally {
      l.close();
    }
  });

  it("lykos_status wait_seconds returns at once for a session that is asking a question, with the documented metrics", async () => {
    const ws = workspace();
    seed(ws, "sess-waiting", (l) => askQuestion(l, "sess-waiting", "why?"));
    const client = await mcpClient(ws, async () => assert.fail("no session runs"));
    try {
      const started = Date.now();
      const status = json(await client.callTool({ name: "lykos_status", arguments: { session_id: "sess-waiting", wait_seconds: 5 } })) as { sessions: Array<Record<string, unknown>> };
      assert.ok(Date.now() - started < 2500, `returned after ${Date.now() - started}ms`);
      const s = status.sessions[0]!;
      assert.equal(s["state"], "waiting");
      assert.equal(s["question"], "why?");
      for (const k of ["elapsed_seconds", "turns", "last_tool", "cost_usd", "unpriced_calls"]) assert.ok(k in s, `${k} is in ${JSON.stringify(s)}`);
      assert.equal(typeof s["elapsed_seconds"], "number");
    } finally {
      await client.close();
    }
  });

  it("lykos_status of a running session counts its unpriced calls, and leaves out a subagent whose owner is gone", async () => {
    const ws = workspace();
    const row = (l: ReturnType<typeof openLedgerSync>, id: string, parentSessionId?: string) =>
      l.startSession({ id, brief: "b", executionShape: "mcp_worker", runtime: "host", workspace: ws, ...(parentSessionId !== undefined ? { parentSessionId } : {}) });
    seed(ws, "root", (l) => void row(l, "root"));
    seed(ws, "kid-alive", (l) => void row(l, "kid-alive", "root"));
    seed(ws, "kid-dead", (l) => {
      row(l, "kid-dead", "root");
      l.db.prepare("UPDATE owners SET owner_pid = ?, owner_recorded_at_ms = 1 WHERE session_id = ?").run(2147483000, "kid-dead");
    });
    const path = defaultLedgerPath(ws);
    const usage = (calls: number, unpricedCalls: number, costUsd: number) => ({ costUsd, input: 10, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls, unpricedCalls });
    const now = new Date().toISOString();
    writeLiveSnapshot(path, {
      schemaVersion: 1, sessionId: "root", taskId: null, brief: "b", startedUtc: now, heartbeatUtc: now, endedUtc: null, outcome: null, outcomeSource: null,
      totals: usage(2, 2, 0), lastCall: null,
    });
    const client = await mcpClient(ws, async () => assert.fail("no session runs"));
    const status = async () => (json(await client.callTool({ name: "lykos_status", arguments: { session_id: "root" } })) as { sessions: Array<Record<string, unknown>> }).sessions[0]!;
    try {
      const unpriced = await status();
      assert.deepEqual([unpriced["cost_usd"], unpriced["unpriced_calls"]], [null, 2], JSON.stringify(unpriced));
      assert.deepEqual((unpriced["subagents"] as Array<{ session_id: string }>).map((s) => s.session_id), ["kid-alive"]);
      recordLiveUsage(path, "root", usage(3, 2, 0.5));
      const mixed = await status();
      assert.deepEqual([mixed["cost_usd"], mixed["unpriced_calls"]], [0.5, 2]);
    } finally {
      await client.close();
    }
  });

  it("lykos_status of this server's own session carries what the ledger holds of it (its spec check)", async () => {
    const ws = workspace();
    const m = held();
    const client = await mcpClient(ws, m.run);
    try {
      const started = json(await client.callTool({ name: "lykos_start", arguments: { specialist: "general", brief: "over mcp" } }));
      const id = started.session_id as string;
      const l = openLedgerSync(defaultLedgerPath(ws));
      try {
        l.db.prepare("INSERT INTO spec_checks (session_id, recorded_at, points_json) VALUES (?, ?, ?)").run(id, new Date().toISOString(), "[]");
      } finally {
        l.close();
      }
      const status = json(await client.callTool({ name: "lykos_status", arguments: { session_id: id } })) as { sessions: Array<Record<string, unknown>> };
      assert.deepEqual((status.sessions[0]!["spec_check"] as { points: unknown[] }).points, []);
    } finally {
      m.release();
      await client.close();
    }
  });
});

describe("T236: status reads a cycle's question beside the sessions asked for", () => {
  it("a stopped cycle waiting on answer_question decides next, even when a done session is asked for with it", () => {
    const ws = workspace();
    const l = openLedgerSync(defaultLedgerPath(ws));
    try {
      const now = new Date().toISOString();
      l.db
        .prepare("INSERT INTO owners (session_id, request_id, owner, owner_pid, owner_recorded_at_ms, specialist, write_in_place, state, started_at, ended_at, stop_requested, question, result_json, crashes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run("s-1", null, "run", 999999, Date.now(), null, 0, "done", now, now, 0, null, '{"outcome":"ok","next":"approve"}', 0);
      l.db
        .prepare("INSERT INTO cycles (id, target_session, branch, base_commit, options_json, owner_pid, owner_recorded_at_ms, state, stop, started_at, ended_at, crashes, result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run("cycle-1", "s-1", "lykos/s-1", "abc", "{}", 999998, Date.now(), "stopped", "answer_question", now, now, 0, '{"outcome":"needs_answer","next":"answer_question"}');
    } finally {
      l.close();
    }
    const r = spawnSync(process.execPath, ["--import", tsx, resolve("lykos", "cli.ts"), "status", "s-1", "cycle-1"], { cwd: ws, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { next: string }).next, "answer_question");
  });
});
