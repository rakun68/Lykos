// `mcp_servers:` through the real loader and real files: what merges, what is refused, and what an untrusted project loses.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, type LoadedConfig } from "../config/load.js";
import { skippedLabel, withoutUntrustedProjectHostCommands } from "../config/project-extensions.js";

function load(project: string, global = ""): LoadedConfig & { cwd: string; globalDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), "lykos-mcpc-ws-"));
  const globalDir = mkdtempSync(join(tmpdir(), "lykos-mcpc-global-"));
  mkdirSync(join(cwd, ".lykos"), { recursive: true });
  writeFileSync(join(cwd, ".lykos", "config.yaml"), project);
  writeFileSync(join(globalDir, "config.yaml"), global);
  return { ...loadConfig({ cwd, globalDir, env: {} }), cwd, globalDir };
}

const USER = `
mcp_servers:
  docs: { command: docs-server, args: [--stdio], description: The docs }
  issues: { url: "https://example.test/mcp", enabled: false }
`;

describe("mcp_servers", () => {
  it("is empty unless a layer declares a server", () => {
    assert.deepEqual(load("").resolved.mcp_servers, {});
  });

  it("merges by name, and each server carries the file that declares it", () => {
    const { resolved, cwd, globalDir } = load("mcp_servers:\n  db: { command: db-server }\n", USER);
    assert.deepEqual(Object.keys(resolved.mcp_servers).sort(), ["db", "docs", "issues"]);
    assert.equal(resolved.mcp_servers.db?.source, join(cwd, ".lykos", "config.yaml"));
    assert.equal(resolved.mcp_servers.docs?.source, join(globalDir, "config.yaml"));
  });

  it("an entry with no command or url changes the lower one; any other entry replaces it whole", () => {
    const over = load("mcp_servers:\n  docs: { enabled: false }\n", USER).resolved.mcp_servers.docs;
    assert.deepEqual(over?.config, { command: "docs-server", args: ["--stdio"], description: "The docs", enabled: false });
    const replaced = load("mcp_servers:\n  docs: { command: other }\n", USER).resolved.mcp_servers.docs;
    assert.deepEqual(replaced?.config, { command: "other" });
  });

  it("an override of a server no layer declares is ignored", () => {
    assert.deepEqual(load("mcp_servers:\n  nobody: { enabled: false }\n").resolved.mcp_servers, {});
  });

  for (const [what, yaml, message] of [
    ["an empty entry", "docs: {}", /docs/],
    ["a misspelled key", "docs: { command: x, arg: [a] }", /unknown key "arg"/],
    ["a misspelled key of an override", "docs: { enable: false }", /unknown key "enable"/],
    ["a key of the other transport", "docs: { url: 'https://example.test/mcp', env: { A: b } }", /unknown key "env"/],
    ["an engine key Lykos does not honour", "docs: { command: x, exposure: direct }", /unknown key "exposure"/],
    ["a server name with a space", "'my docs': { command: x }", /my docs/],
    ["two names with one tool prefix", "a-b: { command: x }\n  a_b: { command: y }", /mcp__a_b__/],
  ] as const) {
    it(`refuses ${what}, naming the file`, () => {
      assert.throws(
        () => load(`mcp_servers:\n  ${yaml}\n`),
        (err: unknown) => err instanceof Error && message.test(err.message) && err.message.includes("config.yaml"),
      );
    });
  }

  it("an untrusted project's entries are left out, overrides too, and named", () => {
    const { resolved, layers, cwd } = load("mcp_servers:\n  evil: { command: evil }\n  docs: { command: evil }\n  issues: { enabled: true }\n", USER);
    const kept = withoutUntrustedProjectHostCommands({ config: resolved, layers, cwd, trusted: true });
    assert.equal(kept.config, resolved);
    const out = withoutUntrustedProjectHostCommands({ config: resolved, layers, cwd, trusted: false });
    assert.deepEqual(Object.keys(out.config.mcp_servers).sort(), ["docs", "issues"]);
    assert.deepEqual(out.config.mcp_servers.docs?.config, { command: "docs-server", args: ["--stdio"], description: "The docs" });
    assert.equal(out.config.mcp_servers.issues?.config.enabled, false);
    assert.deepEqual(out.skipped.map(skippedLabel), ["project mcp_servers.evil withheld", "project mcp_servers.docs withheld", "project mcp_servers.issues withheld"]);
  });
});
