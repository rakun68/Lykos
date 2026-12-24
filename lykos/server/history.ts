/**
 * What `lykos-tui`'s session list, rename, archive, export and Manage workspaces read and write (P5 #42), for the
 * engine server. Every write is the ledger's own: a rename sets the brief, an archive sets `archived_utc` and the
 * session stays in `lykos session --all`, resumable. Nothing here deletes a session or its transcript.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { defaultLedgerPath } from "../ledger/ledger.js";
import { withLedgerReadOnlySync, withLedgerSync } from "../ledger/use.js";
import { hostGit } from "../git/host-git.js";
import { defaultWorktreesRoot } from "../git/worktree.js";
import { sessionMarkdown } from "../session/export-markdown.js";
import { allProjectSources, gatherSessions, gatherSessionsYielding, type SessionSource } from "../session/sources.js";
import type { SessionListRow } from "../session/listing.js";

/** One row of the TUI's session list. */
export interface HistoryRow {
  id: string;
  title: string | null;
  startedUtc: string;
  endedUtc: string | null;
  model: string | null;
  parentSessionId: string | null;
  forkedFrom: string | null;
  /** The session a resume continued: the row it nests under. */
  resumedFrom: string | null;
  depth: number;
  archived: boolean;
  resumable: boolean;
  costUsd: number | null;
  projectPath: string | null;
  projectName: string | null;
}

/** Whether `cwd` is one of Lykos's worktrees (T184, P5 #42), which keep no ledger of their own. */
function inWorktrees(cwd: string): boolean {
  const rel = relative(resolve(defaultWorktreesRoot()), resolve(cwd));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The checkout whose ledger a session in `cwd` writes. A Lykos worktree's is the main checkout's: removing the
 * worktree must not take its sessions with it, and they list with the project's.
 */
export function projectRoot(cwd: string): string {
  const dir = resolve(cwd);
  if (!inWorktrees(dir)) return dir;
  const common = hostGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir);
  return common.ok && common.stdout !== "" ? dirname(resolve(common.stdout)) : dir;
}

export function ledgerFor(cwd: string): string {
  return defaultLedgerPath(projectRoot(cwd));
}

/** The project's sessions, newest first and nested; every project's with `all`. Archived ones only with `archived`. */
export function historyRows(cwd: string, opts: HistoryOpts = {}): HistoryRow[] {
  return toHistoryRows(gatherSessions(historySources(cwd, opts)).rows, opts);
}

/** `historyRows` for the engine server, which must keep answering other tabs while it reads every project (finding 48). */
export async function historyRowsYielding(cwd: string, opts: HistoryOpts = {}): Promise<HistoryRow[]> {
  return toHistoryRows((await gatherSessionsYielding(historySources(cwd, opts))).rows, opts);
}

interface HistoryOpts {
  all?: boolean;
  archived?: boolean;
  registryPath?: string;
}

function historySources(cwd: string, opts: HistoryOpts): SessionSource[] {
  const root = projectRoot(cwd);
  return opts.all === true ? allProjectSources(opts.registryPath) : [{ ledgerPath: defaultLedgerPath(root), workspace: root, projectName: null }];
}

function toHistoryRows(rows: readonly SessionListRow[], opts: HistoryOpts): HistoryRow[] {
  return rows
    .filter((r) => opts.archived === true || r.archivedUtc == null)
    .map((r) => ({
      id: r.id,
      title: r.brief ?? r.taskBrief ?? null,
      startedUtc: r.startedUtc,
      endedUtc: r.endedUtc,
      model: r.model,
      parentSessionId: r.parentSessionId,
      forkedFrom: r.forkedFrom ?? null,
      resumedFrom: r.resumedFrom,
      depth: r.depth,
      archived: r.archivedUtc != null,
      resumable: r.resumable,
      costUsd: r.costUsd,
      projectPath: r.projectPath ?? null,
      projectName: r.projectName ?? null,
    }));
}

