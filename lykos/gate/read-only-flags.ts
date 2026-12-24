// Can this read-only command still write a file, run a program or print secrets, given its arguments?
//
// `exploration.ts` names a command by its head and subcommand, which is all its metric needs. The gate
// needs more: `rg --pre sh`, `fd -x rm`, `git -c core.pager=…`, `sort -o` and `awk '… > "f"'` have a
// read-only head and do work. A command listed here with such an argument is ordinary work and asks.

import { parseGitCommand } from "../loop/exploration.js";

interface UnsafeFlags {
  /** Short letters that make the command unsafe, alone or in a cluster (`-uo`). */
  short?: string;
  /** Short letters that take a value: the rest of their cluster is that value. */
  valued?: string;
  /** Long options. A prefix of one counts, because GNU getopt accepts it (`--outp`). */
  long?: readonly string[];
  /** Single-dash words, as `find` spells its options. */
  words?: readonly string[];
}

const UNSAFE_FLAGS: ReadonlyMap<string, UnsafeFlags> = new Map<string, UnsafeFlags>([
  ["rg", { long: ["--pre", "--hostname-bin"] }],
  ["ripgrep", { long: ["--pre", "--hostname-bin"] }],
  ["ag", { long: ["--pager"] }],
  ["fd", { short: "xX", valued: "deESjtcoC", long: ["--exec", "--exec-batch"] }],
  ["fdfind", { short: "xX", valued: "deESjtcoC", long: ["--exec", "--exec-batch"] }],
  ["find", { words: ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"] }],
  ["sort", { short: "o", valued: "kStT", long: ["--output", "--compress-program"] }],
  ["tree", { short: "oR", long: ["--output"] }],
  ["file", { short: "C", valued: "fFmPe", long: ["--compile"] }],
  ["less", { short: "oOk", long: ["--log-file", "--LOG-FILE", "--lesskey-file", "--lesskey-src", "--lesskey-content"] }],
]);

function hasUnsafeFlag(args: readonly string[], flags: UnsafeFlags): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (flags.words?.includes(arg)) return true;
    if (arg.startsWith("--")) {
      const name = arg.split("=", 1)[0]!;
      if (name.length > 2 && flags.long?.some((f) => f.startsWith(name))) return true;
      continue;
    }
    if (!arg.startsWith("-") || flags.short === undefined) continue;
    for (const ch of arg.slice(1)) {
      if (flags.short.includes(ch)) return true;
      if (flags.valued?.includes(ch)) break;
    }
  }
  return false;
}

/** The one `sed` command at `at`, when it can only print, delete, substitute or move text. Sticky, so a scan is linear. */
const sedAddress = (n: number): string =>
  String.raw`(?:\d+(?:~\d+)?|\$|\+\d+|\/(?:[^\/\\\n]|\\.)*\/[IM]*|\\(?<d${n}>[^\w\s\\])(?:(?!\k<d${n}>)[^\\\n]|\\.)*\k<d${n}>[IM]*)`;
const SED_STEP = new RegExp(
  String.raw`[\s;{}]+|#[^\n]*|(?:${sedAddress(1)}(?:\s*,\s*${sedAddress(2)})?\s*!?\s*)?(?:` +
    String.raw`[pdqQ=nNgGhHxDP](?=[\s;}]|$)|\{|` +
    String.raw`[sy](?<d>[^\w\s\\])(?:(?!\k<d>)[^\\\n]|\\.)*\k<d>(?:(?!\k<d>)[^\\\n]|\\.)*\k<d>[gpiIM\d]*(?=[\s;}]|$))`,
  "y",
);

function sedScriptOnlyReads(script: string): boolean {
  let at = 0;
  while (at < script.length) {
    SED_STEP.lastIndex = at;
    const step = SED_STEP.exec(script);
    if (step === null || step[0].length === 0) return false;
    at += step[0].length;
  }
  return true;
}

