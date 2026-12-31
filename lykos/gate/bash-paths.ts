// T212 (issue #68, ADR-0042) — path rules reach file commands in bash and powershell.

import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { EXPLORER_COMMANDS, parseGitCommand, splitShellSegments, tokenizeSegment } from "../loop/exploration.js";
import { decidePath, type PathAccess, type PathContext, type PathRule } from "./path-rules.js";

export interface CommandPathAccess {
  path: string;
  access: PathAccess;
}

export interface CommandPathsDecision {
  decision: "allow" | "ask" | "deny";
  rule?: string;
  reason?: string;
  protected?: boolean;
  covered: boolean;
}

const HARMLESS_TARGETS: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/zero",
  "/dev/stdin",
  "nul",
  "NUL",
]);

const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "time",
  "nohup",
  "command",
  "nice",
  "stdbuf",
  "env",
]);

/**
 * Cuts a line at an unquoted `#` that starts a word (after whitespace, the start of the line or
 * a command separator). `a#b`, `$#` and `${#x}` are not comments. A backslash escapes for bash
 * (outside quotes and inside double quotes) and is literal for PowerShell; the line is cut under
 * both readings and the longer result kept, so a `#` either shell sees inside a string never hides
 * what follows. A quote that never closes keeps the rest of the line.
 */
function stripComment(line: string, open: OpenQuotes): string {
  const bash = stripCommentAs(line, false, open.bash);
  const literal = stripCommentAs(line, true, open.literal);
  open.bash = bash.quote;
  open.literal = literal.quote;
  return bash.text.length >= literal.text.length ? bash.text : literal.text;
}

type Quote = '"' | "'" | null;

/** The quote each reading has open where a line starts: a string can span lines, and a `#` in it is no comment. */
interface OpenQuotes {
  bash: Quote;
  literal: Quote;
}

function stripCommentAs(line: string, literal: boolean, open: Quote): { text: string; quote: Quote } {
  let quote = open;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && !literal && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch as '"' | "'";
      continue;
    }
    if (ch === "#") {
      const prev = i === 0 ? " " : line[i - 1]!;
      if (/[\s;|&(]/.test(prev)) return { text: line.slice(0, i), quote };
    }
  }
  return { text: line, quote };
}

/**
 * Strips heredoc bodies from multi-line commands so that text within a heredoc body
 * is never scanned as shell commands (T212, Ruling 6).
 */
function stripHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/);
  const outLines: string[] = [];
  const pendingDelims: Array<{ delim: string; stripTabs: boolean }> = [];
  const open: OpenQuotes = { bash: null, literal: null };

  for (let line of lines) {
    if (pendingDelims.length > 0) {
      const top = pendingDelims[0]!;
      const checkLine = top.stripTabs ? line.replace(/^\t+/, "") : line;
      if (checkLine.trimEnd() === top.delim) {
        pendingDelims.shift();
      }
      // Heredoc body lines (and the delimiter line) are data, not commands.
      continue;
    }

    // A comment runs to the end of the line and names nothing (`# see <<TAG` is not a heredoc,
    // `cat a # .env` does not read .env).
    const startQuote = open.bash;
    const code = stripComment(line, open);
    outLines.push(code);
    line = code;

    // Look for heredoc operators on this line: << or <<-
    // Ignore <<< (here-strings), << inside quotes and << in arithmetic.
    let quote: Quote = startQuote;
    let i = 0;
    while (i < line.length) {
      const ch = line[i]!;
      if (quote) {
        if (ch === quote) quote = null;
        else if (quote === '"' && ch === "\\" && i + 1 < line.length) i += 1;
        i += 1;
        continue;
      }
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch as '"' | "'";
        i += 1;
        continue;
      }

      // Arithmetic: `((...))` and `$((...))` hold shifts, not heredocs. Skip to the closing `))`.
      if (ch === "(" && line[i + 1] === "(") {
        const close = line.indexOf("))", i + 2);
        i = close === -1 ? line.length : close + 2;
        continue;
      }

      // Check for << (and not <<<)
      if (ch === "<" && line[i + 1] === "<") {
        if (line[i + 2] === "<") {
          // <<< here-string, skip past it
          i += 3;
          continue;
        }
        i += 2;
        let stripTabs = false;
        if (line[i] === "-") {
          stripTabs = true;
          i += 1;
        }
        while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
        let delim = "";
        let delimQuote: '"' | "'" | null = null;
        if (line[i] === "'" || line[i] === '"') {
          delimQuote = line[i] as '"' | "'";
          i += 1;
          while (i < line.length && line[i] !== delimQuote) {
            delim += line[i]!;
            i += 1;
          }
          if (i < line.length) i += 1;
        } else {
          while (
            i < line.length &&
            line[i] !== " " &&
            line[i] !== "\t" &&
            line[i] !== ";" &&
            line[i] !== "&" &&
            line[i] !== "|" &&
            line[i] !== ">" &&
            line[i] !== "<"
          ) {
            delim += line[i]!;
            i += 1;
          }
        }
        if (delim.length > 0) {
          pendingDelims.push({ delim, stripTabs });
        }
        continue;
      }

      i += 1;
    }
  }

  return outLines.join("\n");
}

