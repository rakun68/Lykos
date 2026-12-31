// P5 #51: MCP and `lykos run` sessions in the TUI. A `lykos run` owner in a process of its own (the T243 fixture)
// lists in `sessions.history` while it runs; `session.watch` shows its transcript as a session's events; a prompt
// steers it as `lykos steer` does, and an interrupt stops it as `lykos stop` does. An MCP owner's row lists the same.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { admit, finish } from "../delegate/ownership.js";
import { ledgerViews } from "../delegate/views.js";
import { defaultLedgerPath, withLedgerSync } from "../ledger/use.js";
import { transcriptFilePath, TranscriptWriter } from "../session/transcript.js";
import { engineAddress, readOrCreateKey } from "./address.js";
import { connectEngine, type EngineConnection } from "./client.js";
import type { DelegatedInfo, Event, SessionSummary } from "./protocol.js";
import { EngineServer } from "./server.js";

const saved: Record<string, string | undefined> = {};
before(() => {
  const home = mkdtempSync(join(tmpdir(), "lykos-watch-home-"));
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

interface History {
  rows: Array<{ id: string }>;
  live: Record<string, string>;
  delegated: Record<string, DelegatedInfo>;
}

async function engine(): Promise<{ server: EngineServer; conn: EngineConnection; events: Event[] }> {
  const dir = mkdtempSync(join(tmpdir(), "lykos-watch-engine-"));
  const address = engineAddress(dir);
  const server = new EngineServer({ address, idleSeconds: 60, globalDir: dir, registryPath: join(dir, "projects.json"), log: () => {}, trust: async () => "stored" });
  await server.listen();
  const conn = await connectEngine(server.address, readOrCreateKey(address));
  const events: Event[] = [];
  conn.onEvent((e) => events.push(e));
  await conn.request("subscribe");
  return { server, conn, events };
}

async function until<T>(what: string, test: () => T | undefined | false, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = test();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const tsx = import.meta.resolve("tsx");
const fixture = resolve("lykos", "delegate", "delegation-core.fixture.ts");

describe("P5 #51: delegated sessions on the engine server", () => {
  it("a lykos run session lists while it runs; a watch shows it, steers it and stops it", async () => {
    const ws = mkdtempSync(join(tmpdir(), "lykos watch "));
    const steers = join(ws, "steers.log");
    const owner = spawn(process.execPath, ["--import", tsx, fixture, ws, join(ws, "never")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LYKOS_FIXTURE_STEER_LOG: steers },
      windowsHide: true,
    });
    const exited = new Promise<number | null>((r) => owner.on("exit", (code) => r(code)));
    const { server, conn, events } = await engine();
    try {
      const id = await until("the owner row", () => ledgerViews(ws)[0]?.session_id);
      const history = await conn.request<History>("sessions.history", { cwd: ws });
      assert.equal(history.delegated[id]?.owner, "run");
      assert.equal(history.delegated[id]?.state, "running");
      assert.ok(history.rows.some((r) => r.id === id), "it lists before its ledger row is written");

      // What the session's live capture writes as it runs.
      const transcript = new TranscriptWriter(defaultLedgerPath(ws), id);
      transcript.append({ kind: "user_message", text: "fix the bug" });
      transcript.append({ kind: "tool_call", name: "read", state: "running", tool_call_id: "c1", args: { path: "README.md" } });

      const s = await conn.request<SessionSummary>("session.watch", { cwd: ws, id });
      assert.equal(s.origin, "run");
      assert.equal(s.ledgerSessionId, id);
      const of = (type: string) => events.filter((e) => e.session === s.id && e.event === type);
      await until("the transcript so far", () => of("message.user").length === 1 && of("tool.start").length === 1);
      assert.equal((of("message.user")[0]!.data as { text: string }).text, "fix the bug");
      await until("running", () => of("session.status").some((e) => (e.data as { session: SessionSummary }).session.status === "running"));
      const again = await conn.request<SessionSummary>("session.watch", { cwd: ws, id });
      assert.equal(again.id, s.id, "a second watch is the same session");

      transcript.append({ kind: "tool_result", name: "read", state: "ok", tool_call_id: "c1", result: { content: [{ type: "text", text: "# readme" }] } });
      transcript.append({ kind: "assistant_message", text: "Found it.", final: false });
      await until("the rest, as it is written", () => of("tool.end").length === 1 && of("message.delta").length === 1);
      assert.equal((of("tool.end")[0]!.data as { ok: boolean }).ok, true);

      await conn.request("session.prompt", { session: s.id, text: "look at main.ts too" });
      await until("the steer reaches the session", () => existsSync(steers) && readFileSync(steers, "utf8").includes("look at main.ts too"));

      // Esc on a `!` command is not a stop: the owner's session keeps running.
      await conn.request("session.interrupt", { session: s.id, target: "shell" });
      assert.ok(!of("system").some((e) => /stop asked/.test((e.data as { text: string }).text)));
      await conn.request("session.interrupt", { session: s.id });
      assert.equal(await exited, 0, "the owner ended the session on its own, as lykos stop has it");
      await until("the end shows", () => of("system").some((e) => /ended: stopped/.test((e.data as { text: string }).text)));
      const last = of("session.status").at(-1)!.data as { session: SessionSummary };
      assert.equal(last.session.status, "idle");
      // Idle, a watched session still runs no `!` command: it is refused at once, never left waiting.
      await assert.rejects(conn.request("session.shell", { session: s.id, command: "ls" }), /its owner runs it/);

      const ended = await conn.request<History>("sessions.history", { cwd: ws });
      assert.equal(ended.delegated[id], undefined, "an ended session is no longer listed as running");
      await conn.request("session.close", { session: s.id });
      await until("the watch closes", () => of("session.status").some((e) => (e.data as { session: SessionSummary }).session.status === "closed"));
    } finally {
      owner.kill("SIGKILL");
      conn.close();
      await server.stop("test");
    }
  });

  it("an MCP session lists with its owner; a session that is not delegated cannot be watched", async () => {
    const ws = mkdtempSync(join(tmpdir(), "lykos watch mcp "));
    withLedgerSync(defaultLedgerPath(ws), (l) => admit(l, { sessionId: "mcp-1", owner: "mcp", specialist: "general", projectCap: 10 }));
    const { server, conn } = await engine();
    try {
      const history = await conn.request<History>("sessions.history", { cwd: ws });
      assert.deepEqual(Object.keys(history.delegated), ["mcp-1"]);
      assert.equal(history.delegated["mcp-1"]!.owner, "mcp");
      await assert.rejects(conn.request("session.watch", { cwd: ws, id: "nope" }), /no MCP or lykos run session nope/);
    } finally {
      conn.close();
      await server.stop("test");
    }
  });
});

describe("PR 88 audit: watching across a read boundary (finding 35)", () => {
  it("a character split between two reads arrives whole", async () => {
    const { appendFileSync, mkdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { DelegatedWatch } = await import("./watch.js");
    const { transcriptFilePath } = await import("../session/transcript.js");
    const ws = mkdtempSync(join(tmpdir(), "lykos-watch-utf8-"));
    const file = transcriptFilePath(defaultLedgerPath(ws), "w1");
    mkdirSync(dirname(file), { recursive: true });
    const texts: string[] = [];
    const watch = new DelegatedWatch({
      workspace: ws,
      id: "w1",
      onMessage: (m) => {
        if (m.kind === "event" && m.data.type === "message.user") texts.push(m.data.text);
      },
      onExit: () => {},
    });
    const line = Buffer.from(`${JSON.stringify({ kind: "user_message", text: "héllo ✓", ts_utc: new Date().toISOString(), turn_index: 0 })}\n`, "utf8");
    const cut = line.indexOf(Buffer.from("✓", "utf8")) + 1;
    const read = (watch as unknown as { readTranscript(): void }).readTranscript.bind(watch);
    appendFileSync(file, line.subarray(0, cut));
    read();
    appendFileSync(file, line.subarray(cut));
    read();
    assert.deepEqual(texts, ["héllo ✓"]);
  });
});

describe("a watch on a session that had already ended (AR-01 review)", () => {
  it("reads it once and sets no timer", async () => {
    const { DelegatedWatch } = await import("./watch.js");
    const ws = mkdtempSync(join(tmpdir(), "lykos-watch-ended-"));
    withLedgerSync(defaultLedgerPath(ws), (l) => {
      admit(l, { sessionId: "w2", owner: "mcp", specialist: "general", projectCap: 10 });
      finish(l, "w2", "done", { ok: true });
    });
    const statuses: string[] = [];
    const watch = new DelegatedWatch({
      workspace: ws,
      id: "w2",
      onMessage: (m) => {
        if (m.kind === "status") statuses.push(m.status);
      },
      onExit: () => {},
      pollMs: 5,
    });
    watch.start();
    try {
      assert.equal((watch as unknown as { timer: NodeJS.Timeout | undefined }).timer, undefined, "no timer for an ended session");
      await sleep(50);
      assert.deepEqual(statuses, ["idle"], "read once");
    } finally {
      watch.kill();
    }
  });

  it("keeps reading a crashed session, which `lykos recover` can take over (PR review)", async () => {
    const { DelegatedWatch } = await import("./watch.js");
    const ws = mkdtempSync(join(tmpdir(), "lykos-watch-crashed-"));
    const setOwner = (pid: number, at: number) =>
      withLedgerSync(defaultLedgerPath(ws), (l) => l.db.prepare("UPDATE owners SET owner_pid = ?, owner_recorded_at_ms = ? WHERE session_id = ?").run(pid, at, "w3"));
    withLedgerSync(defaultLedgerPath(ws), (l) => admit(l, { sessionId: "w3", owner: "mcp", specialist: "general", projectCap: 10 }));
    setOwner(2147483000, 1);
    const statuses: string[] = [];
    const watch = new DelegatedWatch({
      workspace: ws,
      id: "w3",
      onMessage: (m) => {
        if (m.kind === "status") statuses.push(m.status);
      },
      onExit: () => {},
      pollMs: 5,
    });
    watch.start();
    try {
      assert.deepEqual(statuses, ["idle"], "read as crashed");
      assert.notEqual((watch as unknown as { timer: NodeJS.Timeout | undefined }).timer, undefined, "still reading");
      setOwner(process.pid, Date.now());
      const until = Date.now() + 5_000;
      while (!statuses.includes("running") && Date.now() < until) await sleep(10);
      assert.deepEqual(statuses, ["idle", "running"], "a recovered owner shows the session running again");
    } finally {
      watch.kill();
    }
  });

  it("does not offer a crashed session's old question as one a prompt answers", async () => {
    const { DelegatedWatch } = await import("./watch.js");
    const ws = mkdtempSync(join(tmpdir(), "lykos-watch-crashed-question-"));
    withLedgerSync(defaultLedgerPath(ws), (l) => {
      admit(l, { sessionId: "w4", owner: "mcp", specialist: "general", projectCap: 10 });
      l.db.prepare("UPDATE owners SET owner_pid = ?, owner_recorded_at_ms = ?, state = 'waiting', question = ? WHERE session_id = ?").run(2147483000, 1, "which one?", "w4");
    });
    const said: string[] = [];
    const watch = new DelegatedWatch({
      workspace: ws,
      id: "w4",
      onMessage: (m) => {
        if (m.kind === "event" && m.data.type === "system") said.push(m.data.text);
      },
      onExit: () => {},
      pollMs: 5,
    });
    watch.start();
    try {
      await sleep(200);
      assert.deepEqual(said, ["its owner is gone: lykos recover w4 takes it over"]);
    } finally {
      watch.kill();
    }
  });
});

describe("a watched session archived between two reads", () => {
  it("shows the rest of its transcript, and says images were not sent", async () => {
    const { DelegatedWatch } = await import("./watch.js");
    const ws = mkdtempSync(join(tmpdir(), "lykos-watch-archived-"));
    const ledger = defaultLedgerPath(ws);
    withLedgerSync(ledger, (l) => admit(l, { sessionId: "w5", owner: "mcp", specialist: "general", projectCap: 10 }));
    const writer = new TranscriptWriter(ledger, "w5");
    writer.append({ kind: "user_message", text: "first" });
    const said: string[] = [];
    const watch = new DelegatedWatch({ workspace: ws, id: "w5", onMessage: (m) => void said.push(JSON.stringify(m)), onExit: () => {}, pollMs: 20 });
    const heard = (text: string) => said.filter((m) => m.includes(text)).length;
    watch.start();
    try {
      await until("the first message", () => heard("first") === 1);
      writer.append({ kind: "user_message", text: "second" });
      const raw = transcriptFilePath(ledger, "w5");
      writeFileSync(`${raw}.gz`, gzipSync(readFileSync(raw)));
      unlinkSync(raw);
      await until("the message archived with the file", () => heard("second") === 1, 5_000);
      await sleep(100);
      assert.deepEqual([heard("first"), heard("second")], [1, 1], "each once");
      watch.send({ kind: "prompt", text: "look", images: [{ path: "a.png", mimeType: "image/png", data: "AAAA" }] });
      assert.equal(heard("images were not sent"), 1);
    } finally {
      watch.kill();
    }
  });
});
