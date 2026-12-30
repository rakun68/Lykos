// What a coordinator can set on a session and see of it while it runs: the test command, model and effort of
// lykos_start, live status, and a line for each step on an MCP progress token.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { recordLiveTool, recordLiveTurns, writeLiveSnapshot, type LiveSnapshot } from "../ledger/live.js";
import { defaultLedgerPath, openLedgerSync } from "../ledger/use.js";
import { createMcpServer } from "./mcp-server.js";
import type { SessionRunInput, SessionRunner } from "./session-protocol.js";

let trusted: string | undefined;
before(() => {
  trusted = process.env.LYKOS_TRUST_WORKSPACE;
  process.env.LYKOS_TRUST_WORKSPACE = "1";
});
after(() => {
  if (trusted === undefined) delete process.env.LYKOS_TRUST_WORKSPACE;
  else process.env.LYKOS_TRUST_WORKSPACE = trusted;
});

function repo(): string {
  const ws = mkdtempSync(join(tmpdir(), "lykos-controls-"));
  const git = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: ws, stdio: "ignore" });
  writeFileSync(join(ws, ".gitignore"), ".lykos/\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return ws;
}

/** A session that runs until `finish`, its row and live snapshot in the ledger as a real one's. */
function heldSession(ws: string): { run: SessionRunner; input: Promise<SessionRunInput>; finish: () => void } {
  let started!: (input: SessionRunInput) => void;
  let finish!: () => void;
  const input = new Promise<SessionRunInput>((resolve) => (started = resolve));
  const over = new Promise<void>((resolve) => (finish = resolve));
  const run: SessionRunner = async (i) => {
    const id = i.request.sessionId ?? i.request.newSessionId!;
    const ledger = openLedgerSync(defaultLedgerPath(ws));
    ledger.startSession({ id, brief: "x", executionShape: "mcp_worker", runtime: "host", workspace: ws, captureMode: "stream" });
    ledger.close();
    const now = new Date().toISOString();
    const snapshot: LiveSnapshot = {
      schemaVersion: 1, sessionId: id, taskId: null, brief: "x", startedUtc: now, heartbeatUtc: now, endedUtc: null, outcome: null, outcomeSource: null, lastCall: null,
      totals: { costUsd: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0 },
    };
    writeLiveSnapshot(defaultLedgerPath(ws), snapshot);
    started(i);
    await over;
    return { outcome: "ok", answer: "done", sessionId: id };
  };
  return { run, input, finish };
}

async function connect(ws: string, run: SessionRunner): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createMcpServer({ workspace: ws, version: "0.0.1-test", trustPath: join(ws, ".lykos-trust.json"), run });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "controls", version: "0.0.1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: async () => (await client.close(), await server.close()) };
}

const jsonOf = (res: unknown): Record<string, unknown> => JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;

describe("what a coordinator sets and sees", () => {
  it("lykos_start hands the session its test command, model and effort; status names its turns and tool while it runs", async () => {
    const ws = repo();
    const held = heldSession(ws);
    const { client, close } = await connect(ws, held.run);
    try {
      const started = jsonOf(await client.callTool({ name: "lykos_start", arguments: { specialist: "general", brief: "x", test: "node --test", model: "deepseek/deepseek-flash", effort: "low" } }));
      const { request } = await held.input;
      assert.deepEqual([request.verifyCommand, request.model, request.effort], ["node --test", "deepseek/deepseek-flash", "low"]);
      const id = String(started.session_id);
      recordLiveTurns(defaultLedgerPath(ws), id, 3);
      recordLiveTool(defaultLedgerPath(ws), id, "grep");
      const status = jsonOf(await client.callTool({ name: "lykos_status", arguments: { session_id: id } }));
      const view = ((status.sessions as Array<Record<string, unknown>> | undefined)?.[0] ?? status) as Record<string, unknown>;
      assert.deepEqual([view.state, view.turns, view.last_tool], ["running", 3, "grep"], JSON.stringify(status));
    } finally {
      held.finish();
      await close();
    }
  });

  it("an effort Lykos does not know is refused", async () => {
    const ws = repo();
    const held = heldSession(ws);
    const { client, close } = await connect(ws, held.run);
    try {
      const res = (await client.callTool({ name: "lykos_start", arguments: { specialist: "general", brief: "x", effort: "enormous" } })) as { isError?: boolean };
      assert.equal(res.isError, true);
    } finally {
      held.finish();
      await close();
    }
  });

  it("a blocking call with a progress token hears each step, a subagent's too", async () => {
    const ws = repo();
    const held = heldSession(ws);
    const { client, close } = await connect(ws, held.run);
    const heard: string[] = [];
    try {
      const call = client.callTool({ name: "lykos_general", arguments: { brief: "x" } }, undefined, { onprogress: (p) => void heard.push(p.message ?? "") });
      const input = await held.input;
      input.onEvent?.({ type: "tool_start", session: "aaaaaaaa-1", id: "t", tool: "grep", summary: "needle" });
      input.onEvent?.({ type: "subagent_start", session: "bbbbbbbb-1", parent: "aaaaaaaa-1", specialist: "explore", description: "look" });
      await new Promise((r) => setTimeout(r, 50));
      held.finish();
      await call;
      assert.ok(heard.includes("[aaaaaaaa] grep needle"), JSON.stringify(heard));
      assert.ok(heard.includes("[bbbbbbbb] subagent started: explore, look"), JSON.stringify(heard));
    } finally {
      held.finish();
      await close();
    }
  });
});
