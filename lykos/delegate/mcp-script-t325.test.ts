// P24 T325 (#84, D11): `lykos_script` MCP tool on the real path.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Database from "better-sqlite3";
import { runShow } from "../cli/show.js";
import { resolveProject } from "../session/identity.js";
import { sessionsDir } from "../ledger/live.js";
import { defaultLedgerPath } from "../ledger/use.js";
import { createMcpServer } from "./mcp-server.js";

async function makeTempRepo(files: Record<string, string>): Promise<{ ws: string; trustPath: string; cleanup: () => void }> {
  const ws = mkdtempSync(join(tmpdir(), "lykos-t325-mcp-"));
  const trustPath = join(ws, ".trust.json");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "test@lykos.local"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "Lykos Test"], { cwd: ws });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(ws, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: ws });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws });
  const project = resolveProject(ws);
  writeFileSync(
    trustPath,
    JSON.stringify({ version: 1, projects: { [project.id]: { trusted_utc: new Date().toISOString(), root_path: ws } } }),
    "utf8",
  );
  return {
    ws,
    trustPath,
    cleanup: () => rmSync(ws, { recursive: true, force: true }),
  };
}

function parseToolJson(res: unknown): Record<string, unknown> {
  const blocks = ((res as { content?: unknown }).content ?? []) as Array<{ type: string; text?: string }>;
  const text = blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
  return JSON.parse(text) as Record<string, unknown>;
}

async function captureShow(ledgerPath: string, sessionId: string): Promise<string> {
  let out = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    out += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await runShow(ledgerPath, sessionId, {});
  } finally {
    process.stdout.write = origWrite;
  }
  return out;
}

