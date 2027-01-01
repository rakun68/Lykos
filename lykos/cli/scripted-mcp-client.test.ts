// External MCP servers in a real session (ADR-0070): a scripted model, a real server process. The model finds a tool,
// calls it directly and from a script; the request never changes for it; nobody's gate is skipped; nothing outlives
// the session.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { McpServerConfig } from "@lykos/mcp";
import { AutoApproveGate, type ApprovalRequest } from "../gate/approval.js";
import { alive, writeFixtureServer } from "../mcp-client/server.fixture.js";
import { call, lastToolResult, mounted, reply, runScriptedSession, say, SCRIPTED_MODEL, scriptedWorld, toolResults, type ModelContext } from "./scripted-session.js";
import { runInteractiveStandaloneSession } from "../session/interactive.js";

const ECHO = "mcp__docs__echo";

function world(extraConfig = "") {
  const { command, args, starts } = writeFixtureServer(mkdtempSync(join(tmpdir(), "lykos-mcp-cli-")));
  const config = `mcp_servers:\n  docs: ${JSON.stringify({ command, args, description: "The product docs" })}\n${extraConfig}`;
  const pids = (): number[] => (existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").map(Number) : []);
  return { config, pids };
}
const TRUSTED = { trustSource: "stored" } as const;
/** The session's first prompt and its subagent's are told apart by the task they carry. */
const isChild = (context: ModelContext): boolean => JSON.stringify(context.messages).includes("CHILD TASK") && !JSON.stringify(context.messages).includes("PARENT TASK");
const head = (context: ModelContext | undefined): string => JSON.stringify([context?.systemPrompt, context?.tools]);

async function interactive(config: string, typed: string[], trustSource: "stored" | "flag", specialist?: string, mcpServers?: Record<string, McpServerConfig>): Promise<{ out: string }> {
  const scripted = await scriptedWorld({ config, script: [reply(say("done"))] });
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    out += String(chunk);
    return (write as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const result = await runInteractiveStandaloneSession({
      workspace: scripted.workspace,
      ledgerPath: scripted.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [scripted.provider],
      lineSource: { next: async () => typed.shift() ?? null, close: () => undefined },
      approvalGate: new AutoApproveGate(),
      trustSource,
      ...(specialist !== undefined ? { specialist } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
    });
    assert.equal(result.status, "ok", JSON.stringify(result));
  } finally {
    process.stdout.write = write;
  }
  scripted.check();
  return { out };
}

describe("a session with an MCP server", () => {
  it("finds a tool, calls it, keeps the head and the tool list as they were, and stops the server", async () => {
    const { config, pids } = world();
    const run = await runScriptedSession({
      config,
      extra: TRUSTED,
      script: [
        reply(call("tool_search", { query: "say text back" })),
        (context) => {
          assert.match(lastToolResult(context).text, /name: mcp__docs__echo/);
          return reply(mounted(ECHO, { text: "hi" }));
        },
        (context) => {
          assert.match(lastToolResult(context).text, /echo: \{"text":"hi"\}/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(run.sent[0]?.systemPrompt ?? "", /## lykos-mcp-servers\n.*\n- mcp__docs__\*: The product docs/);
    assert.equal(head(run.sent[2]), head(run.sent[0]));
    assert.ok(run.sent.every((context) => !(context.tools ?? []).some((tool) => tool.name.startsWith("mcp__"))));
    assert.equal(pids().length, 1);
    assert.equal(alive(pids()[0]!), false);
  });

  it("a Code Mode script calls the tool by name, and the request still does not change", async () => {
    const { config } = world("engine: { codemode: { enabled: true } }\n");
    const run = await runScriptedSession({
      config,
      extra: TRUSTED,
      script: [
        reply(call("codemode", { code: `const r = await tools.${ECHO}({ text: "from a script" }); text(JSON.stringify(r));` })),
        (context) => {
          assert.match(lastToolResult(context).text, /from a script/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(head(run.sent[1]), head(run.sent[0]));
  });

  it("the session's gate is asked, with the tool named, before anything is sent", async () => {
    const { config } = world();
    const asked: ApprovalRequest[] = [];
    const run = await runScriptedSession({
      config,
      autoApprove: false,
      extra: { ...TRUSTED, gate: { request: async (req) => (asked.push(req), "deny") } },
      script: [reply(mounted(ECHO, { text: "hi" })), reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.deepEqual(asked.map((req) => [req.kind, req.detail]), [["mcp", ECHO]]);
    assert.doesNotMatch(toolResults(run.sent[1]!)[0]!.text, /echo: /);
  });

  it("a Code Mode script meets the same gate", async () => {
    const { config } = world("engine: { codemode: { enabled: true } }\n");
    const asked: ApprovalRequest[] = [];
    const run = await runScriptedSession({
      config,
      autoApprove: false,
      extra: { ...TRUSTED, gate: { request: async (req) => (asked.push(req), "deny") } },
      script: [reply(call("codemode", { code: `text(JSON.stringify(await tools.${ECHO}({ text: "hi" })));` })), reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.ok(asked.some((req) => req.kind === "mcp" && req.detail === ECHO), JSON.stringify(asked));
    assert.doesNotMatch(toolResults(run.sent[1]!)[0]!.text, /echo: /);
  });

  it("a removed server's tools are not found, and a subagent does not get them back", async () => {
    const { config } = world("tools_remove: [mcp__docs__*]\nmodels: { delegate: parent }\n");
    const saw: string[] = [];
    const answer = (context: ModelContext) => {
      const results = toolResults(context);
      if (isChild(context)) {
        if (results.length === 0) return reply(mounted(ECHO, { text: "child" }));
        saw.push(results[0]!.text);
        return reply(say("child done"));
      }
      if (results.length === 0) return reply(call("tool_search", { query: "say text back echo" }));
      if (results.length === 1) return reply(mounted("agent", { subagent_type: "general", description: "echo", prompt: "CHILD TASK" }));
      return reply(say("done"));
    };
    const run = await runScriptedSession({ config, prompt: "PARENT TASK", extra: TRUSTED, script: [answer, answer, answer, answer, answer] });
    assert.equal(run.unusedSteps, 0, JSON.stringify(run.result));
    assert.doesNotMatch(toolResults(run.sent[1]!)[0]!.text, /mcp__docs__echo/);
    assert.match(saw[0] ?? "", /does not allow mcp__docs__echo/);
  });

  it("tools_remove takes a server's tools away by pattern", async () => {
    const { config } = world("tools_remove: [mcp__docs__*]\n");
    const run = await runScriptedSession({ config, extra: TRUSTED, script: [reply(mounted(ECHO, { text: "hi" })), reply(say("done"))] });
    assert.match(toolResults(run.sent[1]!)[0]?.text ?? "", /does not allow mcp__docs__echo/);
  });

  it("a subagent uses its parent's connection", async () => {
    const { config, pids } = world();
    const childSaw: string[] = [];
    const answer = (context: ModelContext) => {
      const results = toolResults(context);
      if (isChild(context)) {
        if (results.length === 0) return reply(mounted(ECHO, { text: "child" }));
        childSaw.push(results[0]!.text);
        return reply(say("child done"));
      }
      if (results.length === 0) return reply(mounted(ECHO, { text: "parent" }));
      if (results.length === 1) return reply(mounted("agent", { subagent_type: "general", description: "echo", prompt: "CHILD TASK" }));
      if (results.length === 2) return reply(mounted(ECHO, { text: "parent again" }));
      assert.match(results[2]!.text, /parent again/);
      return reply(say("done"));
    };
    const run = await runScriptedSession({ config: `${config}models:\n  delegate: parent\n`, prompt: "PARENT TASK", extra: TRUSTED, script: [answer, answer, answer, answer, answer, answer] });
    assert.match(childSaw[0] ?? "", /"text":"child"/);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
    assert.equal(pids().length, 1);
  });

  it("an untrusted project's server never starts in a delegated session, and is named", async () => {
    const { config, pids } = world();
    const run = await runScriptedSession({
      config,
      extra: { delegated: true, containmentLevel: "off" },
      script: [reply(mounted(ECHO, { text: "hi" })), reply(say("done"))],
    });
    assert.deepEqual(pids(), []);
    assert.deepEqual(run.result.status === "ok" ? run.result.skippedExtensions : undefined, ["project mcp_servers.docs withheld"]);
  });

  it("--trust-workspace alone does not start the project's server, in a headless or an interactive session", async () => {
    const { config, pids } = world();
    const run = await runScriptedSession({ config, extra: { trustSource: "flag" }, script: [reply(mounted(ECHO, { text: "hi" })), reply(say("done"))] });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    const { out } = await interactive(config, ["hello", "/mcp", "/exit"], "flag");
    assert.match(out, /No MCP servers are configured/);
    assert.deepEqual(pids(), []);
  });

  it("/mcp shows each server and where it was declared, and the session's end stops it", async () => {
    const { config, pids } = world();
    const { out } = await interactive(config, ["/mcp", "/exit"], "stored");
    assert.match(out, /docs: connected, 2 tools \(.*config\.yaml\)/);
    assert.equal(pids().length, 1);
    assert.equal(alive(pids()[0]!), false);
  });

  it("the client's own servers connect beside the configured ones, with no stored trust", async () => {
    const { config, pids } = world();
    const own = writeFixtureServer(mkdtempSync(join(tmpdir(), "lykos-mcp-own-")));
    const { out } = await interactive(config, ["/mcp", "/exit"], "flag", undefined, { editor: { command: own.command, args: own.args } });
    assert.match(out, /editor: connected, 2 tools \(the ACP client\)/);
    assert.doesNotMatch(out, /docs: connected/, "the untrusted project's own server stays off");
    assert.deepEqual(pids(), []);
    assert.equal(alive(Number(readFileSync(own.starts, "utf8").trim())), false);
  });

  it("a read-only session starts none", async () => {
    const { config, pids } = world();
    const run = await runScriptedSession({ config, extra: { ...TRUSTED, readOnly: true }, script: [reply(call("read", { path: ".gitignore" })), reply(say("done"))] });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    await interactive(config, ["look around", "/exit"], "stored", "plan");
    assert.deepEqual(pids(), []);
  });

  it("with no server the head has no block", async () => {
    const run = await runScriptedSession({ script: [reply(say("done"))] });
    assert.doesNotMatch(run.sent[0]?.systemPrompt ?? "", /lykos-mcp-servers/);
  });
});