function sedIsUnsafe(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let first: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      first ??= args[i + 1];
      break;
    }
    if (arg.startsWith("--")) {
      const [name = "", value] = arg.split(/=(.*)/s);
      if ("--expression".startsWith(name)) scripts.push(value ?? args[(i += 1)] ?? "");
      else if (!["--quiet", "--silent", "--regexp-extended", "--null-data", "--separate", "--unbuffered", "--posix", "--sandbox", "--debug"].includes(name)) return true;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const e = arg.indexOf("e");
      const letters = e === -1 ? arg.slice(1) : arg.slice(1, e);
      if (/[^nErsuz]/.test(letters)) return true;
      if (e !== -1) scripts.push(arg.length > e + 1 ? arg.slice(e + 1) : (args[(i += 1)] ?? ""));
      continue;
    }
    first ??= arg;
  }
  if (scripts.length === 0 && first !== undefined) scripts.push(first);
  return !scripts.every(sedScriptOnlyReads);
}

/** Every argument is checked: only a program that never prints to a file or a command, or reads one, is a read. */
function awkIsUnsafe(args: readonly string[]): boolean {
  // Only the options known to be harmless pass: others name a program file, or a file to write (`-d`, `-p`).
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--" || !arg.startsWith("-") || arg === "-") break;
    if (/^(?:-[Fv]|--field-separator|--assign)$/.test(arg)) i += 1;
    else if (!/^(?:-[Fv].|--(?:field-separator|assign)=|--(?:version|help)$)/s.test(arg)) return true;
  }
  return args
    .map((a) => a.replace(/\\\r?\n/g, ""))
    .some((a) => {
      if (/\bsystem\b|\bgetline\b|\bENVIRON\b/.test(a)) return true;
      // A regular expression or a comment can hold a quote or a `;`, so then the whole program counts as one statement.
      if (/[/#]/.test(a)) return /\bprintf?\b[\s\S]*[>|]/.test(a) || a.includes("@");
      const code = a.replace(/"(?:[^"\\]|\\.)*"/gs, '""');
      // `>` and `|` send output somewhere only after a `print` in the same statement. Elsewhere `>` compares.
      return /\bprintf?\b[^;}]*[>|]/.test(code) || code.includes("@");
    });
}

/** `jq` reads the environment through `env` and `$ENV`, as code: not as the field `.env`, nor inside a plain string. */
function jqIsUnsafe(args: readonly string[]): boolean {
  return args.some((a) => {
    // A program in a file is not read here.
    if (/^(?:-[a-zA-Z]*f|--from-file)/.test(a)) return true;
    // `"\(env)"` is code inside a string.
    const code = a.includes("\\(") ? a : a.replace(/"(?:[^"\\]|\\.)*"/gs, '""');
    return /(?<![\w.$])env\b|\$ENV\b/.test(code);
  });
}

/** The words that are not options: a lone `-` is one, and so is everything after `--`. */
function operandsOf(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  const before = end === -1 ? args : args.slice(0, end);
  return [...before.filter((a) => a === "-" || !a.startsWith("-")), ...(end === -1 ? [] : args.slice(end + 1))];
}

/** `uniq`'s operands, without the value a separate `-f`, `-s` or `-w` takes. */
function uniqOperands(args: readonly string[]): string[] {
  return operandsOf(args.filter((_, i) => i === 0 || !/^(?:-[a-zA-Z]*[fsw]|--skip-fields|--skip-chars|--check-chars)$/.test(args[i - 1]!)));
}

/** The long options that only list. Git takes any prefix of an option, so a word not here is not a listing. */
const GIT_LISTING_OPTIONS: ReadonlySet<string> = new Set([
  ...["--all", "--remotes", "--list", "--verbose", "--show-current", "--merged", "--no-merged", "--contains", "--no-contains", "--sort"],
  ...["--format", "--points-at", "--column", "--no-column", "--color", "--no-color", "--abbrev", "--no-abbrev", "--ignore-case", "--omit-empty"],
]);

