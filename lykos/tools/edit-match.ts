// T168 (ADR-0031) — exact text replacement for `edit`: Engine's matching, plus `replaceAll`.
//
// **Provenance.** `normalizeForFuzzyMatch`, `fuzzyFindText`, the replacement
// planner, the `normalizeToLF` /
// `restoreLineEndings` / `detectLineEnding` trio and every error sentence are a
// port of `dist/core/tools/edit-diff.js` in `@lykos/coding-agent`
// 0.84.3 (MIT, Mario Zechner; the package ships no LICENSE file, its
// `package.json` says `"license": "MIT"`). Engine does not export any of them — it
// exports only `generateDiffString` and `generateUnifiedPatch` — and
// "translate at the boundary, never patch Engine" (AGENTS.md rule 7) rules out
// importing from `dist/`, so this is a copy. The copy exists so that `edit` can
// carry one thing Engine's does not (`replaceAll`) while behaving identically to it
// in every other case; `edit-match.test.ts` pins that behaviour case by case.
// When Engine is upgraded, diff this file against its `edit-diff.js` first.
//
// **What is Lykos's own.** A fuzzy match replaces only what it matched (Engine rewrites the lines it touches in
// normalized form), every untouched line keeps its own ending, and the `replaceAll` flag with the rules around it:
//
// - An entry with `replaceAll` is matched EXACTLY, with no fuzzy fallback.
//   Fuzzy matching decides which text the model meant when it mis-transcribed
//   whitespace or a quote; a rename has no such doubt, and "every occurrence"
//   of text that is only approximately there is not a thing the tool can say
//   truthfully.
// - Zero exact occurrences is an error, never a quiet no-op.
// - Every occurrence is a separate replacement, so the overlap rule applies to
//   it against every other entry exactly as it does between Engine's entries.
// - A call cannot mix a `replaceAll` entry with an entry that needed the fuzzy
//   fallback. Fuzzy matching runs the whole file through
//   `normalizeForFuzzyMatch`, which is not length-preserving, so a position an
//   exact scan finds in the original file is not a position in the normalized
//   one, and translating between the two would be a guess. The call is
//   refused with an instruction to split it; nothing is written.

export type LineEnding = "\n" | "\r\n";

/** One replacement as the model sent it. */
export interface TextEdit {
  oldText: string;
  newText: string;
  /** Replace every exact occurrence of `oldText`, not one unique one. */
  replaceAll?: boolean;
}

