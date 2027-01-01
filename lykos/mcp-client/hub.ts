// The connections to a session's external MCP servers (ADR-0070): one hub per session tree, shared with its subagents.
//
// The engine ships an MCP client as an extension: transports, OAuth, reconnect, tool naming, result limits. It is run
// here as it is, against the seven API methods it calls, so it belongs to this hub and to no engine session. A
// session never sees its tools directly: `session-tools.ts` puts that session's gate in front of each one.

import { createMcpExtension, type ExtensionAPI, type ExtensionContext, type McpServerEntry, type ToolDefinition } from "@lykos/coding-agent";
import { mcpNamespace } from "@lykos/mcp";
import type { DeclaredMcpServer } from "./config.js";

/** How long a search, or `/mcp`, waits for servers that are still connecting, before it answers without them. */
export const SEARCH_WAIT_MS = 10_000;
/** How long `/mcp login` waits for the browser. */
const SIGN_IN_WAIT_MS = 5 * 60_000;
/** The tools that reach every server with resources; the engine registers them beside the servers' own. */
const RESOURCE_TOOLS: readonly string[] = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
/** What a session's `tools` allowlist needs so that tools that arrive later are admitted. */
export const MCP_TOOL_PATTERNS: readonly string[] = ["mcp__*", ...RESOURCE_TOOLS];

/** What a call may reach: every server, or the ones these words name. */
export type McpReach = "all" | readonly string[];

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>;

/** What the engine's `/mcp` handler may ask of a person. */
interface HubUi {
  notify(text: string): void;
  input?(title: string, placeholder: string, opts: { signal: AbortSignal }): Promise<string | undefined>;
  select?(title: string, options: string[]): Promise<string | undefined>;
}

export function isMcpToolName(name: string): boolean {
  return name.startsWith("mcp__") || RESOURCE_TOOLS.includes(name);
}

export function enabledMcpServers(servers: Readonly<Record<string, DeclaredMcpServer>>): string[] {
  return Object.keys(servers).filter((name) => servers[name]!.config.enabled !== false);
}

export class McpHub {
  /** Where a server that fails or needs a sign-in is reported. The interactive surface replaces it. */
  notify: (text: string) => void;
  private readonly enabled: readonly string[];
  private readonly definitions = new Map<string, ToolDefinition>();
  private readonly listeners = new Set<(tool: ToolDefinition) => void>();
  private readonly handlers = new Map<string, Handler[]>();
  private runCommand: CommandHandler | undefined;
  /** Servers whose first connection ended, well or not. */
  private readonly settled = new Set<string>();
  private state: "idle" | "started" | "closed" = "idle";

  constructor(private readonly opts: { servers: Readonly<Record<string, DeclaredMcpServer>>; cwd: string; notify: (text: string) => void }) {
    this.notify = opts.notify;
    this.enabled = enabledMcpServers(opts.servers);
    const entries: McpServerEntry[] = Object.entries(opts.servers).map(([name, { config, source }]) => ({
      name,
      // `deferred`: never declared to the model. Lykos's own `tool_search`, `tool_call` and scripts reach it.
      config: { ...config, exposure: "deferred" },
      source,
    }));
    const api = {
      on: (event: string, handler: Handler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      },
      registerTool: (tool: ToolDefinition) => this.register(tool),
      registerCommand: (_name: string, command: { handler: CommandHandler }) => {
        this.runCommand = command.handler;
      },
      getMcpServers: () => [],
      // The one tool the extension looks for: it says which servers a call reaches, so `ready` can wait for them.
      getAllTools: () => [{ name: "tool_search", reachesTools: (input: { reach: McpReach }) => input.reach }],
      getActiveTools: () => ["tool_search"],
      setActiveTools: () => {},
    };
    // The cast is the seam: these are all the methods the extension calls, and hub.test.ts fails when it calls another.
    void createMcpExtension({ loadConfig: () => ({ servers: entries, errors: [], autoEnableCodemode: false }) })(api as unknown as ExtensionAPI);
  }

  private register(tool: ToolDefinition): void {
    // A tool the server withdrew comes back as hidden.
    if (tool.exposure === "hidden") this.definitions.delete(tool.name);
    else this.definitions.set(tool.name, tool);
    for (const listener of this.listeners) listener(tool);
  }

  private context(ui: HubUi, signal?: AbortSignal): ExtensionContext {
    return { cwd: this.opts.cwd, hasUI: true, mode: "rpc", signal, ui } as unknown as ExtensionContext;
  }

  private async emit(event: string, payload: unknown, signal?: AbortSignal): Promise<void> {
    const ctx = this.context({ notify: (text) => this.notify(text) }, signal);
    for (const handler of this.handlers.get(event) ?? []) await handler(payload, ctx);
  }

  get servers(): Readonly<Record<string, DeclaredMcpServer>> {
    return this.opts.servers;
  }

