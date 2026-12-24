// P23 (#66, T298): `config.yaml` is the only settings file feeding the engine.
//
// Verifies:
// 1. No `settings.json`, `mcp.json`, or `keybindings.json` under `.lykos/` or
//    `~/.lykos/` is ever read or written during a real booted session (watched
//    at the Node `fs` boundary).
// 2. Every engine setting group set in `config.yaml` reaches the engine via
//    `SettingsManager.fromStorage()`, with project overriding global (and
//    untrusted projects ignored).
// 3. Runtime changes made through `SettingsManager` save back to the right
//    `config.yaml` layer without clobbering unrelated keys or creating
//    `settings.json`.

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createAgentSession, ModelRuntime } from "@lykos/coding-agent";
import type { AgentSession, CreateAgentSessionOptions, CreateAgentSessionResult } from "@lykos/coding-agent";
import { lockSync } from "proper-lockfile";
import { applyEngineSettingsToConfigYamlText, ConfigYamlSettingsStorage, createEngineSettingsManager } from "./engine-settings.js";
import { parseYaml } from "./yaml-file.js";
import { SHIPPED_DEFAULTS } from "./defaults.js";
import { loadConfig } from "./load.js";
import { AutoApproveGate } from "../gate/approval.js";
import { boot, type BootConfig } from "../session/boot.js";

const require = createRequire(import.meta.url);

