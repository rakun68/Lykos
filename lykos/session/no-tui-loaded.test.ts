import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

/**
 * #67 (T299): The engine never loads the TUI library or interactive mode.
 *
 * Uses `node:module` `registerHooks` in a fresh Node child process to observe
 * every module resolved while importing `@lykos/coding-agent`, booting a
 * session with `DefaultResourceLoader` (`noThemes: true`) + `createAgentSession`,
 * and loading an extension that declares a custom tool renderer (`renderCall` /
 * `renderResult`).
 */

function runIsolatedProbe(scriptBody: string): {
  total: number;
  tuiModules: string[];
  interactiveModules: string[];
  extensionToolRegistered: boolean;
} {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", scriptBody], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
  });
  const lastLine = out.trim().split(/\r?\n/).pop() ?? "";
  return JSON.parse(lastLine) as {
    total: number;
    tuiModules: string[];
    interactiveModules: string[];
    extensionToolRegistered: boolean;
  };
}

describe("no-tui-loaded (#67 / T299)", () => {
  it("loads zero @lykos/tui and zero modes/interactive modules across engine import, session creation, and custom tool renderer extension", () => {
    const result = runIsolatedProbe(`
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaded = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const res = nextResolve(specifier, context);
    loaded.add(res.url);
    return res;
  },
});

const {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} = await import("@lykos/coding-agent");

const workDir = mkdtempSync(join(tmpdir(), "lykos-no-tui-session-"));
try {
  const settingsManager = SettingsManager.inMemory();
  const extensionPath = join(workDir, "headless-extension.ts");
  writeFileSync(extensionPath, [
    "import { CONFIG_DIR_NAME } from '@lykos/coding-agent';",
    "export default function (api) {",
    "  api.registerTool({ name: 'headless_' + CONFIG_DIR_NAME.slice(1), label: 'Headless',",
    "    description: 'Headless SDK import', parameters: { type: 'object', properties: {} },",
    "    async execute() { return { content: [] }; } });",
    "}",
  ].join("\\n"));
  const customRendererExt = (api) => {
    api.registerTool({
      name: "probe_custom_render",
      label: "Probe",
      description: "Verifies custom tool renderer registration without loading TUI",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
      renderCall(_args, theme) {
        return { render: () => [theme.fg("toolTitle", "probe")], invalidate() {} };
      },
      renderResult(_result, _opts, theme) {
        return { render: () => [theme.fg("toolOutput", "ok")], invalidate() {} };
      },
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir: workDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [customRendererExt],
    additionalExtensionPaths: [extensionPath],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: workDir,
    agentDir: workDir,
    settingsManager,
    sessionManager: SessionManager.inMemory(workDir),
    resourceLoader,
  });

  const toolNames = session.getAllTools().map((tool) => tool.name);
  const registered = toolNames.includes("probe_custom_render") && toolNames.includes("headless_lykos");
  session.dispose();

  const all = [...loaded];
  const tuiModules = all.filter((u) => u.includes("/packages/tui/") || u.includes("/@lykos/tui/"));
  const interactiveModules = all.filter((u) => u.includes("/modes/interactive/"));
  console.log(JSON.stringify({
    total: all.length,
    tuiModules,
    interactiveModules,
    extensionToolRegistered: registered,
  }));
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
`);

    assert.equal(result.extensionToolRegistered, true, "extension with custom tool renderer should register its tool");
    assert.deepEqual(result.tuiModules, [], `Expected 0 @lykos/tui modules, got: ${result.tuiModules.join(", ")}`);
    assert.deepEqual(
      result.interactiveModules,
      [],
      `Expected 0 modes/interactive modules, got: ${result.interactiveModules.join(", ")}`,
    );
  });
});
