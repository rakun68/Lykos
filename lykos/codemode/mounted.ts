// P24 T311: mounted tools reachable from a Code Mode script, through the same dispatcher `tool_call` uses.
//
// A mounted tool is registered but not declared. The engine lets a script call only active `direct` tools and
// `deferred` ones (`_getCallableTools`), so each mounted tool is given `exposure: "deferred"`: callable from a
// script, never declared, never listed in the `codemode` description. Its `execute` runs through
// `dispatchMountedTool`. A nested call goes through the session's `tool_call` hooks first (the gate, the specialist
// guard, the seal), so an off-limits tool is registered too: the guard refuses it and records the refusal, where an
// unregistered name would only answer "not found".

import type { ToolDefinition } from "@lykos/coding-agent";
import { dispatchMountedTool, TOOL_CALL_TOOL_NAME, type ToolCallToolOpts } from "../tools/tool-call.js";
import { TOOL_SEARCH_TOOL_NAME } from "../tools/tool-search.js";

/**
 * Replace, in place, every tool in `customTools` that is not in `activeToolNames` with a deferred copy whose
 * `execute` dispatches to the original. `tool_call` reads the same array, so its call reaches the copy and is
 * dispatched twice: a refusal happens at the first and records once, and validation is idempotent.
 */
export function exposeMountedToolsToScripts(
  customTools: ToolDefinition[],
  activeToolNames: readonly string[],
  dispatch: Omit<ToolCallToolOpts, "tools">,
): string[] {
  const active = new Set(activeToolNames);
  const exposed: string[] = [];
  for (let i = 0; i < customTools.length; i++) {
    const original = customTools[i]!;
    if (active.has(original.name) || original.name === TOOL_CALL_TOOL_NAME || original.name === TOOL_SEARCH_TOOL_NAME) continue;
    customTools[i] = {
      ...original,
      exposure: "deferred",
      execute: (toolCallId, args, signal, onUpdate, ctx) =>
        dispatchMountedTool({ ...dispatch, tools: [original] }, toolCallId, original.name, args, signal, onUpdate, ctx),
    };
    exposed.push(original.name);
  }
  return exposed;
}
