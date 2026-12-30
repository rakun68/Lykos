// T117/T118 (docs/29-phase35-second-pass-tasks.md §3).
//
// Trust is resolved before config, skills, extensions, hooks, or context files
// are loaded.  The registry identity is the key, so moving a checkout keeps
// its decision while two unrelated checkouts never share one.

import { existsSync, readFileSync, statSync } from "node:fs";
import { withFileLock, writeFileAtomic } from "../locked-file.js";
import { dirname, join, resolve } from "node:path";
import { listProjects, pathOnlyProject, resolveProject } from "../session/identity.js";
import { lykosHomeDir } from "../config/home.js";

export type TrustSource = "stored" | "flag" | "prompt";

/**
 * Only the user-level store trusts a project's own code and binaries (project extensions, `lsp`). `stored` is a
 * store entry, and `prompt` counts because answering the trust prompt writes the store. `flag` is a one-run
 * override that passes the trust gate and nothing more; an absent source (a library caller, a test) is not
 * trust either.
 */
export function isStoreTrusted(source: TrustSource | undefined): boolean {
  return source === "stored" || source === "prompt";
}

interface TrustFile {
  version: 1;
  projects: Record<string, { trustedUtc: string }>;
}

export class WorkspaceTrustError extends Error {
  readonly workspace: string;

  constructor(workspace: string) {
    super(
      `workspace is not trusted: ${workspace}. Run lykos in this folder and answer the trust prompt, ` +
        "or pass --trust-workspace (or LYKOS_TRUST_WORKSPACE=1 for headless/MCP runs).",
    );
    this.name = "WorkspaceTrustError";
    this.workspace = workspace;
  }
}

export function defaultTrustPath(globalDir = lykosHomeDir()): string {
  return join(globalDir, "trust.json");
}

function readTrust(path: string): TrustFile {
  if (!existsSync(path)) return { version: 1, projects: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<TrustFile>;
    return {
      version: 1,
      projects: parsed.projects && typeof parsed.projects === "object" ? parsed.projects : {},
    };
  } catch {
    return { version: 1, projects: {} };
  }
}

/**
 * Trusts one project in the store: read, changed and written under the store's lock and replaced whole, so two
 * processes trusting at once both keep theirs and a reader never sees half a file (PR 88 finding 63).
 */
function storeTrust(path: string, projectId: string): void {
  withFileLock(path, () => {
    const trust = readTrust(path);
    trust.projects[projectId] = { trustedUtc: new Date().toISOString() };
    writeFileAtomic(path, `${JSON.stringify(trust, null, 2)}\n`);
  });
}

