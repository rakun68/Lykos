// Transport executing half (ADR-0024): tool_call executes a mounted tool.

import { Type, type Static, type TSchema } from "typebox";
import { validateToolArguments, type ToolCall } from "@lykos/ai";
import { defineTool, type ToolDefinition } from "@lykos/coding-agent";
import type { ApprovalGate, DenialLog } from "../gate/approval.js";
import { refuseOffLimits, type SpecialistRestriction } from "./specialist-guard-extension.js";
import { AGENT_TOOL_NAME, canonicalToolName, TOOL_REGISTRY } from "./tool-surface.js";

export { TOOL_CALL_TOOL_NAME, resolveActualToolName, resolveActualToolArgs, isFileChangingCall, tierForToolCall } from "./tool-call-name.js";
import { TOOL_CALL_TOOL_NAME, resolveActualToolName, resolveActualToolArgs } from "./tool-call-name.js";

export const TOOL_CALL_DESCRIPTION = "Execute a mounted tool through the transport wire. Pass the tool name and its arguments.";

export const TOOL_CALL_PARAMETERS = Type.Object({
  name: Type.String({ description: "Name of the mounted tool to execute." }),
  arguments: Type.Record(Type.String(), Type.Unknown(), {
    description: "Arguments object to pass to the tool.",
  }),
});

/** Validate a mounted tool's arguments as the engine validates a declared tool's; an error also carries the schema. */
export function validateMountedToolArguments(parameters: TSchema, toolName: string, rawArgs: unknown): unknown {
  const tool = { name: toolName, description: "", parameters };
  const call = { type: "toolCall" as const, id: "", name: toolName, arguments: (rawArgs ?? {}) as ToolCall["arguments"] };
  try {
    return validateToolArguments(tool, call);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message}\n\nTool schema:\n${renderToolParameters(parameters)}`);
  }
}

export function renderToolParameters(parameters: unknown): string {
  return JSON.stringify(parameters, null, 2);
}

export function renderMountedToolSchema(tool: {
  name: string;
  description: string;
  parameters: unknown;
}): string {
  return `name: ${tool.name}\ndescription: ${tool.description}\nparameters:\n${renderToolParameters(tool.parameters)}`;
}

// ---------------------------------------------------------------------------
// The transport tool: tool_call
// ---------------------------------------------------------------------------

export interface ToolCallToolOpts {
  tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]);
  gate?: ApprovalGate;
  denials?: DenialLog;
  restriction?: SpecialistRestriction;
  registryOffTools?: readonly string[];
  /** Added to the answer to an unknown name: why it may be missing now. */
  note?: () => string | undefined;
}

function mountedTools(opts: ToolCallToolOpts): readonly ToolDefinition[] {
  return typeof opts.tools === "function" ? opts.tools() : (opts.tools ?? []);
}

/**
 * The call with its inner arguments repaired against the mounted tool's schema. It runs before the `tool_call` hooks,
 * so the gate and the seal judge the same paths the tool gets. Arguments that do not validate stay as they are: the
 * dispatch reports them.
 */
function repairInnerArguments(opts: ToolCallToolOpts, args: unknown): unknown {
  const name = resolveActualToolName(TOOL_CALL_TOOL_NAME, args);
  const tool = mountedTools(opts).find((t) => t.name === name);
  if (tool === undefined) return args;
  try {
    const inner = validateMountedToolArguments(TOOL_CALL_PARAMETERS, TOOL_CALL_TOOL_NAME, args) as { arguments: unknown };
    return { ...inner, arguments: validateMountedToolArguments(tool.parameters, tool.name, inner.arguments) };
  } catch {
    return args;
  }
}

type MountedExecute = ToolDefinition["execute"];
type MountedResult = Awaited<ReturnType<MountedExecute>>;

/**
 * Run a mounted tool by name: the specialist's off-limits and the registry-off list refused (recorded once as
 * `specialist_restricted`), an unknown name answered with what exists, the arguments validated as the engine
 * validates them, then the tool's own `execute`. `tool_call` runs every call through here, and so does a
 * Code Mode script's call to a mounted tool (P24 T311).
 */
export async function dispatchMountedTool(
  opts: ToolCallToolOpts,
  toolCallId: string,
  targetName: string,
  targetArgs: unknown,
  signal: Parameters<MountedExecute>[2],
  onUpdate: Parameters<MountedExecute>[3],
  ctx: Parameters<MountedExecute>[4],
): Promise<MountedResult> {
  const text = (s: string) => [{ type: "text" as const, text: s }];
  const reason = refuseOffLimits(targetName, opts);
  if (reason !== undefined) return { content: text(reason), isError: true, details: { refused: true, reason } };

  const toolList = mountedTools(opts);
  const mountedTool = toolList.find((t) => t.name === targetName);

  if (!mountedTool) {
    const knownRegistryNames = TOOL_REGISTRY.map((e) => e.name);
    const mountedNames = toolList.map((t) => t.name);
    const existingNames = mountedNames.length > 0 ? mountedNames : knownRegistryNames;
    const reason =
      canonicalToolName(targetName) === AGENT_TOOL_NAME
        ? "lykos: this session cannot start subagents: it is at the level limit (delegation.subagent_depth) or they are switched off for it. Do the work here."
        : [`lykos: unknown tool "${targetName}". What exists: ${existingNames.join(", ")}`, opts.note?.()].filter(Boolean).join("\n\n");
    return { content: text(reason), isError: true, details: { unknownTool: targetName, exists: existingNames } };
  }

  let validatedArgs: unknown;
  try {
    validatedArgs = validateMountedToolArguments(mountedTool.parameters, targetName, targetArgs);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { content: text(errMsg), isError: true, details: { error: errMsg, schema: mountedTool.parameters } };
  }

  return await mountedTool.execute(toolCallId, validatedArgs as never, signal, onUpdate, ctx);
}

export function buildToolCallTool(opts: ToolCallToolOpts = {}): ToolDefinition {
  return defineTool({
    name: TOOL_CALL_TOOL_NAME,
    label: "Tool Call",
    description: TOOL_CALL_DESCRIPTION,
    promptSnippet: "Execute a mounted tool through the transport wire",
    parameters: TOOL_CALL_PARAMETERS,
    prepareArguments: (args) => repairInnerArguments(opts, args) as Static<typeof TOOL_CALL_PARAMETERS>,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return dispatchMountedTool(opts, toolCallId, params.name, params.arguments, signal, onUpdate, ctx);
    },
  });
}