export function detectLineEnding(content: string): LineEnding {
  const crlfIdx = content.indexOf("\r\n");
  const lfIdx = content.indexOf("\n");
  if (lfIdx === -1) return "\n";
  if (crlfIdx === -1) return "\n";
  return crlfIdx < lfIdx ? "\r\n" : "\n";
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreLineEndings(text: string, ending: LineEnding): string {
  return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

/** Split a leading UTF-8 byte order mark from decoded text. Engine's `splitBom`, which it does not export. */
export function splitBom(content: string): { bom: string; text: string } {
  return content.startsWith("﻿") ? { bom: "﻿", text: content.slice(1) } : { bom: "", text: content };
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * trailing whitespace stripped per line, smart quotes to ASCII, Unicode
 * dashes to a hyphen, special Unicode spaces to a regular space. Leading
 * indentation is NOT normalized, so a tab reproduced as spaces still misses.
 */
export function normalizeForFuzzyMatch(text: string): string {
  return (
    text
      .normalize("NFKC")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .replace(/[‘’‚‛]/g, "'")
      .replace(/[“”„‟]/g, '"')
      .replace(/[‐‑‒–—―−]/g, "-")
      .replace(/[  -   　]/g, " ")
  );
}

interface Span {
  start: number;
  end: number;
}

interface Replacement {
  /** Index into the call's `edits[]`, for error messages. */
  editIndex: number;
  matchIndex: number;
  matchLength: number;
  newText: string;
}

function splitLinesWithEndings(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function getLineSpans(content: string): Span[] {
  let offset = 0;
  return splitLinesWithEndings(content).map((line) => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

function applyReplacements(content: string, replacements: readonly Replacement[]): string {
  let result = content;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const replacement = replacements[i]!;
    const { matchIndex, matchLength } = replacement;
    result = result.substring(0, matchIndex) + replacement.newText + result.substring(matchIndex + matchLength);
  }
  return result;
}

interface Cluster {
  /** Offsets in the normalized line. */
  at: number;
  length: number;
  /** Offsets in the original line. */
  from: number;
  to: number;
}

/** One line's characters, each with its normalized place. Conjoining Hangul jamo and
 * half-width voice marks fold with what they follow. Undefined when the line folds across characters any other way. */
function lineClusters(original: string, normalized: string): Cluster[] | undefined {
  const clusters: Cluster[] = [];
  let folded = "";
  for (const m of original.matchAll(/[\uAC00-\uD7A3]?[\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF]+|\P{M}[\p{M}\uFF9E\uFF9F]*|\p{M}+/gu)) {
    const text = m[0].normalize("NFKC");
    clusters.push({ at: folded.length, length: text.length, from: m.index, to: m.index + m[0].length });
    folded += text;
  }
  // The later folds (quotes, dashes, spaces) replace one unit with one, so only NFKC can move an offset.
  return folded.startsWith(original.normalize("NFKC").trimEnd()) && normalized.length <= folded.length ? clusters : undefined;
}

/**
 * Where a span of the normalized text sits in the original, so a fuzzy edit replaces what it matched and leaves the
 * rest of the line's quotes, dashes and trailing spaces alone. A span that starts or ends inside a character the fold
 * made longer (`ﬁ`) takes the whole character.
 */
function toOriginal(original: string, normalized: string, replacements: readonly Replacement[]): Replacement[] {
  const originalLines = getLineSpans(original);
  const normalizedLines = getLineSpans(normalized);
  // A last line of spaces alone is gone from the normalized text: nothing matched in it, and it stays.
  const blankLast = originalLines.length === normalizedLines.length + 1 && (normalized === "" || normalized.endsWith("\n")) ? originalLines.at(-1) : undefined;
  if (originalLines.length !== normalizedLines.length && blankLast === undefined) {
    throw new Error("Cannot place the match in the file: copy the text exactly as the file has it.");
  }
  const place = (offset: number, end: boolean): number => {
    if (offset >= normalized.length) {
      if (blankLast !== undefined) return blankLast.start;
      const last = normalizedLines.at(-1);
      if (last === undefined || normalized.endsWith("\n")) return original.length;
    }
    let index = normalizedLines.findIndex((l) => offset >= l.start && offset < l.end);
    if (index === -1) index = normalizedLines.length - 1;
    const from = normalizedLines[index]!;
    const to = originalLines[index]!;
    const within = offset - from.start;
    if (within === 0) return to.start;
    const line = original.slice(to.start, to.end).replace(/\n$/, "");
    const clusters = lineClusters(line, normalized.slice(from.start, from.end).replace(/\n$/, ""));
    // Taking the whole line instead would delete the rest of it.
    if (clusters === undefined) throw new Error("Cannot place the match on its line: copy the line's text exactly as the file has it.");
    // An end sits after the last character it covers; a start before the first.
    const hit = end
      ? clusters.find((c) => c.at < within && within <= c.at + c.length)
      : clusters.find((c) => c.at <= within && within < c.at + c.length);
    return hit === undefined ? to.start + line.length : to.start + (end ? hit.to : hit.from);
  };
  return replacements.map((r) => {
    const start = place(r.matchIndex, false);
    const end = r.matchLength === 0 ? start : place(r.matchIndex + r.matchLength, true);
    return { ...r, matchIndex: start, matchLength: end - start };
  });
}

/**
 * The replacements made on the file's own text, whose line endings `normalizeToLF` folded for matching: every line an
 * edit does not touch keeps its ending, a lone `\r` included. New text takes the ending of the lines it replaces, else
 * of the line it is on, else the file's first.
 */
function applyToRaw(raw: string, replacements: readonly Replacement[]): string {
  const fallback = detectLineEnding(raw);
  let result = "";
  let copied = 0;
  let at = 0;
  let normalized = 0;
  const seek = (target: number): number => {
    for (; normalized < target; normalized += 1) at += raw[at] === "\r" && raw[at + 1] === "\n" ? 2 : 1;
    return at;
  };
  for (const r of replacements) {
    const start = seek(r.matchIndex);
    const end = seek(r.matchIndex + r.matchLength);
    const ending = /\r?\n/.exec(raw.slice(start, end))?.[0] ?? /\r?\n/.exec(raw.slice(end))?.[0] ?? fallback;
    result += raw.slice(copied, start) + restoreLineEndings(r.newText, ending === "\r\n" ? "\r\n" : "\n");
    copied = end;
  }
  return result + raw.slice(copied);
}

/** The bytes of a text file as text, or undefined when they are not UTF-8: writing them back would lose them. */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function notUtf8Message(path: string): string {
  return `${path} is not UTF-8 text, so editing it here would corrupt it. Nothing was written. Convert it, or change it with a program that knows its encoding.`;
}

interface FuzzyMatch {
  found: boolean;
  index: number;
  matchLength: number;
  usedFuzzyMatch: boolean;
}

/** Find `oldText` in `content`, trying an exact match first and then a match in fuzzy-normalized space. */
export function fuzzyFindText(content: string, oldText: string): FuzzyMatch {
  const exactIndex = content.indexOf(oldText);
  if (exactIndex !== -1) {
    return { found: true, index: exactIndex, matchLength: oldText.length, usedFuzzyMatch: false };
  }
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);
  if (fuzzyIndex === -1) return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false };
  // Offsets are in normalized space; the caller works in normalized content.
  return { found: true, index: fuzzyIndex, matchLength: fuzzyOldText.length, usedFuzzyMatch: true };
}

/**
 * Engine counts occurrences in fuzzy-normalized space even when the match itself
 * was exact, so a text that occurs once exactly and once with different
 * trailing whitespace is "not unique". Kept, because the two tools must agree.
 */
function countOccurrences(content: string, oldText: string): number {
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  return fuzzyContent.split(fuzzyOldText).length - 1;
}

/** Every non-overlapping exact occurrence of `needle`, left to right. `needle` is never empty here. */
function exactOccurrences(content: string, needle: string): number[] {
  const found: number[] = [];
  let from = 0;
  for (;;) {
    const at = content.indexOf(needle, from);
    if (at === -1) return found;
    found.push(at);
    from = at + needle.length;
  }
}

// The leading words of three failures, shared with `tools/edit-failure.ts` so the
// classifier `lykos show` uses matches the very strings thrown here rather than
// a second copy of them. The classifier's tests also drive the real errors.
/** A single-edit call's not-found error opens with this, then the path. */
export const NOT_FOUND_SINGLE_PREFIX = "Could not find the exact text in ";
/** A multi-edit call's not-found error opens with this, then the index. */
export const NOT_FOUND_MULTI_PREFIX = "Could not find edits[";
/** Between the two indices (and before the path) in an overlap error. */
export const OVERLAP_MARKER = " overlap in ";
/** Opens a not-unique error: `Found 3 occurrences of ...`. */
export function occurrencesPrefix(occurrences: number): string {
  return `Found ${occurrences} occurrences of `;
}

function notFoundError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `${NOT_FOUND_SINGLE_PREFIX}${path}. The old text must match exactly including all whitespace and newlines.`,
    );
  }
  return new Error(
    `${NOT_FOUND_MULTI_PREFIX}${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
  );
}

function duplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `${occurrencesPrefix(occurrences)}the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
    );
  }
  return new Error(
    `${occurrencesPrefix(occurrences)}edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
  );
}

function emptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) return new Error(`oldText must not be empty in ${path}.`);
  return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function noChangeError(path: string, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
    );
  }
  return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/** Lykos's own: a `replaceAll` entry whose text is not in the file exactly. Engine's sentence, plus the reason there is no fuzzy retry. */
function replaceAllNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
  const base = notFoundError(path, editIndex, totalEdits).message;
  return new Error(`${base} replaceAll matches exact text only, with no whitespace or quote folding.`);
}

export interface AppliedEdits {
  /** The LF-normalized original, which `generateDiffString` compares `newContent` to. */
  baseContent: string;
  newContent: string;
  /** Replacements made, counting every occurrence a `replaceAll` entry hit. */
  replacements: number;
  /** Occurrences hit per entry, in `edits[]` order: 1 for a plain entry. */
  perEdit: number[];
  /** Whether any entry carried `replaceAll`, which is what changes the shape of the result sentence. */
  anyReplaceAll: boolean;
  /** Makes the same replacements on the text `normalizeToLF` was given, keeping its line endings. */
  applyTo: (raw: string) => string;
}

/**
 * Apply one or more replacements to LF-normalized content. Every entry is
 * matched against the same original content, and the replacements are then
 * applied back to front so offsets stay stable. If a plain entry needed the
 * fuzzy fallback, the operation runs in fuzzy-normalized space and each match
 * is then placed in the original, so text outside it keeps its bytes.
 */
export function applyEditsToNormalizedContent(
  normalizedContent: string,
  edits: readonly TextEdit[],
  path: string,
): AppliedEdits {
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
    replaceAll: edit.replaceAll === true,
  }));
  const total = normalizedEdits.length;

  for (let i = 0; i < total; i++) {
    if (normalizedEdits[i]!.oldText.length === 0) throw emptyOldTextError(path, i, total);
  }

  const initialMatches = normalizedEdits.map((edit) => (edit.replaceAll ? undefined : fuzzyFindText(normalizedContent, edit.oldText)));
  const usedFuzzyMatch = initialMatches.some((match) => match?.usedFuzzyMatch === true);
  const anyReplaceAll = normalizedEdits.some((edit) => edit.replaceAll);
  if (usedFuzzyMatch && anyReplaceAll) {
    const fuzzyIndex = initialMatches.findIndex((match) => match?.usedFuzzyMatch === true);
    throw new Error(
      `edits[${fuzzyIndex}] in ${path} only matches after whitespace or quote folding, and a call cannot mix that with a replaceAll edit. ` +
        `Copy edits[${fuzzyIndex}].oldText exactly as it appears in the file, or send the replaceAll edit in its own call. Nothing was written.`,
    );
  }
  const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;

  const matched: Replacement[] = [];
  const perEdit: number[] = [];
  for (let i = 0; i < total; i++) {
    const edit = normalizedEdits[i]!;
    if (edit.replaceAll) {
      const at = exactOccurrences(replacementBaseContent, edit.oldText);
      if (at.length === 0) throw replaceAllNotFoundError(path, i, total);
      for (const matchIndex of at) {
        matched.push({ editIndex: i, matchIndex, matchLength: edit.oldText.length, newText: edit.newText });
      }
      perEdit.push(at.length);
      continue;
    }
    const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText);
    if (!matchResult.found) throw notFoundError(path, i, total);
    const occurrences = countOccurrences(replacementBaseContent, edit.oldText);
    if (occurrences > 1) throw duplicateError(path, i, total, occurrences);
    matched.push({ editIndex: i, matchIndex: matchResult.index, matchLength: matchResult.matchLength, newText: edit.newText });
    perEdit.push(1);
  }

  matched.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matched.length; i++) {
    const previous = matched[i - 1]!;
    const current = matched[i]!;
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits[${previous.editIndex}] and edits[${current.editIndex}]${OVERLAP_MARKER}${path}. Merge them into one edit or target disjoint regions.`,
      );
    }
  }

  const baseContent = normalizedContent;
  const placed = usedFuzzyMatch ? toOriginal(normalizedContent, replacementBaseContent, matched) : matched;
  const newContent = applyReplacements(normalizedContent, placed);
  if (baseContent === newContent) throw noChangeError(path, total);

  return { baseContent, newContent, replacements: matched.length, perEdit, anyReplaceAll, applyTo: (raw) => applyToRaw(raw, placed) };
}

