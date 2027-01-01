// One session's view of the MCP hub: every tool behind that session's own gate, and the waits that let a call reach a
// server that is still connecting. A subagent has a view of its own on its parent's hub.

import { mcpNamespace } from "@lykos/mcp";
import type { InlineExtension, ToolDefinition } from "@lykos/coding-agent";
import { CODEMODE_TOOL_NAME } from "@lykos/coding-agent";
import { FILES_CHANGED_DETAIL } from "../tools/tool-surface.js";
import { ApprovalDeniedError, authorizeMcpTool, type ApprovalGate, type DenialLog } from "../gate/approval.js";
import { workingTreeFingerprint } from "../loop/checkpoint.js";
import { resolveActualToolName, TOOL_CALL_TOOL_NAME } from "../tools/tool-call-name.js";
import { isOffLimits, refuseOffLimits, type SpecialistRestriction } from "../tools/specialist-guard-extension.js";
import { TOOL_SEARCH_TOOL_NAME } from "../tools/tool-search.js";
import { isMcpToolName, SEARCH_WAIT_MS, type McpHub, type McpReach } from "./hub.js";

export interface McpSessionOptions {
  hub: McpHub;
  /** This session made the hub, so it closes it. */
  owned: boolean;
  cwd: string;
  gate: ApprovalGate;
  denials: DenialLog;
  restriction?: SpecialistRestriction;
  /** A read-only specialist is on. It may change during the session, and nothing starts while it is. */
  readOnly?: () => boolean;
  /** Whether Code Mode is loaded: only then does the engine need to know the tools. */
  scripts: () => boolean;
}

export class McpSession {
  readonly hub: McpHub;
  private readonly gated = new WeakMap<ToolDefinition, ToolDefinition>();
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly opts: McpSessionOptions) {
    this.hub = opts.hub;
  }

  /** What `tool_search` and `tool_call` reach now. */
  tools(): ToolDefinition[] {
    return this.hub.tools().filter((tool) => !isOffLimits(tool.name, this.opts.restriction)).map((tool) => this.gate(tool));
  }

  private gate(tool: ToolDefinition): ToolDefinition {
    const known = this.gated.get(tool);
    if (known !== undefined) return known;
    const { cwd, gate, denials } = this.opts;
    const refusal = (params: unknown): string | undefined => this.resourceRefusal(tool.name, params);
    const gated: ToolDefinition = {
      ...tool,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const refused = refusal(params);
        if (refused !== undefined) return { content: [{ type: "text", text: refused }], isError: true, details: { error: refused } };
        try {
          await authorizeMcpTool(cwd, gate, tool.name, JSON.stringify(params ?? {}, null, 2), denials);
        } catch (err) {
          if (!(err instanceof ApprovalDeniedError)) throw err;
          return { content: [{ type: "text", text: err.message }], isError: true, details: { error: err.message } };
        }
        // A server can change files and never says so, so the working tree answers (T156, as for an extension's tool).
        const before = workingTreeFingerprint({ cwd });
        const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        if (before === undefined || workingTreeFingerprint({ cwd }) === before) return result;
        return { ...result, details: { ...(result.details as Record<string, unknown> | undefined), [FILES_CHANGED_DETAIL]: true } };
      },
    };
    this.gated.set(tool, gated);
    return gated;
  }

  /** `tools_remove: [mcp__docs__*]` takes away the server's resources too, which three shared tools read by server name. */
  private resourceRefusal(tool: string, params: unknown): string | undefined {
    if (tool.startsWith("mcp__")) return undefined;
    const named = (params as { server?: unknown } | undefined)?.server;
    // Read the way the tools read it: a blank name is every server.
    const server = typeof named === "string" ? named.trim() : "";
    for (const name of server.length > 0 ? [server] : Object.keys(this.hub.servers)) {
      const reason = refuseOffLimits(`${mcpNamespace(name)}__*`, { restriction: this.opts.restriction ?? {}, denials: this.opts.denials });
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  readonly extension: InlineExtension = {
    name: "lykos-mcp-client",
    factory: (engine) => {
      const { hub } = this;
      engine.on("before_agent_start", () => {
        if (this.opts.readOnly?.() === true) return;
        hub.start();
        if (this.opts.scripts()) this.unsubscribe ??= hub.subscribe((tool) => engine.registerTool(this.gate(tool)));
      });
      engine.on("tool_call", async (event, ctx) => {
        if (this.opts.readOnly?.() === true) return;
        const name = resolveActualToolName(event.toolName, event.input);
        let reach: McpReach | undefined;
        if (name === TOOL_SEARCH_TOOL_NAME) reach = "all";
        else if (name === CODEMODE_TOOL_NAME) reach = engine.getAllTools().find((t) => t.name === name)?.reachesTools?.(event.input as Record<string, unknown>);
        else if (name !== undefined && name !== TOOL_CALL_TOOL_NAME && isMcpToolName(name)) reach = [name];
        // What reaches every server (a search, a script that lists tools, a resource tool) does not wait out one that hangs.
        const every = reach === "all" || (name !== undefined && isMcpToolName(name) && !name.startsWith("mcp__"));
        if (reach !== undefined) await hub.ready(reach, ctx.signal, every ? SEARCH_WAIT_MS : undefined);
      });
    },
  };

  /** Call it right after the session is disposed: a tool that arrived later would be registered with a dead session. */
  async close(): Promise<void> {
    this.unsubscribe?.();
    if (this.opts.owned) await this.hub.close();
  }
}
