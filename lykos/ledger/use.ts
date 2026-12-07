// The only production module that calls `Ledger.open` / `openLedgerWithRetry`.
// Every other caller imports `openLedger` / `openLedgerSync` from here so the
// dependency scan's ledger rule stays structural.

import Database from "better-sqlite3";
import {
  Ledger,
  openLedgerWithRetry,
  type CommitRow,
  type PruneRow,
  type SealEventInput,
  type SealEventKind,
  type SealEventRow,
  SEAL_EVENT_KINDS,
} from "./ledger.js";

export type { Ledger, SealEventInput, SealEventKind, SealEventRow } from "./ledger.js";
export { defaultLedgerPath, SEAL_EVENT_KINDS } from "./ledger.js";

/**
 * PR 88 finding 48: a read that needs no migration, on a read-only handle: no schema or view rebuild, which
 * `Ledger.open` runs every time. Throws when the file is missing or the read does not fit it (an older schema).
 */
export function withLedgerReadOnlySync<T>(path: string, fn: (ledger: Pick<Ledger, "db">) => T): T {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    return fn({ db });
  } finally {
    db.close();
  }
}

/** Async open with lock retry — prefer `withLedger` when the handle is short-lived. */
export async function openLedger(path: string): Promise<Ledger> {
  return openLedgerWithRetry(path);
}

/** Sync open — prefer `withLedgerSync` when the handle is short-lived. */
export function openLedgerSync(path: string): Ledger {
  return Ledger.open(path);
}

export async function withLedger<T>(path: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedgerWithRetry(path);
  try {
    return await fn(ledger);
  } finally {
    ledger.close();
  }
}

export function withLedgerSync<T>(path: string, fn: (ledger: Ledger) => T): T {
  const ledger = Ledger.open(path);
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}

/**
 * T188: write a prune's row the moment the prune is made, on the same terms as
 * `recordSessionCommits`: a short-lived handle with the lock retry.
 */
export async function recordSessionPrunes(path: string, sessionId: string, rows: ReadonlyArray<PruneRow>): Promise<void> {
  await withLedger(path, async (ledger) => {
    ledger.recordPrunes(sessionId, rows);
  });
}

/**
 * T179: write commits against a session the moment they are made. A short-lived
 * handle with the lock retry (the session's own ledger writer may hold the
 * database), so a busy ledger delays the row instead of losing it.
 */
export async function recordSessionCommits(path: string, sessionId: string, rows: ReadonlyArray<CommitRow>): Promise<void> {
  await withLedger(path, async (ledger) => {
    ledger.recordCommits(sessionId, rows);
  });
}

/**
 * T195: record a seal event in the ledger.
 */
export async function recordSealEvent(path: string, event: SealEventInput): Promise<void> {
  await withLedger(path, async (ledger) => {
    ledger.recordSealEvent(event);
  });
}


