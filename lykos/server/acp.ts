/**
 * `lykos acp`: an Agent Client Protocol agent (version 1, https://agentclientprotocol.com) over one JSON-RPC message
 * per line, so an editor or an orchestrator that speaks ACP drives Lykos as it drives any other agent. It is a client
 * of the engine server: each ACP session is one of its sessions, with the same approvals, archive and ledger row.
 * An ACP session id is the ledger's, so `lykos show` and `lykos resume` take it too. The reference is
 * `docs/reference/acp.md`.
 */
import type { McpServerConfig } from "@lykos/mcp";
import { mcpServersFromAcp } from "../mcp-client/config.js";
import { isAbsolute, resolve } from "node:path";
import { INTERACTION_MODES, MODE_INFO, type InteractionMode } from "../gate/modes.js";
import type { EngineConnection } from "./client.js";
import type { CommandInfo, DiffData, Event, EventData, PermissionsResult, RequestData, SessionOptions, SessionSummary } from "./protocol.js";

export const ACP_VERSION = 1;
const FULL_ACCESS: InteractionMode = "full-access";

type Json = Record<string, unknown>;

/** What a JSON-RPC peer is answered when its request fails. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const INVALID_PARAMS = -32602;
const INTERNAL = -32603;

export interface AcpOptions {
  engine: EngineConnection;
  version: string;
  /** Sends one message to the client. */
  send: (message: Json) => void;
  /** A line for the person running it: the client's log. */
  log?: (line: string) => void;
  /** Trust each session's folder for that session. */
  trust?: boolean;
  /** `provider/id` for new sessions. */
  model?: string;
  /** Approve without asking, as `lykos run --yes`. */
  autoApprove?: boolean;
}

/** A prompt the session was sent and has not said it dealt with (`prompt.done`), in the order they were sent. */
interface OpenTurn {
  finish: (stopReason: "end_turn" | "cancelled") => void;
  fail: (err: Error) => void;
  cancelled: boolean;
  /** Lykos answers it itself, so what it says before the model starts is the answer. */
  command: boolean;
  /** An editor's setting: its command's answer goes here, not into the conversation. */
  quiet?: string[];
}

interface AcpSession {
  id: string;
  engineId: string;
  cwd: string;
  turns: OpenTurn[];
  /** The model is at work: what Lykos says now is no command's answer. */
  running: boolean;
  /** The client closed it: what it still sends goes nowhere. */
  closed: boolean;
  /** The last error the engine reported in this turn, and whether the model answered after it. */
  error: string | undefined;
  tools: Map<string, { name: string; title: string }>;
  /** Replaying the archive: the user's own messages are shown too. */
  replaying: boolean;
  /** Its slash commands, told to the client once the answer that names the session has gone. */
  commands: CommandInfo[] | undefined;
  announced: boolean;
}

