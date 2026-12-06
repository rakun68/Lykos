// Test helper: a session claim held by another process, for the tests of findings 9 and 60.
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const module = pathToFileURL(fileURLToPath(new URL("./claim.ts", import.meta.url))).href;

/**
 * Claims the session in another process and keeps it until the returned function is called, which ends that
 * process. Resolves to null when that process could not claim it.
 */
export function holdElsewhere(ledgerPath: string, id: string): Promise<(() => Promise<void>) | null> {
  return new Promise((done, fail) => {
    const script =
      `const m = await import(${JSON.stringify(module)}); const r = m.claimSession(${JSON.stringify(ledgerPath)}, ${JSON.stringify(id)});` +
      `process.send(r === null ? "busy" : "held", () => { if (r === null) process.exit(0); });` +
      `process.stdin.on("data", () => {}); process.stdin.on("end", () => { r(); process.exit(0); });`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["pipe", "inherit", "inherit", "ipc"] });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    child.on("error", fail);
    // Over the IPC channel, not stdout, which only io-mode.ts writes.
    child.once("message", (said: unknown) => {
      if (said === "held") {
        done(async () => {
          child.stdin?.end();
          await exited;
        });
      } else {
        done(null);
      }
    });
  });
}
