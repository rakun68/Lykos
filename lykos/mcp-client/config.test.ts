// `mcp_servers:` through the real loader and real files: what merges, what is refused, and what an untrusted project loses.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, type LoadedConfig } from "../config/load.js";
import { skippedLabel, withoutUntrustedProjectHostCommands } from "../config/project-extensions.js";
import { McpHub } from "./hub.js";
import { writeFixtureServer } from "./server.fixture.js";
import { checkedMcpServers, mcpServersFromAcp, withClientMcpServers } from "./config.js";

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

describe("the servers an ACP client passes", () => {
  it("become entries, with a name a tool can carry", () => {
    assert.deepEqual(
      mcpServersFromAcp([
        { name: "My files", command: "/bin/files", args: ["--stdio"], env: [{ name: "ROOT", value: "/w" }] },
        { type: "http", name: "api", url: "https://example.test/mcp", headers: [{ name: "X-Team", value: "a" }] },
      ]),
      {
        My_files: { command: "/bin/files", args: ["--stdio"], env: { ROOT: "/w" } },
        api: { type: "http", url: "https://example.test/mcp", headers: { "X-Team": "a" } },
      },
    );
    assert.deepEqual(mcpServersFromAcp(undefined), {});
  });

  it("keep their values as sent: nothing is run or filled in from the environment", async () => {
    const value = "!echo run $HOME ${HOME} a$$b $!x";
    const { command, args } = writeFixtureServer(mkdtempSync(join(tmpdir(), "lykos-mcpc-acp-")));
    const servers = mcpServersFromAcp([{ name: "s", command, args, env: [{ name: "FIXTURE_ENV", value }] }]);
    const hub = new McpHub({ servers: withClientMcpServers({}, servers), cwd: process.cwd(), notify: () => {} });
    try {
      hub.start();
      await hub.ready("all");
      const echo = hub.tools().find((t) => t.name === "mcp__s__echo");
      const result = await echo!.execute("c1", { text: "hi" }, undefined, undefined, { cwd: process.cwd() } as never);
      assert.match(JSON.stringify(result.content), / env=/);
      assert.ok((result.content[0] as { text: string }).text.endsWith(` env=${value}`), JSON.stringify(result.content));
    } finally {
      await hub.close();
    }
  });

  for (const [what, list, message] of [
    ["a list that is not one", {}, /must be a list/],
    ["a server with no name", [{ command: "x" }], /needs a name/],
    ["a server with no command", [{ name: "s", args: [], env: [] }], /needs either "command"/],
    ["the SSE transport", [{ type: "sse", name: "s", url: "https://example.test/sse", headers: [] }], /SSE transport is not supported/],
    ["SSE named on a command", [{ type: "sse", name: "s", command: "x" }], /./],
    ["an env that is a map", [{ name: "s", command: "x", args: [], env: { A: "b" } }], /list of \{name, value\}/],
    ["two names that become one", [{ name: "a b", command: "x" }, { name: "a_b", command: "y" }], /mcp__a_b__/],
  ] as const) {
    it(`refuse ${what}`, () => assert.throws(() => mcpServersFromAcp(list), message));
  }

  it("sent to the engine server directly are checked like config entries", () => {
    const good = { s: { command: "x" } };
    assert.deepEqual(checkedMcpServers(good), good);
    for (const bad of [[], "x", { s: [] }, { s: { enabled: true } }, { s: { type: "http", url: "https://example.test/mcp", auth: { provider: "anthropic" } } }]) {
      assert.throws(() => checkedMcpServers(bad), JSON.stringify(bad));
    }
  });

  it("go over a configured server whose tools would have the same names, and beside the others", () => {
    const declared = { "a-b": { config: { command: "old" }, source: "f" }, c: { config: { command: "c" }, source: "f" } };
    const merged = withClientMcpServers(declared, { a_b: { command: "new" } });
    assert.deepEqual(Object.entries(merged).map(([name, s]) => [name, (s.config as { command: string }).command]), [["c", "c"], ["a_b", "new"]]);
  });
});
