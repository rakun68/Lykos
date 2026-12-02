// P24 (T310): the engine's `codemode` tool, loaded by Lykos when `engine.codemode.enabled` is true.
//
// The engine's own `createCodemodeExtension` registers renderers for its TUI and exposes the model catalog to
// scripts. Lykos renders in its Rust TUI and owns model policy (rule 3), so it builds the tool from
// `createCodemodeToolDefinition` (exported by patch 0034) with `models: false`, and keeps `execute` and
// `prepareLoadout` in its own hands: later tickets add the breaker and the footer (T313) and the background limit
// (T318) around `execute`.
//
// Fixed at boot (rule 9): `mode` and `inline_budget` are read from the settings resolved before the session started,
// never from settings that can change mid-session, so the `codemode` declaration is the same on every request.

import { CODEMODE_TOOL_NAME, createCodemodeToolDefinition } from "@lykos/coding-agent";
import type { CodemodeToolDetails, ExtensionAPI, InlineExtension, ToolDefinition, ToolLoadout, ToolLoadoutChanges } from "@lykos/coding-agent";
import type { CodemodeSettings } from "./settings.js";

export const CODEMODE_EXTENSION_NAME = "lykos-codemode";

/** D4 + T311: the codemode half of the pair; `EVAL_CODEMODE_NOTE` (`tools/eval.ts`) is the other. */
export const CODEMODE_EVAL_NOTE =
  "Mounted tools in the catalog are callable as `tools.<name>(args)`. Use `codemode` to call tools from a script; use `eval` to compute with Node APIs in a runtime that keeps its state.";

type CodemodeDefinition = ToolDefinition<ReturnType<typeof createCodemodeToolDefinition>["parameters"], CodemodeToolDetails | undefined>;
export type CodemodeExecute = CodemodeDefinition["execute"];

export interface LykosCodemodeOptions {
  settings: CodemodeSettings;
  /** Wraps the engine's `execute`. Later tickets compose theirs here; absent, the engine's runs as is. */
  wrapExecute?: (inner: CodemodeExecute) => CodemodeExecute;
}

/** The `codemode` tool definition Lykos registers, built against the extension API it is registered through. */
export function lykosCodemodeTool(engine: Pick<ExtensionAPI, "appendEntry" | "getAllTools">, opts: LykosCodemodeOptions): CodemodeDefinition {
  const { settings } = opts;
  const base = createCodemodeToolDefinition({
    models: false,
    appendEntry: (customType, data) => engine.appendEntry(customType, data),
    getToolNamespace: (name) => engine.getAllTools().find((tool) => tool.name === name)?.namespace,
    getToolGuidelines: () => new Map(engine.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
    getMode: () => settings.mode,
    getInlineBudget: () => settings.inlineBudget,
  });
  const prepare = base.prepareLoadout;
  return {
    ...base,
    prepareLoadout: (loadout: ToolLoadout): ToolLoadoutChanges => {
      const changes = prepare?.(loadout) ?? {};
      const own = changes.descriptions?.[CODEMODE_TOOL_NAME];
      if (own === undefined) return changes;
      return { ...changes, descriptions: { ...changes.descriptions, [CODEMODE_TOOL_NAME]: `${own}\n\n${CODEMODE_EVAL_NOTE}` } };
    },
    execute: opts.wrapExecute !== undefined ? opts.wrapExecute(base.execute) : base.execute,
  };
}

export function createLykosCodemodeExtension(opts: LykosCodemodeOptions): InlineExtension {
  return {
    name: CODEMODE_EXTENSION_NAME,
    factory: (engine) => {
      engine.registerTool({ ...lykosCodemodeTool(engine, opts), defaultActive: false });
    },
  };
}
