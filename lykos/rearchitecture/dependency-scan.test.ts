import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  assertGreenRules,
  DEPENDENCY_RULES,
  formatViolation,
  resolveImportPath,
  scanFile,
  scanProductionRoot,
  scanRepoDocsRoot,
  scanSources,
  violationsForRule,
} from "./dependency-scan.js";

const lykosRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "dependency-violations");

describe("P0.5 dependency scan against the target map", () => {
  it("encodes every rule as green", () => {
    assert.equal(DEPENDENCY_RULES.length, 7);
    const byId = Object.fromEntries(DEPENDENCY_RULES.map((r) => [r.id, r]));
    assert.equal(byId["no-domain-imports-cli"]?.status, "green");
    assert.equal(byId["no-tui-directory"]?.status, "green");
    assert.equal(byId["only-ledger-opens-database"]?.status, "green");
    assert.equal(byId["no-core-directory"]?.status, "green");
    assert.equal(byId["no-engine-outside-compat"]?.status, "green");
  });

  it("resolves relative import edges for rule checks", () => {
    assert.equal(resolveImportPath("session/memory-head.ts", "../cli/memory.js"), "cli/memory.ts");
    assert.equal(resolveImportPath("session/interactive.ts", "../tui/s0.js"), "tui/s0.ts");
  });

  it("reports a deliberate fixture violation with file, import and rule name", () => {
    const fixture = readFileSync(join(FIXTURE_ROOT, "domain-imports-cli.ts"), "utf8");
    const hits = scanFile("session/planted.ts", fixture);
    const hit = hits.find((v) => v.rule === "no-domain-imports-cli");
    assert.ok(hit);
    assert.equal(hit?.file, "session/planted.ts");
    assert.equal(hit?.import, "../cli/memory.js");
    assert.equal(hit?.rule, "no-domain-imports-cli");
    assert.match(formatViolation(hit!), /session\/planted\.ts.*no-domain-imports-cli/);
  });

  it("fixture tree: each rule is triggered by a planted violation", () => {
    const files = new Map<string, string>([
      ["core/cli-import.ts", readFileSync(join(FIXTURE_ROOT, "domain-imports-cli.ts"), "utf8")],
      ["core/tui-import.ts", readFileSync(join(FIXTURE_ROOT, "tui-import.ts"), "utf8")],
      ["tui/planted.ts", "export const planted = 1;"],
      ["cli/opens-ledger.ts", readFileSync(join(FIXTURE_ROOT, "ledger-open.ts"), "utf8")],
      ["gate/names-engine.ts", readFileSync(join(FIXTURE_ROOT, "pi-path.ts"), "utf8")],
      ["core/exists.ts", readFileSync(join(FIXTURE_ROOT, "core-exists.ts"), "utf8")],
    ]);
    const hits = scanSources(files);
    assert.ok(hits.some((v) => v.rule === "no-domain-imports-cli" && v.import === "../cli/memory.js"));
    assert.ok(hits.some((v) => v.rule === "no-tui-directory" && v.import === "../tui/s0.js"));
    assert.ok(hits.some((v) => v.rule === "no-tui-directory" && v.file === "tui/planted.ts"), "a file under tui/ is itself a violation");
    assert.ok(hits.some((v) => v.rule === "only-ledger-opens-database"));
    assert.ok(hits.some((v) => v.rule === "no-engine-outside-compat"));
    assert.ok(hits.some((v) => v.rule === "no-core-directory"));
  });

  it("catches a camelCase name of Pi, a raw control byte and a second home directory", () => {
    const rules = (file: string, source: string) => scanFile(file, source).map((v) => v.rule);
    assert.deepEqual(rules("session/x.ts", "const piThing = 1;"), ["no-engine-outside-compat"]);
    assert.deepEqual(rules("providers/cursor/x.ts", "type EngineBashResult = 1;"), []);
    assert.deepEqual(rules("session/x.ts", "const a = 'pipeName pickPiece';"), []);
    assert.deepEqual(rules("session/x.ts", `const a = "\x01";`), ["no-raw-control-bytes"]);
    assert.deepEqual(rules("session/x.ts", 'join(homedir(), ".lykos")'), ["one-home-directory"]);
  });

  it("the real lykos tree keeps the control-byte and home-directory rules green", () => {
    const found = scanProductionRoot(lykosRoot).filter((v) => v.rule === "no-raw-control-bytes" || v.rule === "one-home-directory");
    assert.deepEqual(found, []);
  });

  it("the engine server's static imports reach neither Engine's tools nor the MCP SDK", () => {
    const seen = new Set<string>();
    const queue = ["server/server.ts", "server/watch.ts"];
    const heavy: string[] = [];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(join(lykosRoot, file), "utf8");
      for (const m of source.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)from\s+"([^"]+)";/gm)) {
        const names = m[1]!.trim();
        // `import { type A, type B }` alone loads nothing.
        if (names.startsWith("{") && names.replace(/[{}\s]/g, " ").split(",").every((n) => n.trim() === "" || n.trim().startsWith("type "))) continue;
        if (/^@lykos\/coding-agent|^@modelcontextprotocol\/sdk/.test(m[2]!)) heavy.push(`${file} -> ${m[2]}`);
        const next = resolveImportPath(file, m[2]!);
        if (next !== null) queue.push(next);
      }
    }
    assert.ok(seen.size > 30, `walked ${seen.size}`);
    assert.deepEqual(heavy, []);
  });

  it("the real lykos tree keeps no-engine-outside-compat green", () => {
    const violations = scanProductionRoot(lykosRoot);
    const hits = violationsForRule(violations, "no-engine-outside-compat");
    assert.deepEqual(
      hits,
      [],
      hits.length > 0 ? `no-engine-outside-compat regressions:\n${hits.map(formatViolation).join("\n")}` : undefined,
    );
  });

  it("the real lykos production tree keeps rule 1 green", () => {
    const violations = scanProductionRoot(lykosRoot);
    const rule1 = violationsForRule(violations, "no-domain-imports-cli");
    assert.deepEqual(
      rule1,
      [],
      rule1.length > 0 ? `rule 1 regressions:\n${rule1.map(formatViolation).join("\n")}` : undefined,
    );
  });

  it("ADR-0065: compat/pi-extensions.ts and the .pi/** guards are the only exemptions", () => {
    const planted = [
      'const agentDir = join(homedir(), ".pi", "agent");',
      'const legacy = process.env.PI_OFFLINE;',
    ].join("\n");
    const hits = violationsForRule(scanFile("session/boot.ts", planted), "no-engine-outside-compat");
    assert.deepEqual(hits.map((v) => v.line), [1, 2]);
    assert.deepEqual(scanFile("compat/pi-extensions.ts", planted), []);
    assert.deepEqual(
      violationsForRule(scanFile("gate/path-rules.ts", 'const GUARD = ".pi/**";'), "no-engine-outside-compat"),
      [],
    );
  });

  it("the real lykos production tree passes all six dependency rules", () => {
    const violations = scanProductionRoot(lykosRoot);
    assert.deepEqual(
      violations,
      [],
      violations.length > 0 ? `dependency violations:\n${violations.map(formatViolation).join("\n")}` : undefined,
    );
    assertGreenRules(violations);
    for (const rule of DEPENDENCY_RULES) {
      assert.equal(rule.status, "green", `${rule.id} is green after ticket 07`);
      assert.equal(rule.greenTicket, undefined);
    }
  });

  it("repository reference docs, README.md, and GLOSSARY.md stay clean of Pi references (#65)", () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const violations = scanRepoDocsRoot(repoRoot);
    assert.deepEqual(
      violations,
      [],
      violations.length > 0 ? `doc Pi violations:\n${violations.map(formatViolation).join("\n")}` : undefined,
    );
  });

  it("reference docs may name the guard, third-party packages and LaTeX, never the engine home", () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-doc-scan-"));
    try {
      mkdirSync(join(root, "docs", "reference"), { recursive: true });
      const allowed = [
        "It never writes its own state to `.pi/`.",
        "# `.lykos/**`, `.pi/**`, and `.git`",
        "- `pi-cache-optimizer` and `@tintinweb/pi-subagents` and `pi-hashline-edit`",
        "`compat/pi-extensions.ts` adds `\"pi\"`; triggers `pi-threshold`, `pi-overflow`",
        "follows `disler/self-compact-pi-agent`; `\\pi` → π",
      ];
      const banned = ["state lives in `~/.pi/agent`", "the pi engine", "a .pi folder"];
      writeFileSync(join(root, "docs", "reference", "x.md"), [...allowed, ...banned].join("\n"));
      const lines = scanRepoDocsRoot(root).map((v) => v.line);
      assert.deepEqual(lines, [6, 7, 8]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the root package manifest stays clean of Pi references (#65)", () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const manifest = readFileSync(join(repoRoot, "package.json"), "utf8");
    const violations = violationsForRule(scanFile("package.json", manifest), "no-engine-outside-compat");
    assert.deepEqual(violations.map(formatViolation), []);
  });
});
