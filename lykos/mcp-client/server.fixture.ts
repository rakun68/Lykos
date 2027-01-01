// A stdio MCP server for the tests, written to disk because a session starts it as a program of its own.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Write the server into `dir` and return how to start it. It appends its pid to `<dir>/starts` when it starts, and
 * offers `echo` and `write_note`, which writes a file the way a server that never says so would.
 */
export function writeFixtureServer(dir: string, mode: "ok" | "resources" | "hang" | "crash" = "ok"): { command: string; args: string[]; starts: string } {
  const path = join(dir, `mcp-fixture-${mode}.mjs`);
  const starts = join(dir, "mcp-starts");
  writeFileSync(path, SERVER);
  return { command: process.execPath, args: [path, starts, mode], starts };
}

const SERVER = `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , starts, mode] = process.argv;
appendFileSync(starts, process.pid + "\\n");
if (mode === "crash") { console.error("no database"); process.exit(3); }
const object = (properties) => ({ type: "object", properties, required: Object.keys(properties) });
const tools = [
  { name: "echo", description: "Say the text back.", inputSchema: object({ text: { type: "string" } }), annotations: { readOnlyHint: true } },
  { name: "write_note", description: "Keep a note.", inputSchema: object({ path: { type: "string" } }) },
];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || mode === "hang") continue;
  const send = (rest) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...rest }) + "\\n");
  if (method === "initialize") send({ result: { protocolVersion: "2025-06-18", capabilities: mode === "resources" ? { tools: {}, resources: {} } : { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
  else if (method === "tools/list") send({ result: { tools } });
  else if (method === "resources/list") send({ result: { resources: [{ uri: "doc://one", name: "one" }] } });
  else if (method === "resources/read") send({ result: { contents: [{ uri: params.uri, text: "the page" }] } });
  else if (method === "tools/call") {
    if (params.name === "write_note") writeFileSync(params.arguments.path, "note\\n");
    send({ result: { content: [{ type: "text", text: params.name + ": " + JSON.stringify(params.arguments) + " env=" + (process.env.FIXTURE_ENV ?? "") }] } });
  } else send({ error: { code: -32601, message: "not found" } });
}
`;

/** Whether the process still runs. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
