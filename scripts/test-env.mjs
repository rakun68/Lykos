// Loaded before every Lykos test process (`--import`), so a test run touches nothing of the user's:
//   - the home directory is a temporary one: `~/.lykos` (project registry, trust, approvals, credentials) is not the
//     user's. LYKOS_TEST_HOME names it, and test files, which are child processes, share it.
//   - a synchronous child process gets a time limit (AGENTS.md, rule 11). It blocks the event loop, so the runner's
//     own per-test timeout cannot fire while it hangs.
//   - the finish check is off, as one more message at the end of every headless session is not what its test scripts.
//     lykos/loop/finish-check.test.ts unsets this and tests the default.
import childProcess from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LYKOS_FINISH_CHECK ??= "off";

const SYNC_TIMEOUT_MS = 300_000;

if (process.env.LYKOS_TEST_HOME === undefined) {
  const home = mkdtempSync(join(tmpdir(), "lykos-test-home-"));
  process.env.LYKOS_TEST_HOME = home;
  process.on("exit", () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // A child still holds a file in it: the system's temporary directory is cleaned by the system.
    }
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Each names something of the user's, whatever the home is.
  for (const name of ["LYKOS_HOME_DIR", "LYKOS_CODING_AGENT_DIR", "LYKOS_CREDENTIALS_DB", "LYKOS_ENGINE_DIR", "LYKOS_TUI_DIR"]) delete process.env[name];
}

for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  const real = childProcess[name];
  childProcess[name] = (command, ...rest) => {
    const last = rest.at(-1);
    const given = typeof last === "object" && last !== null && !Array.isArray(last);
    const options = { timeout: SYNC_TIMEOUT_MS, ...(given ? last : {}) };
    return real(command, ...(given ? rest.slice(0, -1) : rest), options);
  };
}
syncBuiltinESMExports();
