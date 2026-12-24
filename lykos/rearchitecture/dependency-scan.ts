// Dependency-rule scan against the target module map. Each rule is encoded
// with a pending state naming the work that turns it green.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export type RuleId =
  | "no-domain-imports-cli"
  | "no-tui-directory"
  | "only-ledger-opens-database"
  | "no-core-directory"
  | "no-engine-outside-compat"
  | "no-raw-control-bytes"
  | "one-home-directory";

export type RuleStatus = "green" | "pending";

export interface RuleSpec {
  id: RuleId;
  name: string;
  status: RuleStatus;
  /** Ticket that turns a pending rule green (absent when already green). */
  greenTicket?: string;
}

export const DEPENDENCY_RULES: readonly RuleSpec[] = [
  {
    id: "no-domain-imports-cli",
    name: "No domain module imports cli/",
    status: "green",
  },
  {
    // P5 #55: the old TUI is gone and lykos-tui (crates/tui) is the interface. Nothing brings lykos/tui/ back.
    id: "no-tui-directory",
    name: "Nothing named tui/ exists, and nothing imports it",
    status: "green",
  },
  {
    id: "only-ledger-opens-database",
    name: "Only ledger/ opens the ledger database",
    status: "green",
  },
  {
    id: "no-core-directory",
    name: "Nothing named core/ exists",
    status: "green",
  },
  {
    id: "no-engine-outside-compat",
    name: "No module names Pi outside compat/ and the .pi/** guards",
    status: "green",
  },
  {
    id: "no-raw-control-bytes",
    name: "No source holds a raw control byte: git would show the file as binary",
    status: "green",
  },
  {
    id: "one-home-directory",
    name: "Only config/home.ts builds ~/.lykos",
    status: "green",
  },
] as const;

export interface ParsedImport {
  specifier: string;
  line: number;
}

export interface Violation {
  file: string;
  import?: string;
  line: number;
  rule: RuleId;
  detail: string;
}

/** Top-level segment under `lykos/`. */
export function targetTopLevel(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").split("/")[0] ?? "";
}

/** Domain-shaped modules in the target map (everything under lykos/ except cli/). */
export function isDomainModule(relativePath: string): boolean {
  const top = targetTopLevel(relativePath);
  if (top === "cli" || top === "rearchitecture") return false;
  if (relativePath === "cli.ts") return false;
  return true;
}

/** The one compatibility module allowed to name Engine (ADR-0065 decision 6). */
export const COMPAT_MODULES = new Set(["compat/pi-extensions.ts"]);

/** Modules carrying the `.pi/**` protection guards (ADR-0065 decision 7). */
export const LEGACY_GUARD_MODULES = new Set([
  "gate/path-rules.ts",
  "tools/commit.ts",
  "containment/containment.ts",
  "containment/runtime.ts",
]);

const IMPORT_FROM =
  /(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const LEDGER_OPEN_APIS = /\b(openLedgerWithRetry|Ledger\.open)\s*\(/;
const BETTER_SQLITE_IMPORT = /import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]better-sqlite3['"]/;

/** Banned engine-origin patterns outside compat/ and the `.pi/**` guards (ADR-0065, #65). */
const BANNED_PI_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "\\.pi\\b", re: /\.pi\b/ },
  { name: "~\\/\\.pi", re: /~\/\.pi/ },
  { name: "\\bPI_[A-Z]", re: /\bPI_[A-Z]/ },
  { name: "@earendil-works", re: /@earendil-works/i },
  { name: "@mariozechner", re: /@mariozechner/i },
  { name: "\\bpi\\b", re: /\bpi\b/i },
  { name: "piName", re: /\b[pP]i[A-Z][a-z]\w*/ },
];

export function parseImportEdges(source: string): ParsedImport[] {
  const edges: ParsedImport[] = [];
  const lines = source.split("\n");
  lines.forEach((line, index) => {
    for (const pattern of [IMPORT_FROM, DYNAMIC_IMPORT]) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(line)) !== null) {
        edges.push({ specifier: match[pattern === IMPORT_FROM ? 1 : 1]!, line: index + 1 });
      }
    }
  });
  return edges;
}

