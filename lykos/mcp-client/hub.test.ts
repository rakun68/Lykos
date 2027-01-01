// The hub against real servers: a program on stdio and a local HTTP endpoint. What it offers, what it says of a server
// that fails or hangs, and that nothing it started is left running.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { McpServerConfig } from "@lykos/mcp";
import type { ToolDefinition } from "@lykos/coding-agent";
import { AutoApproveGate, DenialLog, type ApprovalGate, type ApprovalRequest } from "../gate/approval.js";
import { FILES_CHANGED_DETAIL } from "../tools/tool-surface.js";
import { alive, writeFixtureServer } from "./server.fixture.js";
import { McpHub } from "./hub.js";
import { McpSession } from "./session-tools.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "lykos-mcp-hub-"));

function hubOf(t: TestContext, servers: Record<string, McpServerConfig>, cwd = dir()): { hub: McpHub; said: string[] } {
  const said: string[] = [];
  const declared = Object.fromEntries(Object.entries(servers).map(([name, config]) => [name, { config, source: "config.yaml" }]));
  const hub = new McpHub({ servers: declared, cwd, notify: (text) => said.push(text) });
  t.after(() => hub.close());
  return { hub, said };
}

const run = async (tool: ToolDefinition | undefined, args: Record<string, unknown>) => {
  assert.ok(tool, "the tool is offered");
  return tool.execute("call-1", args as never, undefined, undefined, undefined as never);
};
const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }): string => result.content.map((c) => c.text ?? "").join("");

describe("McpHub", () => {
  it("starts nothing until asked, then offers a stdio server's tools, and stops it on close", async (t) => {
    const home = dir();
    const { starts, ...server } = writeFixtureServer(home);
    const { hub, said } = hubOf(t, { docs: { ...server, env: { FIXTURE_ENV: "set" } } });
    assert.equal(existsSync(starts), false);
    assert.equal(hub.note(), undefined, "a hub nobody started has nothing to wait for");
    await hub.ready(["mcp__docs__echo"]);
    assert.deepEqual(hub.tools().map((tool) => tool.name).sort(), ["mcp__docs__echo", "mcp__docs__write_note"]);
    assert.match(textOf(await run(hub.tools().find((tool) => tool.name === "mcp__docs__echo"), { text: "hi" })), /echo: \{"text":"hi"\} env=set/);
    assert.equal(hub.note(), undefined);
    assert.deepEqual(said, []);
    const pid = Number(readFileSync(starts, "utf8").trim());
    assert.equal(alive(pid), true);
    await hub.close();
    assert.equal(alive(pid), false);
  });

  it("speaks to an HTTP server with the configured headers", async (t) => {
    const seen: Array<string | undefined> = [];
    const http = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        seen.push(req.headers.authorization);
        const message = (body.length > 0 ? JSON.parse(body) : {}) as { id?: number; method?: string };
        if (req.method !== "POST") return void res.writeHead(405).end();
        if (message.id === undefined) return void res.writeHead(202).end();
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } }
            : message.method === "tools/list"
              ? { tools: [{ name: "find", description: "Find.", inputSchema: { type: "object" } }] }
              : { content: [{ type: "text", text: "found" }] };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    t.after(() => http.close());
    process.env.LYKOS_TEST_MCP_TOKEN = "t0ken";
    t.after(() => delete process.env.LYKOS_TEST_MCP_TOKEN);
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
    const { hub } = hubOf(t, { web: { url, headers: { Authorization: "Bearer ${LYKOS_TEST_MCP_TOKEN}" } } });
    await hub.ready("all");
    assert.equal(textOf(await run(hub.tools()[0], {})), "found");
    assert.ok(seen.length > 0 && seen.every((h) => h === "Bearer t0ken"), JSON.stringify(seen));
  });

  it("names a server that failed, and why, without holding up the others", async (t) => {
    const home = dir();
    const good = writeFixtureServer(home);
    const bad = writeFixtureServer(home, "crash");
    const { hub, said } = hubOf(t, { docs: { command: good.command, args: good.args }, db: { command: bad.command, args: bad.args } });
    await hub.ready("all");
    assert.equal(hub.tools().length, 2);
    assert.match(hub.note() ?? "", /no tools now: db /);
    const status = await hub.command("");
    assert.match(status, /^docs: connected, 2 tools \(config\.yaml\)$/m);
    assert.match(status, /^db: failed \(config\.yaml\)$/m);
    assert.match(status, /no database/);
    assert.match(said.join("\n"), /db: failed/);
  });

  it("does not wait out a server that hangs, says it is still connecting, and stops it on close", async (t) => {
    const { starts, ...server } = writeFixtureServer(dir(), "hang");
    const { hub } = hubOf(t, { slow: server });
    const began = Date.now();
    await hub.ready("all", undefined, 1500);
    assert.ok(Date.now() - began < 10_000);
    assert.match(hub.note() ?? "", /still connecting: slow/);
    assert.match(await hub.command("", 200), /^Waiting for slow\. The answer follows\.$/);
    const pid = Number(readFileSync(starts, "utf8").trim());
    await hub.close();
    assert.equal(alive(pid), false);
  });

  it("does not start a disabled server", async (t) => {
    const { starts, ...server } = writeFixtureServer(dir());
    const { hub } = hubOf(t, { docs: { ...server, enabled: false } });
    await hub.ready("all");
    assert.match(await hub.command(""), /^docs: disabled \(config\.yaml\)$/m);
    assert.equal(existsSync(starts), false);
  });
});

