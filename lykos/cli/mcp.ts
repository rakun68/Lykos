// `lykos mcp` — T15 (docs/09-phase1-tasks.md). What an orchestrator registers
// instead of the raw `engine` server:
//
//   claude mcp add lykos -- npx -y lykos mcp
//
// "stdout belongs to the transport in MCP mode" (CLAUDE.md): from the
// moment `StdioServerTransport` connects, stdout is the SDK's JSON-RPC
// stream and nothing else may write to it. T181: this process runs no
// session. Each tool call starts a `lykos session-child` process
// (delegate/session-process.ts) whose stdout is parsed as the JSON-lines
// protocol and never forwarded, and whose stderr is relayed to this
// process's stderr. docs/reference/mcp.md is the contract.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../delegate/mcp-server.js";
import { setIoMode, stderrWrite } from "../io-mode.js";

export async function runMcp(cwd: string, version: string): Promise<number> {
  // T32: declared before the transport connects, so any writer elsewhere in
  // the process that reaches stdoutWrite() during this session throws
  // instead of writing a byte into the JSON-RPC stream.
  setIoMode("mcp");
  const server = createMcpServer({ workspace: cwd, version });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.pool?.shutdown();
    } catch {}
    try {
      await server.close();
    } catch {}
    process.exit(0);
  };

  // Set before `connect`, which chains handlers already on the transport (MC-01). Set after it, they replaced the
  // SDK's own, and the first unparsable stdin line rejected main(): the server died on one bad line. The SDK reads
  // on after a bad line, so it is reported and serving goes on.
  transport.onerror = (err) => stderrWrite(`lykos mcp: ${err.message}\n`);
  transport.onclose = () => void shutdown();
  await server.connect(transport);

  // The SDK listens to stdin's data and errors only, and reports a stream error as it reports a bad line: stdin's
  // end, error or close, a broken stdout pipe and the signals all stop here.
  process.stdin.once("end", () => void shutdown());
  process.stdin.once("error", () => void shutdown());
  process.stdin.once("close", () => void shutdown());
  // Kept for every error, not the first: a write still in flight fails too, and one unhandled error ends the process
  // before the shutdown does. A client that is gone took stderr with it, where there is nobody left to tell.
  process.stdout.on("error", () => void shutdown());
  process.stderr.on("error", () => {});
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  // Never resolves: the process exits through shutdown().
  return new Promise<number>(() => {});
}