function consumeShellToken(segment: string, start: number, literal = false): [string, number] {
  let token = "";
  let quote: '"' | "'" | null = null;
  let i = start;

  while (i < segment.length) {
    const ch = segment[i]!;

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && !literal && i + 1 < segment.length) {
        token += segment[i + 1]!;
        i += 1;
      } else {
        token += ch;
      }
      i += 1;
      continue;
    }

    if (ch === "\\" && !literal) {
      if (i + 1 < segment.length) {
        token += segment[i + 1]!;
        i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch as '"' | "'";
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === ">" || ch === "<" || ch === "|" || ch === "&" || ch === ";") {
      break;
    }

    token += ch;
    i += 1;
  }

  return [token, i];
}

function extractRedirectsAndCleanSegment(segment: string, literal = false): {
  cleanedSegment: string;
  redirects: CommandPathAccess[];
} {
  const redirects: CommandPathAccess[] = [];
  let cleaned = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;

    if (quote) {
      cleaned += ch;
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && !literal && i + 1 < segment.length) {
        cleaned += segment[i + 1]!;
        i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === "\\" && !literal) {
      cleaned += ch;
      if (i + 1 < segment.length) {
        cleaned += segment[i + 1]!;
        i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch as '"' | "'";
      cleaned += ch;
      i += 1;
      continue;
    }

    // Check here-strings: <<< (Ruling 6: a here-string is not a path)
    if (ch === "<" && segment[i + 1] === "<" && segment[i + 2] === "<") {
      i += 3;
      while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i += 1;
      const [_, nextI] = consumeShellToken(segment, i, literal);
      i = nextI;
      continue;
    }

    // Check heredoc operators: << or <<-
    if (ch === "<" && segment[i + 1] === "<") {
      i += 2;
      if (segment[i] === "-") i += 1;
      while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i += 1;
      const [_, nextI] = consumeShellToken(segment, i, literal);
      i = nextI;
      continue;
    }

    // Check redirect operators: > or <
    if (ch === ">" || ch === "<") {
      // Look back in `cleaned` for attached file descriptor or `&`: e.g. 2>, 1>, &>
      // Only a bare number (or `&`) directly before the operator is a descriptor; the digits
      // that end a filename (`.env2>out`) belong to the word.
      let j = cleaned.length - 1;
      while (j >= 0 && cleaned[j]! >= "0" && cleaned[j]! <= "9") j -= 1;
      const digits = j < cleaned.length - 1;
      if (!digits && j >= 0 && cleaned[j] === "&") j -= 1;
      const wordStart = j < 0 || cleaned[j] === " " || cleaned[j] === "\t";
      if ((digits || j < cleaned.length - 1) && wordStart) cleaned = cleaned.slice(0, j + 1);

      let op = ch;
      i += 1;
      if (op === ">" && segment[i] === ">") {
        op = ">>";
        i += 1;
      }

      while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i += 1;

      // `>&N` / `>&-` duplicate or close a descriptor and name no path; `>&file` writes the file.
      let dup = false;
      if (op !== "<" && segment[i] === "&") {
        dup = true;
        i += 1;
      }
      const [target, nextI] = consumeShellToken(segment, i, literal);
      i = nextI;

      if (dup && /^(\d+|-)$/.test(target)) {
        continue;
      }

      // Harmless targets (/dev/null, etc.) contribute nothing
      if (HARMLESS_TARGETS.has(target)) {
        continue;
      }

      if (target.length > 0) {
        redirects.push({
          path: target,
          access: op === "<" ? "read" : "write",
        });
      }

      continue;
    }

    cleaned += ch;
    i += 1;
  }

  return { cleanedSegment: cleaned, redirects };
}

function unwrapCommandTokens(tokens: readonly string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1;
      continue;
    }
    const base = basename(tok).toLowerCase().replace(/\.exe$/, "");
    if (TRANSPARENT_WRAPPERS.has(base)) {
      i += 1;
      // Its options, and a number one of them takes (`nice -n 10`).
      while (i < tokens.length && /^(?:-|\d+$)/.test(tokens[i]!)) {
        i += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/**
 * Splits a segment into words with a backslash kept as an ordinary character (PowerShell, and
 * a Windows path typed into any shell). Quotes group; a PowerShell backtick escapes the next
 * character outside single quotes.
 */
function tokenizeLiteral(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "`" && i + 1 < segment.length) {
        i += 1;
        current += segment[i]!;
      } else current += ch;
      continue;
    }
    if (ch === "`" && i + 1 < segment.length) {
      i += 1;
      current += segment[i]!;
      started = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch as '"' | "'";
      started = true;
    } else if (ch === " " || ch === "\t") {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) tokens.push(current);
  return tokens;
}

