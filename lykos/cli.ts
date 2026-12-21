#!/usr/bin/env node
// Entry point for the `lykos` binary. T3.5.3: `init` and `cost` are the two
// Phase 0 deliverables; `doctor` is T3.5.4; `hud` is T4.3/T4.4. Everything
// else in docs/05-cli-and-config.md §4 (`run`, `agents`, `budget`, `memory`,
// `mcp`) is Phase 1.
//
// Every command's implementation is imported dynamically, on demand, rather
// than statically at the top of this file. `config/load.ts` imports the
// `yaml` package, which alone costs ~120ms to import (DECISIONS.md
// 2026-08-29) — a static top-level import would force every command,
// including `hud`'s S1 status-line path (budgeted at p95 < 50ms including
// node start, docs/07-ui-and-hud.md §8), to pay that cost before `main()`
// even runs.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_HOST_DIRECTORY } from "./compat/pi-extensions.js";
import { adoptLykosHome, ensureLykosHome } from "./config/home.js";
import { stderrWrite } from "./io-mode.js";

/** Set by a command that must end by draining the event loop rather than `process.exit` (`usage --refresh`). */
let exitByDraining = false;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const cwd = process.cwd();

  // ADR-0065 decision 7: one home per level (`~/.lykos`), decided once for the
  // whole process before any command imports the engine.
  const lykosHome = adoptLykosHome(process.env);
  const startsSession = command === "run" || command === "resume" || command === "mcp" || command === "session-child" || command === "server-session";
  if ((startsSession || command === "serve" || command === "extensions" || command === "login" || command === "logout") &&
      existsSync(join(lykosHome, LEGACY_HOST_DIRECTORY))) {
    try {
      const { migrateLegacyHome } = await import("./compat/legacy-home.js");
      await migrateLegacyHome(lykosHome);
    } catch (error) {
      stderrWrite(`lykos: legacy home migration pending — ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  if (startsSession) {
    try {
      ensureLykosHome({ dir: lykosHome });
    } catch (err) {
      stderrWrite(
        `lykos: could not prepare home directory ${lykosHome}: ${(err as Error).message}\n`,
      );
    }
  }

  // `usage()` has claimed since Phase 1 that "`lykos` with no args starts the
  // standalone terminal UI"; nothing implemented it, so a bare `lykos`
  // answered `unknown command "undefined"`. Found 2026-09-07 while looking
  // into UI feedback item 3, which begins "if we just start lykos".
  // P5 #52: bare `lykos` is the Rust TUI, whose server prepares Engine's directory.
  if (command === undefined) {
    const { runTui } = await import("./cli/tui.js");
    return runTui(cwd);
  }

  // Loaded here, not at the top: bare `lykos` starts the TUI without the command table (P5 #52).
  const { findCommand, usageText } = await import("./cli/commands.js");
  const cmd = findCommand(command);
  if (!cmd) {
    process.stderr.write(`lykos: unknown command "${command}"\n\n`);
    process.stderr.write(usageText());
    return 1;
  }

  return await cmd.run(rest, {
    cwd,
    setExitByDraining: () => {
      exitByDraining = true;
    },
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    if (exitByDraining) process.exitCode = code;
    else process.exit(code);
  },
  // An error no command handled (MC-25): one line, the stack only when asked for.
  (error: unknown) => {
    const debug = process.env.LYKOS_DEBUG !== undefined && process.env.LYKOS_DEBUG !== "" && process.env.LYKOS_DEBUG !== "0";
    const message = error instanceof Error ? error.message : String(error);
    // One line unless asked for more: a parser's message goes on with its source and a caret, over blank lines.
    const [first = "", ...rest] = message.split("\n");
    const more = rest.some((line) => line.trim() !== "") ? " (LYKOS_DEBUG=1 shows the rest)" : "";
    const detail = debug && error instanceof Error && error.stack !== undefined ? error.stack : `${first}${more}`;
    // Lykos's own errors already say `lykos: ...`.
    stderrWrite(`${detail.startsWith("lykos") ? "" : "lykos: "}${detail}\n`);
    process.exit(1);
  },
);
