// A tiny shared reader, split out of `load.ts` so `config/specialists.ts` can
// parse a specialist file without importing the config-layer module (and
// risking a cycle back into it) — both call the same lazy `yaml` import.
//
// T27.2's reasoning for the lazy require applies here unchanged: `yaml`
// costs real import time and must not be paid until a file on disk actually
// needs parsing.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

let cachedParseYaml: ((input: string) => unknown) | undefined;

function lazyParseYaml(raw: string): unknown {
  if (!cachedParseYaml) {
    const req = createRequire(import.meta.url);
    cachedParseYaml = (req("yaml") as { parse: (input: string) => unknown }).parse;
  }
  return cachedParseYaml(raw);
}

export function parseYaml(raw: string): unknown {
  return lazyParseYaml(raw);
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
    parsed = lazyParseYaml(raw);
  } catch (err) {
    throw new Error(`lykos: ${path} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`lykos: ${path} did not parse to an object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Rewrites or inserts one scalar key inside a top-level YAML mapping section
 * (`<section>:\n  <key>: <value>`), touching only that single line so every
 * other line, comment, alignment, and flow collection stays byte-identical.
 */
export function setSectionScalarInConfig(raw: string, section: string, key: string, value: string): string {
  const escapedSection = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = raw.split(/\r?\n/);
  const sectionRe = new RegExp(`^${escapedSection}:\\s*(?:#.*)?$`);
  const blockStart = lines.findIndex((l) => sectionRe.test(l));
  if (blockStart === -1) {
    if (raw.length === 0) return `${section}:\n  ${key}: ${value}\n`;
    const sep = !raw.endsWith("\n") ? "\n" : "";
    return `${raw}${sep}\n${section}:\n  ${key}: ${value}\n`;
  }

  let blockEnd = lines.length;
  for (let i = blockStart + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) {
      blockEnd = i;
      break;
    }
  }

  const keyLineRe = new RegExp(
    `^(?<indent>\\s+)${escapedKey}:(?<afterColon>\\s*)(?<value>[^#\\s][^#]*?)(?<beforeComment>\\s*)(?<comment>#.*)?$`,
  );
  for (let i = blockStart + 1; i < blockEnd; i++) {
    const m = keyLineRe.exec(lines[i]!);
    if (m?.groups) {
      const { indent, afterColon, beforeComment, comment } = m.groups;
      lines[i] = `${indent}${key}:${afterColon}${value}${beforeComment ?? ""}${comment ?? ""}`;
      return lines.join("\n");
    }
  }

  lines.splice(blockStart + 1, 0, `  ${key}: ${value}`);
  return lines.join("\n");
}