/** One ACP connection. `receive` takes each line the client sends. */
export class AcpAgent {
  private readonly byId = new Map<string, AcpSession>();
  private readonly byEngineId = new Map<string, AcpSession>();
  /** Events of a session whose start has not been answered yet. */
  private readonly early = new Map<string, Event[]>();
  private readonly booting = new Map<string, { ready: (summary: SessionSummary) => void; fail: (err: Error) => void }>();
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (err: Error) => void }>();
  private nextId = 1;
  private ready: Promise<unknown> | undefined;

  constructor(private readonly opts: AcpOptions) {
    opts.engine.onEvent((event) => this.onEvent(event));
  }

  async receive(line: string): Promise<void> {
    if (line.trim() === "") return;
    let message: Json;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      message = parsed as Json;
    } catch (err) {
      this.opts.send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${(err as Error).message}` } });
      return;
    }
    const { id, method } = message;
    if (typeof method !== "string") {
      this.settle(message);
      return;
    }
    const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Json;
    if (id === undefined) {
      if (method === "session/cancel") this.cancel(params);
      return;
    }
    try {
      this.opts.send({ jsonrpc: "2.0", id, result: await this.handle(method, params) });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : INTERNAL;
      this.opts.send({ jsonrpc: "2.0", id, error: { code, message: err instanceof Error ? err.message : String(err) } });
    }
  }

  private async handle(method: string, params: Json): Promise<Json> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: ACP_VERSION,
          agentInfo: { name: "lykos", title: "Lykos", version: this.opts.version },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: { list: {}, close: {} },
          },
          authMethods: [],
        };
      case "authenticate":
        return {};
      case "session/new":
        return this.open(params, undefined);
      case "session/load":
        return this.open(params, text(params, "sessionId"));
      case "session/list":
        return this.list(params);
      case "session/close": {
        const session = this.session(params);
        this.byId.delete(session.id);
        // Known by its engine id until the engine says it closed, or its last events would wait for a session to come.
        session.closed = true;
        for (const turn of session.turns.splice(0)) turn.finish("cancelled");
        await this.opts.engine.request("session.close", { session: session.engineId });
        return {};
      }
      case "session/prompt":
        return this.prompt(params);
      case "session/set_mode": {
        const session = this.session(params);
        const mode = text(params, "modeId");
        if (!(INTERACTION_MODES as readonly string[]).includes(mode)) throw new RpcError(INVALID_PARAMS, `unknown mode ${mode}; the modes are ${INTERACTION_MODES.join(", ")}`);
        if (this.opts.autoApprove === true && mode !== FULL_ACCESS) throw new RpcError(INVALID_PARAMS, `this agent was started with --yes, which approves everything; start \`lykos acp\` without it to use ${mode}`);
        await this.opts.engine.request<PermissionsResult>("permissions.set", { cwd: session.cwd, args: `mode ${mode}` });
        return {};
      }
      case "session/set_config_option":
        return this.setConfig(params);
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  }

  /** `session/new`, or `session/load` of a recorded session, whose conversation is replayed before the answer. */
  private async open(params: Json, resume: string | undefined): Promise<Json> {
    const cwd = text(params, "cwd");
    if (!isAbsolute(cwd)) throw new RpcError(INVALID_PARAMS, `cwd must be an absolute path, not ${cwd}`);
    let mcpServers: Record<string, McpServerConfig>;
    try {
      mcpServers = mcpServersFromAcp(params.mcpServers);
    } catch (err) {
      throw new RpcError(INVALID_PARAMS, err instanceof Error ? err.message : String(err));
    }
    this.ready ??= this.opts.engine.request("subscribe");
    await this.ready;
    const already = resume !== undefined ? this.byId.get(resume) : undefined;
    if (already !== undefined) throw new RpcError(INVALID_PARAMS, `session ${resume} is already open on this connection`);
    let summary: SessionSummary;
    try {
      summary = await this.opts.engine.request<SessionSummary>("session.start", {
        cwd,
        origin: "acp",
        ...(this.opts.trust === true ? { trust: true } : {}),
        ...(this.opts.model !== undefined && resume === undefined ? { model: this.opts.model } : {}),
        ...(this.opts.autoApprove === true ? { autoApprove: true } : {}),
        ...(resume !== undefined ? { resume } : {}),
        ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.startsWith("untrusted workspace")) throw err;
      throw new RpcError(INTERNAL, `${cwd} is not a trusted workspace. Run \`lykos\` in it once and answer the trust prompt, or start this agent as \`lykos acp --trust-workspace\``);
    }
    const early = this.early.get(summary.id) ?? [];
    this.early.delete(summary.id);
    const session: AcpSession = {
      id: summary.ledgerSessionId ?? "",
      engineId: summary.id,
      cwd: summary.cwd,
      turns: [],
      running: false,
      closed: false,
      error: undefined,
      tools: new Map(),
      replaying: resume !== undefined,
      commands: undefined,
      announced: false,
    };
    this.byEngineId.set(summary.id, session);
    // A recorded session is shown at once and boots with its first prompt, unless its transcript could not be read.
    if (summary.status === "starting") {
      // It was listed as idle before its transcript turned out unreadable: only what came after it began to start counts.
      const began = early.map((e) => e.data.type === "session.status" && e.data.session.status === "starting").lastIndexOf(true);
      for (const event of early.splice(0, began + 1)) this.show(session, event.data);
      const booted = new Promise<SessionSummary>((ready, fail) => this.booting.set(summary.id, { ready, fail }));
      for (const event of early) this.onEvent(event);
      try {
        session.id = (await booted).ledgerSessionId ?? summary.id;
        session.error = undefined;
      } catch (err) {
        this.byEngineId.delete(summary.id);
        throw err;
      } finally {
        this.booting.delete(summary.id);
      }
    } else {
      for (const event of early) this.onEvent(event);
    }
    session.replaying = false;
    this.byId.set(session.id, session);
    let modes: Json;
    let configOptions: Json[];
    try {
      [modes, configOptions] = await Promise.all([this.modes(session), this.configOptions(session)]);
    } catch (err) {
      // The client is told there is no session, so none stays open.
      this.byId.delete(session.id);
      session.closed = true;
      await this.opts.engine.request("session.close", { session: session.engineId }).catch(() => undefined);
      throw err;
    }
    // The answer names the session: what it says about itself follows it.
    setImmediate(() => {
      session.announced = true;
      if (session.commands !== undefined) this.update(session, commandsUpdate(session.commands));
    });
    return { ...(resume === undefined ? { sessionId: session.id } : {}), modes, ...(configOptions.length > 0 ? { configOptions } : {}) };
  }

  private async list(params: Json): Promise<Json> {
    const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
    const { rows } = await this.opts.engine.request<{ rows: Array<{ id: string; title: string | null; startedUtc: string; endedUtc: string | null; projectPath?: string | null; resumable: boolean; parentSessionId: string | null }> }>(
      "sessions.history",
      { cwd: cwd ?? process.cwd(), ...(cwd === undefined ? { all: true } : {}) },
    );
    return {
      sessions: rows
        .filter((r) => r.resumable && r.parentSessionId === null)
        .flatMap((r) => {
          const where = cwd ?? r.projectPath;
          return where === undefined || where === null ? [] : [{ sessionId: r.id, cwd: where, title: r.title, updatedAt: r.endedUtc ?? r.startedUtc }];
        }),
    };
  }

  private async modes(session: AcpSession): Promise<Json> {
    const { mode } = await this.opts.engine.request<PermissionsResult>("permissions.get", { cwd: session.cwd });
    return {
      currentModeId: this.opts.autoApprove === true ? FULL_ACCESS : mode,
      availableModes: INTERACTION_MODES.filter((id) => this.opts.autoApprove !== true || id === FULL_ACCESS).map((id) => ({ id, name: MODE_INFO[id].label, description: MODE_INFO[id].description })),
    };
  }

  /** The model and the effort, as the session itself offers them. */
  private async configOptions(session: AcpSession): Promise<Json[]> {
    const o = await this.opts.engine.request<SessionOptions>("session.options", { session: session.engineId, wake: true });
    const select = (id: string, name: string, category: string, currentValue: string, options: Array<{ value: string; name: string }>): Json => ({ id, name, category, type: "select", currentValue, options });
    const models = o.models.map((m) => ({ value: `${m.provider}/${m.id}`, name: m.name }));
    const efforts = o.efforts.map((e) => ({ value: e, name: e }));
    return [
      ...(models.some((m) => m.value === o.model) ? [select("model", "Model", "model", o.model as string, models)] : []),
      ...(o.effort !== null && efforts.length > 0 ? [select("effort", "Effort", "thought_level", o.effort, efforts)] : []),
    ];
  }

  private async setConfig(params: Json): Promise<Json> {
    const session = this.session(params);
    const id = text(params, "configId");
    const value = text(params, "value");
    if (id !== "model" && id !== "effort") throw new RpcError(INVALID_PARAMS, `unknown option ${id}; the options are model and effort`);
    const offered = (await this.configOptions(session)).find((o) => o.id === id)?.options as Array<{ value: string }> | undefined;
    if (offered?.some((o) => o.value === value) !== true) throw new RpcError(INVALID_PARAMS, `${value} is not one of this session's ${id} values`);
    if (session.turns.length > 0) throw new RpcError(INVALID_PARAMS, `the ${id} can change once this turn has ended`);
    const quiet: string[] = [];
    await this.send(session, { text: `/${id} ${value}`, quiet });
    const said = quiet.join("\n");
    const configOptions = await this.configOptions(session);
    const now = configOptions.find((o) => o.id === id)?.currentValue;
    if (now !== value) throw new RpcError(INTERNAL, `the ${id} stayed ${String(now)}${said !== "" ? `: ${said}` : ""}`);
    return { configOptions };
  }

  private async prompt(params: Json): Promise<Json> {
    const session = this.session(params);
    const { text: said, images } = promptOf(params.prompt);
    if (said.trim() === "" && images.length === 0) throw new RpcError(INVALID_PARAMS, "the prompt is empty");
    // The TUI's label for an attached image: a prompt is never without text.
    const text = said.trim() !== "" ? said : images.map((_, i) => `[Image ${i + 1}]`).join(" ");
    return { stopReason: await this.send(session, { text, ...(images.length > 0 ? { images } : {}) }) };
  }

  /** Sends the session a prompt. It ends when the session has dealt with it. */
  private send(session: AcpSession, prompt: { text: string; images?: Array<{ mimeType: string; data: string }>; quiet?: string[] }): Promise<"end_turn" | "cancelled"> {
    const { quiet, ...sent } = prompt;
    return new Promise((finish, fail) => {
      const turn: OpenTurn = { finish, fail, cancelled: false, command: /^[/!]/.test(sent.text), ...(quiet !== undefined ? { quiet } : {}) };
      if (session.turns.length === 0) session.error = undefined;
      session.turns.push(turn);
      this.opts.engine.request("session.prompt", { session: session.engineId, ...sent }).catch((err: Error) => {
        session.turns = session.turns.filter((t) => t !== turn);
        fail(err);
      });
    });
  }

  private cancel(params: Json): void {
    const session = typeof params.sessionId === "string" ? this.byId.get(params.sessionId) : undefined;
    if (session === undefined || session.turns.length === 0) return;
    for (const turn of session.turns) turn.cancelled = true;
    this.opts.engine.request("session.interrupt", { session: session.engineId }).catch((err: Error) => this.opts.log?.(`cancel failed: ${err.message}`));
  }

  private session(params: Json): AcpSession {
    const id = text(params, "sessionId");
    const session = this.byId.get(id);
    if (session === undefined) throw new RpcError(INVALID_PARAMS, `no open session ${id}; session/load opens a recorded one`);
    return session;
  }

  // --- Events ----------------------------------------------------------------------------------------------------

  private onEvent(event: Event): void {
    const session = this.byEngineId.get(event.session);
    if (session === undefined) {
      const list = this.early.get(event.session) ?? [];
      list.push(event);
      this.early.set(event.session, list);
      return;
    }
    const booting = this.booting.get(event.session);
    if (session.closed && !(event.data.type === "session.status" && event.data.session.status === "closed")) return;
    if (booting !== undefined) {
      if (event.data.type === "session.status" && event.data.session.status === "idle") booting.ready(event.data.session);
      else if (event.data.type === "session.status" && event.data.session.status === "closed") booting.fail(new Error(session.error ?? "the session could not start"));
      else if (event.data.type === "system" && event.data.level === "error") session.error = event.data.text;
      else if (event.data.type === "commands") session.commands = event.data.commands;
      else if (session.replaying) this.show(session, event.data);
      return;
    }
    this.show(session, event.data);
  }

  private show(session: AcpSession, data: EventData): void {
    switch (data.type) {
      case "session.status":
        if (data.session.status === "running") session.running = true;
        if (data.session.status === "idle") session.running = false;
        if (data.session.status === "closed") this.closed(session);
        return;
      case "prompt.done":
        // The provider's failure is told after the session is idle and before this.
        this.endTurns(session, data.count);
        return;
      case "message.user":
        if (session.replaying) this.update(session, chunk("user_message_chunk", data.text));
        return;
      case "message.delta":
        session.error = undefined;
        this.update(session, chunk("agent_message_chunk", data.text));
        return;
      case "thinking.delta":
        this.update(session, chunk("agent_thought_chunk", data.text));
        return;
      case "tool.start": {
        const title = data.summary === "" ? data.name : `${data.name}: ${data.summary}`;
        session.tools.set(data.toolId, { name: data.name, title });
        const path = pathOf(data.args, session.cwd);
        this.update(session, {
          sessionUpdate: "tool_call",
          toolCallId: data.toolId,
          title,
          kind: toolKind(data.name),
          status: "in_progress",
          rawInput: data.args,
          ...(path !== undefined ? { locations: [{ path }] } : {}),
        });
        return;
      }
      case "tool.end": {
        session.tools.delete(data.toolId);
        const content = [
          ...(data.diff !== undefined ? [diffContent(data.diff, session.cwd)] : []),
          ...(data.preview !== undefined && data.preview !== "" ? [textContent(data.preview)] : []),
        ];
        this.update(session, { sessionUpdate: "tool_call_update", toolCallId: data.toolId, status: data.ok ? "completed" : "failed", ...(content.length > 0 ? { content } : {}) });
        return;
      }
      case "usage": {
        const { contextTokens, contextWindow, runUsd } = data.usage;
        if (contextTokens === null || contextWindow === null) return;
        this.update(session, { sessionUpdate: "usage_update", used: contextTokens, size: contextWindow, ...(runUsd !== null ? { cost: { amount: runUsd, currency: "USD" } } : {}) });
        return;
      }
      case "commands":
        session.commands = data.commands;
        if (session.announced) this.update(session, commandsUpdate(data.commands));
        return;
      case "report":
        this.commandSaid(session, session.turns[0], data.text);
        return;
      case "system": {
        if (data.level === "error") session.error = data.text;
        // A command's own answer. In a model's turn a notice is Lykos's word, not the model's: it goes to the log.
        // A command typed while the model works is not the first of them.
        const turn = session.running ? session.turns.slice(1).find((t) => t.command) : session.turns[0];
        if (turn?.command === true) this.commandSaid(session, turn, data.text);
        else this.opts.log?.(data.text);
        return;
      }
      case "request":
        void this.ask(session, data.request);
        return;
      default:
        return;
    }
  }

  /** What a command answered without the model is its message, what went wrong included. */
  private commandSaid(session: AcpSession, turn: OpenTurn | undefined, said: string): void {
    session.error = undefined;
    if (turn?.quiet !== undefined) turn.quiet.push(said);
    else this.update(session, chunk("agent_message_chunk", `${said}\n`));
  }

  private endTurns(session: AcpSession, count: number): void {
    for (const turn of session.turns.splice(0, count)) {
      if (turn.cancelled) turn.finish("cancelled");
      else if (session.error !== undefined) turn.fail(new Error(session.error));
      else turn.finish("end_turn");
    }
    session.error = undefined;
  }

  private closed(session: AcpSession): void {
    this.byEngineId.delete(session.engineId);
    this.byId.delete(session.id);
    for (const turn of session.turns.splice(0)) turn.fail(new Error(session.error ?? "the session ended"));
  }

  /** An approval, or a question with choices, is the client's to answer. */
  private async ask(session: AcpSession, request: RequestData): Promise<void> {
    const answer = (value: string): Promise<unknown> => this.opts.engine.request("session.answer", { session: session.engineId, requestId: request.requestId, answer: value });
    try {
      const refusal = request.options.find((o) => o.value === "n")?.value ?? "";
      if (request.options.length === 0) {
        // ACP has no free-text question: the assumption the model stated stands, as with nobody there to ask.
        this.update(session, chunk("agent_message_chunk", `\n\n${request.title}\n${request.assumption !== undefined ? `Going on with: ${request.assumption}` : "Send the answer as your next message."}\n`));
        await answer("");
        return;
      }
      const open = [...session.tools].filter(([, tool]) => tool.title.startsWith(`${request.title.split(":", 1)[0]}:`)).at(-1);
      const toolCallId = open?.[0] ?? `request-${request.requestId}`;
      const content = [
        ...(request.patch !== undefined ? [diffContent(patchDiff(request.detail, request.patch), session.cwd)] : []),
        ...(request.body !== undefined ? [textContent(request.body)] : []),
      ];
      const { outcome } = (await this.request("session/request_permission", {
        sessionId: session.id,
        toolCall: { toolCallId, title: open?.[1].title ?? request.title, kind: open !== undefined ? toolKind(open[1].name) : "other", status: "pending", ...(content.length > 0 ? { content } : {}) },
        options: request.options.map((o) => ({ optionId: o.value, name: o.label, kind: optionKind(request.kind, o.value) })),
      })) as { outcome?: { outcome?: string; optionId?: string } };
      await answer(outcome?.outcome === "selected" && request.options.some((o) => o.value === outcome.optionId) ? outcome.optionId! : refusal);
    } catch (err) {
      this.opts.log?.(`a request went unanswered: ${(err as Error).message}`);
      await answer(request.options.find((o) => o.value === "n")?.value ?? "").catch(() => undefined);
    }
  }

  private update(session: AcpSession, update: Json): void {
    this.opts.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session.id, update } });
  }

  private request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.opts.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private settle(message: Json): void {
    const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (waiting === undefined) return;
    this.pending.delete(message.id as number);
    if (message.error !== undefined) waiting.reject(new Error(String((message.error as Json).message ?? "the client refused")));
    else waiting.resolve((message.result ?? {}) as Json);
  }
}

