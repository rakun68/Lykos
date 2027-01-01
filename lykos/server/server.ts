/**
 * The local engine server (P5 #35, ADR-0064 decisions 1–2): `lykos serve`.
 *
 * A router. Clients connect on the user's pipe or socket, prove the key, then send requests and subscribe to
 * events. Each session runs in a `lykos server-session` child (`session-child.ts`); the server numbers its events
 * per session and keeps every one, so a client that reconnects asks for what came after the last it saw.
 *
 * It exits after `tui.server_idle_seconds` once no client is connected and no session runs (`0`: at once). A session
 * runs while it is starting, running a turn, waiting on an answer, or running a background job; an idle session left
 * open is closed at exit, and like every session it stays archived and resumable.
 *
 * An MCP or `lykos run` session runs in the process that owns it; `session.watch` shows one as a session here
 * (`watch.ts`, P5 #51).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, rmSync, statSync, type WriteStream } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { lock } from "proper-lockfile";
import { parse as parseYaml } from "yaml";
import { tuiColors, tuiKeybinds } from "../config/keybinds.js";
import { sessionDefaults } from "../session/session-options.js";
import { discoverSpecialists, primarySpecialists } from "../config/specialists.js";
import { globalConfigPath, loadConfig, projectConfigPath } from "../config/load.js";
import { lykosHomeDir } from "../config/home.js";
import { providerCatalog } from "../config/provider-catalog.js";
import { baseUrlProblem, CUSTOM_PROVIDER_APIS, modelIds, providerIdProblem, writeModelToConfig, writeProviderToConfig } from "../config/provider-add.js";
import { BUILTIN_PROVIDERS, ENGINE_NATIVE_PROVIDERS } from "../config/provider-table.js";
import { defaultCredentialDbPath, openCredentialDb } from "../credentials/db.js";
import { disableCredential, listEnabled } from "../credentials/pool.js";
import { addToPool } from "../credentials/login-flow.js";
import { LoginJobs, type LoginJobsOptions } from "./login-jobs.js";
import { poolSummary, summaryPoolSizes } from "../credentials/presence.js";
import { defaultChildCommand, type ChildCommand } from "../delegate/session-process.js";
import { isWithinRoot } from "../gate/within-root.js";
import { defaultTrustPath, ensureWorkspaceTrust, recordWorkspaceTrust, WorkspaceTrustError } from "../gate/trust.js";
import type { InteractionMode } from "../gate/modes.js";
import { projectIdForCwd } from "../gate/project-id.js";
import { defaultPermissionsPath, loadPermissions } from "../gate/permissions.js";
import { runPermissionsCommand } from "../gate/permissions-command.js";
import { workspaceDiff, type DiffMode } from "../git/diff.js";
import { createNamedWorktree, listNamedWorktrees, removeNamedWorktree } from "../git/worktree.js";
import { resolveProject } from "../session/identity.js";
import { archiveHistorySession, exportHistorySession, historyRowsYielding, ledgerFor, projectRoot, renameHistorySession, resolveResumeId, resumedRow } from "./history.js";
import { engineAddress, ensureEngineDir, readOrCreateKey, type EngineAddress } from "./address.js";
import type { ChildStartParams, FromChild, ToChild } from "./session-child.js";
import type { LoadedHistory } from "./transcript-events.js";
import type { DelegatedWatch } from "./watch.js";
import { PROTOCOL_VERSION, type AsideResult, type Event, type KeybindsResult, type PermissionsResult, type ProvidersResult, type ProviderModelsResult, type EventData, type SessionOptions, type Method, type Request, type Response, type SessionStatus, type SessionSummary } from "./protocol.js";
import { LineReader, send, serverHandshake } from "./wire.js";
import { EventLog } from "./event-log.js";
import { headOf } from "../text-cut.js";
import { onUtf8 } from "../utf8.js";
import type { McpServerConfig } from "@lykos/mcp";
import { stderrWrite } from "../io-mode.js";

export interface EngineServerOptions {
  address?: EngineAddress;
  idleSeconds: number;
  /** How long to wait for the first client before the idle rule applies. Default 30 s; tests shorten it. */
  firstClientMs?: number;
  /** How a session child is started; tests start a scripted one. */
  child?: ChildCommand;
  /** Extra environment for session children, over this process's. */
  env?: NodeJS.ProcessEnv;
  /** Where the server's own lines go. Default: the run directory's `engine.log`. */
  log?: (line: string) => void;
  /** How a session start decides trust. Default: `ensureWorkspaceTrust`, never prompting. Tests pass their own. */
  trust?: (cwd: string, trustFlag: boolean) => Promise<ChildStartParams["trustSource"]>;
  /** The global config directory `config.keybinds` reads. Default `~/.lykos`; tests pass their own. */
  globalDir?: string;
  /** The project registry `sessions.history` with `all` reads. Default `~/.lykos/projects.json`; tests pass their own. */
  registryPath?: string;
  /** Where `worktree.create` makes worktrees. Default `~/.lykos/worktrees`; tests pass their own. */
  worktreesRoot?: string;
  /** How a sign-in with no session opens its URL and builds its runtime. Default: the browser and the model runtime; tests pass their own. */
  login?: Omit<LoginJobsOptions, "dbPath">;
  /** Called once the server has stopped listening and every child has exited. */
  onExit?: (reason: string) => void;
}

interface LiveSession {
  summary: SessionSummary;
  /** Its `lykos server-session` child, the watch of a delegated session, or an old session's before it runs. */
  child: ChildProcess | DelegatedWatch | Shelved;
  events: EventLog;
  exited: Promise<void>;
  /** The ledger the session writes, fixed when it starts: a later `session.cd` moves its cwd, never its ledger. */
  ledgerPath: string;
  /** The client's own MCP servers for this session: a process that takes it over gets them too. */
  mcpServers?: Record<string, McpServerConfig>;
  /** `session.aside` and `session.options` calls waiting on the child, by id. */
  asides: Map<string, (msg: Extract<FromChild, { kind: "aside" | "options" | "job" | "shell" }>) => void>;
  /** What the child is sent while it starts, until it is ready to take it. */
  held?: ToChild[] | undefined;
  /** Background jobs it runs now: the server stays up for them. */
  runningJobs?: number;
  /**
   * A `session.move` is under way: its process ends and it stays open, and what it is sent waits in `held` for the
   * session that continues it, or for itself when the move fails.
   */
  moving?: boolean;
  /** Its process said why it ends, so its exit needs no other word. */
  toldEnd?: boolean;
  /** Opens it again after its process ended, as an old session is opened: the next thing it is sent starts it. */
  reopen?: () => void;
}

/**
 * The child of an old session opened from the list, until something needs a real one: the first message it is sent
 * starts the session (`wake`), and a close before that ends it without one.
 */
class Shelved {
  connected = true;
  constructor(
    private readonly wake: (msg: ToChild) => void,
    private readonly end: () => void,
  ) {}

  send(msg: ToChild): boolean {
    if (!this.connected) return false;
    if (msg.kind === "close") return this.kill();
    this.connected = false;
    this.wake(msg);
    return true;
  }

  kill(): boolean {
    if (!this.connected) return false;
    this.connected = false;
    this.end();
    return true;
  }
}

interface Client {
  socket: Socket;
  name: string;
  /** null: not subscribed. A set: the sessions it follows. "all": every session, including later ones. */
  follows: Set<string> | "all" | null;
  /** The last seq written to it, per session: where it catches up from once its socket drains (PR 88 finding 50). */
  sent?: Map<string, number>;
  /** Its socket's buffer is full: events wait in the sessions' logs, not in a second queue, until it drains. */
  lagging?: boolean;
  /** Sessions that ended while this client was lagging, held until it catches up their final events. */
  ending?: LiveSession[] | undefined;
}