describe("config.yaml feeds every engine setting group (#66)", () => {
  it("maps model, compaction, retry, shell/queue, images, terminal, markdown, notices, and codemode groups", () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-settings-groups-"));
    try {
      const globalDir = join(root, "home");
      const cwd = join(root, "project");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(join(cwd, ".lykos"), { recursive: true });

      writeFileSync(
        join(globalDir, "config.yaml"),
        [
          "models:",
          "  default: anthropic/claude-sonnet-4-5",
          "compaction:",
          "  enabled: true",
          "  reserve_tokens: 12000",
          "  keep_recent_tokens: 18000",
          "  model_overrides:",
          "    anthropic/claude-sonnet-4-5:",
          "      reserve_tokens: 10000",
          "      keep_recent_tokens: 15000",
          "retry:",
          "  enabled: true",
          "  max_retries: 5",
          "  base_delay_ms: 1500",
          "  max_agent_delay_ms: 30000",
          "  provider:",
          "    timeout_ms: 45000",
          "    max_retries: 2",
          "    max_retry_delay_ms: 20000",
          "engine:",
          "  thinking_level: medium",
          "  thinking_budgets:",
          "    low: 1024",
          "    high: 8192",
          "  transport: sse",
          "  enabled_models:",
          "    - anthropic/claude-sonnet-4-5",
          "  shell_path: /bin/bash",
          "  shell_command_prefix: set -e",
          "  steering_mode: all",
          "  follow_up_mode: all",
          "  cache_warming: off",
          "  branch_summary:",
          "    reserve_tokens: 9000",
          "    skip_prompt: true",
          "  images:",
          "    auto_resize: false",
          "    block_images: true",
          "  terminal:",
          "    show_images: false",
          "    clear_on_shrink: true",
          "  markdown:",
          "    code_block_indent: '    '",
          "    mermaid: 'off'",
          "  notices:",
          "    cache_misses: false",
          "    compaction_costs: true",
          "  codemode:",
          "    mode: only",
          "    inline_budget: 4000",
          "",
        ].join("\n"),
        "utf8",
      );

      // Project layer overrides one field per group to verify precedence
      writeFileSync(
        join(cwd, ".lykos", "config.yaml"),
        [
          "retry:",
          "  max_retries: 7",
          "engine:",
          "  thinking_level: high",
          "",
        ].join("\n"),
        "utf8",
      );

      const sm = createEngineSettingsManager({ cwd, globalDir });

      // Model group
      assert.equal(sm.getDefaultProvider(), "anthropic");
      assert.equal(sm.getDefaultModel(), "claude-sonnet-4-5");
      assert.equal(sm.getDefaultThinkingLevel(), "high"); // overridden by project
      assert.deepEqual(sm.getThinkingBudgets(), { low: 1024, high: 8192 });
      assert.equal(sm.getTransport(), "sse");
      assert.deepEqual(sm.getEnabledModels(), ["anthropic/claude-sonnet-4-5"]);

      // Compaction + branch summary group
      assert.equal(sm.getCompactionEnabled(), true);
      assert.equal(sm.getCompactionReserveTokens(), 12000);
      assert.equal(sm.getCompactionKeepRecentTokens(), 18000);
      assert.equal(sm.getBranchSummarySettings().reserveTokens, 9000);
      assert.equal(sm.getBranchSummarySkipPrompt(), true);

      // Retry group
      const retry = sm.getRetrySettings();
      assert.equal(retry.enabled, true);
      assert.equal(retry.maxRetries, 7); // overridden by project
      assert.equal(retry.baseDelayMs, 1500);
      assert.equal(retry.maxAgentDelayMs, 30000);

      // Shell & queue group
      assert.equal(sm.getShellPath(), "/bin/bash");
      assert.equal(sm.getShellCommandPrefix(), "set -e");
      assert.equal(sm.getSteeringMode(), "all");
      assert.equal(sm.getFollowUpMode(), "all");
      assert.equal(sm.getCacheWarmingMode(), "off");

      // Images, terminal, markdown, notices, codemode groups
      assert.equal(sm.getImageAutoResize(), false);
      assert.equal(sm.getBlockImages(), true);
      assert.equal(sm.getShowImages(), false);
      assert.equal(sm.getClearOnShrink(), true);
      assert.equal(sm.getCodeBlockIndent(), "    ");
      assert.equal(sm.getMermaidRenderingMode(), "off");
      assert.equal(sm.getNotices().cacheMisses, false);
      assert.equal(sm.getNotices().compactionCosts, true);
      assert.equal(sm.getGlobalSettings().codemode?.mode, "only");
      assert.equal(sm.getGlobalSettings().codemode?.inlineBudget, 4000);

      // Untrusted project ignores project layer
      const untrusted = createEngineSettingsManager({ cwd, globalDir, projectTrusted: false });
      assert.equal(untrusted.getDefaultThinkingLevel(), "medium");
      assert.equal(untrusted.getRetrySettings().maxRetries, 5);

      // Provenance: loadConfig() preserves global and project layers for source reporting
      const loaded = loadConfig({ cwd, globalDir });
      const globalLayer = loaded.layers.find((l) => l.name === "global");
      const projectLayer = loaded.layers.find((l) => l.name === "project");
      assert.equal(globalLayer?.value.retry?.max_retries, 5);
      assert.equal(projectLayer?.value.retry?.max_retries, 7);
      assert.equal(projectLayer?.value.engine?.thinking_level, "high");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps untrusted project engine settings and resources out of a booted session", async () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-untrusted-engine-settings-"));
    try {
      const globalDir = join(root, "home");
      const cwd = join(root, "project");
      const projectDir = join(cwd, ".lykos");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(join(projectDir, "prompts"), { recursive: true });
      writeFileSync(join(globalDir, "config.yaml"), "engine:\n  transport: sse\n");
      writeFileSync(join(projectDir, "config.yaml"), "engine:\n  transport: websocket\n");
      writeFileSync(join(projectDir, "prompts", "project-only.md"), "project-only prompt\n");
      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      const { session } = await boot({
        cwd,
        globalDir,
        config: loadConfig({ cwd, globalDir }).resolved,
        model: { provider: "test", id: "stub" } as BootConfig["model"],
        modelRuntime,
        gate: new AutoApproveGate(),
        ledgerPath: ":memory:",
        modelSpec: "test/stub",
        engineProjectTrusted: false,
      });
      try {
        assert.equal(session.settingsManager.isProjectTrusted(), false);
        assert.equal(session.settingsManager.getTransport(), "sse");
        assert.ok(!session.promptTemplates.some((prompt) => prompt.name === "project-only"));
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("saves runtime engine changes to the right config.yaml layer without touching settings.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-settings-save-"));
    try {
      const globalDir = join(root, "home");
      const cwd = join(root, "project");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(join(cwd, ".lykos"), { recursive: true });

      const globalYaml = join(globalDir, "config.yaml");
      writeFileSync(globalYaml, "budget:\n  per_run_usd: 2.5\n", "utf8");

      const sm = createEngineSettingsManager({ cwd, globalDir });
      sm.setDefaultThinkingLevel("high");
      sm.setRetryEnabled(false);
      await sm.flush();

      const saved = readFileSync(globalYaml, "utf8");
      assert.match(saved, /per_run_usd:\s*2\.5/, "unrelated Lykos keys must be preserved");
      assert.match(saved, /thinking_level:\s*high/);
      assert.match(saved, /enabled:\s*false/);
      assert.equal(existsSync(join(globalDir, "settings.json")), false, "must never write settings.json");
      assert.equal(existsSync(join(cwd, ".lykos", "settings.json")), false, "must never write project settings.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves flow mappings, numeric-looking strings, and CRLF when saving", () => {
    const original = "# keep line endings\r\nengine: { transport: sse, shell_command_prefix: command } # keep\r\n";
    const saved = applyEngineSettingsToConfigYamlText(
      original,
      { transport: "sse", shellCommandPrefix: "command" },
      { transport: "websocket", shellCommandPrefix: "001" },
    );
    assert.deepEqual(parseYaml(saved), { engine: { transport: "websocket", shell_command_prefix: "001" } });
    assert.match(saved, /# keep line endings\r\n/);
    assert.match(saved, /# keep\r\n$/);
  });

  it("honors the document schema and copies aliased settings before modifying them", () => {
    const original = "%YAML 1.1\n---\ndefaults: &defaults { shell_command_prefix: echo }\nengine: *defaults\n";
    const saved = applyEngineSettingsToConfigYamlText(original, { shellCommandPrefix: "echo" }, { shellCommandPrefix: "n" });
    assert.deepEqual(parseYaml(saved), { defaults: { shell_command_prefix: "echo" }, engine: { shell_command_prefix: "n" } });
    const savedScalar = applyEngineSettingsToConfigYamlText(saved, { shellCommandPrefix: "n" }, { shellCommandPrefix: "y" });
    assert.deepEqual(parseYaml(savedScalar), { defaults: { shell_command_prefix: "echo" }, engine: { shell_command_prefix: "y" } });
  });

  it("keeps a symlinked configuration file linked during saves", async (test) => {
    const globalDir = mkdtempSync(join(tmpdir(), "lykos-settings-link-"));
    try {
      const configPath = join(globalDir, "config.yaml");
      const targetPath = join(globalDir, "settings-target.yaml");
      writeFileSync(targetPath, "engine:\n  thinking_level: low\n");
      try {
        symlinkSync(targetPath, configPath, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        return test.skip("File symlinks require Developer Mode or administrator privileges on Windows");
      }
      const manager = createEngineSettingsManager({ cwd: globalDir, globalDir });
      manager.setDefaultThinkingLevel("high");
      await manager.flush();
      assert.ok(lstatSync(configPath).isSymbolicLink());
      assert.deepEqual(parseYaml(readFileSync(targetPath, "utf8")), { engine: { thinking_level: "high" } });
    } finally {
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite YAML held by another writer", () => {
    const globalDir = mkdtempSync(join(tmpdir(), "lykos-settings-lock-"));
    const configPath = join(globalDir, "config.yaml");
    const original = "engine:\n  thinking_level: low\n";
    writeFileSync(configPath, original);
    const release = lockSync(globalDir, { realpath: false });
    try {
      const storage = new ConfigYamlSettingsStorage({ cwd: globalDir, globalDir });
      assert.throws(() => storage.withLock("global", () => '{"defaultThinkingLevel":"high"}'), { code: "ELOCKED" });
      assert.equal(readFileSync(configPath, "utf8"), original);
    } finally {
      release();
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("preserves every comment and untouched line byte-for-byte when saving an engine setting (B3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-settings-comments-"));
    try {
      const globalDir = join(root, "home");
      const cwd = join(root, "project");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(join(cwd, ".lykos"), { recursive: true });

      const original = [
        "# my notes",
        "models:",
        "  default: deepseek/deepseek-chat # cheap one",
        "# gate settings",
        "gate:",
        "  enabled: true",
        "",
      ].join("\n");
      const globalYaml = join(globalDir, "config.yaml");
      writeFileSync(globalYaml, original, "utf8");

      const sm = createEngineSettingsManager({ cwd, globalDir });
      sm.setDefaultThinkingLevel("high");
      await sm.flush();

      const saved = readFileSync(globalYaml, "utf8");
      assert.equal(saved, `${original}\nengine:\n  thinking_level: high\n`);

      // Updating an existing commented scalar keeps its inline comment intact too.
      sm.setDefaultModelAndProvider("anthropic", "claude-sonnet-4-5");
      await sm.flush();
      const savedAfterModel = readFileSync(globalYaml, "utf8");
      assert.equal(
        savedAfterModel,
        `${original.replace("deepseek/deepseek-chat", "anthropic/claude-sonnet-4-5")}\nengine:\n  thinking_level: high\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never reads or writes settings.json, mcp.json, or keybindings.json during a real session", async () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-settings-fswatch-"));
    const homeDir = join(root, "home");
    const cwd = join(root, "project");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(cwd, ".lykos"), { recursive: true });

    // Plant forbidden JSON files in both global and project dirs
    for (const dir of [homeDir, join(cwd, ".lykos")]) {
      writeFileSync(join(dir, "settings.json"), '{"defaultThinkingLevel":"high"}\n', "utf8");
      writeFileSync(join(dir, "mcp.json"), '{"mcpServers":{}}\n', "utf8");
      writeFileSync(join(dir, "keybindings.json"), '{}\n', "utf8");
    }

    const prevHome = process.env.LYKOS_HOME_DIR;
    const prevAgent = process.env.LYKOS_CODING_AGENT_DIR;
    process.env.LYKOS_HOME_DIR = homeDir;
    process.env.LYKOS_CODING_AGENT_DIR = homeDir;

    const fsMod = require("node:fs") as Record<string, (...args: unknown[]) => unknown>;
    const watched = ["existsSync", "readFileSync", "writeFileSync", "openSync", "statSync", "accessSync"] as const;
    const originals = new Map<string, (...args: unknown[]) => unknown>();
    const forbiddenHits: string[] = [];
    const norm = (p: string): string => resolve(p).replace(/\\/g, "/").toLowerCase();
    const rootNorm = norm(root);

    for (const name of watched) {
      const orig = fsMod[name];
      if (typeof orig !== "function") continue;
      originals.set(name, orig);
      fsMod[name] = function (this: unknown, ...args: unknown[]) {
        const arg0 = args[0];
        if (typeof arg0 === "string") {
          const p = norm(arg0);
          if (
            p.startsWith(rootNorm) &&
            (p.endsWith("/settings.json") || p.endsWith("/mcp.json") || p.endsWith("/keybindings.json"))
          ) {
            forbiddenHits.push(`${name}:${p}`);
          }
        }
        return orig.apply(this, args);
      };
    }
    syncBuiltinESMExports();

    try {
      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      let session: AgentSession | undefined;
      const createSession = (async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
        const result = await createAgentSession(options);
        session = result.session;
        return result;
      }) as typeof createAgentSession;

      await boot(
        {
          cwd,
          config: SHIPPED_DEFAULTS,
          model: { provider: "test", id: "stub" } as BootConfig["model"],
          modelRuntime,
          gate: new AutoApproveGate(),
          ledgerPath: ":memory:",
          modelSpec: "test/stub",
        },
        { createSession },
      );

      session?.dispose();
      assert.deepEqual(forbiddenHits, [], `forbidden JSON settings files touched: ${forbiddenHits.join(", ")}`);
    } finally {
      for (const [name, orig] of originals) fsMod[name] = orig;
      syncBuiltinESMExports();
      if (prevHome === undefined) delete process.env.LYKOS_HOME_DIR;
      else process.env.LYKOS_HOME_DIR = prevHome;
      if (prevAgent === undefined) delete process.env.LYKOS_CODING_AGENT_DIR;
      else process.env.LYKOS_CODING_AGENT_DIR = prevAgent;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
