// API-key sources.
//
// A stored `api_key` row holds a source: a literal key, `$VAR` / `${VAR}`, or
// `!command`. Engine resolves `!` the same way (see `lykos/config/providers.ts`).
// An unresolvable source is treated as absent, never as an error: an error
// message is exactly where a source or its resolved value would leak.

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";

/** `$VAR` or `${VAR}`, braces balanced; the same shapes `config.yaml` accepts. */
const ENV_SOURCE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;

/** How long a command that printed no key is left alone. */
const FAILED_COMMAND_REST_MS = 30_000;

/**
 * What each `!command` printed, for this process, by command and then by the environment it ran in. The Engine reads a credential dozens of times per request, and a
 * password manager is slow or asks every time. A 401 forgets the value (`forgetCommandKey`).
 */
const commandKeys = new Map<string, Map<string, { key: string | undefined; at: number }>>();

/** Run this source's command again at its next use. */
export function forgetCommandKey(source: string): void {
  if (source.startsWith("!")) commandKeys.delete(source.slice(1));
}

function commandKey(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const ranIn = createHash("sha256").update(JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex");
  const byEnv = commandKeys.get(command) ?? new Map<string, { key: string | undefined; at: number }>();
  commandKeys.set(command, byEnv);
  const held = byEnv.get(ranIn);
  if (held !== undefined && (held.key !== undefined || Date.now() - held.at < FAILED_COMMAND_REST_MS)) return held.key;
  let key: string | undefined;
  try {
    const printed = execSync(command, {
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
      windowsHide: true,
    })
      .toString()
      .trim();
    key = printed.length > 0 ? printed : undefined;
  } catch {
    key = undefined;
  }
  byEnv.set(ranIn, { key, at: Date.now() });
  return key;
}

/** Resolve a key source. Returns undefined for an unset variable, a failed command, or an empty result. */
export function resolveKeySource(source: string, env: NodeJS.ProcessEnv = process.env, credentialEnv?: Record<string, string>): string | undefined {
  const envName = keySourceEnvName(source);
  if (envName !== undefined) {
    const local = credentialEnv && Object.hasOwn(credentialEnv, envName) ? credentialEnv[envName] : undefined;
    const value = local || env[envName];
    return value !== undefined && value.length > 0 ? value : undefined;
  }

  if (source.startsWith("!")) {
    const command = source.slice(1);
    return command.trim().length === 0 ? undefined : commandKey(command, env);
  }

  return source.length > 0 ? source : undefined;
}

export function keySourceEnvName(source: string): string | undefined {
  const match = ENV_SOURCE.exec(source);
  return match?.[1] ?? match?.[2];
}