const CHILD_EXIT_GRACE_MS = 10_000;
/** After the grace period: how long a killed child has to be gone. */
const KILL_WAIT_MS = 10_000;
/** How long a session has to answer: its lists and jobs come from memory, a side question from a model. */
const ANSWER_MS = 60_000;
const ASIDE_MS = 10 * 60_000;
/** `session.options`' answer for an old session that is open and not running yet. */
const NOT_RUNNING = "the session is not running yet";
/** How long a server waits for its first client: the client that started it allows 20 s for it to listen. */
const FIRST_CLIENT_MS = 30_000;

/** When this module's file was last written: a rebuild changes it under a server that keeps running the old one. */
function builtAt(): number {
  try {
    return statSync(fileURLToPath(import.meta.url)).mtimeMs;
  } catch {
    return 0;
  }
}
const STARTED_BUILD = builtAt();

export class EngineServer {
  readonly address: EngineAddress;
  private readonly key: Buffer;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly clients = new Set<Client>();
  private asideSeq = 0;
  /** Ledger sessions a `session.start` is resuming, until its child is live: one ledger row runs in one child. */
  private readonly resuming = new Set<string>();
  /** Sign-ins started with no session (`provider.login`), by id. */
  private readonly logins: LoginJobs;
  /** Every open connection, authenticated or not: stop() must close them all, or server.close() never returns. */
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private stopping: Promise<void> | undefined;
  private resolveExited: (reason: string) => void = () => {};
  /** Resolves with the reason once the server has stopped. */
  readonly exited: Promise<string> = new Promise((resolve) => (this.resolveExited = resolve));
  private readonly startedAt = new Date().toISOString();
  private everConnected = false;
  private logStream: WriteStream | undefined;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: EngineServerOptions) {
    this.logins = new LoginJobs({ dbPath: () => defaultCredentialDbPath(), ...opts.login });
    this.address = opts.address ?? engineAddress();
    ensureEngineDir(this.address.dir);
    this.key = readOrCreateKey(this.address);
    if (opts.log) this.log = opts.log;
    else {
      const stream = createWriteStream(this.address.logPath, { flags: "a", mode: 0o600 });
      // A log that cannot be opened or written (a full disk, a path taken by a folder) is dropped, said once on
      // stderr. Unheard, its error event would end the server and every TUI on it.
      stream.on("error", (err) => {
        if (this.logStream !== stream) return;
        this.logStream = undefined;
        stderrWrite(`lykos serve: the log ${this.address.logPath} failed (${err.message}); logging stops\n`);
      });
      this.logStream = stream;
      this.log = (line) => this.logStream?.write(`${new Date().toISOString()} ${line}\n`);
    }
  }

  /** Listens. Fails with EADDRINUSE when another server holds the address. */
  async listen(): Promise<void> {
    // Two servers starting at once would each find the dead socket, and the second would remove the first one's new one.
    const release = process.platform === "win32" ? undefined : await lockStart(this.address.path);
    try {
      await this.bind();
    } finally {
      release?.();
    }
  }

  private async bind(): Promise<void> {
    if (process.platform !== "win32" && existsSync(this.address.path)) {
      // A socket file outlives a server that was killed. One that still answers is a live server: leave it.
      if (await answers(this.address.path)) throw Object.assign(new Error(`an engine server already listens on ${this.address.path}`), { code: "EADDRINUSE" });
      rmSync(this.address.path, { force: true });
    }
    const server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      void this.accept(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.address.path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.log(`listening on ${this.address.path}, protocol ${PROTOCOL_VERSION}, pid ${process.pid}, idle ${this.opts.idleSeconds}s`);
    this.checkIdle();
  }

  private async accept(socket: Socket): Promise<void> {
    socket.on("error", () => {});
    const reader = new LineReader(socket);
    const hs = await serverHandshake(socket, reader, this.key, `lykos ${process.pid}`, builtAt() !== STARTED_BUILD);
    if (!hs.ok) {
      this.log(`refused a client: ${hs.reason}`);
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref();
      return;
    }
    if (this.stopping) {
      socket.destroy();
      return;
    }
    const client: Client = { socket, name: hs.client, follows: null };
    this.clients.add(client);
    this.everConnected = true;
    this.checkIdle();
    socket.on("close", () => {
      this.clients.delete(client);
      this.checkIdle();
    });
    reader.listen((value) => void this.handle(client, value));
  }

  private async handle(client: Client, value: unknown): Promise<void> {
    const req = value as Partial<Request>;
    if (typeof req !== "object" || req === null || typeof req.id !== "number" || typeof req.method !== "string") {
      send(client.socket, { id: -1, error: { message: "a request is {id, method, params}" } });
      return;
    }
    const id = req.id;
    let response: Response;
    try {
      response = { id, result: await this.call(client, req.method as Method, req.params ?? {}) };
    } catch (err) {
      response = { id, error: { message: errorText(err) } };
    }
    send(client.socket, response);
  }

  /** `loadConfig`'s `globalDir`, when this server was given one. */
  private globalOpt(): { globalDir?: string } {
    return this.opts.globalDir !== undefined ? { globalDir: this.opts.globalDir } : {};
  }

  private session(params: Record<string, unknown>): LiveSession {
    const id = params.session;
    const s = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!s) throw new Error(`no session ${String(id)}`);
    return s;
  }

  private async call(client: Client, method: Method, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "server.info":
        return { protocol: PROTOCOL_VERSION, pid: process.pid, startedAt: this.startedAt, idleSeconds: this.opts.idleSeconds, clients: this.clients.size, sessions: this.sessions.size };
      case "server.shutdown":
        setImmediate(() => void this.stop("shutdown requested"));
        return { stopping: true };
      case "server.disconnect": {
        let closed = 0;
        for (const c of this.clients) {
          if (c === client) continue;
          c.socket.destroy();
          closed++;
        }
        return { closed };
      }
      case "sessions.list":
        return [...this.sessions.values()].map((s) => s.summary);
      case "session.start":
        return this.start(params);
      case "session.prompt": {
        if (typeof params.text !== "string" || params.text === "") throw new Error("session.prompt needs text");
        const images = parsePromptImages(params.images);
        this.toChild(this.session(params), { kind: "prompt", text: params.text, ...(images !== undefined ? { images } : {}) });
        return { ok: true };
      }
      case "session.interrupt":
        // `target: "compaction"` cancels a compaction and never the turn: the TUI's Esc on a compaction sends it.
        // `target: "shell"` stops a `!` command and nothing else.
        const target = params.target === "compaction" || params.target === "shell" ? params.target : undefined;
        this.toChild(this.session(params), { kind: "interrupt", ...(target !== undefined ? { target } : {}) });
        return { ok: true };
      case "session.answer": {
        if (typeof params.requestId !== "string" || typeof params.answer !== "string") throw new Error("session.answer needs requestId and answer");
        this.toChild(this.session(params), { kind: "answer", requestId: params.requestId, answer: params.answer });
        return { ok: true };
      }
      case "skills.list": {
        // What a session here would offer, for the TUI's skill list before one starts.
        if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("skills.list needs cwd");
        const cwd = resolvePath(params.cwd);
        const { resolved } = loadConfig({ cwd, ...this.globalOpt() });
        const { listSkills } = await import("../session/skills.js");
        return { skills: await listSkills(cwd, resolved.skills) };
      }
      case "providers.list": {
        if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("providers.list needs cwd");
        const cwd = resolvePath(params.cwd);
        const { resolved } = loadConfig({ cwd, ...this.globalOpt() });
        const poolSizes = summaryPoolSizes(poolSummary(defaultCredentialDbPath()));
        // Which providers sign in with a browser is what the model runtime says, so a login Lykos adds shows here.
        const { catalogRuntime, loginKinds } = await import("../session/provider-models.js");
        const kinds = loginKinds(await catalogRuntime(cwd, resolved.providers));
        return { providers: providerCatalog({ providers: resolved.providers, env: process.env, poolSizes, kinds }) } satisfies ProvidersResult;
      }
      case "provider.models": {
        const { cwd, provider } = params;
        if (typeof cwd !== "string" || cwd === "" || typeof provider !== "string" || provider === "") throw new Error("provider.models needs cwd and provider");
        const root = resolvePath(cwd);
        const { resolved } = loadConfig({ cwd: root, ...this.globalOpt() });
        const { catalogRuntime, providerModels } = await import("../session/provider-models.js");
        const runtime = await catalogRuntime(root, resolved.providers);
        return { models: await providerModels(runtime, resolved.providers, provider) } satisfies ProviderModelsResult;
      }
      case "provider.model.add": {
        const { cwd, provider, model } = params;
        if (typeof cwd !== "string" || cwd === "" || typeof provider !== "string" || typeof model !== "string" || model.trim() === "") {
          throw new Error("provider.model.add needs cwd, provider and model");
        }
        const root = resolvePath(cwd);
        // The file that declares the provider: the project's wins, as it does when the config loads.
        const files = [projectConfigPath(root), globalConfigPath(this.opts.globalDir ?? lykosHomeDir())];
        const path = files.find((f) => declares(f, provider));
        if (path === undefined) throw new Error(`${provider} is not declared in a config file`);
        writeModelToConfig(path, provider, model.trim());
        return { path };
      }
      case "provider.add": {
        const { cwd, scope, id, api, baseUrl, models } = params;
        if (typeof cwd !== "string" || cwd === "" || (scope !== "global" && scope !== "project")) throw new Error("provider.add needs cwd and scope");
        if (typeof id !== "string" || typeof api !== "string" || typeof baseUrl !== "string" || typeof models !== "string") throw new Error("provider.add needs id, api, baseUrl and models");
        const root = resolvePath(cwd);
        const { resolved } = loadConfig({ cwd: root, ...this.globalOpt() });
        const taken = [...Object.keys(BUILTIN_PROVIDERS), ...ENGINE_NATIVE_PROVIDERS, ...Object.keys(resolved.providers)];
        const problem =
          providerIdProblem(id, taken) ??
          (CUSTOM_PROVIDER_APIS.some((a) => a.value === api) ? undefined : `"${api}" is not one of the API kinds offered`) ??
          baseUrlProblem(baseUrl);
        if (problem !== undefined) throw new Error(problem);
        const path = scope === "global" ? globalConfigPath(this.opts.globalDir ?? lykosHomeDir()) : projectConfigPath(root);
        writeProviderToConfig(path, { id, api, baseUrl, models: modelIds(models) });
        return { path };
      }
      case "session.preview": {
        // The effort levels and specialists a new session would offer, `{ cwd, model? }`, for the lists before one runs.
        if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("session.preview needs cwd");
        const root = resolvePath(params.cwd);
        const globalDir = this.opts.globalDir ?? lykosHomeDir();
        const model = typeof params.model === "string" && params.model !== "" ? params.model : sessionDefaults(root, this.opts.globalDir).model;
        const { resolved } = loadConfig({ cwd: root, ...this.globalOpt() });
        const { catalogRuntime, effortsOf } = await import("../session/provider-models.js");
        const runtime = await catalogRuntime(root, resolved.providers);
        const slash = model.indexOf("/");
        const found = slash > 0 ? runtime.getModels(model.slice(0, slash)).find((m) => m.id === model.slice(slash + 1)) : undefined;
        const described = new Map(discoverSpecialists(root, globalDir).map((sp) => [sp.name, sp.description ?? ""]));
        return {
          efforts: found?.reasoning === true ? effortsOf(found) : [],
          specialists: primarySpecialists(root, globalDir).map((name) => ({ name, description: described.get(name) ?? "" })),
        };
      }
      case "provider.login": {
        // A browser sign-in, or `apiKey` for a key, run here with no session: the TUI polls its status.
        const { provider, apiKey } = params;
        if (typeof provider !== "string" || provider === "") throw new Error("provider.login needs provider");
        return { login: this.logins.start(provider, apiKey === true) };
      }
      case "provider.login.status":
      case "provider.login.answer":
      case "provider.login.cancel": {
        const { login, answer } = params;
        if (typeof login !== "string" || login === "") throw new Error(`${method} needs login`);
        if (method === "provider.login.status") return this.logins.status(login);
        if (method === "provider.login.cancel") {
          this.logins.cancel(login);
          return {};
        }
        if (typeof answer !== "string") throw new Error("provider.login.answer needs answer");
        this.logins.answer(login, answer);
        return {};
      }
      case "credential.add": {
        const { provider, key } = params;
        if (typeof provider !== "string" || provider === "" || typeof key !== "string" || key.trim() === "") throw new Error("credential.add needs provider and key");
        return { message: addToPool(defaultCredentialDbPath(), provider, { type: "api_key", key: key.trim() }) };
      }
      case "credentials.list": {
        // A provider's enabled credentials, never their secrets.
        const { provider } = params;
        if (typeof provider !== "string" || provider === "") throw new Error("credentials.list needs provider");
        const db = openCredentialDb(defaultCredentialDbPath(), { create: false });
        if (db === undefined) return { credentials: [] };
        try {
          return { credentials: listEnabled(db, provider).map((r) => ({ id: r.id, type: r.type, label: r.label, createdAt: r.createdAt })) };
        } finally {
          db.close();
        }
      }
      case "credential.remove": {
        // As `lykos logout`: the row is disabled, never deleted.
        const { provider, id } = params;
        if (typeof provider !== "string" || typeof id !== "number") throw new Error("credential.remove needs provider and id");
        const db = openCredentialDb(defaultCredentialDbPath(), { create: false });
        if (db === undefined) throw new Error(`no credentials stored for ${provider}`);
        try {
          const row = listEnabled(db, provider).find((r) => r.id === id);
          if (row === undefined || !disableCredential(db, id, "logout")) throw new Error(`${provider} has no credential ${id}`);
          return { message: `logged out ${row.label} from ${provider}` };
        } finally {
          db.close();
        }
      }
      case "config.keybinds": {
        if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("config.keybinds needs cwd");
        const cwd = resolvePath(params.cwd);
        const { layers } = loadConfig({ cwd, ...this.globalOpt() });
        // A config the default specialist cannot load leaves the defaults out; the session reports its own.
        let defaults;
        try {
          defaults = sessionDefaults(cwd, this.opts.globalDir);
        } catch {
          defaults = undefined;
        }
        const result: KeybindsResult = { keybinds: tuiKeybinds(layers), colors: tuiColors(layers), ...(defaults !== undefined ? { defaults } : {}) };
        return result;
      }
      case "session.aside": {
        if (typeof params.text !== "string" || params.text.trim() === "") throw new Error("session.aside needs text");
        const s = this.session(params);
        if (s.summary.status === "starting" || s.summary.status === "closed") throw new Error(`the session is ${s.summary.status}`);
        const text = params.text;
        const reply = await this.ask(s, (id) => ({ kind: "aside", id, text }));
        if (reply.error !== undefined) throw new Error(reply.error);
        if (reply.kind !== "aside") throw new Error("the session answered something else");
        return { answer: reply.answer ?? "", model: reply.model ?? s.summary.model } satisfies AsideResult;
      }
      // Claude Code's away summary: 1-3 sentences on the task and the next step, for a user coming back.
      case "session.recap": {
        const s = this.session(params);
        if (s.summary.status === "starting" || s.summary.status === "closed") throw new Error(`the session is ${s.summary.status}`);
        // An away recap never wakes a session opened only to read: that would start its process and pay for a model
        // call nobody asked for. `/recap` asked by hand still does.
        if (params.away === true && s.child instanceof Shelved) throw new Error(NOT_RUNNING);
        const reply = await this.ask(s, (id) => ({ kind: "aside", id, text: "", purpose: "recap" }));
        if (reply.error !== undefined) throw new Error(reply.error);
        if (reply.kind !== "aside") throw new Error("the session answered something else");
        return { answer: reply.answer ?? "", model: reply.model ?? s.summary.model } satisfies AsideResult;
      }
      case "session.shell": {
        const s = this.session(params);
        const command = typeof params.command === "string" ? params.command.trim() : "";
        if (command === "") throw new Error("session.shell needs a command");
        if (s.summary.status !== "idle") throw new Error(s.summary.status === "running" || s.summary.status === "waiting" ? "a turn is running" : `the session is ${s.summary.status}`);
        if (s.child instanceof Shelved) throw new Error(NOT_RUNNING);
        const reply = await this.ask(s, (id) => ({ kind: "shell", id, command }));
        if (reply.error !== undefined) throw new Error(reply.error);
        if (reply.kind !== "shell") throw new Error("the session answered something else");
        return { exitCode: reply.exitCode ?? null };
      }
      case "session.options": {
        const s = this.session(params);
        if (s.summary.status === "starting" || s.summary.status === "closed") throw new Error(`the session is ${s.summary.status}`);
        // An old session only opened has no lists until it runs: showing its tab does not start it, opening a list does.
        if (s.child instanceof Shelved && params.wake !== true) throw new Error(NOT_RUNNING);
        const reply = await this.ask(s, (id) => ({ kind: "options", id }));
        if (reply.kind !== "options" || reply.options === undefined) throw new Error(reply.error ?? "no options");
        return reply.options satisfies SessionOptions;
      }
      case "session.close": {
        const s = this.session(params);
        if (s.held !== undefined || s.child.connected) this.toChild(s, { kind: "close" });
        return { ok: true };
      }
      case "session.job.logs":
      case "session.job.stop":
      case "session.background": {
        const s = this.session(params);
        if (s.summary.status === "starting" || s.summary.status === "closed") throw new Error(`the session is ${s.summary.status}`);
        const op = method === "session.job.logs" ? "logs" : method === "session.job.stop" ? "stop" : "background";
        if (op !== "background" && typeof params.jobId !== "string") throw new Error(`${method} needs jobId`);
        const jobId = typeof params.jobId === "string" ? params.jobId : undefined;
        const offset = typeof params.offset === "number" ? params.offset : undefined;
        const reply = await this.ask(s, (id) => ({ kind: "job", id, op, ...(jobId !== undefined ? { jobId } : {}), ...(offset !== undefined ? { offset } : {}) }));
        if (reply.error !== undefined) throw new Error(reply.error);
        if (reply.kind !== "job") throw new Error("the session answered something else");
        return reply.result;
      }
      case "sessions.history": {
        const cwd = needCwd(params, method);
        const rows = await historyRowsYielding(cwd, {
          all: params.all === true,
          archived: params.archived === true,
          ...(this.opts.registryPath !== undefined ? { registryPath: this.opts.registryPath } : {}),
        });
        const live: Record<string, string> = {};
        for (const s of this.sessions.values()) if (s.summary.ledgerSessionId !== null) live[s.summary.ledgerSessionId] = s.summary.id;
        // P5 #51: the project's MCP and `lykos run` sessions that run now. One whose ledger row is not written yet
        // still lists, from its owner row.
        const { delegatedLive } = await import("./watch.js");
        const delegated = delegatedLive(projectRoot(cwd));
        for (const [id, d] of Object.entries(delegated)) {
          if (rows.some((r) => r.id === id)) continue;
          rows.unshift({ id, title: null, startedUtc: d.startedAt, endedUtc: null, model: null, parentSessionId: null, forkedFrom: null, resumedFrom: null, depth: 0, archived: false, resumable: false, costUsd: null, projectPath: projectRoot(cwd), projectName: null });
        }
        return { rows, live, delegated };
      }
      case "session.rename": {
        const cwd = needCwd(params, method);
        const id = needString(params, "ledgerSessionId", method);
        if (typeof params.title !== "string") throw new Error("session.rename needs title");
        renameHistorySession(this.ledgerOf(cwd, id), id, params.title);
        for (const s of this.sessions.values()) {
          if (s.summary.ledgerSessionId !== id) continue;
          s.summary.title = params.title.trim();
          this.emit(s, { type: "session.status", session: { ...s.summary } });
        }
        return { ok: true };
      }
      case "session.archive": {
        const cwd = needCwd(params, method);
        const id = needString(params, "ledgerSessionId", method);
        const ledgerPath = this.ledgerOf(cwd, id);
        if ([...this.sessions.values()].some((s) => s.summary.ledgerSessionId === id && s.moving === true)) throw new Error("the session is moving");
        // A live session ends first, as OpenCode's delete of an open session does; its row is then archived.
        for (const s of [...this.sessions.values()]) {
          if (s.summary.ledgerSessionId !== id) continue;
          await this.closeChild(s);
        }
        await archiveHistorySession(ledgerPath, id);
        return { ok: true };
      }
      case "session.export": {
        const cwd = needCwd(params, method);
        const id = needString(params, "ledgerSessionId", method);
        return exportHistorySession(this.ledgerOf(cwd, id), cwd, id, typeof params.file === "string" ? params.file : undefined);
      }
      case "session.move": {
        // OpenCode `session.move`: the session continues in another directory, a worktree of the project or another.
        const s = this.session(params);
        const cwd = needCwd(params, method);
        const id = s.summary.ledgerSessionId;
        if (id === null) throw new Error("the session has not started");
        if (s.moving === true) throw new Error("the session is already moving");
        if (s.summary.status !== "idle") throw new Error(`the session is ${s.summary.status}`);
        if (s.reopen === undefined) throw new Error("the session runs in another process; only that one can move it");
        // The target is checked before the session closes: a typo or an untrusted directory leaves it running.
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${cwd} is not a directory`);
        const trustSource = await this.trustOf(cwd, params.trust === true);
        const { model, origin, title } = s.summary;
        s.moving = true;
        const closing = this.closeChild(s);
        // Sent after the close: what comes from here on waits for the move.
        s.held = [];
        let moved: LiveSession | undefined;
        let gone = false;
        try {
          gone = await closing;
          if (!gone) throw new Error("its process has not ended");
          const summary = await this.start({ resume: id, model, origin, cwd, ...(s.mcpServers !== undefined ? { mcpServers: s.mcpServers } : {}) }, s.ledgerPath, trustSource, title, s);
          moved = this.sessions.get(summary.id);
          // An opened session has no process until it is asked for something: whether it can run there is known once it
          // answers.
          const reply = moved === undefined ? { error: "the session ended" } : await this.ask(moved, (id) => ({ kind: "options", id }));
          if (reply.error !== undefined || moved === undefined) throw new Error(`the session could not start in ${cwd}: ${reply.error ?? "it ended"}`);
          const held = s.held.filter((msg) => awaited(s, msg));
          s.held = undefined;
          // Who asked something during the move hears from the process that answers it.
          for (const [id, settle] of s.asides) moved.asides.set(id, settle);
          s.asides.clear();
          for (const msg of held) this.toChild(moved, msg);
          this.sessions.delete(s.summary.id);
          this.setStatus(s, "closed");
          this.releaseClosed(s);
          return summary;
        } catch (err) {
          if (moved !== undefined && this.sessions.has(moved.summary.id)) await this.closeChild(moved);
          // It goes on where it was, under its own id, with what it was sent meanwhile.
          const held = (s.held ?? []).filter((msg) => awaited(s, msg));
          s.held = undefined;
          s.moving = false;
          if (gone) s.reopen();
          if (s.child.connected || s.held !== undefined) for (const msg of held) this.toChild(s, msg);
          else {
            // Killed and still not gone: nothing answers here any more.
            for (const settle of s.asides.values()) settle({ kind: "aside", id: "", error: "the session ended" });
            s.asides.clear();
          }
          throw err;
        }
      }
      case "worktree.list": {
        const cwd = needCwd(params, method);
        const cwds = [...this.sessions.values()].map((s) => s.summary.cwd);
        return listNamedWorktrees(projectRoot(cwd)).map((w) => ({ ...w, sessions: cwds.some((c) => isWithinRoot(w.path, c)) }));
      }
      case "worktree.create": {
        const root = projectRoot(needCwd(params, method));
        const name = needString(params, "name", method);
        return createNamedWorktree({
          workspace: root,
          projectId: resolveProject(root).id,
          name,
          ...(this.opts.worktreesRoot !== undefined ? { root: this.opts.worktreesRoot } : {}),
        });
      }
      case "worktree.remove": {
        const root = projectRoot(needCwd(params, method));
        const path = resolvePath(needString(params, "path", method));
        for (const s of this.sessions.values()) {
          if (isWithinRoot(path, s.summary.cwd)) throw new Error("a session runs in that worktree; move or close it first");
        }
        return removeNamedWorktree({
          workspace: root,
          projectId: resolveProject(root).id,
          path,
          ...(this.opts.worktreesRoot !== undefined ? { root: this.opts.worktreesRoot } : {}),
        });
      }
      case "vcs.diff": {
        const mode = needString(params, "mode", method);
        if (mode !== "branch" && mode !== "committed" && mode !== "working") throw new Error(`vcs.diff: unknown mode ${mode}`);
        return workspaceDiff(needCwd(params, method), mode satisfies DiffMode);
      }
      case "session.watch":
        return this.watch(params);
      case "permissions.get": {
        const root = resolvePath(needCwd(params, method));
        const permOpts = { permissionsPath: defaultPermissionsPath(this.opts.globalDir ?? lykosHomeDir()) };
        const projectId = projectIdForCwd(root, permOpts);
        const perms = loadPermissions(projectId, permOpts);
        return {
          mode: perms.mode ?? "manual",
          outside: { read: perms.outside.read, write: perms.outside.write },
          extraDirs: perms.extraDirs,
          allow: [...perms.allow],
        } satisfies PermissionsResult;
      }
      case "permissions.set": {
        const root = resolvePath(needCwd(params, method));
        if (typeof params.args !== "string" || params.args.trim() === "") throw new Error("permissions.set needs args");
        const permOpts = { permissionsPath: defaultPermissionsPath(this.opts.globalDir ?? lykosHomeDir()) };
        const projectId = projectIdForCwd(root, permOpts);
        const res = runPermissionsCommand(params.args, { projectId, opts: permOpts, cwd: root });
        if (!res.ok) throw new Error(res.report);
        // Every running session of the project takes the change now, not at its next prompt: a tightened setting
        // must not wait behind a turn. A session not yet started reads the file when it boots.
        for (const s of this.sessions.values()) {
          if (s.child instanceof Shelved || !("pid" in s.child) || !s.child.connected) continue;
          if (projectIdForCwd(resolvePath(s.summary.cwd), permOpts) !== projectId) continue;
          this.toChild(s, { kind: "permissions", ...(res.mode !== undefined ? { mode: res.mode } : {}) });
        }
        const perms = loadPermissions(projectId, permOpts);
        return {
          mode: perms.mode ?? "manual",
          outside: { read: perms.outside.read, write: perms.outside.write },
          extraDirs: perms.extraDirs,
          allow: [...perms.allow],
          report: res.report,
        } satisfies PermissionsResult;
      }
      case "workspace.trust": {
        const root = resolvePath(needCwd(params, method));
        const trustPath = defaultTrustPath(this.opts.globalDir ?? lykosHomeDir());
        const decision = recordWorkspaceTrust(root, {
          trustPath,
          ...(this.opts.registryPath !== undefined ? { registryPath: this.opts.registryPath } : {}),
        });
        return { projectId: decision.projectId, source: decision.source };
      }
      case "subscribe":
        return this.subscribe(client, params);
      default:
        throw new Error(`unknown method ${String(method)}`);
    }
  }

  /** The ledger `id` is in: a live session's own, else the one a session in `cwd` writes. */
  private ledgerOf(cwd: string, id: string): string {
    for (const s of this.sessions.values()) if (s.summary.ledgerSessionId === id) return s.ledgerPath;
    return ledgerFor(cwd);
  }

  private async trustOf(cwd: string, trust: boolean): Promise<ChildStartParams["trustSource"]> {
    try {
      return this.opts.trust ? await this.opts.trust(cwd, trust) : (await ensureWorkspaceTrust({ workspace: cwd, trustWorkspace: trust, interactive: false })).source;
    } catch (err) {
      if (err instanceof WorkspaceTrustError) throw new Error(`untrusted workspace: ${err.message}. Start it with trust: true to trust it for this session.`);
      throw err;
    }
  }

  private async start(params: Record<string, unknown>, ledgerPathOverride?: string, trusted?: ChildStartParams["trustSource"], knownTitle?: string | null, movedFrom?: LiveSession): Promise<SessionSummary> {
    if (this.stopping) throw new Error("the server is stopping");
    if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("session.start needs cwd");
    const cwd = resolvePath(params.cwd);
    const ledgerPath = ledgerPathOverride ?? ledgerFor(cwd);
    // Checked where they are used: by `lykos acp`, which makes them, and by the hub that connects them.
    const mcpServers = typeof params.mcpServers === "object" && params.mcpServers !== null ? (params.mcpServers as Record<string, McpServerConfig>) : undefined;
    const rawResume = typeof params.resume === "string" && params.resume !== "" ? params.resume : undefined;
    const resolvedResume = rawResume !== undefined ? resolveResumeId(ledgerPath, rawResume) : undefined;
    const resume = resolvedResume !== undefined && params.fork !== true ? resolvedResume : undefined;
    if (resume !== undefined) {
      const open = [...this.sessions.values()].find((s) => s.summary.ledgerSessionId === resume && s !== movedFrom);
      if (open !== undefined || this.resuming.has(resume)) throw new Error(`session ${resume} is already open${open !== undefined ? ` (${open.summary.id})` : ""}`);
      this.resuming.add(resume);
    }
    let trustSource: ChildStartParams["trustSource"];
    let history: LoadedHistory | undefined;
    try {
      trustSource = trusted ?? (await this.trustOf(cwd, params.trust === true));
      // Read before the session shows, so its events come in one piece however long the read takes.
      if (resume !== undefined) history = await (await import("./transcript-events.js")).loadHistory(ledgerPath, resume);
      if (this.stopping) throw new Error("the server is stopping");
    } catch (err) {
      if (resume !== undefined) this.resuming.delete(resume);
      throw err;
    }
    const id = randomUUID();
    const tag = id.slice(0, 8);
    const row = resume === undefined ? undefined : resumedRow(ledgerPath, resume);
    const summary: SessionSummary = {
      id,
      cwd,
      status: "starting",
      // A resumed session keeps its history row's title, so its tab is not "New session", and its model, so an opened
      // one names it before it runs.
      model: typeof params.model === "string" ? params.model : (row?.model ?? ""),
      title: knownTitle ?? row?.title ?? null,
      startedAt: new Date().toISOString(),
      origin: typeof params.origin === "string" ? params.origin : "tui",
      // A resume names its ledger session from the start, so a client finds its tab while the session still starts.
      ledgerSessionId: resume ?? null,
    };
    let exited!: () => void;
    const live: LiveSession = {
      summary,
      child: new Shelved(() => undefined, () => undefined),
      events: new EventLog(summary.id),
      exited: new Promise((resolve) => (exited = resolve)),
      ledgerPath,
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      asides: new Map(),
    };
    this.sessions.set(id, live);
    const start: ChildStartParams = {
      cwd,
      trustSource,
      ledgerPath,
      ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
      ...(params.fork === true ? { fork: true } : {}),
      ...(typeof params.model === "string" && params.model !== "" ? { model: params.model } : {}),
      ...(typeof params.mode === "string" ? { mode: params.mode as InteractionMode } : {}),
      ...(params.autoApprove === true ? { autoApprove: true } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
    };
    const ended = (): void => {
      for (const [id, settle] of [...live.asides]) {
        // Asked while the session moves: the process that takes it over answers.
        if (live.moving === true && live.held?.some((m) => "id" in m && m.id === id) === true) continue;
        live.asides.delete(id);
        settle({ kind: "aside", id: "", error: "the session ended" });
      }
      if (resume !== undefined) this.resuming.delete(resume);
      live.runningJobs = 0;
      if (live.moving === true) return exited();
      const held = live.held;
      live.held = undefined;
      // BFR-12: if the session ended before becoming ready while holding prompts (e.g. a refused resume),
      // hand them back to the client before closing so they return to the composer instead of being lost.
      if (held !== undefined && !held.some((m) => m.kind === "close")) {
        const prompts = held.filter((m): m is Extract<ToChild, { kind: "prompt" }> => m.kind === "prompt");
        const texts = prompts.map((m) => m.text).filter((text) => text.trim() !== "");
        if (texts.length > 0) this.emit(live, { type: "prompt.set", text: texts.join("\n") });
        const images = prompts.reduce((n, m) => n + (m.images?.length ?? 0), 0);
        if (images > 0) this.emit(live, { type: "system", text: `${images === 1 ? "the image" : `the ${images} images`} of the prompt that was not sent must be attached again` });
      }
      this.sessions.delete(id);
      if (live.summary.status !== "closed") this.setStatus(live, "closed");
      else this.checkIdle();
      this.releaseClosed(live);
      exited();
    };
    /** Opened and not running: the first thing it is sent starts its process with `params`. */
    const shelve = (params: ChildStartParams): void => {
      live.child = new Shelved(
        (msg) => {
          live.held = [msg];
          this.setStatus(live, "starting");
          this.spawnChild(live, params, tag, ended);
        },
        () => {
          this.log(`[${tag}] closed before it ran`);
          ended();
        },
      );
    };
    live.reopen = () => {
      const id = summary.ledgerSessionId;
      if (id === null) return;
      live.exited = new Promise((resolve) => (exited = resolve));
      // Its folder and model as they are now. The mode is the project's stored one, never the one it was started with.
      shelve({ cwd: summary.cwd, trustSource, ledgerPath, resume: id, ...(summary.model !== "" ? { model: summary.model } : {}), ...(mcpServers !== undefined ? { mcpServers } : {}), history: false });
      this.setStatus(live, "idle");
    };
    if (resume !== undefined) {
      // OpenCode: an old session opened from the list shows its conversation at once, read from its transcript. Its
      // process starts when something needs it (a prompt, a command, the lists) and does not show the history again.
      shelve({ ...start, history: false });
      summary.status = "idle";
      this.resuming.delete(resume);
      this.emit(live, { type: "session.status", session: { ...summary } });
      if (history !== undefined) {
        // Sent in slices too, so another tab's interrupt is not kept waiting by a long one. What this session is sent
        // meanwhile waits until its history is whole.
        live.held = [];
        const emit = (data: EventData): void => this.emit(live, data);
        const { events, settings: shown } = history;
        await (await import("./transcript-events.js")).inSlices((function* () {
          for (const data of events) yield emit(data);
        })());
        const held = live.held;
        live.held = undefined;
        // PR 88 finding 25: the tab names the model its resume goes on with, the last that answered, not the boot model.
        const model = shown.model !== undefined && typeof params.model !== "string" ? shown.model : summary.model;
        // And the specialist and effort, so the footer reads "Build · model · high" before anything is typed.
        if (model !== summary.model || shown.specialist !== undefined || shown.effort !== undefined) {
          summary.model = model;
          if (shown.specialist !== undefined) summary.specialist = shown.specialist;
          if (shown.effort !== undefined) summary.effort = shown.effort;
          this.emit(live, { type: "session.status", session: { ...summary } });
        }
        this.log(`[${tag}] opened ${resume} in ${cwd} from its transcript`);
        for (const msg of held) this.toChild(live, msg);
      } else {
        // Nothing to show is not an empty conversation: say so, and start the process now, so its preflight's
        // refusal (or its own reading of the archive) reaches the client before anything is typed.
        this.emit(live, { type: "system", text: `error: the transcript of ${resume} could not be read`, level: "error" });
        this.log(`[${tag}] could not read the transcript of ${resume}; starting it`);
        this.setStatus(live, "starting");
        this.spawnChild(live, start, tag, ended);
      }
      this.checkIdle();
      return summary;
    }
    this.emit(live, { type: "session.status", session: { ...summary } });
    this.spawnChild(live, start, tag, ended);
    this.checkIdle();
    return summary;
  }

  /** Starts `live`'s `lykos server-session` child and hands it `start`. */
  private spawnChild(live: LiveSession, start: ChildStartParams, tag: string, ended: () => void): void {
    const command = this.opts.child ?? defaultChildCommand();
    const child = spawn(command.command, [...command.args, "server-session"], {
      cwd: start.cwd,
      env: { ...process.env, ...this.opts.env, LYKOS_TRUST_SOURCE: start.trustSource },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    const logLines = (text: string): void => {
      for (const line of text.split(/\r?\n/)) if (line.trim() !== "") this.log(`[${tag}] ${line}`);
    };
    onUtf8(child.stdout, logLines);
    onUtf8(child.stderr, logLines);
    live.child = child;
    live.toldEnd = false;
    child.on("message", (msg: FromChild) => this.fromChild(live, msg));
    let over = false;
    const end = (): void => {
      if (over) return;
      over = true;
      ended();
    };
    child.once("exit", (code, signal) => {
      this.log(`[${tag}] exited ${String(code ?? signal)}`);
      // Killed, or out of memory: without a word it would look like a session somebody closed.
      if (!over && live.toldEnd !== true && live.moving !== true && this.stopping === undefined) {
        const how = signal !== null ? `was killed (${signal})` : `ended unexpectedly (exit code ${String(code)})`;
        this.emit(live, { type: "system", text: `error: the session's process ${how}; open the session again to go on`, level: "error" });
      }
      end();
    });
    // A child that could not start (no executable, no such directory) emits `error` and may never emit `exit`: with
    // no listener the error would end the whole server. It ends this session alone, saying why.
    child.on("error", (err) => {
      this.log(`[${tag}] ${err.message}`);
      if (child.pid === undefined || child.exitCode !== null) {
        this.emit(live, { type: "system", text: `error: the session could not start: ${err.message}`, level: "error" });
        end();
      }
    });
    if (child.pid === undefined) return;
    this.log(`[${tag}] started in ${start.cwd}, pid ${String(child.pid)}`);
    const first: ToChild = { kind: "start", params: start };
    try {
      child.send(first);
    } catch (err) {
      this.log(`[${tag}] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * P5 #51: a delegated session of the project as a session here. It runs in its owner; this reads its owner row
   * and transcript, and a prompt or an interrupt reaches it through the ledger as `lykos steer` and `lykos stop` do.
   */
  private async watch(params: Record<string, unknown>): Promise<SessionSummary> {
    if (this.stopping) throw new Error("the server is stopping");
    const cwd = needCwd(params, "session.watch");
    const ledgerId = needString(params, "id", "session.watch");
    const open = [...this.sessions.values()].find((s) => s.summary.ledgerSessionId === ledgerId);
    if (open !== undefined) return open.summary;
    const { DelegatedWatch, delegatedView } = await import("./watch.js");
    const root = projectRoot(cwd);
    const view = delegatedView(root, ledgerId);
    if (view === undefined) throw new Error(`no MCP or lykos run session ${ledgerId} in ${root}`);
    const id = randomUUID();
    const title = resumedRow(ledgerFor(root), ledgerId)?.title ?? null;
    const summary: SessionSummary = { id, cwd: root, status: "starting", model: "", title, startedAt: view.started_at, origin: view.owner, ledgerSessionId: ledgerId };
    let ended: () => void = () => {};
    const tag = id.slice(0, 8);
    const watch = new DelegatedWatch({
      workspace: root,
      id: ledgerId,
      onMessage: (msg) => this.fromChild(live, msg),
      onExit: () => {
        this.log(`[${tag}] stopped watching ${ledgerId}`);
        if (live.summary.status !== "closed") this.setStatus(live, "closed");
        for (const settle of live.asides.values()) settle({ kind: "aside", id: "", error: "the session ended" });
        live.asides.clear();
        this.sessions.delete(id);
        this.releaseClosed(live);
        ended();
        this.checkIdle();
      },
    });
    const live: LiveSession = { summary, child: watch, events: new EventLog(summary.id), exited: new Promise((resolve) => (ended = resolve)), ledgerPath: ledgerFor(root), asides: new Map() };
    this.sessions.set(id, live);
    this.log(`[${tag}] watching ${view.owner} session ${ledgerId}`);
    this.emit(live, { type: "session.status", session: { ...summary } });
    watch.start();
    this.checkIdle();
    return live.summary;
  }

  /** Sends the child a call and waits for the reply with its id; a child that exits first settles it with an error. */
  private async ask(s: LiveSession, msg: (id: string) => ToChild): Promise<Extract<FromChild, { kind: "aside" | "options" | "job" | "shell" }>> {
    const id = `a${++this.asideSeq}`;
    let timer: NodeJS.Timeout | undefined;
    const reply = await new Promise<Extract<FromChild, { kind: "aside" | "options" | "job" | "shell" }>>((resolve) => {
      // A child already gone never answers, and its exit has already settled the calls it had.
      // While the session moves, the next process does.
      if (!s.child.connected && s.held === undefined) return resolve({ kind: "aside", id, error: "the session ended" });
      s.asides.set(id, resolve);
      const sent = msg(id);
      // A `!` command runs as long as it runs: Esc stops it.
      if (sent.kind !== "shell") {
        const ms = sent.kind === "aside" ? ASIDE_MS : ANSWER_MS;
        timer = setTimeout(() => resolve({ kind: "aside", id, error: `the session did not answer within ${ms / 1000}s` }), ms);
        timer.unref();
      }
      try {
        this.toChild(s, sent);
      } catch (err) {
        resolve({ kind: "aside", id, error: errorText(err) });
      }
    });
    clearTimeout(timer);
    s.asides.delete(id);
    return reply;
  }

  /** Asks a session child to close and waits for it; one that has not exited after the grace period is killed. False when it is still there. */
  private async closeChild(s: LiveSession): Promise<boolean> {
    if (s.held !== undefined || s.child.connected) this.toChild(s, { kind: "close" });
    const timer = setTimeout(() => {
      const { child } = s;
      if (!("pid" in child)) return void child.kill();
      s.toldEnd = true;
      // Stuck in its teardown: what it started (shells, language servers) goes with it, or nothing would stop them.
      this.log(`[${s.summary.id.slice(0, 8)}] did not exit in ${CHILD_EXIT_GRACE_MS / 1000}s; stopping its process tree`);
      // Whatever came of the tree, the child itself is killed: nothing waits on it for good.
      void killTree(child).catch(() => undefined).finally(() => child.kill("SIGKILL"));
    }, CHILD_EXIT_GRACE_MS);
    let given: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      given = setTimeout(() => {
        this.log(`[${s.summary.id.slice(0, 8)}] still has not exited; going on without it`);
        resolve(false);
      }, CHILD_EXIT_GRACE_MS + KILL_WAIT_MS);
    });
    const gone = await Promise.race([s.exited.then(() => true), late]);
    clearTimeout(timer);
    clearTimeout(given);
    return gone;
  }

  private toChild(s: LiveSession, msg: ToChild): void {
    // A child that is still starting takes nothing yet: what it is sent waits until it is ready. A close sent
    // meanwhile drops what would ask a model: the prompts and side questions sent before it are not run once the
    // child is ready, and a side question's caller hears it was not.
    if (s.held !== undefined) {
      if (msg.kind === "close") {
        for (const m of s.held) {
          if (m.kind !== "aside") continue;
          s.asides.get(m.id)?.({ kind: "aside", id: m.id, error: "the session was closed" });
          s.asides.delete(m.id);
        }
        s.held = s.held.filter((m) => m.kind !== "prompt" && m.kind !== "aside");
      }
      s.held.push(msg);
    }
    else if (s.child.connected) s.child.send(msg);
    // Dropped in silence, a prompt would look sent and an interrupt would look obeyed.
    else throw new Error("the session's process has ended; open the session again to go on");
  }

  private fromChild(s: LiveSession, msg: FromChild): void {
    // The process of a session that moves is closing: that is not news of the session.
    if (s.moving === true && (msg.kind === "status" || msg.kind === "event" || msg.kind === "exit")) return;
    switch (msg.kind) {
      case "event":
        if (msg.data.type === "jobs") {
          s.runningJobs = msg.data.jobs.filter((j) => j.status === "running").length;
          this.checkIdle();
        }
        if (msg.data.type === "message.user" && s.summary.title === null) {
          s.summary.title = headOf(msg.data.text.split("\n")[0]!, 80);
          this.emit(s, msg.data);
          this.emit(s, { type: "session.status", session: { ...s.summary } });
          return;
        }
        this.emit(s, msg.data);
        return;
      case "status":
        if (msg.ledgerSessionId !== undefined) {
          // BFR-9: a fork carries a title derived from its parent's title so tab and session list agree.
          // A rewind's rebuild keeps its id and name; an untitled ledger switch resets the title to null.
          if (msg.title !== undefined) {
            s.summary.title = msg.title;
          } else if (s.summary.ledgerSessionId !== null && s.summary.ledgerSessionId !== msg.ledgerSessionId) {
            s.summary.title = null;
          }
          s.summary.ledgerSessionId = msg.ledgerSessionId;
          this.resuming.delete(msg.ledgerSessionId);
        }
        if (msg.model !== undefined) s.summary.model = msg.model;
        this.setStatus(s, msg.status);
        if (s.held !== undefined && msg.status !== "starting") {
          const held = s.held;
          s.held = undefined;
          if (s.child.connected) for (const m of held) this.toChild(s, m);
        }
        return;
      case "aside":
      case "options":
      case "job":
      case "shell":
        s.asides.get(msg.id)?.(msg);
        // One that came with a move is no longer its asker's to remove.
        s.asides.delete(msg.id);
        return;
      case "exit":
        s.toldEnd = true;
        if (!msg.ok) this.emit(s, { type: "system", text: `the session could not start: ${msg.message ?? "unknown error"}`, level: "error" });
        // The child's exit handler releases ownership and then the session can be reopened.
        return;
      default:
        return;
    }
  }

  private setStatus(s: LiveSession, status: SessionStatus): void {
    s.summary.status = status;
    this.emit(s, { type: "session.status", session: { ...s.summary } });
    this.checkIdle();
  }

  private emit(s: LiveSession, data: EventData): void {
    const event = s.events.push(data);
    for (const c of this.clients) {
      if (c.lagging === true) continue;
      if (c.follows === "all" || c.follows?.has(event.session)) this.write(c, event);
    }
  }

  /**
   * One event to one client. A full socket buffer stops the writes to that client: it is caught up from the
   * sessions' logs when the socket drains, so a slow or stalled terminal never grows a queue of its own.
   */
  private write(c: Client, event: Event): boolean {
    if (c.socket.destroyed) return false;
    (c.sent ??= new Map()).set(event.session, event.seq);
    if (c.socket.write(`${JSON.stringify(event)}\n`)) return true;
    c.lagging = true;
    c.socket.once("drain", () => this.catchUp(c));
    return false;
  }

  /** Keeps a closed session's log alive for any lagging follower until it drains; drops sent state for caught-up clients. */
  private releaseClosed(s: LiveSession): void {
    const id = s.summary.id;
    for (const c of this.clients) {
      if (c.lagging === true && (c.follows === "all" || c.follows?.has(id)) && (c.sent?.get(id) ?? 0) < s.events.lastSeq) {
        (c.ending ??= []).push(s);
      } else {
        c.sent?.delete(id);
      }
    }
  }

  private catchUp(c: Client): void {
    if (c.socket.destroyed || !this.clients.has(c)) {
      c.ending = undefined;
      return;
    }
    c.lagging = false;
    if (c.ending !== undefined) {
      while (c.ending.length > 0) {
        const s = c.ending[0]!;
        if (c.follows === "all" || c.follows?.has(s.summary.id)) {
          for (const e of s.events.after(c.sent?.get(s.summary.id) ?? 0)) if (!this.write(c, e)) return;
        }
        c.ending.shift();
        c.sent?.delete(s.summary.id);
      }
      c.ending = undefined;
    }
    for (const s of this.sessions.values()) {
      if (c.follows !== "all" && !c.follows?.has(s.summary.id)) continue;
      for (const e of s.events.after(c.sent?.get(s.summary.id) ?? 0)) if (!this.write(c, e)) return;
    }
  }

  /**
   * `{sessions?: string[], after?: {[session]: seq}}`. Replays what each session emitted after the given seq, then
   * streams. Without `sessions` it follows every session, and every one started later.
   */
  private subscribe(client: Client, params: Record<string, unknown>): { sessions: SessionSummary[] } {
    const wanted = Array.isArray(params.sessions) ? new Set(params.sessions.filter((v): v is string => typeof v === "string")) : "all";
    const after = typeof params.after === "object" && params.after !== null ? (params.after as Record<string, unknown>) : {};
    const listed = [...this.sessions.values()].filter((s) => wanted === "all" || wanted.has(s.summary.id));
    // The response goes first so the client knows the subscription took. The replay follows it, read when it is
    // sent, and only then does the client follow live events: an event emitted in between is in the replay, never
    // ahead of it (a live event before the replay would leave the client with a gap it never fills).
    setImmediate(() => {
      if (client.socket.destroyed || !this.clients.has(client)) return;
      const sessions = [...this.sessions.values()].filter((s) => wanted === "all" || wanted.has(s.summary.id));
      const from = (id: string, sent: number | undefined): number => (typeof after[id] === "number" ? (after[id] as number) : (sent ?? 0));
      // An ended session this subscription still follows keeps its final events owed, from where they stopped.
      const ending = client.ending?.filter((s) => wanted === "all" || wanted.has(s.summary.id)) ?? [];
      // A session the response listed that ended before this ran, and that the client did not follow then (so no
      // final event of it was owed or sent): the client was told of it, so it gets its events, the closed one last.
      const followed = client.follows;
      for (const s of listed) {
        if (!this.sessions.has(s.summary.id) && !(followed === "all" || followed?.has(s.summary.id)) && !ending.includes(s)) ending.push(s);
      }
      const sent = new Map(sessions.map((s) => [s.summary.id, from(s.summary.id, undefined)]));
      for (const s of ending) sent.set(s.summary.id, from(s.summary.id, client.sent?.get(s.summary.id)));
      client.sent = sent;
      client.ending = ending.length > 0 ? ending : undefined;
      client.follows = wanted;
      // If already lagging, the pending drain listener will catch up with the new subscription.
      if (client.lagging === true) return;
      // A buffer that fills mid-replay leaves the rest to the catch-up on drain, which starts where this stopped.
      this.catchUp(client);
    });
    return { sessions: listed.map((s) => s.summary) };
  }

  private busy(): boolean {
    for (const s of this.sessions.values()) {
      // A watched session runs in its owner: watching it keeps nothing running here.
      if (s.summary.origin === "mcp" || s.summary.origin === "run") continue;
      if (s.summary.status === "starting" || s.summary.status === "running" || s.summary.status === "waiting") return true;
      // A job left running (a build, a dev server) is what the user closed the terminal on.
      if ((s.runningJobs ?? 0) > 0) return true;
    }
    return false;
  }

  private checkIdle(): void {
    if (this.stopping || !this.server) return;
    if (this.clients.size > 0 || this.busy()) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
      return;
    }
    if (this.idleTimer) return;
    // Before its first client the idle time is not the clock: the client that started this server has not connected
    // yet, and with `0` it would find it gone. A server nobody connects to still exits.
    if (!this.everConnected) {
      const wait = Math.max(this.opts.firstClientMs ?? FIRST_CLIENT_MS, this.opts.idleSeconds * 1000);
      this.idleTimer = setTimeout(() => void this.stop(`no client within ${wait / 1000}s of starting`), wait);
      return;
    }
    const ms = this.opts.idleSeconds * 1000;
    this.idleTimer = setTimeout(() => void this.stop(`idle for ${this.opts.idleSeconds}s`), ms);
  }

  /** Stops listening, closes every session, waits for the children, then reports. */
  stop(reason: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.log(`stopping: ${reason}`);
      // close() waits for every open connection, so the clients are told to go first; one that does not is dropped.
      const closed = new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
      for (const socket of this.sockets) {
        socket.end();
        setTimeout(() => socket.destroy(), 1000).unref();
      }
      await closed;
      await Promise.all([...this.sessions.values()].map((s) => this.closeChild(s)));
      this.log("stopped");
      await new Promise<void>((resolve) => (this.logStream ? this.logStream.end(() => resolve()) : resolve()));
      this.opts.onExit?.(reason);
      this.resolveExited(reason);
    })();
    return this.stopping;
  }
}

/** Whether a held message is still wanted: who asked something before the session's process ended was told that it had. */
const awaited = (s: LiveSession, msg: ToChild): boolean =>
  (msg.kind !== "aside" && msg.kind !== "options" && msg.kind !== "job" && msg.kind !== "shell") || s.asides.has(msg.id);

/** One server at a time looks at the socket file and takes it. A lock left by a server that died goes stale. */
async function lockStart(path: string): Promise<() => void> {
  const release = await lock(path, { realpath: false, retries: { retries: 50, minTimeout: 100, maxTimeout: 200 } });
  return () => void release().catch(() => undefined);
}

async function killTree(child: ChildProcess): Promise<void> {
  // The child leads no process group, so on POSIX its own teardown is what stops what it started.
  if (process.platform !== "win32") return void child.kill("SIGKILL");
  const { killProcessTree } = await import("../tools/job-runner.js");
  await killProcessTree(child.pid);
}

const FILE_ERRORS: Readonly<Record<string, string>> = {
  ENOENT: "no such file or directory",
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOTDIR: "not a directory",
  EISDIR: "is a directory",
  EEXIST: "already exists",
  ENOSPC: "the disk is full",
  EROFS: "the disk is read-only",
};

/** A request's error as a person reads it: Node's file errors name the call and the code, which say nothing here. */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { code, path } = err as NodeJS.ErrnoException;
  const said = code !== undefined ? FILE_ERRORS[code] : undefined;
  return said !== undefined && typeof path === "string" ? `${path}: ${said}` : err.message;
}

function parsePromptImages(raw: unknown): Array<{ path: string; mimeType: string; data: string }> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("session.prompt images must be an array");
  const out: Array<{ path: string; mimeType: string; data: string }> = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) throw new Error("session.prompt image must be an object");
    const rec = item as Record<string, unknown>;
    if (typeof rec.mimeType !== "string" || rec.mimeType === "" || typeof rec.data !== "string" || rec.data === "") {
      throw new Error("session.prompt image needs mimeType and data");
    }
    const name = typeof rec.name === "string" && rec.name !== "" ? rec.name : `clipboard image ${i + 1}`;
    out.push({ path: name, mimeType: rec.mimeType, data: rec.data });
  }
  return out.length > 0 ? out : undefined;
}

function needString(params: Record<string, unknown>, key: string, method: string): string {
  const v = params[key];
  if (typeof v !== "string" || v === "") throw new Error(`${method} needs ${key}`);
  return v;
}

function needCwd(params: Record<string, unknown>, method: string): string {
  return resolvePath(needString(params, "cwd", method));
}

/** Whether something accepts connections at `path`. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

/** The config file at `path` declares `provider` under `providers:`. */
function declares(path: string, provider: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const parsed: unknown = parseYaml(readFileSync(path, "utf8"));
    const providers = typeof parsed === "object" && parsed !== null ? (parsed as { providers?: unknown }).providers : undefined;
    return typeof providers === "object" && providers !== null && provider in providers;
  } catch {
    return false;
  }
}