/**
 * Extracts paths named by recognized file commands in bash and powershell,
 * as well as `>`, `>>`, and `<` redirect targets.
 *
 * A segment that contains a backslash is read twice: once as bash (backslash escapes) and once
 * with the backslash literal, because PowerShell and a Windows path use it as a separator and the
 * scanner does not know which shell will run the command. Both readings are checked.
 */
export function commandPathAccesses(command: string): CommandPathAccess[] {
  return scanCommand(command)
    .filter((a) => !a.folder)
    .map(({ path, access }) => ({ path, access }));
}

interface ScannedAccess extends CommandPathAccess {
  /** The path cannot be worked out from the text (a glob to write to, a variable, an unknown option): ask. */
  unsure?: boolean;
  /** A folder `cd` goes to, which the command does not name as a file. */
  folder?: boolean;
  /** Read by PowerShell, whose `*` matches names that start with a dot. */
  dotfiles?: boolean;
}

/** More folders than this in one line, and where its paths lie is not worked out. */
const MAX_FOLDERS = 16;

/**
 * The paths a command names, each from the folder the line is in by then. After `cd a && …` that is `a`. After a `cd`
 * that may have failed, or ran in a subshell, both folders count, so a path is judged from each.
 */
function scanCommand(command: string): ScannedAccess[] {
  const stripped = stripHeredocBodies(command);
  const accesses: ScannedAccess[] = [];
  // "" is the session's own folder.
  let folders = [""];
  // The part of the line not read yet, while it is only `cd x &&` one after another.
  let rest: string | undefined = stripped.trimStart();

  for (const seg of splitShellSegments(stripped)) {
    const targets = folderTargets(seg);
    if (targets === undefined) rest = undefined;
    else {
      const after: string | undefined = rest?.startsWith(seg) ? rest.slice(seg.length).trimStart() : undefined;
      const certain: boolean = after?.startsWith("&&") === true && targets.length === 1;
      rest = certain ? after!.slice(2).trimStart() : undefined;
      const next: string[] = [];
      for (const target of targets) {
        if (target === undefined || isUnsurePath(target) || folders.length > MAX_FOLDERS) {
          accesses.push({ path: target ?? "-", access: "read", unsure: true, folder: true });
        } else next.push(...folders.map((folder) => inFolder(folder, target)));
      }
      accesses.push(...next.map((path) => ({ path, access: "read" as const, folder: true })));
      folders = [...new Set(certain && next.length > 0 ? next : [...folders, ...next])];
      continue;
    }
    const own: ScannedAccess[] = [];
    scanSegment(seg, false, own);
    if (seg.includes("\\")) scanSegment(seg, true, own);
    for (const a of own) accesses.push(...folders.map((folder) => ({ ...a, path: inFolder(folder, a.path) })));
  }

  const seen = new Set<string>();
  return accesses.filter((a) => {
    // `false` is a reading of its own: an `mv` into a folder says it of a glob that a redirect may still write to.
    const key = `${a.access}\0${a.unsure}\0${a.folder === true}\0${a.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const FOLDER_COMMANDS: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);

/** Where a segment that changes the folder goes, in each reading of its backslashes; undefined in the list when unknown. */
function folderTargets(seg: string): (string | undefined)[] | undefined {
  const readings = [tokenizeSegment(seg), ...(seg.includes("\\") ? [tokenizeLiteral(seg)] : [])].map((t) => unwrapCommandTokens(t));
  const head = readings[0]![0]?.toLowerCase();
  if (head === "popd" || head === "pop-location") return [undefined];
  if (head === undefined || !FOLDER_COMMANDS.has(head)) return undefined;
  const targets = readings.map((tokens) => {
    const target = tokens.slice(1).find((t) => t === "-" || !t.startsWith("-"));
    // Bare `cd` goes home; `cd -` and `pushd +1` go somewhere the line does not say.
    if (target === undefined) return head === "cd" ? "~" : undefined;
    return target === "-" || target.startsWith("+") ? undefined : target;
  });
  return [...new Set(targets)];
}

function inFolder(folder: string, path: string): string {
  if (folder === "" || /^(?:[\\/~]|[A-Za-z]:|\$HOME\b|\$\{HOME\})/.test(path)) return path;
  return `${folder.replace(/[\\/]+$/, "")}/${path}`;
}

/** True when the shell turns this word into another path (a glob, a variable, `~user`). */
function isUnsurePath(path: string): boolean {
  return /[*?[\]{}$`]|^~[^\\/]/.test(path.replace(/^\$(?:HOME\b|\{HOME\})/, ""));
}

/** `a{b,c}` to `ab` and `ac`. A form it does not read keeps its braces, and is then unsure. */
function expandBraces(word: string): string[] {
  const m = /^([^{}]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(word);
  return m === null ? [word] : m[2]!.split(",").flatMap((part) => expandBraces(`${m[1]}${part}${m[3]}`));
}

/** The words `${name:-word}` can stand for, when it holds one: `cat ${x:-.env}` reads `.env`. */
function parameterWords(word: string): string[] {
  const m = /^(.*)\$\{\w+:?[-=+]([^{}]*)\}(.*)$/s.exec(word);
  return m === null ? [word] : [word, ...parameterWords(`${m[1]}${m[2]}${m[3]}`)];
}

/** The words the shell may hand a command that reads files: braces and default values written out. */
function readWords(words: readonly string[]): string[] {
  return words.flatMap(expandBraces).flatMap(parameterWords);
}

/** Folders read for one glob, and names looked at, before its matches count as unknown. */
const MAX_GLOB_FOLDERS = 200;
const MAX_GLOB_NAMES = 20_000;

/** One part of a glob as a pattern over file names; undefined for a form it does not read (`[!a]` it does). */
function globPart(part: string, dotfiles: boolean): RegExp | undefined {
  let source = dotfiles || part.startsWith(".") ? "" : "(?!\\.)";
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i]!;
    if (ch === "*") source += ".*";
    else if (ch === "?") source += ".";
    else if (ch === "[") {
      const end = part.indexOf("]", i + 2);
      if (end === -1) source += "\\[";
      else {
        const body = part.slice(i + 1, end);
        // `[[:alpha:]]` and escapes are not read.
        if (/[[\\]/.test(body)) return undefined;
        source += `[${body.replace(/^[!^]/, "^")}]`;
        i = end;
      }
    } else source += ch.replace(/[\\^$.|+(){}\]]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`, process.platform === "win32" ? "is" : "s");
  } catch {
    return undefined;
  }
}

/**
 * The files a glob names now, or undefined when that cannot be said. `cat .en*` reads `.env`, which no rule sees in
 * the word as written.
 */
function globMatches(path: string, cwd: string, dotfiles: boolean): string[] | undefined {
  const full = path.replace(/\\/g, "/");
  const parts = (/^(?:\/|[A-Za-z]:\/)/.test(full) ? full : `${cwd.replace(/[\\/]+$/, "").replace(/\\/g, "/")}/${full}`).split("/");
  const first = parts.findIndex((p) => /[*?[]/.test(p));
  if (first === -1) return [];
  let found = [parts.slice(0, first).join("/")];
  let folders = 0;
  let names = 0;
  for (const part of parts.slice(first)) {
    if (part === "") continue;
    if (!/[*?[]/.test(part)) {
      found = found.map((f) => `${f}/${part}`);
      continue;
    }
    const pattern = globPart(part, dotfiles);
    if (pattern === undefined) return undefined;
    const next: string[] = [];
    for (const folder of found) {
      if ((folders += 1) > MAX_GLOB_FOLDERS) return undefined;
      let entries: string[];
      try {
        entries = readdirSync(folder === "" || /^[A-Za-z]:$/.test(folder) ? `${folder}/` : folder);
      } catch {
        continue;
      }
      if ((names += entries.length) > MAX_GLOB_NAMES) return undefined;
      // `.` and `..` match `.*` too, and name no file a reader prints.
      for (const name of entries) if (pattern.test(name)) next.push(`${folder}/${name}`);
    }
    found = next;
  }
  return found;
}

/** Commands whose first operand is a pattern or a program, not a file, unless an option already gave it. */
const PATTERN_FIRST: ReadonlyMap<string, RegExp> = new Map([
  ...["grep", "egrep", "fgrep", "rg", "ripgrep", "ag"].map((c) => [c, /^(?:-[^-]*[ef]|--regexp|--file)/] as const),
  ["awk", /^(?:-f|--file)/] as const,
  ["jq", /^(?:-f|--from-file)/] as const,
]);

/** Options whose separate value is text, by command. Any other value is checked as a path, which errs toward asking. */
const TEXT_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ...["grep", "egrep", "fgrep"].map((c) => [c, ["-e", "--regexp", "--include", "--exclude", "--exclude-dir"]] as const),
  ...["rg", "ripgrep"].map((c) => [c, ["-e", "--regexp", "-g", "--glob", "--iglob", "-r", "--replace", "-t", "-T", "--type"]] as const),
]);

/** The operands of a command, with the values of `--option=value`; words after `--` are all operands. */
function readerOperands(head: string, args: readonly string[]): string[] {
  const out: string[] = [];
  const text = TEXT_OPTIONS.get(head) ?? [];
  const given = PATTERN_FIRST.get(head);
  let skip = given !== undefined && !args.some((a) => given.test(a));
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!ended && arg === "--") {
      ended = true;
      continue;
    }
    if (!ended && arg.startsWith("-")) {
      if (text.includes(arg)) i += 1;
      const eq = arg.indexOf("=");
      if (eq !== -1 && !text.includes(arg.slice(0, eq))) out.push(arg.slice(eq + 1));
      continue;
    }
    // A separate option value (`-A 3`) is not the pattern.
    if (skip && text.length > 0 && /^\d+$/.test(arg)) continue;
    if (skip) skip = false;
    else out.push(arg);
  }
  return out.filter((p) => p.length > 0 && !/^\d+$/.test(p));
}

function readerPaths(head: string, args: readonly string[]): string[] {
  if (head === "git") {
    const { subcommand, rest } = parseGitCommand(args);
    if (subcommand === undefined || !["show", "diff", "log", "blame", "grep", "cat-file"].includes(subcommand)) return [];
    // `HEAD:.env` names the file after the colon.
    return readerOperands(subcommand, rest).map((p) => p.replace(/^[^:\\/]{2,}:(?=.)/, ""));
  }
  if (head === "find" || head === "fd" || head === "fdfind") {
    // find: the starting points come before the first test. fd: after its pattern.
    const first = args.findIndex((a) => /^[-(!]/.test(a));
    return head === "find" ? args.slice(0, first === -1 ? undefined : first) : args.filter((a) => !a.startsWith("-")).slice(1);
  }
  return ["env", "printenv", "which", "whereis", "dirname", "basename"].includes(head) ? [] : readerOperands(head, args);
}

/** Long options that name no path. GNU takes any prefix of a long option, so one not spelled out here is unsure. */
const PLAIN_LONG_OPTIONS: ReadonlySet<string> = new Set([
  ...["--archive", "--force", "--interactive", "--link", "--no-clobber", "--no-dereference", "--dereference", "--parents", "--preserve", "--recursive"],
  ...["--reflink", "--remove-destination", "--sparse", "--strip-trailing-slashes", "--no-target-directory", "--update", "--verbose", "--backup"],
  ...["--no-create", "--mode", "--date", "--time", "--suffix"],
]);

/** `cp`, `mv`, `touch` and `mkdir`: what each reads and what it writes. */
function fileCommandPaths(head: string, words: readonly string[]): ScannedAccess[] {
  const args = readWords(words);
  const copies = head === "cp" || head === "mv";
  let unknown = false;
  const operands: string[] = [];
  /** `touch -r`: the file whose times are copied. */
  const references: string[] = [];
  let target: string | undefined;
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (ended || !arg.startsWith("-") || arg === "-") operands.push(arg);
    else if (arg === "--") ended = true;
    else if (arg.startsWith("--target-directory=")) target = arg.slice(arg.indexOf("=") + 1);
    else if (copies && (/^-[^-St]*t$/.test(arg) || arg === "--target-directory")) target = args[(i += 1)];
    else if (copies && /^-[^-St]*t./.test(arg)) target = arg.slice(arg.indexOf("t") + 1);
    else if ((head === "touch" && /^-[dt]$/.test(arg)) || (head === "mkdir" && arg === "-m") || (copies && arg === "-S")) i += 1;
    else if (head === "touch" && (arg === "-r" || arg === "--reference")) references.push(args[(i += 1)] ?? "");
    else if (head === "touch" && arg.startsWith("--reference=")) references.push(arg.slice("--reference=".length));
    else if (head === "touch" && /^-r./.test(arg)) references.push(arg.slice(2));
    else if (arg.startsWith("--") && !PLAIN_LONG_OPTIONS.has(arg.split("=", 1)[0]!)) unknown = true;
  }
  const write = (path: string): ScannedAccess => ({ path, access: "write", ...(isUnsurePath(path) ? { unsure: true } : {}) });
  const out: ScannedAccess[] = references.map((path) => ({ path, access: "read" }));
  if (!copies) out.push(...operands.map(write));
  else {
    const dest = target ?? (operands.length > 1 ? operands.pop() : undefined);
    for (const path of operands) {
      // A lone glob names its target too, and a variable can hold two words.
      const unsure = isUnsurePath(path) && (dest === undefined || /[${}`]/.test(path));
      out.push({ path, access: "read", ...(unsure ? { unsure } : {}) });
      // `mv` removes its source, so it writes it too.
      if (head === "mv") out.push({ ...write(path), ...(dest !== undefined && !unsure ? { unsure: false } : {}) });
    }
    if (dest !== undefined) {
      out.push(write(dest));
      // Into a folder the source keeps its name: `cp -r x/.git .` writes `.git`.
      for (const path of operands) {
        const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!;
        if (/^\.[^.]/.test(name)) out.push(write(inFolder(dest, name)));
      }
    }
  }
  if (unknown) out.push({ path: ".", access: "write", unsure: true });
  return out;
}

