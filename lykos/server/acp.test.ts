// `lykos acp` against a scripted session child: a real engine server, and a client that speaks the protocol.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { WorkspaceTrustError } from "../gate/trust.js";
import { AcpAgent, promptOf, type AcpOptions } from "./acp.js";
import { engineAddress, readOrCreateKey } from "./address.js";
import { connectEngine } from "./client.js";
import { EngineServer } from "./server.js";

const fixture = fileURLToPath(new URL("./scripted-child.fixture.ts", import.meta.url));
const child = { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), fixture] };

interface Message {
  id?: number;
  method?: string;
  params?: { sessionId?: string; update?: Record<string, unknown>; toolCall?: Record<string, unknown>; options?: Array<{ optionId: string; kind: string }> };
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** A client: `call` answers a request, `seen` is every message the agent sent, `onAsk` answers a permission request. */
async function client(opts: Partial<AcpOptions> & { trusted?: boolean; onAsk?: (m: Message) => unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lykos-acp-"));
  const address = engineAddress(dir);
  const server = new EngineServer({
    address,
    idleSeconds: 60,
    child,
    globalDir: dir,
    log: () => {},
    trust: async (cwd, flag) => {
      if (opts.trusted !== false || flag) return "stored";
      throw new WorkspaceTrustError(cwd);
    },
  });
  await server.listen();
  const engine = await connectEngine(address, readOrCreateKey(address));
  const seen: Message[] = [];
  const waiting = new Map<number, (m: Message) => void>();
  const { trusted: _trusted, onAsk, ...rest } = opts;
  const agent: AcpAgent = new AcpAgent({
    engine,
    version: "9.9.9",
    send: (raw) => {
      const m = JSON.parse(JSON.stringify(raw)) as Message;
      seen.push(m);
      if (m.method === "session/request_permission") void agent.receive(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: onAsk?.(m) ?? { outcome: { outcome: "cancelled" } } }));
      else if (m.method === undefined && m.id !== undefined) waiting.get(m.id)?.(m);
    },
    ...rest,
  });
  let id = 100;
  const call = (method: string, params: unknown): Promise<Message> =>
    new Promise((resolve) => {
      const n = ++id;
      waiting.set(n, resolve);
      void agent.receive(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    });
  const updates = (kind: string): Array<Record<string, unknown>> => seen.flatMap((m) => (m.params?.update?.sessionUpdate === kind ? [m.params.update] : []));
  const said = (): string => updates("agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
  const text = (sessionId: unknown, value: string): Promise<Message> => call("session/prompt", { sessionId, prompt: [{ type: "text", text: value }] });
  return { agent, call, text, seen, updates, said, stop: () => server.stop("test") };
}

const newSession = async (c: Awaited<ReturnType<typeof client>>): Promise<Message> => c.call("session/new", { cwd: process.cwd(), mcpServers: [] });

describe("lykos acp", () => {
  it("starts a session under its ledger id, streams a turn and ends it", async () => {
    const c = await client();
    try {
      const init = await c.call("initialize", { protocolVersion: 1 });
      assert.equal(init.result?.protocolVersion, 1);
      const started = await newSession(c);
      assert.equal(started.result?.sessionId, "ledger-1", JSON.stringify(started));
      assert.equal((started.result?.modes as { currentModeId: string }).currentModeId, "manual");
      assert.deepEqual((started.result?.configOptions as Array<{ id: string; currentValue: string }>).map((o) => [o.id, o.currentValue]), [["model", "faux/scripted"], ["effort", "medium"]]);
      const answer = await c.text("ledger-1", "hello world");
      assert.deepEqual(answer.result, { stopReason: "end_turn" });
      assert.equal(c.said(), "hello world");
      assert.ok((c.updates("available_commands_update")[0]?.availableCommands as Array<{ name: string }>).some((x) => x.name === "help"));
    } finally {
      await c.stop();
    }
  });

  it("hands the client's MCP servers to the session, and refuses one it cannot read", async () => {
    const c = await client();
    try {
      const init = await c.call("initialize", { protocolVersion: 1 });
      assert.deepEqual((init.result?.agentCapabilities as { mcpCapabilities: unknown }).mcpCapabilities, { http: true, sse: false });
      const bad = await c.call("session/new", { cwd: process.cwd(), mcpServers: [{ name: "x", args: [], env: [] }] });
      assert.equal(bad.error?.code, -32602);
      assert.match(bad.error?.message ?? "", /"command"/);
      const mcpServers = [{ name: "My docs", command: "/bin/docs", args: ["--stdio"], env: [{ name: "KEY", value: "k" }] }];
      assert.equal((await c.call("session/new", { cwd: process.cwd(), mcpServers })).result?.sessionId, "ledger-1");
      await c.call("session/prompt", { sessionId: "ledger-1", prompt: [{ type: "text", text: "what servers" }] });
      assert.match(JSON.stringify(c.seen), /My_docs.*\/bin\/docs.*--stdio.*KEY/, "the child was started with them");
    } finally {
      await c.stop();
    }
  });

  it("shows a tool call and the context's size", async () => {
    const c = await client();
    try {
      await newSession(c);
      await c.text("ledger-1", "tool");
      const [start] = c.updates("tool_call");
      assert.deepEqual([start?.toolCallId, start?.kind, start?.status, start?.title], ["t1", "read", "in_progress", "read: README.md"]);
      assert.deepEqual(start?.locations, [{ path: join(process.cwd(), "README.md") }]);
      assert.equal(c.updates("tool_call_update")[0]?.status, "completed");
      assert.deepEqual([c.updates("usage_update")[0]?.used, c.updates("usage_update")[0]?.size], [12345, 200000]);
    } finally {
      await c.stop();
    }
  });

  it("puts an approval to the client with its diff, and takes its answer", async () => {
    const asked: Message[] = [];
    const c = await client({ onAsk: (m) => (asked.push(m), { outcome: { outcome: "selected", optionId: "a" } }) });
    try {
      await newSession(c);
      const answer = await c.text("ledger-1", "approve");
      assert.deepEqual(answer.result, { stopReason: "end_turn" });
      assert.deepEqual(asked[0]?.params?.options?.map((o) => [o.optionId, o.kind]), [["y", "allow_once"], ["a", "allow_always"], ["n", "reject_once"]]);
      const [diff] = asked[0]?.params?.toolCall?.content as Array<{ type: string; oldText: string; newText: string }>;
      assert.deepEqual([diff?.type, diff?.oldText, diff?.newText], ["diff", "# notes", "# notes\na new line"]);
    } finally {
      await c.stop();
    }
  });

  it("cancels a turn, and refuses what it cannot do", async () => {
    const c = await client();
    try {
      await newSession(c);
      const turn = c.text("ledger-1", "hold");
      setTimeout(() => void c.agent.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "ledger-1" } })), 300);
      assert.deepEqual((await turn).result, { stopReason: "cancelled" });
      assert.deepEqual((await c.text("ledger-1", "after")).result, { stopReason: "end_turn" }, "the next prompt is not cancelled");
      assert.equal((await c.call("no/such", {})).error?.code, -32601);
      assert.match((await c.text("nope", "hi")).error?.message ?? "", /no open session nope/);
      assert.match((await c.call("session/new", { cwd: "relative", mcpServers: [] })).error?.message ?? "", /absolute path/);
      await c.agent.receive("{oops");
      assert.equal(c.seen.at(-1)?.error?.code, -32700);
    } finally {
      await c.stop();
    }
  });

  it("a slash command answers without a model turn", async () => {
    const c = await client();
    try {
      await newSession(c);
      assert.deepEqual((await c.text("ledger-1", "/context")).result, { stopReason: "end_turn" });
      assert.match(c.said(), /context \? \/ 200000/);
    } finally {
      await c.stop();
    }
  });

  it("a prompt ends when it is dealt with: a failed provider, a skill, a steer, one refused before a turn, a ! command", async () => {
    const c = await client();
    try {
      await newSession(c);
      assert.match((await c.text("ledger-1", "provider-fails")).error?.message ?? "", /429 overloaded/);
      assert.match((await c.text("ledger-1", "blocked")).error?.message ?? "", /the cap is reached/);
      // The skill's own turn is part of its prompt.
      assert.deepEqual((await c.text("ledger-1", "/skill:tdd")).result, { stopReason: "end_turn" });
      assert.match(c.said(), /skill: tdd\n\/skill:tdd$/);
      const held = c.text("ledger-1", "hold");
      const steered = c.text("ledger-1", "steer");
      const released = c.text("ledger-1", "release");
      for (const answer of [held, steered, released]) assert.deepEqual((await answer).result, { stopReason: "end_turn" });
      assert.deepEqual((await c.text("ledger-1", "!echo hi")).result, { stopReason: "end_turn" });
      assert.match(c.said(), /ran echo hi/);
    } finally {
      await c.stop();
    }
  });

  it("an image alone is a prompt, with the TUI's label for its text", async () => {
    const c = await client();
    try {
      await newSession(c);
      const answer = await c.call("session/prompt", { sessionId: "ledger-1", prompt: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
      assert.deepEqual(answer.result, { stopReason: "end_turn" }, JSON.stringify(answer));
      assert.equal(c.said(), "[Image 1]");
    } finally {
      await c.stop();
    }
  });

  it("with --yes the only mode is full access, and a tighter one is refused, not ignored", async () => {
    const c = await client({ autoApprove: true });
    try {
      const modes = (await newSession(c)).result?.modes as { currentModeId: string; availableModes: Array<{ id: string }> };
      assert.deepEqual([modes.currentModeId, modes.availableModes.map((m) => m.id)], ["full-access", ["full-access"]]);
      assert.match((await c.call("session/set_mode", { sessionId: "ledger-1", modeId: "manual" })).error?.message ?? "", /started with --yes/);
    } finally {
      await c.stop();
    }
  });

  it("session/load of a session whose transcript is gone waits for it to boot", async () => {
    const c = await client();
    try {
      const loaded = await c.call("session/load", { sessionId: "gone-1", cwd: process.cwd(), mcpServers: [] });
      assert.equal(loaded.error, undefined, JSON.stringify(loaded));
      assert.deepEqual((await c.text("gone-1", "hello")).result, { stopReason: "end_turn" });
      assert.equal(c.said(), "hello");
    } finally {
      await c.stop();
    }
  });

  it("a closed session leaves nothing waiting for a session to come", async () => {
    const c = await client();
    try {
      await newSession(c);
      assert.deepEqual((await c.call("session/close", { sessionId: "ledger-1" })).result, {});
      await new Promise((r) => setTimeout(r, 500));
      const { early, byEngineId } = c.agent as unknown as { early: Map<string, unknown>; byEngineId: Map<string, unknown> };
      assert.deepEqual([early.size, byEngineId.size], [0, 0]);
    } finally {
      await c.stop();
    }
  });

  it("sets the mode, and refuses a model the session does not offer", async () => {
    const c = await client();
    try {
      await newSession(c);
      assert.deepEqual((await c.call("session/set_mode", { sessionId: "ledger-1", modeId: "accept-edits" })).result, {});
      assert.match((await c.call("session/set_mode", { sessionId: "ledger-1", modeId: "yolo" })).error?.message ?? "", /unknown mode yolo/);
      assert.match((await c.call("session/set_config_option", { sessionId: "ledger-1", configId: "model", value: "x/y" })).error?.message ?? "", /not one of this session's model values/);
    } finally {
      await c.stop();
    }
  });

  it("refuses an untrusted folder, saying what to do, unless told to trust it", async () => {
    const no = await client({ trusted: false });
    try {
      assert.match((await newSession(no)).error?.message ?? "", /not a trusted workspace[\s\S]*--trust-workspace/);
    } finally {
      await no.stop();
    }
    const yes = await client({ trusted: false, trust: true });
    try {
      assert.equal((await newSession(yes)).result?.sessionId, "ledger-1");
    } finally {
      await yes.stop();
    }
  });

  it("reads files, links and images in a prompt, and refuses audio", () => {
    assert.deepEqual(
      promptOf([
        { type: "text", text: "look" },
        { type: "resource_link", name: "a.ts", uri: "file:///a.ts" },
        { type: "resource", resource: { uri: "file:///b.ts", text: "x" } },
        { type: "image", mimeType: "image/png", data: "AA" },
      ]),
      { text: 'look\n[a.ts](file:///a.ts)\n<file uri="file:///b.ts">\nx\n</file>', images: [{ mimeType: "image/png", data: "AA" }] },
    );
    assert.throws(() => promptOf([{ type: "audio" }]), /does not take audio/);
  });
});
