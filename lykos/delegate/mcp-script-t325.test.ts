// P24 T325 (#84, D11): `lykos_script` MCP tool on the real path.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runShow } from "../cli/show.js";
import { resolveProject } from "../session/identity.js";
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
});
