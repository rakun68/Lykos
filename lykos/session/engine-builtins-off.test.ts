// P23 (#62), updated P24 (ADR-0066): Engine 1.6.1 ships built-in extensions (codemode, tool-search,
// mcp, llama.cpp) and idle cache warming. Lykos never loads Engine's `builtin:*` extensions through
// discovery and vetoes every warm request (ADR-0065, decision 9). Code Mode is loaded from config
// (`engine.codemode.enabled`, ADR-0066) through Lykos's own SDK extension wrapper rather than
// `builtin:codemode`.
//
// The session here is Engine's real `createAgentSession`, given the resource loader and settings
// manager `boot` built: the guard is tested against what boot actually hands Engine.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ModelRuntime, createAgentSession } from "@lykos/coding-agent";
import type { AgentSession, CreateAgentSessionOptions, CreateAgentSessionResult } from "@lykos/coding-agent";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import { AutoApproveGate } from "../gate/approval.js";
import type { BootConfig } from "./boot.js";
import { boot } from "./boot.js";

const ENGINE_BUILTIN_EXTENSIONS = ["codemode", "tool-search", "mcp", "llama.cpp"];

async function bootReal(): Promise<{ session: AgentSession; options: CreateAgentSessionOptions; cleanup: () => void }> {
  const cwd = mkdtempSync(join(tmpdir(), "lykos-engine-builtins-"));
  const prevAgentDir = process.env.LYKOS_CODING_AGENT_DIR;
  const prevEngineHost = process.env.LYKOS_HOME_DIR;
  process.env.LYKOS_CODING_AGENT_DIR = join(cwd, "engine-agent");
  process.env.LYKOS_HOME_DIR = join(cwd, "engine-agent");
  const restore = (): void => {
    if (prevAgentDir === undefined) delete process.env.LYKOS_CODING_AGENT_DIR;
    else process.env.LYKOS_CODING_AGENT_DIR = prevAgentDir;
    if (prevEngineHost === undefined) delete process.env.LYKOS_HOME_DIR;
    else process.env.LYKOS_HOME_DIR = prevEngineHost;
  };
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null });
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
    assert.ok(captured, "boot must create its session through createSession");
    const { session, options } = captured;
    return {
      session,
      options,
      cleanup: () => {
        session.dispose();
        restore();
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  } catch (error) {
    restore();
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
}

describe("Engine 1.6.1 built-ins stay off in a Lykos session (#62)", () => {
  it("loads none of Engine's built-in extensions and registers none of their tools", async () => {
    const { session, options, cleanup } = await bootReal();
    try {
      const loaded = options.resourceLoader?.getExtensions().extensions.map((e) => e.path) ?? [];
      for (const name of ENGINE_BUILTIN_EXTENSIONS) {
        assert.equal(loaded.includes(`builtin:${name}`), false, `builtin:${name} must not load`);
      }
      // Lykos has its own `tool_search`, so a tool is told apart by the extension it came from, not its name.
      // With Engine's discovery on, these tools carry `builtin:codemode` and `builtin:tool-search`.
      const builtinPaths = new Set(ENGINE_BUILTIN_EXTENSIONS.map((name) => `builtin:${name}`));
      const fromBuiltin = session.getAllTools().filter((t) => builtinPaths.has(t.sourceInfo.path));
      assert.deepEqual(fromBuiltin.map((t) => `${t.name} (${t.sourceInfo.path})`), []);
    } finally {
      cleanup();
    }
  });

  it("gives the model exactly the tools Lykos names (including Lykos-wrapped codemode by default), every one Lykos's own", async () => {
    const { session, options, cleanup } = await bootReal();
    try {
      // P24 T326 (D5, ADR-0066): `engine.codemode.enabled` defaults to `true`, so Lykos's inline extension
      // adds `codemode` to the active tools (`options.tools`) and exposes mounted tools with `exposure: "deferred"`.
      assert.deepEqual(session.getActiveToolNames(), options.tools);
      assert.ok(session.getActiveToolNames().includes("codemode"), "codemode is active by default");
      const codemode = session.getAllTools().find((t) => t.name === "codemode");
      assert.ok(codemode, "codemode is registered by default");
      assert.equal(
        codemode.sourceInfo.path,
        "<inline:lykos-codemode>",
        `codemode must come from Lykos's inline extension wrapper, got ${codemode.sourceInfo.path}`,
      );
      // Lykos registers its tools through the SDK or its own inline extension; anything else is Engine adding one.
      const notLykos = session
        .getAllTools()
        .filter((t) => !t.sourceInfo.path.startsWith("<sdk:") && t.sourceInfo.path !== "<inline:lykos-codemode>");
      assert.deepEqual(notLykos.map((t) => `${t.name} (${t.sourceInfo.path})`), []);
    } finally {
      cleanup();
    }
  });

  it("vetoes every cache-warming request Engine would send", async () => {
    const { options, cleanup } = await bootReal();
    try {
      const runner = options.resourceLoader?.getExtensions().runtime;
      assert.ok(runner, "the loader exposes its extension runtime");
      const handlers = options.resourceLoader!
        .getExtensions()
        .extensions.flatMap((e) => e.handlers.get("cache_warming_decision") ?? []);
      assert.ok(handlers.length > 0, "a Lykos extension must handle cache_warming_decision");
      for (const handler of handlers) {
        const result = (await handler(
          { type: "cache_warming_decision", action: "warm", warmCost: 0, missCost: 1, continuationProbability: 1 },
          {} as never,
        )) as { action?: string } | undefined;
        assert.equal(result?.action, "stop");
      }
    } finally {
      cleanup();
    }
  });
});
