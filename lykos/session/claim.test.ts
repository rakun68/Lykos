// PR 88 findings 9 and 60: one process runs a session at a time, and a process's own nested claims are one claim.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { breakDeadClaim, claimSession } from "./claim.js";
import { holdElsewhere } from "./claim.fixture.js";

/** Whether another process can claim the session now. */
async function claimableElsewhere(ledgerPath: string, id: string): Promise<boolean> {
  const release = await holdElsewhere(ledgerPath, id);
  await release?.();
  return release !== null;
}
describe("claimSession", () => {
  it("holds a session against other processes until every claim of this process is released", async () => {
    const ledgerPath = join(mkdtempSync(join(tmpdir(), "lykos-claim-")), "ledger.db");
    const resume = claimSession(ledgerPath, "s1");
    const boot = claimSession(ledgerPath, "s1");
    assert.ok(resume !== null && boot !== null, "a resume and the boot it launches are one claim");
    assert.equal(await claimableElsewhere(ledgerPath, "s1"), false, "another process is refused");
    boot();
    assert.equal(await claimableElsewhere(ledgerPath, "s1"), false, "still held by the resume");
    resume();
    assert.equal(await claimableElsewhere(ledgerPath, "s1"), true, "released");
  });

  it("is free at once when a recover breaks the claim of an owner it confirmed dead", async () => {
    const ledgerPath = join(mkdtempSync(join(tmpdir(), "lykos-claim-")), "ledger.db");
    const release = await holdElsewhere(ledgerPath, "s2");
    assert.ok(release !== null);
    try {
      assert.equal(claimSession(ledgerPath, "s2"), null, "held elsewhere");
      breakDeadClaim(ledgerPath, "s2");
      const mine = claimSession(ledgerPath, "s2");
      assert.ok(mine !== null, "claimable without waiting for the claim to go stale");
      mine();
    } finally {
      await release();
    }
  });
});
