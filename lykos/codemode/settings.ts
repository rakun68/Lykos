// P24 (T310): Code Mode's settings, resolved once at boot from `engine.codemode` (D5, D6, D9).
//
// A specialist's `codemode: on | only | off` reaches here as its layer's `engine.codemode.enabled` and `mode`
// (`config/specialists.ts`), so the layer order alone decides, and `/codemode` names the layer each value came from.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { applyConfigYamlOps } from "../config/engine-settings.js";
import { globalConfigPath, loadConfig, projectConfigPath } from "../config/load.js";
import type { ConfigLayer, ResolvedConfig } from "../config/types.js";

export type CodemodeMode = "on" | "only";

export interface CodemodeSettings {
  enabled: boolean;
  mode: CodemodeMode;
  /** Undefined: the engine's own default. */
  inlineBudget: number | undefined;
  backgroundAfterMs: number;
  maxBackground: number;
  breakerFailures: number;
  ask: boolean;
}

/** The `engine.codemode` keys, in the order `/codemode` lists them. */
export const CODEMODE_KEYS = ["enabled", "mode", "inline_budget", "background_after_ms", "max_background", "breaker_failures", "ask"] as const;
export type CodemodeKey = (typeof CODEMODE_KEYS)[number];

type CodemodeSection = NonNullable<NonNullable<ResolvedConfig["engine"]>["codemode"]>;

export function resolveCodemode(config: Pick<ResolvedConfig, "engine">): CodemodeSettings {
  const c: CodemodeSection = config.engine?.codemode ?? {};
  return {
    enabled: c.enabled === true,
    mode: c.mode === "only" ? "only" : "on",
    inlineBudget: c.inline_budget,
    backgroundAfterMs: c.background_after_ms ?? 600_000,
    maxBackground: c.max_background ?? 4,
    breakerFailures: c.breaker_failures ?? 3,
    ask: c.ask === true,
  };
}

/** Where each key's value came from: the last layer that set it, with its file when it has one. */
export function codemodeSources(layers: readonly ConfigLayer[]): Record<CodemodeKey, string> {
  const out = {} as Record<CodemodeKey, string>;
  for (const key of CODEMODE_KEYS) {
    let source = "engine default";
    for (const layer of layers) {
      if (!layer.present) continue;
      const section = layer.value.engine?.codemode as Record<string, unknown> | undefined;
      if (section?.[key] !== undefined) source = layer.path !== undefined ? `${layer.name} (${layer.path})` : layer.name;
    }
    out[key] = source;
  }
  return out;
}

/**
 * `/codemode` with no argument: each value and where it came from, and what this session runs with. Without a
 * session (`lykos config codemode`), what the next session would run with.
 */
export function describeCodemode(session: CodemodeSettings | undefined, layers: readonly ConfigLayer[], configured: Pick<ResolvedConfig, "engine">): string {
  const now = resolveCodemode(configured);
  const sources = codemodeSources(layers);
  const value = (key: CodemodeKey): string => {
    const v = configured.engine?.codemode?.[key];
    return v === undefined ? "(engine default)" : String(v);
  };
  const shown = session ?? now;
  const where = session !== undefined ? "in this session" : "for the next session";
  const lines = [
    `Code Mode is ${shown.enabled ? `on ${where} (mode ${shown.mode})` : `off ${where}`}.`,
    ...CODEMODE_KEYS.map((key) => `  engine.codemode.${key}: ${value(key)}  [${sources[key]}]`),
  ];
  if (session !== undefined && (now.enabled !== session.enabled || (now.enabled && now.mode !== session.mode))) {
    lines.push("The configuration changed since this session started; it takes effect from the next session.");
  }
  lines.push("Change it with /codemode on|off|only [--project|--global].");
  return lines.join("\n");
}

export type CodemodeScope = "project" | "global";

export interface CodemodeCommand {
  value: "on" | "off" | "only";
  scope: CodemodeScope | undefined;
}

/** Parse `/codemode`'s argument. `undefined` for no argument; a string is the refusal. */
export function parseCodemodeArgs(arg: string): CodemodeCommand | undefined | string {
  const words = arg.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return undefined;
  const values = words.filter((w) => !w.startsWith("--"));
  const flags = words.filter((w) => w.startsWith("--"));
  const value = values[0];
  if (values.length !== 1 || (value !== "on" && value !== "off" && value !== "only")) return "usage: /codemode on|off|only [--project|--global]";
  if (flags.some((f) => f !== "--project" && f !== "--global") || flags.length > 1) return "usage: /codemode on|off|only [--project|--global]";
  return { value, scope: flags[0] === "--global" ? "global" : flags[0] === "--project" ? "project" : undefined };
}

/**
 * `/codemode on|off|only`: write `engine.codemode.enabled` (and `mode` for on/only) to the project's config when it
 * has one, else the global one, unless a scope is named. The session's tool list never changes (rule 9).
 */
export function writeCodemode(cmd: CodemodeCommand, where: { cwd: string; globalDir: string }): { path: string; report: string } {
  const projectPath = projectConfigPath(where.cwd);
  const scope: CodemodeScope = cmd.scope ?? (existsSync(projectPath) ? "project" : "global");
  const path = scope === "project" ? projectPath : globalConfigPath(where.globalDir);
  const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
  const ops =
    cmd.value === "off"
      ? [{ path: ["engine", "codemode", "enabled"], value: false }]
      : [
          { path: ["engine", "codemode", "enabled"], value: true },
          { path: ["engine", "codemode", "mode"], value: cmd.value },
        ];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, applyConfigYamlOps(raw, ops));
  const what = cmd.value === "off" ? "off" : `on (mode ${cmd.value})`;
  return { path, report: `Code Mode ${what} in ${scope} config (${path}). It takes effect from the next session.` };
}

/**
 * `/codemode [args]` end to end. `session` is what this session booted with; the configured values are read
 * fresh, for the specialist the session runs, so a write made a moment ago shows with its source.
 */
export function runCodemodeCommand(
  args: string,
  ctx: { cwd: string; globalDir: string; session: CodemodeSettings | undefined; specialistName: string | undefined },
): string {
  const parsed = parseCodemodeArgs(args);
  if (typeof parsed === "string") return parsed;
  if (parsed !== undefined) {
    try {
      return writeCodemode(parsed, ctx).report;
    } catch (err) {
      return `lykos: /codemode could not write the config: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  try {
    const loaded = loadConfig({ cwd: ctx.cwd, globalDir: ctx.globalDir, ...(ctx.specialistName !== undefined ? { specialistName: ctx.specialistName } : {}) });
    return describeCodemode(ctx.session, loaded.layers, loaded.resolved);
  } catch (err) {
    return `lykos: /codemode could not read the config: ${err instanceof Error ? err.message : String(err)}`;
  }
}