/** `git -c` and `--config-env` can name a pager or a diff program, so only settings that print differently pass. */
const SAFE_GIT_CONFIG = /^(?:core\.quotepath|core\.longpaths|user\.(?:name|email)|color\.[\w.]+)=[\w-]*$/i;

function gitIsUnsafe(args: readonly string[]): boolean {
  const { subcommand, subcommandIndex, rest } = parseGitCommand(args);
  for (let i = 0; i < subcommandIndex; i += 1) {
    const arg = args[i]!;
    if (arg === "-c") {
      if (!SAFE_GIT_CONFIG.test(args[(i += 1)] ?? "")) return true;
    } else if (arg.startsWith("-c")) {
      if (!SAFE_GIT_CONFIG.test(arg.slice(2))) return true;
    } else if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") i += 1;
    else if (/^--(?:config-env|exec-path)/.test(arg) || arg === "-p" || arg === "--paginate") return true;
  }
  const end = rest.indexOf("--");
  const options = end === -1 ? rest : rest.slice(0, end);
  const operands = options.filter((a) => !a.startsWith("-"));
  if (hasUnsafeFlag(options, { long: ["--output", "--ext-diff", "--open-files-in-pager", "--textconv", "--filters", "--upload-pack", "--exec"] })) {
    return true;
  }
  switch (subcommand) {
    case "grep":
      return hasUnsafeFlag(options, { short: "O", valued: "efmABC" });
    case "ls-remote":
      return operands[0] !== undefined && !/^[\w.-]+$/.test(operands[0]);
    case "symbolic-ref":
      return operands.length > 1 || hasUnsafeFlag(options, { short: "dm", long: ["--delete"] });
    case "reflog":
      return ["expire", "delete", "drop", "write"].includes(operands[0] ?? "");
    case "branch":
    case "tag":
    case "remote":
      return options.some((a) => a.startsWith("-u") || (a.startsWith("--") && !GIT_LISTING_OPTIONS.has(a.split("=", 1)[0]!)));
    default:
      return false;
  }
}

/** Assignments that change how output looks and nothing else. Any other (`PATH`, `GIT_PAGER`) can choose what runs. */
const SAFE_ASSIGNMENT = /^(?:LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|TERM|COLUMNS|LINES)=/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** True when `tokens` sets a variable that could change which program a later command runs. */
export function setsUnsafeVariable(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    if (token === "export" || token === "env" || token.startsWith("-")) continue;
    if (!ASSIGNMENT.test(token)) return false;
    if (!SAFE_ASSIGNMENT.test(token)) return true;
  }
  return false;
}

/** A head with a directory in it is the system's own command only when that directory is. */
export function isSystemCommand(head: string): boolean {
  return !/[\\/]/.test(head) || /^(?:\/usr(?:\/local)?)?\/bin\/[^\\/]+$/.test(head);
}

/** True when `head args` may do more than read, although `head` is a read-only command. */
export function argumentsAreUnsafe(head: string, args: readonly string[]): boolean {
  switch (head) {
    case "git":
      return gitIsUnsafe(args);
    case "sed":
      return sedIsUnsafe(args);
    case "awk":
      return awkIsUnsafe(args);
    // The environment holds the provider keys.
    case "env":
    case "printenv":
      return true;
    // Bare, both print every variable (`set | grep KEY`).
    case "set":
      return args.length === 0;
    case "export":
      return args.length === 0 || args.includes("-p");
    case "jq":
      return jqIsUnsafe(args);
    // `uniq in out` writes `out`.
    case "uniq":
      return uniqOperands(args).length > 1;
    case "less":
    case "more":
      if (args.some((a) => a.startsWith("+"))) return true;
      break;
  }
  const flags = UNSAFE_FLAGS.get(head);
  return flags !== undefined && hasUnsafeFlag(args, flags);
}
