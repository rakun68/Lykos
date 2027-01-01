// The OS sandbox: containment with no container (ADR-0071).
//
// On macOS Seatbelt and on Linux bubblewrap with a seccomp filter confine each command on this machine. Both are
// driven by `@anthropic-ai/sandbox-runtime`, loaded only when a session asks for it. There is no image, no daemon and
// no long-lived process per session, so a command costs little more than it does uncontained.
//
// The boundary is weaker than a container's: a command sees this machine's files, except the ones the path rules deny.
// It writes only in the workspace and in a home and temporary folder of its own. Native Windows has no sandbox here.
//
// The library keeps one proxy and one network policy per process, so every sandbox of a process has the same
// `containment.network`; a second one that differs is refused.

import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SandboxManager as Manager } from "@anthropic-ai/sandbox-runtime";
import { bashCommandLine } from "../process/host-bash.js";
import { localExecutor, type ExecChild, type ExecSpawnOptions, type ProjectExecutor } from "../tools/executor.js";
import { killExecChild, TREE_KILL_SPAWN_OPTIONS } from "../tools/job-runner.js";
import type { MountMode, NetworkMode } from "./runtime.js";
import { shellOperationsOver } from "./shell-operations.js";

export const SANDBOX_RUNTIME = "sandbox";

export type SandboxProbe = { available: true; version: string } | { available: false; reason: string };

export interface SandboxSpec {
  workspace: string;
  mount: MountMode;
  network: NetworkMode;
  /** Host paths (or patterns below a literal folder) a command may not read. */
  denyRead: readonly string[];
  /** Host paths a command may not write, though the workspace around them is writable. */
  denyWrite: readonly string[];
  /** What a command may see of this machine's environment, beyond the fixed base. */
  env: Readonly<Record<string, string>>;
}

export interface Sandbox {
  version: string;
  executor: ProjectExecutor;
  /** The same sandbox with its processes started by `base`: a delegated session records each one behind a guard. */
  over(base: ProjectExecutor): ProjectExecutor;
  dispose(): Promise<void>;
}

/** What a session needs of the sandbox; a test hands in a stand-in. */
export interface SandboxDriver {
  /** Starts it and proves that a command runs in it. Throws, saying why, when this machine cannot. */
  start(spec: SandboxSpec): Promise<Sandbox>;
}

const TRIAL_TIMEOUT_MS = 20_000;

/** Why this platform has no sandbox, before anything is loaded. */
export function unsupportedReason(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  if (platform === "win32") return "native Windows has no sandbox Lykos can use without administrator setup; use Docker or Podman, or run Lykos in WSL2";
  if (platform !== "linux" && platform !== "darwin") return `there is none for ${platform}`;
  // Without its seccomp helper the library lets a command reach Unix sockets such as docker.sock, and only warns.
  if (platform === "linux" && arch !== "x64" && arch !== "arm64") return `there is none for Linux on ${arch}`;
  return undefined;
}

function libraryVersion(): string {
  const entry = createRequire(import.meta.url)("../../package.json") as { dependencies: Record<string, string> };
  return entry.dependencies["@anthropic-ai/sandbox-runtime"] ?? "unknown";
}

// ---------------------------------------------------------------------------
// The library, shared by every sandbox of this process
// ---------------------------------------------------------------------------

let shared: { network: NetworkMode; users: number; ready: Promise<typeof Manager> } | undefined;
let closing: Promise<void> = Promise.resolve();

/** Where the sandbox reaches nothing by address even when the network is open: this machine, and cloud metadata. */
const ownAddresses = new BlockList();
ownAddresses.addSubnet("127.0.0.0", 8, "ipv4");
ownAddresses.addSubnet("0.0.0.0", 8, "ipv4");
ownAddresses.addSubnet("169.254.0.0", 16, "ipv4");
ownAddresses.addAddress("::", "ipv6");
ownAddresses.addAddress("::1", "ipv6");
ownAddresses.addSubnet("fe80::", 10, "ipv6");

/** The library checks what a name resolves to, and leaves an address to this. */
export function reachable(host: string): boolean {
  const address = host.replace(/^\[|\]$/g, "");
  const family = isIP(address);
  return family === 0 || !ownAddresses.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The library ends its proxies at the first SIGINT or SIGTERM. Lykos's Ctrl+C stops a turn and not the session, and a
 * listener keeps SIGTERM from ending the process. A session disposes its sandbox itself.
 */
function dropSignalHandlers(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) if (listener.name === "cleanupHandler") process.removeListener(signal, listener);
  }
}

