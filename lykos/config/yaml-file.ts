// A tiny shared reader, split out of `load.ts` so `config/specialists.ts` can
// parse a specialist file without importing the config-layer module (and
// risking a cycle back into it) — both call the same lazy `yaml` import.
//
// T27.2's reasoning for the lazy require applies here unchanged: `yaml`
// costs real import time and must not be paid until a file on disk actually
// needs parsing.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

let cachedYaml: typeof import("yaml") | undefined;

function lazyYaml(): typeof import("yaml") {
  cachedYaml ??= createRequire(import.meta.url)("yaml") as typeof import("yaml");
  return cachedYaml;
}

export function parseYaml(raw: string): unknown {
  return lazyYaml().parse(raw);
}

/** `value` as YAML text ending in a newline, no line folded. */
export function stringifyYaml(value: Record<string, unknown>): string {
  return lazyYaml().stringify(value, { lineWidth: 0 });
}

/**
 * Parse `path` as YAML into a plain object. `{}` for an empty file. Throws
 * when the file does not parse to an object — a list or a scalar at the top
 * level is never a valid config or specialist file.
 */
export function readYamlObjectFile(path: string): Record<string, unknown> {
  const raw = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new Error(`lykos: ${path} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`lykos: ${path} did not parse to an object`);
  }
  return parsed as Record<string, unknown>;
}