  /** Connect the enabled servers in the background. Only the first call does anything. */
  start(): void {
    if (this.state !== "idle") return;
    this.state = "started";
    void this.emit("session_start", { type: "session_start" });
    // Said once here, so a search can tell a server that is connecting from one that failed.
    for (const name of this.enabled) void this.ready([mcpNamespace(name)]);
  }

  /** The tools the connected servers offer now. */
  tools(): ToolDefinition[] {
    return [...this.definitions.values()];
  }

  /** `listener` hears every tool there is and every later change; a withdrawn tool comes with `exposure: "hidden"`. */
  subscribe(listener: (tool: ToolDefinition) => void): () => void {
    this.listeners.add(listener);
    for (const tool of this.definitions.values()) listener(tool);
    return () => this.listeners.delete(listener);
  }

  /** Wait until the servers `reach` names connected or failed, `signal` aborts, or `limitMs` is over. */
  async ready(reach: McpReach, signal?: AbortSignal, limitMs?: number): Promise<void> {
    this.start();
    const signals = [...(signal !== undefined ? [signal] : []), ...(limitMs !== undefined ? [AbortSignal.timeout(limitMs)] : [])];
    const until = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    const all = reach === "all" || reach.some((word) => RESOURCE_TOOLS.includes(word));
    await Promise.all(
      this.enabled.map(async (name) => {
        const prefix = mcpNamespace(name);
        if (!all && !reach.some((word) => word.includes(prefix))) return;
        await this.emit("tool_call", { type: "tool_call", toolName: "tool_search", input: { reach: [prefix] } }, until);
        if (until?.aborted !== true) this.settled.add(name);
      }),
    );
  }

  /** What a search that found nothing, or too little, should know of servers with no tools. */
  note(): string | undefined {
    if (this.state !== "started") return undefined;
    const connecting = this.enabled.filter((name) => !this.settled.has(name));
    const silent = this.enabled.filter((name) => this.settled.has(name) && !this.tools().some((t) => t.namespace?.name === mcpNamespace(name)));
    const lines = [
      ...(connecting.length > 0 ? [`MCP servers still connecting: ${connecting.join(", ")}. Search again for their tools.`] : []),
      ...(silent.length > 0 ? [`MCP servers with no tools now: ${silent.join(", ")} (not connected, or they offer none). The user can check them with /mcp.`] : []),
    ];
    return lines.length > 0 ? lines.join("\n") : undefined;
  }

  /**
   * `/mcp` and its `login`, `logout` and `reconnect`. A sign-in answers as soon as the browser is open, so the person can
   * go on working, and so does any command that waits for a server that hangs; how it ended comes through `notify`.
   */
  async command(args: string, limitMs: number = SEARCH_WAIT_MS): Promise<string> {
    if (Object.keys(this.opts.servers).length === 0) return NO_SERVERS;
    this.start();
    const lines: string[] = [];
    let detached = false;
    let detach = (): void => {};
    const waiting = new Promise<void>((resolve) => {
      detach = () => {
        detached = true;
        resolve();
      };
    });
    // The engine prints each server's exposure, which is the same for all of them here. Its file is what one needs.
    const withSource = (text: string): string =>
      text.replace(/^([A-Za-z0-9_-]+)(: .*) \(deferred\)$/gm, (line, name: string, rest: string) => {
        const source = this.opts.servers[name]?.source;
        return source === undefined ? line : `${name}${rest} (${source})`;
      });
    const ui: HubUi = {
      notify: (text) => (detached ? this.notify(withSource(text)) : void lines.push(withSource(text))),
      // Nobody is asked to paste the redirect here: the browser's own callback answers, or the wait ends.
      input: (_title, _placeholder, { signal }) => {
        detach();
        return new Promise((resolve) => {
          const until = AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_WAIT_MS)]);
          until.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      },
      select: async (_title, options) => {
        lines.push(`Name the server: ${options.join(", ")}`);
        return undefined;
      },
    };
    const done = (this.runCommand?.(args, this.context(ui)) ?? Promise.resolve()).catch((err: unknown) =>
      ui.notify(err instanceof Error ? err.message : String(err)),
    );
    const slow = setTimeout(() => {
      const connecting = this.enabled.filter((name) => !this.settled.has(name));
      lines.push(`Waiting for ${connecting.length > 0 ? connecting.join(", ") : "the server"}. The answer follows.`);
      detach();
    }, limitMs);
    await Promise.race([done, waiting]);
    clearTimeout(slow);
    return lines.join("\n");
  }

  /** Close every connection and stop every server this hub started. */
  async close(): Promise<void> {
    const started = this.state === "started";
    this.state = "closed";
    this.listeners.clear();
    if (started) await this.emit("session_shutdown", { type: "session_shutdown" });
  }
}

export const NO_SERVERS = "No MCP servers are configured. Add them under mcp_servers: in ~/.lykos/config.yaml, or in the project's .lykos/config.yaml.";