async function load(network: NetworkMode): Promise<typeof Manager> {
  await closing;
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  await SandboxManager.initialize(
    {
      // `open`: every host is allowed, through the proxy. On macOS there is no network namespace, so a command that
      // may start a server of its own (a test suite) also reaches this machine's.
      network: { allowedDomains: [], deniedDomains: network === "none" ? ["*"] : [], allowLocalBinding: network === "open" },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    },
    network === "open" ? async ({ host }) => reachable(host) : undefined,
  );
  dropSignalHandlers();
  return SandboxManager;
}

async function acquire(network: NetworkMode): Promise<typeof Manager> {
  if (shared !== undefined && shared.network !== network) {
    throw new Error(`this process already runs sandboxed commands with containment.network "${shared.network}"; one with "${network}" needs Docker or Podman`);
  }
  shared ??= { network, users: 0, ready: load(network) };
  shared.users += 1;
  try {
    return await shared.ready;
  } catch (err) {
    await release();
    throw err;
  }
}

async function release(): Promise<void> {
  if (shared === undefined) return;
  shared.users -= 1;
  if (shared.users > 0) return;
  const { ready } = shared;
  shared = undefined;
  closing = ready.then(
    (manager) => manager.reset(),
    () => undefined,
  );
  await closing;
}

// ---------------------------------------------------------------------------
// One command
// ---------------------------------------------------------------------------

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** One sandboxed command. Wrapping it is asynchronous and `spawn` is not, so the streams are ours until it starts. */
class SandboxChild extends EventEmitter implements ExecChild {
  readonly pid = undefined;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  private inner: ExecChild | undefined;
  private killedBy: NodeJS.Signals | undefined;
  private closed = false;

  constructor(wrapped: Promise<string>, start: (line: string) => ExecChild, private readonly cleanup: () => void) {
    super();
    void this.begin(wrapped, start);
  }

  private async begin(wrapped: Promise<string>, start: (line: string) => ExecChild): Promise<void> {
    let line: string;
    try {
      line = await wrapped;
    } catch (err) {
      // The library undoes a wrap that failed: there is nothing of it to clean up.
      this.settle(() => this.emit("error", err));
      return;
    }
    const finish = (emit: () => void): void => {
      if (!this.closed) this.cleanup();
      this.settle(emit);
    };
    if (this.killedBy !== undefined) return finish(() => this.emit("close", null, this.killedBy));
    try {
      this.inner = start(line);
    } catch (err) {
      return finish(() => this.emit("error", err));
    }
    const { inner } = this;
    inner.stdout?.pipe(this.stdout);
    inner.stderr?.pipe(this.stderr);
    if (inner.stdin !== null) {
      // A command that ends without reading its input is not an error.
      inner.stdin.on("error", () => {});
      this.stdin.pipe(inner.stdin);
    }
    inner.once("error", (err) => finish(() => this.emit("error", err)));
    // `close` comes after the command's output has ended.
    inner.once("close", (code, signal) => finish(() => (this.killedBy !== undefined ? this.emit("close", null, this.killedBy) : this.emit("close", code, signal))));
  }

  private settle(emit: () => void): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    emit();
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.closed) return false;
    const name = typeof signal === "string" ? signal : "SIGTERM";
    this.killedBy ??= name;
    // The command is a tree: the shell, the sandbox and what runs in it. A SIGKILL after a SIGTERM is still sent.
    if (this.inner !== undefined) void killExecChild(this.inner, name);
    return true;
  }
}

/** What an explicit `env` adds to this process's own: the names a caller set for the command. */
function setByCaller(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const added: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) if (value !== undefined && value !== process.env[name]) added[name] = value;
  return added;
}

/** What the library keeps writable for every sandbox of the machine, and Lykos does not. */
const LIBRARY_WRITABLE = ["/tmp/claude", "/private/tmp/claude", join(homedir(), ".npm/_logs"), join(homedir(), ".claude/debug")];

/** On Linux a deny is a mount, and one on a missing path leaves a file behind; a missing path is not writable there anyway. */
const libraryDenies = (): string[] => (process.platform === "darwin" ? LIBRARY_WRITABLE : LIBRARY_WRITABLE.filter((path) => existsSync(path)));