/** Resolve a relative import specifier to a lykos-relative `.ts` path. */
export function resolveImportPath(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const withoutJs = specifier.replace(/\.js$/, "");
  const parts = dirname(fromFile.replace(/\\/g, "/")).split("/").filter(Boolean);
  for (const segment of withoutJs.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  let resolved = parts.join("/");
  if (!resolved.endsWith(".ts")) resolved = `${resolved}.ts`;
  return resolved;
}

function stripLineComment(line: string): string {
  const idx = line.indexOf("//");
  return idx === -1 ? line : line.slice(0, idx);
}

function isTuiPath(path: string): boolean {
  return path.replace(/\\/g, "/").startsWith("tui/");
}

function isCliImport(importPath: string): boolean {
  const normalized = importPath.replace(/\\/g, "/");
  return normalized === "cli.ts" || normalized.startsWith("cli/");
}

function isLedgerModule(file: string): boolean {
  return file.replace(/\\/g, "/").startsWith("ledger/");
}

/**
 * P14 ticket 02 (ADR-0025): the credential store is its own user-level SQLite
 * file, so credentials/ may import better-sqlite3. It still may not open the
 * ledger: LEDGER_OPEN_APIS applies to it like any other module.
 */
function mayImportSqlite(file: string): boolean {
  const f = file.replace(/\\/g, "/");
  return f.startsWith("ledger/") || f.startsWith("credentials/");
}

export function scanFile(relativePath: string, source: string): Violation[] {
  const file = relativePath.replace(/\\/g, "/");
  const violations: Violation[] = [];

  for (const edge of parseImportEdges(source)) {
    const importPath = resolveImportPath(file, edge.specifier);
    if (!importPath) continue;

    if (isDomainModule(file) && isCliImport(importPath)) {
      violations.push({
        file,
        import: edge.specifier,
        line: edge.line,
        rule: "no-domain-imports-cli",
        detail: `${file} imports ${edge.specifier}`,
      });
    }

    if (isTuiPath(importPath)) {
      violations.push({
        file,
        import: edge.specifier,
        line: edge.line,
        rule: "no-tui-directory",
        detail: `${file} imports ${edge.specifier}, under tui/`,
      });
    }
  }

  if (isTuiPath(file)) {
    violations.push({ file, line: 1, rule: "no-tui-directory", detail: `${file} lives under tui/` });
  }

  if (file.startsWith("core/")) {
    violations.push({
      file,
      line: 1,
      rule: "no-core-directory",
      detail: `${file} lives under core/`,
    });
  }

  if (!isLedgerModule(file)) {
    source.split("\n").forEach((rawLine, index) => {
      const line = stripLineComment(rawLine);
      if (LEDGER_OPEN_APIS.test(line)) {
        violations.push({
          file,
          line: index + 1,
          rule: "only-ledger-opens-database",
          detail: `${file} opens the ledger database`,
        });
      }
      if (BETTER_SQLITE_IMPORT.test(line) && !mayImportSqlite(file)) {
        violations.push({
          file,
          line: index + 1,
          rule: "only-ledger-opens-database",
          detail: `${file} imports better-sqlite3`,
        });
      }
    });
  }

  if (!COMPAT_MODULES.has(file) && file !== "rearchitecture/dependency-scan.ts") {
    source.split("\n").forEach((rawLine, index) => {
      // Mask JavaScript Math.PI, the Inflection 3 model id, and the intentional `.pi/**` guard patterns.
      let line = rawLine.replaceAll("Math.PI", "Math.__CONST__").replaceAll("inflection-3-pi", "inflection-3-__MODEL__");
      if (LEGACY_GUARD_MODULES.has(file)) {
        line = line
          .replace(/\.pi\/\*\*/g, "__GUARD__")
          .replace(/\.pi\//g, "__GUARD__/")
          .replace(/"\.pi"/g, '"__GUARD__"')
          .replace(/`\.pi`/g, "`__GUARD__`");
      }
      // Allow importing the compat module itself.
      line = line.replaceAll("compat/pi-extensions", "compat/__compat__");
      for (const { name, re } of BANNED_PI_PATTERNS) {
        // Cursor's wire protocol has messages of its own by this name.
        if (name === "piName" && file.startsWith("providers/cursor/")) continue;
        if (re.test(line)) {
          violations.push({
            file,
            line: index + 1,
            rule: "no-engine-outside-compat",
            detail: `${file} matches ${name} outside compat/`,
          });
          break;
        }
      }
    });
  }

  source.split("\n").forEach((line, index) => {
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(line)) {
      violations.push({ file, line: index + 1, rule: "no-raw-control-bytes", detail: `${file} holds a raw control byte: write it as an escape` });
    }
    if (file !== "config/home.ts" && /homedir\(\),\s*["']\.lykos["']/.test(line)) {
      violations.push({ file, line: index + 1, rule: "one-home-directory", detail: `${file} builds ~/.lykos itself: use lykosHomeDir()` });
    }
  });

  return violations;
}

export function walkProductionTs(rootDir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(rootDir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    if (entry === "fixtures") continue;
    const full = join(rootDir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) {
      out.push(...walkProductionTs(full, rel));
      continue;
    }
    if (!entry.endsWith(".ts")) continue;
    if (entry.endsWith(".test.ts")) continue;
    if (entry.endsWith("-acceptance.ts")) continue;
    out.push(rel);
  }
  return out;
}

export function scanProductionRoot(lykosRoot: string): Violation[] {
  const violations: Violation[] = [];
  for (const rel of walkProductionTs(lykosRoot)) {
    const source = readFileSync(join(lykosRoot, rel), "utf8");
    violations.push(...scanFile(rel, source));
  }
  return violations;
}

/**
 * Names a reference doc may print because they are real and outside Lykos's control: the `.pi/`
 * protection guard (ADR-0065 decision 7), third-party package names, the `"pi"` manifest key the
 * compat module registers, stored ledger values, and the LaTeX Greek letter.
 */
function maskAllowedDocNames(line: string): string {
  return line
    .replace(/(?<!~\/)`\.pi(\/(\*\*)?)?`/g, "`__GUARD__`")
    .replace(/(?<![~\w]\/|\w)\.pi\/(\*\*)?/g, "__GUARD__")
    .replace(/`"pi"`/g, "`__MANIFEST_KEY__`")
    .replaceAll("compat/pi-extensions", "compat/__compat__")
    .replace(/\bpi-(cache-optimizer|subagents|hashline-edit|threshold|overflow)\b/g, "__NAME__-$1")
    .replaceAll("self-compact-pi-agent", "self-compact-__NAME__-agent")
    .replaceAll("\\pi", "\\__LATEX__");
}

function walkMarkdown(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) {
      out.push(...walkMarkdown(full, rel));
      continue;
    }
    if (entry.endsWith(".md")) out.push(rel);
  }
  return out;
}

