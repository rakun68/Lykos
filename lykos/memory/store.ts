import { existsSync, readFileSync } from "node:fs";
import { withFileLock, writeFileAtomic } from "../locked-file.js";
import { createHash } from "node:crypto";
import {
  parseMemoryEntries,
  renderMemoryEntry,
  type MemoryEntry,
  type MemoryFile,
  type MemoryMeta,
} from "./entries.js";

const DEFAULT_HEADERS: Record<MemoryFile, string> = {
  gotchas: "# Project gotchas\n\nNon-obvious constraints and traps discovered while working in this repo.\n",
  "failed-approaches": "# Failed approaches\n\nThings tried and abandoned, and why, so the same dead end is not paid for twice.\n",
};

export interface AppendOptions {
  /** Session that produced the lesson (provenance). */
  src?: string;
  /** Paths the claim depends on — T79's staleness trigger. */
  paths?: string[];
  /**
   * P10.6 (D7): the exchange the lesson came from, flattened to one line.
   * Carried here and not only on the proposal, so accepting a `learn`
   * proposal does not throw away the evidence the human accepted it on.
   */
  from?: string;
}

function entryId(text: string, addedUtc: string): string {
  return createHash("sha256").update(`${text}\n${addedUtc}`).digest("hex").slice(0, 8);
}

/**
 * Adds one entry above those already there, creating the file (with a minimal header) if it doesn't
 * exist yet — global scope has no `lykos init` to scaffold it. File order is the order entries are
 * injected in until the token cap is full (`session/memory-head.ts`): added at the end, a new entry in a
 * full file would never reach a session.
 */
export function appendMemoryEntry(
  path: string,
  text: string,
  optsOrNow: AppendOptions | Date = {},
  maybeNow: Date = new Date(),
): MemoryEntry {
  const opts: AppendOptions = optsOrNow instanceof Date ? {} : optsOrNow;
  const now = optsOrNow instanceof Date ? optsOrNow : maybeNow;
  const id = entryId(text, now.toISOString());
  const meta: MemoryMeta = {
    added: now.toISOString().slice(0, 10),
    ...(opts.src ? { src: opts.src } : {}),
    ...(opts.paths && opts.paths.length > 0 ? { paths: opts.paths } : {}),
    ...(opts.from ? { from: opts.from } : {}),
  };
  const line = renderMemoryEntry(id, text, meta);
  // Under the file's lock: two sessions recording at once both keep their entry (PR 88 finding 65).
  withFileLock(path, () => {
    if (!existsSync(path)) {
      const file: MemoryFile = path.includes("failed-approaches") ? "failed-approaches" : "gotchas";
      writeFileAtomic(path, `${DEFAULT_HEADERS[file]}\n${line}\n`);
      return;
    }
    const raw = readFileSync(path, "utf8");
    const first = parseMemoryEntries(raw)[0];
    if (first === undefined) {
      const sep = raw.endsWith("\n") ? "" : "\n";
      writeFileAtomic(path, `${raw}${sep}${line}\n`);
      return;
    }
    const lines = raw.split("\n");
    lines.splice(first.lineIndex, 0, lines[first.lineIndex]!.endsWith("\r") ? `${line}\r` : line);
    writeFileAtomic(path, lines.join("\n"));
  });
  return { id, text, lineIndex: -1, meta };
}

export type RemoveResult =
  | { status: "removed"; entry: MemoryEntry }
  | { status: "not_found" }
  | { status: "ambiguous"; matches: MemoryEntry[] };

/**
 * Removes exactly one entry matching `idOrMatch` — first by exact id, then
 * by substring against entry text.
 */
export function removeMemoryEntry(path: string, idOrMatch: string): RemoveResult {
  if (!existsSync(path)) return { status: "not_found" };
  return withFileLock(path, () => removeLocked(path, idOrMatch));
}

function removeLocked(path: string, idOrMatch: string): RemoveResult {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries = parseMemoryEntries(raw);

  const byId = entries.filter((e) => e.id === idOrMatch);
  const matches = byId.length > 0 ? byId : entries.filter((e) => e.text.includes(idOrMatch));

  if (matches.length === 0) return { status: "not_found" };
  if (matches.length > 1) return { status: "ambiguous", matches };

  const entry = matches[0]!;
  lines.splice(entry.lineIndex, 1);
  writeFileAtomic(path, lines.join("\n"));
  return { status: "removed", entry };
}

export type InvalidateResult =
  | { status: "invalidated"; entry: MemoryEntry }
  | { status: "already_invalid"; entry: MemoryEntry }
  | { status: "not_found" }
  | { status: "ambiguous"; matches: MemoryEntry[] };

/** T78 — invalidate, never delete. Rewrites the line in place with `invalid=`. */
export function invalidateMemoryEntry(
  path: string,
  idOrMatch: string,
  opts: { reason?: string; by?: string; now?: Date } = {},
): InvalidateResult {
  if (!existsSync(path)) return { status: "not_found" };
  return withFileLock(path, () => invalidateLocked(path, idOrMatch, opts));
}

function invalidateLocked(path: string, idOrMatch: string, opts: { reason?: string; by?: string; now?: Date }): InvalidateResult {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries = parseMemoryEntries(raw);

  const byId = entries.filter((e) => e.id === idOrMatch);
  const matches = byId.length > 0 ? byId : entries.filter((e) => e.text.includes(idOrMatch));
  if (matches.length === 0) return { status: "not_found" };
  if (matches.length > 1) return { status: "ambiguous", matches };

  const entry = matches[0]!;
  if (entry.meta.invalid) return { status: "already_invalid", entry };

  const now = opts.now ?? new Date();
  const meta: MemoryMeta = {
    ...entry.meta,
    invalid: now.toISOString().slice(0, 10),
    ...(opts.by ? { by: opts.by } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
  lines[entry.lineIndex] = renderMemoryEntry(entry.id, entry.text, meta);
  writeFileAtomic(path, lines.join("\n"));
  return { status: "invalidated", entry: { ...entry, meta } };
}
