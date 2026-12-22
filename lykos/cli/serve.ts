/**
 * `lykos serve` and `lykos server-session` (P5 #35). The first runs the engine server for this user; the second is
 * one of its session children and is never typed by hand.
 */
import { loadConfig } from "../config/load.js";
import { DEFAULT_TUI_SERVER_IDLE_SECONDS } from "../config/defaults.js";
import { stderrWrite } from "../io-mode.js";
import type { ToChild } from "../server/session-child.js";

export async function runServe(cwd: string, args: string[]): Promise<number> {
  let idleSeconds: number;
  const flag = args.indexOf("--idle");
  if (flag >= 0) {
    idleSeconds = Number(args[flag + 1]);
    if (!Number.isInteger(idleSeconds) || idleSeconds < 0) {
      stderrWrite("lykos serve: --idle takes a whole number of seconds\n");
      return 1;
    }
  } else {
    // One server runs every project's sessions, so the project it happens to start in does not set its idle time.
    const layers = loadConfig({ cwd }).layers;
    const own = layers.find((l) => l.name === "global")?.value.tui?.server_idle_seconds;
    idleSeconds = own ?? DEFAULT_TUI_SERVER_IDLE_SECONDS;
  }
  const { EngineServer } = await import("../server/server.js");
  // Tests only: a scripted session child in place of `lykos server-session`, as {command, args}.
  const child = process.env.LYKOS_ENGINE_CHILD ? (JSON.parse(process.env.LYKOS_ENGINE_CHILD) as { command: string; args: string[] }) : undefined;
  const server = new EngineServer({ idleSeconds, ...(child !== undefined ? { child } : {}) });
  try {
    await server.listen();
  } catch (err) {
    // Two clients that found no server both start one: the second finds the first listening and leaves it be.
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") return 0;
    stderrWrite(`lykos serve: ${(err as Error).message}\n`);
    return 1;
  }
  const done = new Promise<void>((resolve) => {
    const stop = (): void => void server.stop("signal").then(resolve);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const timer = setInterval(() => {}, 1 << 30);
    void server.exited.then(() => {
      clearInterval(timer);
      resolve();
    });
  });
  await done;
  return 0;
}

export async function runServerSession(): Promise<number> {
  if (process.send === undefined) {
    stderrWrite("lykos server-session: started by the engine server only\n");
    return 1;
  }
  const { runSessionChild } = await import("../server/session-child.js");
  const sendToServer = process.send.bind(process);
  let toSession: ((m: ToChild) => void) | undefined;
  process.once("disconnect", () => {
    toSession?.({ kind: "close" });
    // The server is gone: the session's teardown runs (archive, ledger), with a deadline for one that hangs.
    setTimeout(() => process.exit(1), 30_000).unref();
  });
  const code = await runSessionChild(
    (msg) => {
      // A pipe that breaks before `disconnect` is seen fails the send with EPIPE: with a callback that is the
      // callback's, not an unhandled 'error' that kills the child before its teardown (archive, ledger) runs.
      if (process.connected) sendToServer(msg, undefined, undefined, () => undefined);
    },
    (fn) => {
      process.on("message", fn as (m: unknown) => void);
      toSession = fn;
    },
    // Loaded when a session resumes, not for every session.
    async (...args) => (await import("./resume.js")).runResume(...args),
  );
  process.disconnect?.();
  return code;
}
