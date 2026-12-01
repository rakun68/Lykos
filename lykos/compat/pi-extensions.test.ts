// P23 (#65, T297):
// 1. A Pi community extension package declaring `"pi"` in package.json and
//    importing `@earendil-works/pi-coding-agent` loads and runs a tool in a real
//    Lykos session.
// 2. A session in a project holding `.pi/settings.json`, `.pi/skills/`,
//    `.pi/prompts/` and `.pi/SYSTEM.md` loads none of them, and loads the
//    `.lykos/` equivalents.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@lykos/ai/providers/faux";
import { ModelRuntime } from "@lykos/coding-agent";
import { Type } from "typebox";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import { AutoApproveGate } from "../gate/approval.js";
import { boot, type BootConfig } from "../session/boot.js";

describe("Pi community extension compatibility (#65)", () => {
  it("does not load the engine when resolving shipped configuration defaults", () => {
    const probe = `
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "@lykos/coding-agent") throw new Error("Defaults tried to load the engine");
          return nextResolve(specifier, context);
        },
      });
      await import("./lykos/config/defaults.ts");
    `;
    execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", probe], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      stdio: "pipe",
      timeout: 30_000,
    });
  });

  it("loads a fixture package with a 'pi' manifest importing @earendil-works/pi-coding-agent and @mariozechner/pi-coding-agent (including UI exports) and runs its tool in a booted Lykos session", async () => {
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

      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("community_ping", { message: "hello" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      modelRuntime.registerNativeProvider(faux.provider);
      const model = faux.getModel();
      const { session } = await boot(
        {
          cwd,
          globalDir: homeDir,
          config: {
            ...SHIPPED_DEFAULTS,
            extensions: [{ name: "sample-pi-community-ext", version: "1.0.0" }],
          },
          model,
          modelRuntime,
          gate: new AutoApproveGate(),
          ledgerPath: ":memory:",
          modelSpec: `${model.provider}/${model.id}`,
        },
      );

      try {
        assert.ok(session.getActiveToolNames().includes("community_ping"));
        await session.prompt("Call community_ping with hello.");
        const result = session.messages.find((m) => m.role === "toolResult" && m.toolName === "community_ping");
        assert.ok(result?.role === "toolResult");
        assert.equal(result.isError, false, JSON.stringify(result.content));
        assert.deepEqual(result.content, [
          { type: "text", text: "pong:hello:.lykos:function,function,function,function,function" },
        ]);
      } finally {
        session.dispose();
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
      writeFileSync(join(cwd, ".lykos", "config.yaml"), "engine:\n  thinking_level: low\n", "utf8");
      writeFileSync(
        join(cwd, ".lykos", "skills", "lykos-skill", "SKILL.md"),
        "---\nname: lykos-skill\ndescription: Valid Lykos skill\n---\nLYKOS_SKILL_MARKER\n",
        "utf8",
      );
      writeFileSync(join(cwd, ".lykos", "prompts", "lykos-prompt.md"), "LYKOS_PROMPT_MARKER\n", "utf8");
      writeFileSync(join(cwd, ".lykos", "SYSTEM.md"), "LYKOS_SYSTEM_MARKER\n", "utf8");

      const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
      const { session, skillNames } = await boot({
        cwd,
        config: SHIPPED_DEFAULTS,
        model: { provider: "test", id: "stub" } as BootConfig["model"],
        modelRuntime,
        gate: new AutoApproveGate(),
        ledgerPath: ":memory:",
        modelSpec: "test/stub",
      });
      try {
        assert.equal(session.settingsManager.getDefaultThinkingLevel(), "low");
        assert.ok(skillNames.includes("lykos-skill"));
        assert.ok(!skillNames.includes("pi-only-skill"));
        const promptNames = session.promptTemplates.map((p) => p.name);
        assert.ok(promptNames.includes("lykos-prompt"));
        assert.ok(!promptNames.includes("pi-only-prompt"));
        assert.match(session.systemPrompt, /LYKOS_SYSTEM_MARKER/);
        assert.doesNotMatch(session.systemPrompt, /PI_SYSTEM_MARKER/);
      } finally {
        session.dispose();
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