// --- Shapes --------------------------------------------------------------------------------------------------------

function text(params: Json, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value === "") throw new RpcError(INVALID_PARAMS, `${key} is required`);
  return value;
}

const textContent = (value: string): Json => ({ type: "content", content: { type: "text", text: value } });
const chunk = (sessionUpdate: string, value: string): Json => ({ sessionUpdate, content: { type: "text", text: value } });
const commandsUpdate = (commands: CommandInfo[]): Json => ({
  sessionUpdate: "available_commands_update",
  availableCommands: commands.map((c) => ({ name: c.name.replace(/^\//, ""), description: c.description })),
});

/** What the person sent, as a Lykos prompt: text, a file by its link, a file's own text, images. */
export function promptOf(blocks: unknown): { text: string; images: Array<{ mimeType: string; data: string }> } {
  if (!Array.isArray(blocks)) throw new RpcError(INVALID_PARAMS, "prompt must be a list of content blocks");
  const parts: string[] = [];
  const images: Array<{ mimeType: string; data: string }> = [];
  for (const block of blocks as Json[]) {
    if (block.type === "text") parts.push(String(block.text ?? ""));
    else if (block.type === "image") images.push({ mimeType: String(block.mimeType), data: String(block.data) });
    else if (block.type === "resource_link") parts.push(`[${String(block.name)}](${String(block.uri)})`);
    else if (block.type === "resource") {
      const resource = block.resource as Json | undefined;
      if (typeof resource?.text !== "string") throw new RpcError(INVALID_PARAMS, `only text can be embedded, not ${String(resource?.uri)}`);
      parts.push(`<file uri="${String(resource.uri)}">\n${resource.text}\n</file>`);
    } else throw new RpcError(INVALID_PARAMS, `Lykos does not take ${String(block.type)} content`);
  }
  return { text: parts.join("\n"), images };
}

const KINDS: Record<string, string> = {
  read: "read", edit: "edit", write: "edit", apply_patch: "edit", bash: "execute", powershell: "execute", shell: "execute", codemode: "execute",
  grep: "search", find: "search", glob: "search", ls: "search", web_search: "search", web_fetch: "fetch", agent: "think", delegate: "think",
};
const toolKind = (name: string): string => KINDS[name] ?? "other";

function optionKind(kind: RequestData["kind"], value: string): string {
  if (kind === "question") return "allow_once";
  return value === "n" ? "reject_once" : value === "y" ? "allow_once" : "allow_always";
}

function pathOf(args: unknown, cwd: string): string | undefined {
  const path = (args as { path?: unknown } | null)?.path;
  return typeof path === "string" ? resolve(cwd, path) : undefined;
}

/** The changed lines and their context as a before and an after. */
function diffContent(diff: Pick<DiffData, "path" | "lines">, cwd: string): Json {
  const side = (skip: "add" | "del"): string => diff.lines.filter((l) => l.kind !== skip && l.kind !== "hunk").map((l) => l.text).join("\n");
  return { type: "diff", path: resolve(cwd, diff.path), oldText: side("add"), newText: side("del") };
}

/** A unified patch's lines, as a tool's own diff holds them. */
function patchDiff(path: string, patch: string): Pick<DiffData, "path" | "lines"> {
  const from = patch.indexOf("\n@@");
  const lines = patch.slice(from + 1).split("\n").filter((l) => l !== "" && !l.startsWith("\\"));
  return {
    path,
    lines: lines.map((l) => ({ kind: l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "ctx", text: l.slice(1) })),
  };
}