/**
 * Scan repository reference docs (`docs/reference/`, `README.md`, `GLOSSARY.md`)
 * for banned Pi references (#65). Historical ADRs (`docs/adr/`) and the single
 * fork-attribution sentence in `README.md` are the named exceptions.
 */
export function scanRepoDocsRoot(repoRoot: string): Violation[] {
  const files: string[] = [];
  for (const top of ["README.md", "GLOSSARY.md"]) {
    if (existsSync(join(repoRoot, top))) files.push(top);
  }
  const refDir = join(repoRoot, "docs", "reference");
  if (existsSync(refDir)) {
    files.push(...walkMarkdown(refDir, "docs/reference"));
  }
  const violations: Violation[] = [];
  for (const rel of files) {
    const lines = readFileSync(join(repoRoot, rel), "utf8").split("\n");
    lines.forEach((rawLine, index) => {
      // Named exception: the one fork-attribution line in README.md (AGENTS.md).
      if (rel === "README.md" && /Lykos is a fork of Pi\b/.test(rawLine)) return;
      const line = maskAllowedDocNames(rawLine);
      for (const { name, re } of BANNED_PI_PATTERNS) {
        if (re.test(line)) {
          violations.push({
            file: rel,
            line: index + 1,
            rule: "no-engine-outside-compat",
            detail: `${rel} matches ${name} outside historical ADRs and README fork line`,
          });
          break;
        }
      }
    });
  }
  return violations;
}

export function scanSources(files: Map<string, string>): Violation[] {
  const violations: Violation[] = [];
  for (const [path, source] of files) {
    violations.push(...scanFile(path, source));
  }
  return violations;
}

export function violationsForRule(violations: Violation[], ruleId: RuleId): Violation[] {
  return violations.filter((v) => v.rule === ruleId);
}

export function assertGreenRules(violations: Violation[]): void {
  for (const rule of DEPENDENCY_RULES) {
    if (rule.status !== "green") continue;
    const hits = violationsForRule(violations, rule.id);
    if (hits.length > 0) {
      const lines = hits.map((v) => formatViolation(v));
      throw new Error(`${rule.name} must stay green:\n${lines.join("\n")}`);
    }
  }
}

export function formatViolation(v: Violation): string {
  const importPart = v.import ? ` import ${v.import}` : "";
  return `${v.file}:${v.line}${importPart} — ${v.rule} — ${v.detail}`;
}

export function ruleSpec(ruleId: RuleId): RuleSpec {
  const spec = DEPENDENCY_RULES.find((r) => r.id === ruleId);
  if (!spec) throw new Error(`unknown rule ${ruleId}`);
  return spec;
}