describe("P24 T325: lykos_script over MCP", () => {
  it("runs a callers query in one MCP call and lykos show lists the nested calls; nested write that would ask is refused; background: true works with lykos_status", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({
      "src/greet.ts": "export function greet(name: string) { return 'hi ' + name; }\n",
      "src/app.ts": "import { greet } from './greet.js';\nconsole.log(greet('world'));\n",
    });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-test", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Orchestrator runs a callers query in one MCP call; `lykos show` lists the nested calls.
      const qRes = await client.callTool({
        name: "lykos_script",
        arguments: {
          code: [
            'const hits = await tools.grep({ pattern: "greet", path: "src" });',
            'const app = await tools.read({ path: "src/app.ts" });',
            'return "FOUND:" + hits.includes("greet") + "|APP:" + app.includes("world");',
          ].join("\n"),
        },
      });
      const qJson = parseToolJson(qRes);
      assert.equal(qJson.outcome, "ok", JSON.stringify(qJson));
      assert.equal(typeof qJson.session_id, "string");
      assert.match(String(qJson.result), /FOUND:true\|APP:true/);

      const shown = await captureShow(defaultLedgerPath(ws), String(qJson.session_id));
      assert.match(shown, /codemode/);
      assert.match(shown, /grep/);
      assert.match(shown, /read/);

      // 2. A nested write that would ask is refused (no human channel, D8); the script sees an Error.
      const wRes = await client.callTool({
        name: "lykos_script",
        arguments: {
          code: [
            "try {",
            '  await tools.write({ path: "blocked.txt", content: "nope\\n" });',
            '  return "UNEXPECTED_WRITE";',
            "} catch (err) {",
            '  return "WRITE_REFUSED:" + err.message;',
            "}",
          ].join("\n"),
        },
      });
      const wJson = parseToolJson(wRes);
      assert.equal(wJson.outcome, "ok", JSON.stringify(wJson));
      assert.match(String(wJson.result), /WRITE_REFUSED:/);
      assert.equal(existsSync(join(ws, "blocked.txt")), false, "refused write must not create file");

      // 3. `background: true` returns `{ session_id }` immediately; `lykos_status` returns the completed result.
      const bgRes = await client.callTool({
        name: "lykos_script",
        arguments: {
          background: true,
          code: 'const txt = await tools.read({ path: "src/greet.ts" }); return "BG_RESULT:" + txt.includes("export function greet");',
        },
      });
      const bgJson = parseToolJson(bgRes);
      assert.equal(bgJson.state, "running", JSON.stringify(bgJson));
      assert.equal(typeof bgJson.session_id, "string");

      const statusRes = await client.callTool({
        name: "lykos_status",
        arguments: {
          session_id: String(bgJson.session_id),
          wait_seconds: 30,
        },
      });
      const statusJson = parseToolJson(statusRes);
      const sessions = statusJson.sessions as Array<Record<string, unknown>>;
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.state, "done", JSON.stringify(sessions[0]));
      const resultObj = sessions[0]!.result as Record<string, unknown>;
      assert.equal(resultObj.outcome, "ok", JSON.stringify(resultObj));
      assert.match(String(resultObj.result), /BG_RESULT:true/);
    } finally {
      await client.close();
      await server.close();
      cleanup();
    }
  });

  it("session_id runs a script again under its session, and only a script's", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({ "a.txt": "a\n" });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-test", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const first = parseToolJson(await client.callTool({ name: "lykos_script", arguments: { code: 'return "SAID:" + (await tools.read({ path: "a.txt" })).includes("a");' } }));
      const again = parseToolJson(await client.callTool({ name: "lykos_script", arguments: { session_id: String(first.session_id) } }));
      assert.equal(again.outcome, "ok", JSON.stringify(again));
      assert.equal(again.session_id, first.session_id);
      assert.match(String(again.result), /SAID:true/);
      const none = parseToolJson(await client.callTool({ name: "lykos_script", arguments: {} }));
      assert.equal(none.outcome, "error", JSON.stringify(none));
    } finally {
      await client.close();
      await server.close();
      cleanup();
    }
  });

  it("a script the stagnation brake stops is an error that says why, not an empty ok", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({ "a.txt": "a\n" });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-stall", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = parseToolJson(await client.callTool({ name: "lykos_script", arguments: { code: 'for (;;) await tools.read({ path: "a.txt" });' } }));
      assert.equal(res.outcome, "error", JSON.stringify(res));
      assert.match(String(res.message), /returned the same result 6 times in a row/);
    } finally {
      await client.close();
      await server.close();
      cleanup();
    }
  });

  it("a dead script asked for again under its request id is given back, not held by this process", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({ "a.txt": "one\n" });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-back", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    let db: Database.Database | undefined;
    try {
      const first = parseToolJson(await client.callTool({ name: "lykos_script", arguments: { code: "return 1;", request_id: "again" } }));
      const id = String(first.sessionId ?? first.session_id);
      db = new Database(defaultLedgerPath(ws));
      const gone = spawnSync(process.execPath, ["-e", ""]).pid;
      db.prepare("UPDATE owners SET state = 'running', ended_at = NULL, result_json = NULL, owner_pid = ?, crashes = 0 WHERE session_id = ?").run(gone, id);
      db.prepare("UPDATE process_records SET pid = ? WHERE session_id = ?").run(gone, id);
      await client.callTool({ name: "lykos_script", arguments: { session_id: id, request_id: "again" } }, undefined, { timeout: 20_000 });
      assert.deepEqual(db.prepare("SELECT owner_pid, crashes FROM owners WHERE session_id = ?").get(id), { owner_pid: gone, crashes: 0 });
    } finally {
      db?.close();
      await client.close();
      await server.close();
      cleanup();
    }
  });

  it("a call cancelled while its script still starts ends the script", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({ "a.txt": "a\n" });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-early", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    let db: Database.Database | undefined;
    try {
      const cancel = new AbortController();
      // The cancel follows the call at once, while the server still checks that the folder is trusted.
      const send = clientTransport.send.bind(clientTransport);
      clientTransport.send = async (message, options) => {
        const sent = send(message, options);
        if ("method" in message && message.method === "tools/call") cancel.abort();
        await sent;
      };
      const code = 'for (let i = 0; ; i++) await tools.grep({ pattern: "x" + i, path: "a.txt" });';
      const rejected = assert.rejects(client.callTool({ name: "lykos_script", arguments: { code } }, undefined, { signal: cancel.signal }));
      await rejected;
      const until = Date.now() + 30_000;
      while (!existsSync(defaultLedgerPath(ws)) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      db = new Database(defaultLedgerPath(ws));
      const states = (): string[] => (db!.prepare("SELECT state FROM owners").all() as Array<{ state: string }>).map((r) => r.state);
      while ((states().length === 0 || states().includes("running")) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(states(), ["stopped"]);
    } finally {
      db?.close();
      await client.close();
      await server.close();
      cleanup();
    }
  });

  it("lykos_stop ends a background script, and cancelling the call ends a blocking one", async () => {
    const { ws, trustPath, cleanup } = await makeTempRepo({ "a.txt": "a\n" });
    const server = createMcpServer({ workspace: ws, version: "0.0.1", trustPath });
    const client = new Client({ name: "t325-stop", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // It writes nothing and never ends by itself. No call repeats, which the stagnation brake would stop.
    const code = 'for (let i = 0; ; i++) await tools.grep({ pattern: "x" + i, path: "a.txt" });';
    /** Waits until a session not in `known` runs its script, and says which. */
    const scriptRuns = async (known: string[]): Promise<string> => {
      const dir = sessionsDir(defaultLedgerPath(ws));
      for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
        const id = (existsSync(dir) ? readdirSync(dir) : []).find((n) => {
          const transcript = join(dir, n, "transcript.jsonl");
          return !known.includes(n) && existsSync(transcript) && readFileSync(transcript, "utf8").includes('"name":"grep"');
        });
        if (id !== undefined) return id;
      }
      throw new Error("no script started");
    };
    const states = async (ids: string[], wait: number): Promise<unknown[]> => {
      const res = parseToolJson(await client.callTool({ name: "lykos_status", arguments: { session_ids: ids, wait_seconds: wait } }));
      return (res.sessions as Array<Record<string, unknown>>).map((s) => s.state);
    };
    try {
      const { session_id: id } = parseToolJson(await client.callTool({ name: "lykos_script", arguments: { background: true, code } })) as { session_id: string };
      assert.equal(await scriptRuns([]), id);
      assert.deepEqual(await states([id], 0), ["running"]);
      const stopped = parseToolJson(await client.callTool({ name: "lykos_stop", arguments: { session_id: id } }));
      assert.match(String(stopped.state), /^stop(ped|ping)$/);
      assert.deepEqual(await states([id], 30), ["stopped"]);

      const cancel = new AbortController();
      const blocking = client.callTool({ name: "lykos_script", arguments: { code } }, undefined, { signal: cancel.signal });
      const rejected = assert.rejects(blocking);
      await scriptRuns([id]);
      cancel.abort();
      await rejected;
      const db = new Database(defaultLedgerPath(ws), { readonly: true });
      try {
        const open = (): number => (db.prepare("SELECT count(*) AS n FROM sessions WHERE ended_utc IS NULL").get() as { n: number }).n;
        const until = Date.now() + 30_000;
        while (open() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
        assert.equal(open(), 0, "the cancelled script still runs");
      } finally {
        db.close();
      }
    } finally {
      await client.close();
      await server.close();
      cleanup();
    }
  });
});