/** `( cat .env )`, `if cat .env`, `$x = Get-Content .env`: the words from the command on. */
function afterSyntax(tokens: string[]): string[] {
  let words = tokens;
  for (;;) {
    const head = words[0];
    if (head === undefined) return words;
    if (/^[({!]+$/.test(head) || /^(?:if|then|elif|else|while|until|do)$/.test(head)) words = unwrapCommandTokens(words.slice(1));
    else if (/^[({]+[^({]/.test(head)) words = unwrapCommandTokens([head.replace(/^[({]+/, ""), ...words.slice(1)]);
    else if (/^(?:\[[\w.[\]]+\])?\$[\w:]+$/.test(head) && /^\+?=$/.test(words[1] ?? "")) words = words.slice(2);
    else if (/^(?:\[[\w.[\]]+\])?\$[\w:]+=./.test(head)) words = [head.slice(head.indexOf("=") + 1), ...words.slice(1)];
    else return words;
  }
}

/** What a PowerShell cmdlet does with its first two operands, by its names and aliases. */
type Cmdlet = { first: PathAccess | "text"; second?: PathAccess; values: readonly string[] };
const READS: Cmdlet = { first: "read", values: ["totalcount", "head", "first", "tail", "last", "encoding", "delimiter", "filter", "include", "exclude", "readcount", "stream"] };
const WRITES: Cmdlet = { first: "write", values: ["encoding", "width", "value", "filter", "inputobject", "itemtype", "type", "stream"] };
const CMDLETS: ReadonlyMap<string, Cmdlet> = new Map<string, Cmdlet>([
  ...["get-content", "gc", "type", "import-csv", "ipcsv", "import-clixml", "get-item", "gi", "format-hex", "fhx"].map((n) => [n, READS] as const),
  ...["select-string", "sls"].map((n) => [n, { first: "text", second: "read", values: ["pattern", "encoding", "include", "exclude", "context"] } as const] as const),
  ...["set-content", "sc", "add-content", "ac", "out-file", "clear-content", "clc", "new-item", "ni", "remove-item", "ri", "del", "erase", "rd", "rmdir"].map(
    (n) => [n, WRITES] as const,
  ),
  ...["copy-item", "copy", "cpi"].map((n) => [n, { first: "read", second: "write", values: ["filter", "include", "exclude"] } as const] as const),
  // The new name, given by place or by `-NewName`, is a file written.
  ...["rename-item", "ren", "rni"].map((n) => [n, { first: "write", second: "write", values: [] } as const] as const),
  ...["move-item", "move", "mi"].map((n) => [n, { first: "write", second: "write", values: ["filter", "include", "exclude"] } as const] as const),
]);

/**
 * The paths of a PowerShell cmdlet (Ruling 1). An operand named by a parameter (`-Path x`, `-Path:x`) takes that
 * parameter's place; later positional operands are data (`Set-Content a.txt text`).
 */
function cmdletPaths(cmdlet: Cmdlet, args: readonly string[]): ScannedAccess[] {
  const out: ScannedAccess[] = [];
  const add = (value: string, access: PathAccess): void => {
    for (const p of value.split(",")) {
      const path = p.trim().replace(/^[("']+|[)"']+$/g, "");
      if (path.length > 0) out.push({ path, access, dotfiles: true });
    }
  };
  // Parameters may be shortened, so a name is matched by its start.
  const is = (name: string, ...full: readonly string[]): boolean => name.length > 0 && full.some((f) => f.startsWith(name));
  const slots: ("first" | "second")[] = cmdlet.second === undefined ? ["first"] : ["first", "second"];
  const take = (slot: "first" | "second"): void => {
    const at = slots.indexOf(slot);
    if (at !== -1) slots.splice(at, 1);
  };
  const pathAccess = cmdlet.first === "text" ? "read" : cmdlet.first;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const named = /^-([A-Za-z]+)(?::(.*))?$/s.exec(tok);
    if (named === null) {
      const slot = slots.shift();
      const access = slot === undefined ? undefined : cmdlet[slot];
      if (access !== undefined && access !== "text") add(tok, access);
      continue;
    }
    const name = named[1]!.toLowerCase();
    const value = (): string => named[2] || (args[(i += 1)] ?? "");
    if (is(name, "path", "literalpath", "filepath", "pspath")) {
      take(cmdlet.first === "text" ? "second" : "first");
      add(value(), pathAccess);
    } else if (cmdlet.second === "write" && is(name, "destination", "newname")) {
      take("second");
      add(value(), "write");
    } else if (cmdlet === WRITES && is(name, "name")) add(value(), "write");
    else if (is(name, ...cmdlet.values)) {
      if (name === "pattern") take("first");
      value();
    }
  }
  return out;
}

function scanSegment(seg: string, literal: boolean, accesses: ScannedAccess[]): void {
  {
    const { cleanedSegment, redirects } = extractRedirectsAndCleanSegment(seg, literal);
    accesses.push(...redirects);

    const rawTokens = literal ? tokenizeLiteral(cleanedSegment) : tokenizeSegment(cleanedSegment);
    const unwrapped = afterSyntax(unwrapCommandTokens(rawTokens));
    // `head`, `tail` and `sed` read what these words can become, as `cat` does.
    const tokens = /^(?:head|tail|sed)$/.test(basename(unwrapped[0] ?? "")) ? readWords(unwrapped) : unwrapped;
    if (tokens.length === 0) return;

    const head = basename(tokens[0]!).toLowerCase().replace(/\.exe$/, "");

    if (/^(?:ba|z|k|da)?sh$/.test(head)) {
      // `bash -c "…"`: the text is a command line of its own.
      const c = tokens.findIndex((t, i) => i > 0 && /^-[^-]*c/.test(t));
      if (c !== -1 && tokens[c + 1] !== undefined) accesses.push(...scanCommand(tokens[c + 1]!));
    } else if (head === "cat") {
      let endOfOptions = false;
      for (const tok of readWords(tokens.slice(1))) {
        if (!endOfOptions) {
          if (tok === "--") {
            endOfOptions = true;
            continue;
          }
          if (tok.startsWith("-") && tok !== "-") {
            continue;
          }
        }
        if (tok !== "-") {
          accesses.push({ path: tok, access: "read" });
        }
      }
    } else if (head === "head") {
      let endOfOptions = false;
      let idx = 1;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (!endOfOptions) {
          if (tok === "--") {
            endOfOptions = true;
            idx += 1;
            continue;
          }
          if (tok === "-n" || tok === "-c" || tok === "--lines" || tok === "--bytes") {
            idx += 2;
            continue;
          }
          if (
            tok.startsWith("-n") ||
            tok.startsWith("-c") ||
            tok.startsWith("--lines=") ||
            tok.startsWith("--bytes=")
          ) {
            idx += 1;
            continue;
          }
          if (tok.startsWith("-") && tok !== "-") {
            idx += 1;
            continue;
          }
        }
        if (tok !== "-") {
          accesses.push({ path: tok, access: "read" });
        }
        idx += 1;
      }
    } else if (head === "tail") {
      let endOfOptions = false;
      let idx = 1;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (!endOfOptions) {
          if (tok === "--") {
            endOfOptions = true;
            idx += 1;
            continue;
          }
          if (
            tok === "-n" ||
            tok === "-c" ||
            tok === "-s" ||
            tok === "--lines" ||
            tok === "--bytes" ||
            tok === "--sleep-interval" ||
            tok === "--pid"
          ) {
            idx += 2;
            continue;
          }
          if (
            tok.startsWith("-n") ||
            tok.startsWith("-c") ||
            tok.startsWith("-s") ||
            tok.startsWith("--lines=") ||
            tok.startsWith("--bytes=") ||
            tok.startsWith("--sleep-interval=") ||
            tok.startsWith("--pid=")
          ) {
            idx += 1;
            continue;
          }
          if (tok.startsWith("+")) {
            idx += 1;
            continue;
          }
          if (tok.startsWith("-") && tok !== "-") {
            idx += 1;
            continue;
          }
        }
        if (tok !== "-") {
          accesses.push({ path: tok, access: "read" });
        }
        idx += 1;
      }
    } else if (head === "sed") {
      // Ruling 5: Every in-place form counts as a write: -i, -i.bak, -i'' , combined short flags containing i (e.g. -ni), --in-place, --in-place=SUFFIX.
      const isInPlace = tokens.slice(1).some(
        (tok) =>
          tok.startsWith("--in-place") ||
          (tok.startsWith("-") && !tok.startsWith("--") && tok.includes("i")),
      );

      let hasScript = false;
      let endOfOptions = false;
      let idx = 1;

      while (idx < tokens.length) {
        const tok = tokens[idx]!;

        if (!endOfOptions) {
          if (tok === "--") {
            endOfOptions = true;
            idx += 1;
            continue;
          }

          if (tok === "-e" || tok === "--expression" || tok === "-f" || tok === "--file") {
            hasScript = true;
            idx += 2;
            continue;
          }
          if (
            tok.startsWith("-e") ||
            tok.startsWith("--expression=") ||
            tok.startsWith("-f") ||
            tok.startsWith("--file=")
          ) {
            hasScript = true;
            idx += 1;
            continue;
          }

          // BSD sed -i '' or -i .bak with separate suffix argument
          if (tok === "-i" && idx + 1 < tokens.length) {
            const next = tokens[idx + 1]!;
            if (next === "" || next.startsWith(".")) {
              idx += 2;
              continue;
            }
          }

          if (tok.startsWith("-")) {
            idx += 1;
            continue;
          }
        }

        // First non-option is the script if not specified by -e or -f
        if (!hasScript) {
          hasScript = true;
          idx += 1;
          continue;
        }

        if (tok !== "-") {
          accesses.push({ path: tok, access: isInPlace ? "write" : "read" });
        }
        idx += 1;
      }
    } else if (head === "tee") {
      let endOfOptions = false;
      for (let idx = 1; idx < tokens.length; idx++) {
        const tok = tokens[idx]!;
        if (!endOfOptions) {
          if (tok === "--") {
            endOfOptions = true;
            continue;
          }
          if (tok.startsWith("-") && tok !== "-") {
            continue;
          }
        }
        if (tok !== "-") {
          accesses.push({ path: tok, access: "write" });
        }
      }
    } else if (CMDLETS.has(head)) {
      accesses.push(...cmdletPaths(CMDLETS.get(head)!, tokens.slice(1)));
    } else if (head === "cp" || head === "mv" || head === "touch" || head === "mkdir") {
      accesses.push(...fileCommandPaths(head, tokens.slice(1)).filter((a) => a.path.length > 0));
    } else if (head === "git" || EXPLORER_COMMANDS.has(head)) {
      accesses.push(...readerPaths(head, readWords(tokens.slice(1))).filter((p) => p !== "-" && p !== ".").map((path) => ({ path, access: "read" as const })));
    }
  }
}

/** What an approval shows when the text does not say which file is meant. */
const UNSURE_RULE = "a path that cannot be worked out from the command";

/**
 * Expands leading ~/ or $HOME/ to ctx.home before decidePath (T212, Ruling 3).
 */
function expandHome(path: string, home: string): string {
  const normHome = home.replace(/[\\/]+$/, "");
  if (path === "~") return normHome;
  if (path.startsWith("~/")) return `${normHome}/${path.slice(2)}`;
  if (path === "$HOME" || path === "${HOME}") return normHome;
  if (path.startsWith("$HOME/")) return `${normHome}/${path.slice(6)}`;
  if (path.startsWith("${HOME}/")) return `${normHome}/${path.slice(8)}`;
  if (path.startsWith("~\\")) return `${normHome}/${path.slice(2)}`;
  if (path.startsWith("$HOME\\")) return `${normHome}/${path.slice(6)}`;
  return path;
}

/** Git Bash's `/c/x` is `C:/x`, when the session's own folder is on a drive. */
function fromMsysPath(path: string, cwd: string): string {
  return /^[A-Za-z]:/.test(cwd) ? path.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`).replace(/^([A-Z]:)\/\//, "$1/") : path;
}

/**
 * Decides whether the paths named in a command are permitted by the path rules.
 * Strictest verdict wins (deny > ask > allow).
 */
export function decideCommandPaths(
  command: string,
  rules: readonly PathRule[],
  ctx: PathContext,
): CommandPathsDecision {
  const accesses = scanCommand(command);
  if (accesses.length === 0) {
    return { decision: "allow", covered: false };
  }

  let bestVerdict: "allow" | "ask" | "deny" = "allow";
  let bestRule: string | undefined;
  let bestReason: string | undefined;
  let isProtected = false;

  const judged = accesses.flatMap(({ path, access, unsure, dotfiles, folder }) => {
    const target = fromMsysPath(expandHome(path, ctx.home), ctx.cwd);
    const settled = access === "read" && unsure === true;
    if (settled || folder === true || !/[*?[]/.test(target) || /[$`]/.test(target)) return [{ target, access, unsure }];
    // A write to a glob asks whatever it matches, and is refused when it matches a file no write may reach. The
    // sources of an `mv` into a named folder are the files the glob matches, so they are judged one by one.
    const asks = access === "write" && unsure !== false ? true : unsure;
    const files = globMatches(target, ctx.cwd, dotfiles === true);
    if (files === undefined) return [{ target, access, unsure: true }];
    return [{ target, access, unsure: asks }, ...files.map((file) => ({ target: file, access, unsure: asks }))];
  });

  for (const { target, access, unsure } of judged) {
    const named = decidePath(target, access, rules, ctx);
    const verdict = unsure && named.decision === "allow" ? { decision: "ask" as const, rule: UNSURE_RULE, reason: undefined, protected: undefined } : named;

    if (verdict.decision === "deny") {
      bestVerdict = "deny";
      bestRule = verdict.rule;
      bestReason = verdict.reason;
      if (verdict.protected) isProtected = true;
      break;
    } else if (verdict.decision === "ask") {
      bestVerdict = "ask";
      bestRule = verdict.rule ?? bestRule;
      bestReason = verdict.reason ?? bestReason;
      if (verdict.protected) isProtected = true;
    } else if (verdict.decision === "allow") {
      if (bestVerdict === "allow") {
        bestRule = verdict.rule ?? bestRule;
      }
    }
  }

  return {
    decision: bestVerdict,
    ...(bestRule !== undefined ? { rule: bestRule } : {}),
    ...(bestReason !== undefined ? { reason: bestReason } : {}),
    ...(isProtected ? { protected: true } : {}),
    covered: true,
  };
}

/**
 * Path rule enforcement guarantee: enforced under containment and best effort on the host.
 */
export function pathRuleEnforcement(contained: boolean): "enforced" | "best effort" {
  return contained ? "enforced" : "best effort";
}
