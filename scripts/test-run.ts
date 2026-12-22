// Runs the Lykos test suite under two time limits (AGENTS.md, rule 11):
//   - each test: `--test-timeout`, so a stuck test fails instead of waiting forever;
//   - the whole run: a cap, after which the run's whole process tree is killed and the test files still
//     running are named. This catches what no per-test timeout reaches: a test file whose process hangs
//     outside any test, or a child it left behind.
// Force-exit can abort a Windows worker during libuv shutdown after every assertion passed.
// Keep the whole-run cap on Windows and let workers shut down normally.
//
// `npm test` stays one plain `tsx --test` call so the gate can derive its flaky-test rerun from it;
// this script is `npm run test:full`.
//
// Usage: tsx scripts/test-run.ts [patterns...]   (default "lykos/**/*.test.ts")
// LYKOS_TEST_CAP_MIN overrides the cap; LYKOS_TEST_TIMEOUT_MS overrides the per-test timeout.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnGuarded } from "../lykos/process/guard.ts";

// A clean full run measured 47.4 min on 2026-11-28 (4,881 tests, machine at 100% CPU); the cap is about twice that.
const CAP_MIN = Number(process.env.LYKOS_TEST_CAP_MIN ?? 90);
const TEST_TIMEOUT_MS = Number(process.env.LYKOS_TEST_TIMEOUT_MS ?? 600_000);

const repoRoot = resolve(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const patterns = process.argv.slice(2);
const args = [
  tsxCli,
  "--import",
  pathToFileURL(resolve(repoRoot, "scripts/test-env.mjs")).href,
  "--test",
  `--test-timeout=${TEST_TIMEOUT_MS}`,
  ...(process.platform === "win32" ? [] : ["--test-force-exit"]),
  ...(patterns.length > 0 ? patterns : ["lykos/**/*.test.ts"]),
];

/** The test files this run's processes (descendants of `rootPid`) are running now, as their command lines name them. */
function liveTestFiles(rootPid: number): string[] {
  try {
    const out =
      process.platform === "win32"
        ? execFileSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)\" }"],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 15_000 },
          )
        : execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const procs = out.split(/\r?\n/).map((line) => {
      const [pid = "", ppid = "", ...rest] = line.trim().split(/\s+/);
      // The runner itself (a bare `--test`) names the files it was given, not the ones still running.
      return { pid: Number(pid), ppid: Number(ppid), last: rest.includes("--test") ? "" : (rest.at(-1) ?? "") };
    });
    const ours = new Set([rootPid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of procs) if (ours.has(p.ppid) && !ours.has(p.pid)) (ours.add(p.pid), (grew = true));
    }
    const files = procs
      .filter((p) => ours.has(p.pid) && /\.test\.[cm]?[jt]s$/.test(p.last) && !p.last.includes("*"))
      .map((p) => p.last);
    return [...new Set(files)].sort();
  } catch {
    return [];
  }
}

const started = Date.now();
const run = await spawnGuarded(process.execPath, args, { cwd: repoRoot, output: "inherit", stdin: "inherit", record: () => {} });

let capped = false;
const timer = setTimeout(() => {
  capped = true;
  const files = liveTestFiles(run.guardPid);
  console.error(`\n[test-run] STOPPED: the run passed its ${CAP_MIN}-minute cap. Test files still running:`);
  for (const f of files) console.error(`  - ${f}`);
  if (files.length === 0) console.error("  (none found by name)");
  run.release();
}, CAP_MIN * 60_000);

const exit = await run.exited;
clearTimeout(timer);
const minutes = ((Date.now() - started) / 60_000).toFixed(1);
console.error(`[test-run] ${capped ? "capped" : "finished"} after ${minutes} min (exit ${exit.code ?? exit.signal}).`);
process.exit(capped ? 124 : (exit.code ?? 1));
