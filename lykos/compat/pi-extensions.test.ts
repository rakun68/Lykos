// P23 (#65, T297):
// 1. A Pi community extension package declaring `"pi"` in package.json and
//    importing `@earendil-works/pi-coding-agent` loads and runs a tool in a real
//    Lykos session.
// 2. A session in a project holding `.pi/settings.json`, `.pi/skills/`,
//    `.pi/prompts/` and `.pi/SYSTEM.md` loads none of them, and loads the
//    `.lykos/` equivalents.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@lykos/coding-agent";
import type { AgentSession, CreateAgentSessionOptions, CreateAgentSessionResult } from "@lykos/coding-agent";
import { Type } from "typebox";
import { installPiExtensionCompat } from "./pi-extensions.js";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import { AutoApproveGate } from "../gate/approval.js";
import { boot, type BootConfig } from "../session/boot.js";

describe("Pi community extension compatibility (#65)", () => {
  it("loads a fixture package with a 'pi' manifest importing @earendil-works/pi-coding-agent and @mariozechner/pi-coding-agent (including UI exports) and runs its tool in a booted Lykos session", async () => {
    installPiExtensionCompat();
    const root = mkdtempSync(join(tmpdir(), "lykos-compat-ext-"));
    const prevHome = process.env.LYKOS_HOME_DIR;
    try {
      const homeDir = join(root, "home");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      process.env.LYKOS_HOME_DIR = homeDir;

      const pkgDir = join(homeDir, "npm", "node_modules", "sample-pi-community-ext");
      mkdirSync(join(pkgDir, "src"), { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify(
          {
            name: "sample-pi-community-ext",
            version: "1.0.0",
            type: "module",
            keywords: ["pi-package"],
            pi: {
              extensions: ["./src/index.ts"],
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      writeFileSync(
        join(pkgDir, "src", "index.ts"),
        [
          'import { CONFIG_DIR_NAME, DynamicBorder, getMarkdownTheme, keyHint, type ExtensionAPI } from "@earendil-works/pi-coding-agent";',
          'import { DynamicBorder as LegacyBorder, getMarkdownTheme as legacyMarkdownTheme } from "@mariozechner/pi-coding-agent";',
          'import { Type } from "@earendil-works/pi-ai";',
          "",
          "export default function (api: ExtensionAPI) {",
          "  api.registerTool({",
          '    name: "community_ping",',
          '    label: "Community Ping",',
          '    description: "Returns a greeting from a Pi community extension.",',
          "    parameters: Type.Object({ message: Type.String() }),",
          "    async execute(_id, params) {",
          '      const types = [typeof DynamicBorder, typeof getMarkdownTheme, typeof keyHint, typeof LegacyBorder, typeof legacyMarkdownTheme].join(",");',
          '      return { content: [{ type: "text", text: `pong:${params.message}:${CONFIG_DIR_NAME}:${types}` }], details: {} };',
          "    },",
          "  });",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      let captured: { session: AgentSession; options: CreateAgentSessionOptions } | undefined;
      const createSession = (async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
        const result = await createAgentSession(options);
        captured = { session: result.session, options };
        return result;
      }) as typeof createAgentSession;

      await boot(
        {
          cwd,
          globalDir: homeDir,
          config: {
            ...SHIPPED_DEFAULTS,
            extensions: [{ name: "sample-pi-community-ext", version: "1.0.0" }],
          },
          model: { provider: "test", id: "stub" } as BootConfig["model"],
          modelRuntime,
          gate: new AutoApproveGate(),
          ledgerPath: ":memory:",
          modelSpec: "test/stub",
        },
        { createSession },
      );

      assert.ok(captured, "expected boot() to create a session");
      try {
        const extResult = captured.options.resourceLoader?.getExtensions();
        assert.ok(extResult, "expected booted session to have a resourceLoader");
        assert.equal(extResult.errors.length, 0, `extension load errors: ${JSON.stringify(extResult.errors)}`);
        const loaded = extResult.extensions.find((e) => e.tools.has("community_ping"));
        assert.ok(loaded, "expected community_ping tool to be registered from 'pi' manifest inside boot()");

        const tool = loaded.tools.get("community_ping")!.definition;
        const result = await tool.execute(
          "call-1",
          { message: "hello" },
          new AbortController().signal,
          undefined,
          {} as never,
        );
        const firstText = result.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
        assert.equal(firstText, "pong:hello:.lykos:function,function,function,function,function");
      } finally {
        captured.session.dispose();
      }
    } finally {
      if (prevHome === undefined) delete process.env.LYKOS_HOME_DIR;
      else process.env.LYKOS_HOME_DIR = prevHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Project .pi/ isolation vs .lykos/ (#65)", () => {
  it("loads none of .pi/{settings.json,skills,prompts,SYSTEM.md} and loads .lykos/ equivalents", async () => {
    const root = mkdtempSync(join(tmpdir(), "lykos-project-isolation-"));
    const prevHome = process.env.LYKOS_HOME_DIR;
    const prevAgent = process.env.LYKOS_CODING_AGENT_DIR;
    const homeDir = join(root, "home");
    const cwd = join(root, "project");
    process.env.LYKOS_HOME_DIR = homeDir;
    process.env.LYKOS_CODING_AGENT_DIR = homeDir;

    try {
      // Seed forbidden .pi/ files
      mkdirSync(join(cwd, ".pi", "skills", "pi-only-skill"), { recursive: true });
      mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
      writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }), "utf8");
      writeFileSync(
        join(cwd, ".pi", "skills", "pi-only-skill", "SKILL.md"),
        "---\nname: pi-only-skill\ndescription: Must never load\n---\nPI_SKILL_MARKER\n",
        "utf8",
      );
      writeFileSync(join(cwd, ".pi", "prompts", "pi-only-prompt.md"), "PI_PROMPT_MARKER\n", "utf8");
      writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "PI_SYSTEM_MARKER\n", "utf8");

      // Seed valid .lykos/ equivalents
      mkdirSync(join(cwd, ".lykos", "skills", "lykos-skill"), { recursive: true });
      mkdirSync(join(cwd, ".lykos", "prompts"), { recursive: true });
      writeFileSync(
        join(cwd, ".lykos", "skills", "lykos-skill", "SKILL.md"),
        "---\nname: lykos-skill\ndescription: Valid Lykos skill\n---\nLYKOS_SKILL_MARKER\n",
        "utf8",
      );
      writeFileSync(join(cwd, ".lykos", "prompts", "lykos-prompt.md"), "LYKOS_PROMPT_MARKER\n", "utf8");
      writeFileSync(join(cwd, ".lykos", "SYSTEM.md"), "LYKOS_SYSTEM_MARKER\n", "utf8");

      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: homeDir,
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noThemes: true,
      });
      await loader.reload();

      const skillNames = loader.getSkills().skills.map((s) => s.name);
      assert.ok(skillNames.includes("lykos-skill"), `expected lykos-skill in ${JSON.stringify(skillNames)}`);
      assert.equal(skillNames.includes("pi-only-skill"), false, "must not load .pi/skills/");

      const promptNames = loader.getPrompts().prompts.map((p) => p.name);
      assert.ok(promptNames.includes("lykos-prompt"), `expected lykos-prompt in ${JSON.stringify(promptNames)}`);
      assert.equal(promptNames.includes("pi-only-prompt"), false, "must not load .pi/prompts/");

      const systemPrompt = loader.getSystemPrompt() ?? "";
      assert.ok(systemPrompt.includes("LYKOS_SYSTEM_MARKER"), "expected .lykos/SYSTEM.md to load");
      assert.equal(systemPrompt.includes("PI_SYSTEM_MARKER"), false, "must not load .pi/SYSTEM.md");

      // Also verify a full booted Lykos session sees no .pi/ resources.
      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      let captured: { session: AgentSession; options: CreateAgentSessionOptions } | undefined;
      const createSession = (async (options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> => {
        const result = await createAgentSession(options);
        captured = { session: result.session, options };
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

      assert.ok(captured);
      try {
        const bootedSkills = captured.options.resourceLoader?.getSkills().skills.map((s) => s.name) ?? [];
        assert.equal(bootedSkills.includes("pi-only-skill"), false, "booted session must not load .pi/skills/");
      } finally {
        captured.session.dispose();
      }
    } finally {
      if (prevHome === undefined) delete process.env.LYKOS_HOME_DIR;
      else process.env.LYKOS_HOME_DIR = prevHome;
      if (prevAgent === undefined) delete process.env.LYKOS_CODING_AGENT_DIR;
      else process.env.LYKOS_CODING_AGENT_DIR = prevAgent;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
