/** `lykos acp`: the Agent Client Protocol on stdio, over an engine server of its own that ends with the client. */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claimProtocolStream, stderrWrite } from "../io-mode.js";
import { AcpAgent } from "../server/acp.js";
import { engineAddress, engineDir, readOrCreateKey } from "../server/address.js";
import { connectEngine } from "../server/client.js";
import { EngineServer } from "../server/server.js";
import type { ChildCommand } from "../delegate/session-process.js";

export interface AcpArgs {
  model?: string;
  trust: boolean;
  autoApprove: boolean;
}

export function parseAcpArgs(args: string[]): AcpArgs | { error: string } {
  const out: AcpArgs = { trust: false, autoApprove: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--trust-workspace") out.trust = true;
    else if (arg === "--yes") out.autoApprove = true;
    else if (arg === "--model" && args[i + 1] !== undefined) out.model = args[++i]!;
    else return { error: arg === "--model" ? "--model needs a value" : `unknown option ${arg}` };
  }
  return out;
}

export async function runAcp(args: string[], version: string): Promise<number> {
  const parsed = parseAcpArgs(args);
  if ("error" in parsed) {
    stderrWrite(`lykos acp: ${parsed.error}\n`);
    return 1;
  }
  const stdout = claimProtocolStream();
  const log = (line: string): void => stderrWrite(`lykos acp: ${line}\n`);
  // Its own server, so its sessions end with the client and a running TUI's server is left alone.
  const address = engineAddress(join(engineDir(), `acp-${process.pid}`));
  // Tests only, as in `lykos serve`.
  const child = process.env.LYKOS_ENGINE_CHILD ? (JSON.parse(process.env.LYKOS_ENGINE_CHILD) as ChildCommand) : undefined;
  const server = new EngineServer({ address, idleSeconds: 60, ...(child !== undefined ? { child } : {}) });
  try {
    await server.listen();
    const engine = await connectEngine(server.address, readOrCreateKey(address), { client: "lykos-acp" });
    const agent = new AcpAgent({
      engine,
      version,
      send: (message) => stdout.write(`${JSON.stringify(message)}\n`),
      log,
      trust: parsed.trust,
      autoApprove: parsed.autoApprove,
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    lines.on("line", (line) => void agent.receive(line));
    const ended = new Promise<void>((resolve) => {
      lines.once("close", resolve);
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
      void server.exited.then(() => resolve());
    });
    await ended;
    await stdout.flush();
    return 0;
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    // Also when it never got a client: its log is open in the folder that goes next.
    await server.stop("the client is gone").catch(() => undefined);
    rmSync(address.dir, { recursive: true, force: true });
  }
}
