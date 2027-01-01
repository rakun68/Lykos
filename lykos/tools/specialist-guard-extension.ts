/**
 * Specialists band 2 ticket 02: the enforcement point.
 *
 * Engine fires `tool_call` before any tool executes and a handler may block it
 * (`dist/core/extensions/types.d.ts`: "Fired before a tool executes. Can block."),
 * which is the only interception that reaches EVERY tool by name — Lykos's own
 * gate shadows `write`, `edit` and `bash` and cannot refuse `read` or a custom
 * tool. Both `tools_mode` values refuse here. The modes differ in what the
 * request carries, never in what is enforced, which is what makes `append` the
 * safe default rather than the lax one.
 *
 * **The restriction is an object the session holds**, handed to this guard, to `tool_call` and to the `/specialist`
 * switch, and read at each call. A subagent's session runs in the same process, so nothing here may live in
 * `process.env`, on `globalThis` or in the module: the child's restriction would replace its parent's.
 */

import type { InlineExtension, ToolCallEvent, ToolCallEventResult } from "@lykos/coding-agent";
import type { DenialLog } from "../gate/approval.js";
import { DEFAULT_REGISTRY_OFF_TOOLS } from "../config/extensions.js";

/** What one session's specialist may not call. A switch of specialist changes it in place. */
export interface SpecialistRestriction {
  specialistName?: string | undefined;
  offLimitTools?: readonly string[] | undefined;
  /** What a refusal names as usable instead. */
  allowedTools?: readonly string[] | undefined;
}

export function buildSpecialistRefusal(
  specialist: string,
  disallowedTool: string,
  allowedTools: readonly string[],
): string {
  const allowed = allowedTools.length > 0 ? allowedTools.join(", ") : "(none)";
  return (
    `lykos: refused \u2014 the "${specialist}" specialist does not allow ${disallowedTool}. ` +
    `This is a configuration choice, not a failure, and retrying the same call will be refused again.\n` +
    `Allowed here: ${allowed}. Use one of those, or say what you need and stop.`
  );
}

export interface SpecialistGuardHandlerOpts {
  restriction?: SpecialistRestriction;
  registryOffTools?: readonly string[];
  denials?: DenialLog;
}

/** Whether the specialist's off-limit list names the tool, itself or by a pattern. */
export function isOffLimits(toolName: string, restriction: SpecialistRestriction | undefined): boolean {
  // `mcp__docs__*`: the tools of an MCP server are not known when the config is read.
  const named = (entry: string): boolean => entry === toolName || (entry.endsWith("*") && toolName.startsWith(entry.slice(0, -1)));
  return restriction?.offLimitTools?.some(named) === true;
}

/** The refusal of a tool the specialist or the registry switches off, recorded in `denials`; undefined when it may run. */
export function refuseOffLimits(toolName: string, opts: SpecialistGuardHandlerOpts): string | undefined {
  const { restriction } = opts;
  const off = isOffLimits(toolName, restriction) || (opts.registryOffTools ?? DEFAULT_REGISTRY_OFF_TOOLS).includes(toolName);
  if (!off) return undefined;
  const specialist = restriction?.specialistName ?? "unnamed";
  opts.denials?.record("specialist_restricted", toolName, specialist);
  return buildSpecialistRefusal(specialist, toolName, restriction?.allowedTools ?? []);
}

export function createSpecialistGuardHandler(
  opts: SpecialistGuardHandlerOpts = {},
): (event: ToolCallEvent) => ToolCallEventResult | undefined {
  return (event) => {
    const reason = refuseOffLimits(event.toolName, opts);
    return reason === undefined ? undefined : { block: true, reason };
  };
}

export function createSpecialistGuardExtension(opts: SpecialistGuardHandlerOpts): InlineExtension {
  return {
    name: "lykos-specialist-guard",
    factory: (engine) => {
      engine.on("tool_call", createSpecialistGuardHandler(opts));
    },
  };
}