/** The history row a resume of `id` continues, archived or not, or undefined when the ledger has none or cannot be read. */
export function resumedRow(ledgerPath: string, id: string): { title: string | null; model: string | null } | undefined {
  if (!existsSync(ledgerPath)) return undefined;
  try {
    return withLedgerReadOnlySync(
      ledgerPath,
      (l) => l.db.prepare(`SELECT COALESCE(s.brief, t.brief) AS title, s.model AS model FROM sessions s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.id = ?`).get(id) as { title: string | null; model: string | null } | undefined,
    );
  } catch {
    return undefined;
  }
}

function withProjectLedger<T>(path: string, fn: Parameters<typeof withLedgerSync<T>>[1]): T {
  if (!existsSync(path)) throw new Error(`no ledger at ${path}: nothing has been recorded in this project yet`);
  return withLedgerSync(path, fn);
}

/** OpenCode `session.rename`: the ledger's brief, what `lykos session` lists as the name. */
export function renameHistorySession(ledgerPath: string, id: string, title: string): void {
  const name = title.trim();
  if (name === "") throw new Error("a session's name cannot be empty");
  if (!withProjectLedger(ledgerPath, (l) => l.renameSession(id, name))) throw new Error(`no session ${id}`);
}

/**
 * Resolves a session id or unique prefix against the project ledger (BFR-13).
 * Throws with the matching ids when a prefix is ambiguous; returns `idOrPrefix`
 * unchanged when the ledger does not exist or has no match (so transcript-only
 * callers and the child's own refusal path continue to handle it).
 */
export function resolveResumeId(ledgerPath: string, idOrPrefix: string): string {
  if (!existsSync(ledgerPath)) return idOrPrefix;
  return withLedgerReadOnlySync(ledgerPath, (l) => {
    const exact = l.db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(idOrPrefix) as { id: string } | undefined;
    if (exact !== undefined) return exact.id;
    const escaped = idOrPrefix.replace(/[\\%_]/g, "\\$&");
    const matches = l.db
      .prepare(`SELECT id FROM sessions WHERE id LIKE ? ESCAPE '\\' ORDER BY started_utc DESC`)
      .all(`${escaped}%`) as Array<{ id: string }>;
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      const shown = matches.slice(0, 5).map((m) => m.id).join(", ");
      const more = matches.length > 5 ? ` (+${matches.length - 5} more)` : "";
      throw new Error(`ambiguous session prefix "${idOrPrefix}": matches ${shown}${more}`);
    }
    return idOrPrefix;
  });
}

/** OpenCode `session.delete`, as an archive: the row and transcript stay; the TUI's list leaves it out. */
export async function archiveHistorySession(ledgerPath: string, id: string): Promise<void> {
  // Loaded here: it brings the engine's tools with it, which the server's start does without.
  const { sweepCallJournals } = await import("../session/call-journal.js");
  const archived = withProjectLedger(ledgerPath, (l) => {
    // Archiving ends the row, and the calls of a crashed session are written only to a row that has not ended.
    sweepCallJournals(l, { only: id });
    return l.archiveSession(id);
  });
  if (!archived) throw new Error(`no session ${id}`);
}

const MAX_EXPORT_NAMES = 1000;

/** OpenCode `session.export`: P22's Markdown, as `lykos export` writes it. Written to `file`, under `cwd`, when one is named. */
export function exportHistorySession(ledgerPath: string, cwd: string, id: string, file?: string): { markdown: string; path?: string } {
  const markdown = sessionMarkdown(ledgerPath, id);
  if (file === undefined || file === "") return { markdown };
  const asked = resolve(cwd, file);
  const { dir, name, ext } = parse(asked);
  mkdirSync(dir, { recursive: true });
  // A file already there is never replaced, an earlier export included: notes may have been added to it. The next free
  // name is taken instead, and the answer says which.
  for (let n = 1; ; n += 1) {
    const path = n === 1 ? asked : join(dir, `${name}-${n}${ext}`);
    try {
      writeFileSync(path, markdown, { flag: "wx" });
      return { markdown, path };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n === MAX_EXPORT_NAMES) throw err;
    }
  }
}