const HOST_NAMES = ["PATH", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL"] as const;

/** One session's hold on the sandbox: what runs in it, and whether it is over. */
interface Live {
  ended: boolean;
  children: Set<SandboxChild>;
}

function sandboxExecutor(manager: typeof Manager, spec: SandboxSpec, scratch: string, base: ProjectExecutor, live: Live): ProjectExecutor {
  const fixed: Record<string, string> = { TERM: "dumb", HOME: scratch, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of HOST_NAMES) if (process.env[name] !== undefined) fixed[name] = process.env[name];
  const allowed = {
    allowWrite: [...(spec.mount === "rw" ? [{ path: spec.workspace, literal: true as const }] : []), { path: scratch, literal: true as const }],
    denyRead: [...spec.denyRead],
  };
  const start = (argv: readonly string[], options: ExecSpawnOptions): ExecChild => {
    if (live.ended) throw new Error("lykos: this session's sandbox has ended");
    const filesystem = { ...allowed, denyWrite: [...spec.denyWrite, ...libraryDenies()].map((path) => ({ path, literal: true as const })) };
    // The library points TMPDIR at a folder every sandbox shares; the command gets its own.
    const command = `export TMPDIR=${quote(scratch)}; exec ${argv.map(quote).join(" ")}`;
    const child = new SandboxChild(
      manager.wrapWithSandbox(command, undefined, { filesystem }),
      (line) => {
        const bash = bashCommandLine(line);
        if (bash === undefined) throw new Error("lykos: no bash on this machine to start the sandbox with");
        return base.spawn(bash.command, bash.args, {
          cwd: options.cwd ?? spec.workspace,
          env: { ...fixed, ...spec.env, ...setByCaller(options.env) },
          stdio: options.stdio ?? "pipe",
          // The wrapped line holds the proxy's token, and a record is kept.
          label: argv.join(" "),
          ...TREE_KILL_SPAWN_OPTIONS,
        });
      },
      () => manager.cleanupAfterCommand(),
    );
    live.children.add(child);
    const gone = (): void => void live.children.delete(child);
    child.once("close", gone).once("error", gone);
    return child;
  };
  return {
    name: SANDBOX_RUNTIME,
    spawn: (command, args, options) => start(options.shell === true ? ["bash", "-c", [command, ...args].join(" ")] : [command, ...args], options),
    shellOperations: (shell) => shellOperationsOver(shell, (argv, cwd, env) => start(argv, { cwd, stdio: ["ignore", "pipe", "pipe"], ...(env !== undefined ? { env } : {}) })),
  };
}

/** Runs `true` in the sandbox. Ubuntu 24.04 installs bubblewrap and then refuses it the namespaces it needs. */
function trial(executor: ProjectExecutor, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = executor.spawn("true", [], { cwd });
    let said = "";
    child.stdout?.resume();
    child.stderr?.on("data", (d: Buffer) => (said += d.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`a trial command did not end within ${TRIAL_TIMEOUT_MS} ms`));
    }, TRIAL_TIMEOUT_MS);
    child.once("error", (err) => (clearTimeout(timer), reject(err)));
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`a trial command failed (exit ${code ?? "none"}): ${said.trim().split("\n")[0] ?? ""}`));
    });
  });
}

export const osSandbox: SandboxDriver = {
  async start(spec) {
    const unsupported = unsupportedReason();
    if (unsupported !== undefined) throw new Error(unsupported);
    const manager = await acquire(spec.network);
    let scratch: string;
    try {
      scratch = realpathSync(mkdtempSync(join(tmpdir(), "lykos-sandbox-")));
    } catch (err) {
      await release();
      throw err;
    }
    const live: Live = { ended: false, children: new Set() };
    const dispose = async (): Promise<void> => {
      if (live.ended) return;
      live.ended = true;
      // First its commands, one still starting too: the library forgets them all at once when the last session goes.
      await Promise.all([...live.children].map((child) => killExecChild(child)));
      await release();
      rmSync(scratch, { recursive: true, force: true });
    };
    const over = (base: ProjectExecutor): ProjectExecutor => sandboxExecutor(manager, spec, scratch, base, live);
    const executor = over(localExecutor);
    try {
      await trial(executor, spec.workspace);
    } catch (err) {
      await dispose();
      throw err;
    }
    return { version: libraryVersion(), executor, over, dispose };
  },
};

/** Whether this machine can sandbox a command: it starts one and stops it. */
export async function probeSandbox(workspace: string, driver: SandboxDriver = osSandbox): Promise<SandboxProbe> {
  try {
    const sandbox = await driver.start({ workspace, mount: "ro", network: "none", denyRead: [], denyWrite: [], env: {} });
    await sandbox.dispose();
    return { available: true, version: sandbox.version };
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
