// PR 88 finding 48: how the picker reads many ledgers.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { Ledger } from "../ledger/ledger.js";
import { gatherSessions, gatherSessionsYielding, type SessionSource } from "./sources.js";

function source(dir: string, name: string): SessionSource {
  return { ledgerPath: join(dir, name, "ledger.db"), workspace: join(dir, name), projectName: name };
}

function viewCount(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'view'`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("gatherSessions (PR 88 finding 48)", () => {
  it("reads a current ledger without rebuilding its schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-sources-"));
    try {
      const a = source(dir, "a");
      const ledger = Ledger.open(a.ledgerPath);
      const id = ledger.startSession({ harnessCommit: "t" });
      ledger.db.exec(`DROP VIEW v_schema_tax`);
      ledger.close();
      const views = viewCount(a.ledgerPath);

      assert.deepEqual(gatherSessions([a]).rows.map((r) => r.id), [id]);
      assert.equal(viewCount(a.ledgerPath), views, "a listing opened read-only, so the dropped view was not rebuilt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates and lists a ledger older than a column the listing reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-sources-"));
    try {
      const old = source(dir, "old");
      const ledger = Ledger.open(old.ledgerPath);
      const id = ledger.startSession({ harnessCommit: "t" });
      ledger.db.exec(`DROP VIEW IF EXISTS v_session_list`);
      ledger.db.exec(`ALTER TABLE sessions DROP COLUMN archived_utc`);
      ledger.close();

      assert.deepEqual(gatherSessions([old]).rows.map((r) => r.id), [id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the same rows when it yields between ledgers, and lets other work run while it reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-sources-"));
    try {
      const sources = ["a", "b", "c"].map((name) => source(dir, name));
      for (const s of sources) {
        const ledger = Ledger.open(s.ledgerPath);
        ledger.startSession({ harnessCommit: "t" });
        ledger.close();
      }
      // Other work that keeps asking for a turn gets one after each ledger, not one for the whole read.
      let turns = 0;
      let reading = true;
      const other = (): void => {
        if (!reading) return;
        turns += 1;
        setImmediate(other);
      };
      setImmediate(other);
      const yielded = await gatherSessionsYielding(sources);
      reading = false;
      assert.ok(turns >= sources.length, `other work ran ${turns} times while ${sources.length} ledgers were read`);
      assert.deepEqual(
        yielded.rows.map((r) => r.id),
        gatherSessions(sources).rows.map((r) => r.id),
      );
      assert.equal(yielded.rows.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
