import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

import { openLedgerSync, type Ledger } from "../ledger/use.js";

import { loadSessions, nestSessions, type LoadSessionsOpts, type SessionListRow } from "./listing.js";
import { listProjects } from "./identity.js";

/** One ledger, and the working tree the sessions in it belong to. `--all` produces several. */
export interface SessionSource {
  ledgerPath: string;
  workspace: string;
  projectName: string | null;
}

export interface GatherOpts {
  /** Restrict this ledger's rows to one project id. */
  projectId?: string | null;
  limit?: number;
}

/**
 * Reads every source and returns the nested rows plus a map from session id
 * back to the source it came from.
 */
export function gatherSessions(
  sources: readonly SessionSource[],
  opts: GatherOpts = {},
): { rows: SessionListRow[]; sourceOf: Map<string, SessionSource> } {
  const gathered = newGathered();
  for (const source of sources) gatherOne(gathered, source, opts);
  return finishGathered(gathered);
}

/**
 * `gatherSessions`, handing the event loop back between ledgers (PR 88 finding 48). The engine server reads every
 * project's ledger for the all-projects picker; one synchronous pass held every other tab's events for its length.
 */
export async function gatherSessionsYielding(
  sources: readonly SessionSource[],
  opts: GatherOpts = {},
): Promise<{ rows: SessionListRow[]; sourceOf: Map<string, SessionSource> }> {
  const gathered = newGathered();
  for (const source of sources) {
    gatherOne(gathered, source, opts);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return finishGathered(gathered);
}

interface Gathered {
  all: SessionListRow[];
  sourceOf: Map<string, SessionSource>;
}

function newGathered(): Gathered {
  return { all: [], sourceOf: new Map() };
}

function gatherOne(into: Gathered, source: SessionSource, opts: GatherOpts): void {
  if (!existsSync(source.ledgerPath)) return;
  const rows = readSessions(source.ledgerPath, {
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
  for (const row of rows) {
    into.all.push({
      ...row,
      projectName: source.projectName,
      projectPath: source.workspace,
      ledgerPath: source.ledgerPath,
    });
    into.sourceOf.set(row.id, source);
  }
}

function finishGathered({ all, sourceOf }: Gathered): { rows: SessionListRow[]; sourceOf: Map<string, SessionSource> } {
  all.sort((a, b) => b.startedUtc.localeCompare(a.startedUtc));
  return { rows: nestSessions(all), sourceOf };
}

/**
 * PR 88 finding 48: a listing only reads, so it opens the ledger read-only and skips the schema and view rebuild
 * every `Ledger.open` runs, which took about 5 ms a ledger and most of the all-projects picker's time. A ledger the
 * query does not fit (one older than a column it names) gets the full open, which migrates it, and is read again.
 */
function readSessions(ledgerPath: string, opts: LoadSessionsOpts): SessionListRow[] {
  let db: Database.Database | undefined;
  try {
    db = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 5000");
    return loadSessions({ db }, opts);
  } catch {
    // Falls through to the full open.
  } finally {
    db?.close();
  }
  const ledger: Ledger = openLedgerSync(ledgerPath);
  try {
    return loadSessions(ledger, opts);
  } finally {
    ledger.close();
  }
}

/** The sources `--all` means: every project in `~/.lykos/projects.json` that still has a ledger. */
export function allProjectSources(registryPath?: string): SessionSource[] {
  return listProjects(registryPath ? { registryPath } : {}).map((p) => ({
    ledgerPath: join(p.root_path, ".lykos", "ledger.db"),
    workspace: p.root_path,
    projectName: p.name,
  }));
}