describe("McpSession", () => {
  async function session(t: TestContext, gate: ApprovalGate) {
    const cwd = dir();
    execFileSync("git", ["init", "-q"], { cwd });
    const { starts: _starts, ...server } = writeFixtureServer(dir());
    const { hub } = hubOf(t, { docs: server }, cwd);
    await hub.ready("all");
    const view = new McpSession({ hub, owned: true, cwd, gate, denials: new DenialLog(), scripts: () => false });
    return { cwd, tool: (name: string) => view.tools().find((tool) => tool.name === name) };
  }

  it("asks the gate with the exact tool and its arguments, and a refusal never reaches the server", async (t) => {
    const asked: ApprovalRequest[] = [];
    const { cwd, tool } = await session(t, { request: async (req) => (asked.push(req), "deny") });
    const result = await run(tool("mcp__docs__write_note"), { path: join(cwd, "note.txt") });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.equal(existsSync(join(cwd, "note.txt")), false);
    assert.deepEqual([asked[0]?.kind, asked[0]?.detail], ["mcp", "mcp__docs__write_note"]);
    assert.match(asked[0]?.body ?? "", /note\.txt/);
  });

  it("tools_remove for a server's tools takes its resources too", async (t) => {
    const cwd = dir();
    const { starts: _starts, ...server } = writeFixtureServer(dir(), "resources");
    const { hub } = hubOf(t, { docs: server }, cwd);
    await hub.ready("all");
    const read = async (offLimitTools: string[], server = "docs"): Promise<string> => {
      const view = new McpSession({ hub, owned: true, cwd, gate: new AutoApproveGate(), denials: new DenialLog(), restriction: { offLimitTools }, scripts: () => false });
      return textOf(await run(view.tools().find((tool) => tool.name === "read_mcp_resource"), { server, uri: "doc://one" }));
    };
    assert.match(await read([]), /the page/);
    assert.match(await read(["mcp__docs__*"]), /does not allow mcp__docs__\*/);
    assert.match(await read(["mcp__*"]), /does not allow/);
    for (const server of [" docs ", "", " "]) assert.match(await read(["mcp__docs__*"], server), /does not allow/, JSON.stringify(server));
  });

  it("a call that changed the working tree counts as an edit, and one that did not does not", async (t) => {
    const { cwd, tool } = await session(t, new AutoApproveGate());
    const wrote = await run(tool("mcp__docs__write_note"), { path: join(cwd, "note.txt") });
    assert.equal((wrote.details as Record<string, unknown>)[FILES_CHANGED_DETAIL], true);
    const read = await run(tool("mcp__docs__echo"), { text: "hi" });
    assert.equal((read.details as Record<string, unknown>)[FILES_CHANGED_DETAIL], undefined);
  });
});
