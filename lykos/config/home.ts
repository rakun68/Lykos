// ADR-0065 decision 7 — one home directory per level.
//
// User-level runtime files (extensions, skills, prompts, themes, credentials,
// config.yaml) live in `~/.lykos`, overridable via `LYKOS_HOME_DIR`.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Override env var for tests and custom home locations. */
export const LYKOS_HOME_DIR_ENV = "LYKOS_HOME_DIR";

/** Engine agent-dir env var read by `@lykos/coding-agent`'s `getAgentDir()`. */
export const LYKOS_AGENT_DIR_ENV = "LYKOS_CODING_AGENT_DIR";

/** Where Lykos's user-level home directory lives: `LYKOS_HOME_DIR`, else `~/.lykos`. `LYKOS_CODING_AGENT_DIR` is not an override. */
export function lykosHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[LYKOS_HOME_DIR_ENV];
  if (override !== undefined && override.length > 0) return resolve(override);
  return join(homedir(), ".lykos");
}

/** Ensure the home directory exists on disk. */
export function ensureLykosHome(opts: { dir: string }): { dir: string } {
  const dir = resolve(opts.dir);
  mkdirSync(dir, { recursive: true });
  return { dir };
}

/**
 * Set `LYKOS_CODING_AGENT_DIR` to `lykosHomeDir(env)` so `@lykos/coding-agent`'s
 * `getAgentDir()` agrees with the `agentDir` Lykos passes to every session.
 */
export function adoptLykosHome(env: NodeJS.ProcessEnv = process.env): string {
  const dir = lykosHomeDir(env);
  env[LYKOS_AGENT_DIR_ENV] = dir;
  // Absolute for the children, which run in other folders: a relative one would name a different home in each.
  if ((env[LYKOS_HOME_DIR_ENV] ?? "") !== "") env[LYKOS_HOME_DIR_ENV] = dir;
  return dir;
}
