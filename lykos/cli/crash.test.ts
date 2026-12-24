// MC-01, MC-25: what reaches the user when something goes wrong past a command's own handling. One unparsable
// line on `lykos mcp`'s stdin must not end the server (the SDK reports it and keeps reading), and an error that
// escapes a command prints one `lykos:` line, not Node's stack.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { uncaughtLine } from "./uncaught.js";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.ts");
const tsx = import.meta.resolve("tsx");

function sandbox(t: { after: (fn: () => void) => void }): { workspace: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "lykos-crash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(join(home, ".lykos"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, LYKOS_HOME_DIR: join(home, ".lykos") };
  delete env.LYKOS_DEBUG;
  return { workspace, env };
}

/** A JSON-RPC peer over a child's stdio: every stdout line must parse, answers are read by id. */
class Peer {
  private lines: unknown[] = [];
  private partial = "";
  stderr = "";
  readonly exited: Promise<number | null>;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on("data", (d: Buffer) => {
      const text = this.partial + d.toString();
      const parts = text.split("\n");
      this.partial = parts.pop() ?? "";
      for (const line of parts) if (line.trim() !== "") this.lines.push(JSON.parse(line));
    });
    child.stderr.on("data", (d: Buffer) => (this.stderr += d.toString()));
    this.exited = new Promise((done) => child.on("exit", (code) => done(code)));
  }

  write(line: string): void {
    this.child.stdin.write(`${line}\n`);
  }

  request(id: number, method: string, params: Record<string, unknown>): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  }

  async answer(id: number, ms = 60_000): Promise<{ result?: unknown; error?: unknown }> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.lines.find((l) => (l as { id?: unknown }).id === id);
      if (found !== undefined) return found as { result?: unknown; error?: unknown };
      if (Date.now() > until) throw new Error(`no answer to ${id}; stderr: ${this.stderr.slice(0, 800)}`);
      const ended = await Promise.race([this.exited.then(() => true), new Promise<false>((done) => setTimeout(() => done(false), 20))]);
      if (ended) throw new Error(`the server exited before answering ${id}; stderr: ${this.stderr.slice(0, 800)}`);
    }
  }
}

describe("a crash past a command's own handling", () => {
  it("leaves `lykos mcp` serving after unparsable stdin lines, and stops on stdin's end (MC-01)", async (t) => {
    const { workspace, env } = sandbox(t);
    const child = spawn(process.execPath, ["--import", tsx, cli, "mcp"], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.kill());
    const peer = new Peer(child);

    peer.write("this is not json");
    peer.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const init = await peer.answer(1);
    assert.ok(init.result !== undefined, `initialize failed: ${JSON.stringify(init)}`);
    peer.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    peer.write("{ still not json");
    peer.request(2, "tools/list", {});
    const tools = await peer.answer(2);
    assert.ok(Array.isArray((tools.result as { tools?: unknown } | undefined)?.tools), `tools/list failed: ${JSON.stringify(tools)}`);
    assert.equal(peer.stderr.match(/lykos mcp: /g)?.length, 2, `each bad line is reported on stderr: ${peer.stderr}`);

    child.stdin.end();
    const code = await Promise.race([peer.exited, new Promise<"hung">((done) => setTimeout(() => done("hung"), 30_000).unref())]);
    assert.equal(code, 0, `stdin's end stops the server; stderr: ${peer.stderr.slice(0, 800)}`);
  });

  it("stops cleanly when the client closes `lykos mcp`'s output with answers still to write", async (t) => {
    const { workspace, env } = sandbox(t);
    // Node resets a broken stdout after each error, so an answer already in flight fails with a second one while the
    // shutdown runs. That race is made certain here: a second error follows the first, before a held-back exit.
    const second = `data:text/javascript,${encodeURIComponent(`
      const exit = process.exit;
      process.exit = (code) => void setTimeout(() => exit(code), 300);
      process.stdout.once("error", () => setImmediate(() => process.stdout.emit("error", new Error("EPIPE again"))));
    `)}`;
    const child = spawn(process.execPath, ["--import", tsx, "--import", second, cli, "mcp"], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.kill());
    child.stdin.on("error", () => {});
    const peer = new Peer(child);
    peer.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    await peer.answer(1);
    child.stdout.destroy();
    // The pipe is broken once the close reached the server's side of it; then an answer's write fails.
    await new Promise((done) => setTimeout(done, 200));
    peer.request(2, "tools/list", {});
    const code = await Promise.race([peer.exited, new Promise<"hung">((done) => setTimeout(() => done("hung"), 30_000).unref())]);
    assert.equal(code, 0, `a clean stop; stderr: ${peer.stderr.slice(0, 800)}`);
    assert.doesNotMatch(peer.stderr, /Unhandled 'error' event/);
  });

  it("names an error that has no message", () => {
    assert.equal(uncaughtLine(Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }), false), "lykos: AggregateError ECONNREFUSED");
    assert.equal(uncaughtLine(new TypeError(""), false), "lykos: TypeError");
    assert.equal(uncaughtLine(new Error("\nafter a blank line"), false), "lykos: after a blank line");
    assert.equal(uncaughtLine(new Error("lykos: said already"), false), "lykos: said already");
    assert.equal(uncaughtLine("a string", false), "lykos: a string");
  });

  it("prints one `lykos:` line, not a stack, when a command throws (MC-25)", (t) => {
    const { workspace, env } = sandbox(t);
    mkdirSync(join(workspace, ".lykos"));
    writeFileSync(join(workspace, ".lykos", "config.yaml"), "providers: [unclosed\n");
    const run = (extra: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, ["--import", tsx, cli, "cost"], { cwd: workspace, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });

    const r = run({});
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^lykos: [^\n]*(flow|collection|sequence|unclosed|expected)[^\n]*\n$/i, `exactly one line: ${r.stderr}`);
    assert.match(r.stderr, /LYKOS_DEBUG=1 shows the rest/, "says where the parser's source lines went");
    assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace");
    assert.doesNotMatch(r.stderr, /lykos: lykos:/, "one prefix");

    const debug = run({ LYKOS_DEBUG: "1" });
    assert.equal(debug.status, 1, debug.stderr);
    assert.match(debug.stderr, /^lykos: /);
    assert.match(debug.stderr, /\n\s+at /, "LYKOS_DEBUG shows the stack");
  });
});
