#!/usr/bin/env node
// Entry point for the `lykos` binary. The commands are in cli/commands.ts; docs/reference/cli-and-config.md lists them.
//
// Every command's implementation is imported dynamically, on demand, rather
// than statically at the top of this file. `config/load.ts` imports the
// `yaml` package, which alone costs ~120ms to import — a static top-level import would force every command,
// including `hud`'s S1 status-line path (budgeted at p95 < 50ms including
// node start), to pay that cost before `main()`
// even runs.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { tuiOpening } from "./cli/tui-opening.js";
import { uncaughtLine } from "./cli/uncaught.js";
import { LEGACY_HOST_DIRECTORY } from "./compat/pi-extensions.js";
import { adoptLykosHome, ensureLykosHome } from "./config/home.js";
import { stderrWrite, stdoutWrite } from "./io-mode.js";

/** Set by a command that must end by draining the event loop rather than `process.exit` (`usage --refresh`). */
let exitByDraining = false;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv as [string, ...string[]];
  const cwd = process.cwd();

  // ADR-0065 decision 7: one home per level (`~/.lykos`), decided once for the
  // whole process before any command imports the engine.
  const lykosHome = adoptLykosHome(process.env);
  // Asked for its help, a command prepares and migrates nothing.
  if (rest.includes("--help") || rest.includes("-h")) {
    const { asksForHelp, commandHelp, findCommand } = await import("./cli/commands.js");
    const asked = findCommand(command);
    if (asked !== undefined && asked.help.length > 0 && asksForHelp(rest)) {
      stdoutWrite(commandHelp(asked.name)!);
      return 0;
    }
  }
  const startsSession = command === "run" || command === "resume" || command === "mcp" || command === "session-child" || command === "server-session";
  if ((startsSession || command === "serve" || command === "acp" || command === "extensions" || command === "login" || command === "logout") &&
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
  // `lykos --model x "fix the login bug"`: a model and a first prompt, as in Claude Code and Codex.
  const opening = tuiOpening(argv);
  if (opening !== undefined && "error" in opening) {
    stderrWrite(`lykos: ${opening.error}\n`);
    return 1;
  }
  if (opening !== undefined) {
    const { runTui } = await import("./cli/tui.js");
    return runTui(cwd, { args: opening.args });
  }

  // Loaded here, not at the top: bare `lykos` starts the TUI without the command table (P5 #52).
  const { findCommand, usageText } = await import("./cli/commands.js");
  const cmd = findCommand(command);
  if (!cmd) {
    stderrWrite(`lykos: unknown command "${command}"\n\n`);
    stderrWrite(usageText());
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
    stderrWrite(`${uncaughtLine(error, debug)}\n`);
    process.exit(1);
  },
);