// ---------------------------------------------------------------------------
// Argument shapes
// ---------------------------------------------------------------------------

function isSingleEditInput(value: unknown): value is { oldText: string; newText: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Record<string, unknown>;
  return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

const OLD_STRING_KEYS = ["old_string", "new_string", "replace_all"] as const;

/**
 * Engine's `prepareEditArguments`, extended with the `old_string` argument shape
 * (ADR-0031 decision 10).
 *
 * Engine's repairs, verbatim in effect: `edits` sent as a JSON string, `edits` sent
 * as one edit object rather than an array, and a top-level `oldText`/`newText`
 * pair folded into `edits`. Lykos's: top-level `old_string` / `new_string` /
 * `replace_all` becomes ONE `edits[]` entry, and `file_path` (another
 * name for `path`) fills `path` when `path` is absent.
 *
 * The schema the model is shown never changes — this runs between the model's
 * arguments and the validator, so a model that has been trained on the
 * `old_string` shape and sends it gets the edit it asked for, and one that
 * reads the schema sends `edits[]`.
 *
 * Mixing the two shapes throws. Folding one into the other would be a guess
 * about which the model meant, and an edit applied on a guess is the one
 * failure a retry cannot undo.
 */
export function prepareEditArguments(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const args = input as Record<string, unknown>;

  const claudeKeys = OLD_STRING_KEYS.filter((k) => args[k] !== undefined);
  if (claudeKeys.length > 0) {
    const engineKeys = ["edits", "oldText", "newText"].filter((k) => args[k] !== undefined);
    if (engineKeys.length > 0) {
      throw new Error(
        `edit was given both the old_string shape (${claudeKeys.join(", ")}) and the edits[] shape (${engineKeys.join(", ")}). ` +
          `Use one: either { path, edits: [{ oldText, newText, replaceAll? }] } or { path, old_string, new_string, replace_all? }.`,
      );
    }
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
      throw new Error("edit needs both old_string and new_string as strings when it is given the old_string shape.");
    }
    if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") {
      throw new Error("edit's replace_all must be true or false.");
    }
    const { old_string, new_string, replace_all, ...rest } = args;
    const entry: Record<string, unknown> = { oldText: old_string, newText: new_string };
    if (replace_all === true) entry.replaceAll = true;
    const out: Record<string, unknown> = { ...rest, edits: [entry] };
    if (out.path === undefined && typeof out.file_path === "string") {
      out.path = out.file_path;
      delete out.file_path;
    }
    return out;
  }

  // Some models send edits as a JSON string instead of an array, or a single
  // edit object instead of a one-element array.
  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEditInput(parsed)) args.edits = [parsed];
    } catch {
      // Left as it was; the validator reports it.
    }
  } else if (isSingleEditInput(args.edits)) {
    args.edits = [args.edits];
  }

  const legacy = args as { oldText?: unknown; newText?: unknown; edits?: unknown };
  if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") return args;
  const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
  edits.push({ oldText: legacy.oldText, newText: legacy.newText });
  const { oldText: _oldText, newText: _newText, ...rest } = legacy as Record<string, unknown>;
  return { ...rest, edits };
}
