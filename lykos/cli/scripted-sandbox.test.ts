// A delegated session under the OS sandbox (ADR-0071): its commands are confined, and its processes are guarded.

import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AutoApproveGate } from "../gate/approval.js";
import { probeSandbox } from "../containment/sandbox.js";
import { openLedgerSync } from "../ledger/use.js";
import { call, reply, runScriptedSession, say, toolResults } from "./scripted-session.js";

const probe = await probeSandbox(tmpdir());
if (process.env.LYKOS_REQUIRE_SANDBOX === "1" && !probe.available) throw new Error(`the OS sandbox does not work here: ${probe.reason}`);

describe("a delegated session under the OS sandbox", { skip: probe.available ? false : probe.reason }, () => {
  it("confines bash, records a guard for each command and no container", async () => {
    // The gate refuses a path outside the project that it can read in the command, so this one is built as it runs.
    const outside = join(realpathSync(tmpdir()), `lykos-escape-${process.pid}`);
    const run = await runScriptedSession({
      config: "containment:\n  runtime: sandbox\n",
      // Trusted: an untrusted project's `runtime: sandbox` is withheld, and Podman or Docker would contain it instead.
      extra: { gate: new AutoApproveGate(), delegated: true, trustSource: "stored", containmentLevel: "required", processOwnerId: "owner-1" },
      script: [reply(call("bash", { command: `echo in > made.txt; d=$(dirname "$HOME"); echo out > "$d/lykos-escape-${process.pid}"; echo "home=$HOME"` })), reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.session().container_runtime, "sandbox");
    assert.equal(existsSync(join(run.workspace, "made.txt")), true);
    assert.equal(existsSync(outside), false);
    assert.match(JSON.stringify(toolResults(run.sent[1]!)), /Read-only file system|Operation not permitted/);
    assert.match(JSON.stringify(toolResults(run.sent[1]!)), /home=[^"]*lykos-sandbox-/);
    assert.match(run.show(), /sandbox 0\.0\.84 {2}network=open mount=rw/);
    const ledger = openLedgerSync(run.ledgerPath);
    try {
      const kinds = ledger.processRecords();
      assert.ok(kinds.some((r) => r.kind === "guard" && String(r.command).includes("made.txt")), JSON.stringify(kinds));
      assert.ok(!kinds.some((r) => r.kind === "container"));
      assert.doesNotMatch(JSON.stringify(kinds), /@localhost|bwrap/, "the wrapper, with its proxy token, is not kept");
    } finally {
      ledger.close();
    }
  });
});