export interface EnsureTrustOptions {
  workspace: string;
  /** Explicit per-run trust. Never writes trust.json. */
  trustWorkspace?: boolean;
  /** A prompt is allowed only when this is true. */
  interactive?: boolean;
  registryPath?: string;
  trustPath?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export interface TrustDecision {
  projectId: string;
  source: TrustSource;
}

/** Walks up from `workspace` looking for a `.git` entry, without spawning git. */
function findGitEntry(workspace: string): string | undefined {
  let dir = resolve(workspace);
  while (true) {
    const candidate = join(dir, ".git");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Whether a project registered at exactly this path is in the trust store and `resolveProject()` will find that
 * row again, read without spawning git (P5 #52): a row with a git identity the folder's `.git` still carries, or a
 * row with none for a folder without `.git`, which `resolveProject()` matches by its path. Anything else (a `.git`
 * removed, replaced, or added since) is `false`, so `lykos` resolves it the slow way and asks if it must.
 */
export function trustedAtPath(workspace: string, opts?: { trustPath?: string; registryPath?: string }): boolean {
  try {
    const key = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    const trust = readTrust(opts?.trustPath ?? defaultTrustPath());
    const rows = listProjects(opts?.registryPath !== undefined ? { registryPath: opts.registryPath } : {}).filter(
      (p) => key(p.root_path) === key(workspace) && Boolean(trust.projects[p.id]),
    );
    const gitEntry = findGitEntry(workspace);
    if (gitEntry === undefined) {
      // The very row `resolveProject` will match: a trusted duplicate behind an untrusted one would start a TUI the
      // server then refuses.
      const row = pathOnlyProject(workspace, opts?.registryPath !== undefined ? { registryPath: opts.registryPath } : {});
      return row !== undefined && Boolean(trust.projects[row.id]);
    }
    let gitConfig: string | undefined;
    try {
      const cfgPath = statSync(gitEntry).isDirectory() ? join(gitEntry, "config") : undefined;
      if (cfgPath !== undefined && existsSync(cfgPath)) gitConfig = readFileSync(cfgPath, "utf8");
    } catch {
      gitConfig = undefined;
    }
    return rows.some((p) => {
      if (p.git_remote === null && p.first_commit === null) return false;
      if (p.git_remote !== null && gitConfig !== undefined && !remoteUrls(gitConfig).includes(p.git_remote)) return false;
      return true;
    });
  } catch {
    return false;
  }
}

/** Every remote's URL in a git config file, whole: one repository's URL can begin another's. */
function remoteUrls(gitConfig: string): string[] {
  return [...gitConfig.matchAll(/^\s*url\s*=\s*"?(.*?)"?\s*$/gm)].map((m) => m[1]!);
}

/** Persist trust for `workspace` after an explicit interactive confirmation (e.g. TUI trust dialog). */
export function recordWorkspaceTrust(
  workspace: string,
  opts?: { trustPath?: string; registryPath?: string },
): TrustDecision {
  const project = resolveProject(workspace, opts?.registryPath ? { registryPath: opts.registryPath } : {});
  const path = opts?.trustPath ?? defaultTrustPath();
  storeTrust(path, project.id);
  return { projectId: project.id, source: "prompt" };
}

/**
 * Whether the user trusted this workspace, without prompting: the store, and only the store. `LYKOS_TRUST_WORKSPACE`
 * passes one run through the gate and lends the project nothing more, its `path_rules` allows included.
 */
export function isWorkspaceTrusted(workspace: string, opts?: { trustPath?: string; registryPath?: string }): boolean {
  try {
    const project = resolveProject(workspace, opts?.registryPath ? { registryPath: opts.registryPath } : {});
    const path = opts?.trustPath ?? defaultTrustPath();
    const trust = readTrust(path);
    return Boolean(trust.projects[project.id]);
  } catch {
    return false;
  }
}

/**
 * Resolve the project identity and then establish trust.  No workspace
 * content is loaded before this returns.  A denied/non-interactive request
 * throws instead of entering a restricted mode: every session is comparable
 * only when it has the same trust boundary.
 */
export async function ensureWorkspaceTrust(opts: EnsureTrustOptions): Promise<TrustDecision> {
  const project = resolveProject(opts.workspace, opts.registryPath ? { registryPath: opts.registryPath } : {});
  // The store is read first: a project the user already trusted reports `stored`
  // even when the one-run flag is also set. The flag passes this gate and nothing
  // more; only the store trusts a project's own binaries (`lsp`, T171).
  const path = opts.trustPath ?? defaultTrustPath();
  const trust = readTrust(path);
  if (trust.projects[project.id]) return { projectId: project.id, source: "stored" };
  if (opts.trustWorkspace === true || process.env.LYKOS_TRUST_WORKSPACE === "1") {
    return { projectId: project.id, source: "flag" };
  }

  if (opts.interactive !== true) throw new WorkspaceTrustError(opts.workspace);

  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stderr;
  const answer = await readOneLine(input, output, `Trust workspace ${opts.workspace}? [y/N] `);
  if (!/^\s*y(?:es)?\s*$/i.test(answer ?? "")) throw new WorkspaceTrustError(opts.workspace);

  storeTrust(path, project.id);
  return { projectId: project.id, source: "prompt" };
}

function readOneLine(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    output.write(prompt);
    let data = "";
    const onData = (chunk: Buffer | string) => {
      data += String(chunk);
      const end = data.search(/\r?\n/);
      if (end < 0) return;
      cleanup();
      resolve(data.slice(0, end));
    };
    const onEnd = () => {
      cleanup();
      resolve(data.length > 0 ? data : null);
    };
    const cleanup = () => {
      input.off("data", onData);
      input.off("end", onEnd);
    };
    input.on("data", onData);
    input.on("end", onEnd);
  });
}
