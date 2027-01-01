// The `bash` and `powershell` tools' backend for a contained session, over whatever starts its processes.

import type { BashOperations } from "@lykos/coding-agent";
import { exitCodeOfSignal, type ExecChild } from "../tools/executor.js";

/** Runs the tool's command through `start`, with Engine's semantics: `aborted`, `timeout:<s>`, or the exit code. */
export function shellOperationsOver(
  shell: "bash" | "powershell",
  start: (argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv | undefined) => ExecChild,
): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      const child = start(shell === "bash" ? ["bash", "-c", command] : ["pwsh", "-NoProfile", "-Command", command], cwd, env);
      let timedOut = false;
      const timer =
        timeout !== undefined
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGKILL");
            }, timeout * 1000)
          : undefined;
      const onAbort = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      try {
        const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
          child.once("error", fail);
          child.once("close", (code, sig) => done({ code, signal: sig }));
        });
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        if (ended.code !== null) return { exitCode: ended.code };
        // Killed by a signal. The bash tool reads a null exit code as success, so say what happened and give a code that is not 0.
        onData(Buffer.from(`\n[killed by ${ended.signal ?? "a signal"}]\n`));
        return { exitCode: exitCodeOfSignal(ended.signal) };
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
