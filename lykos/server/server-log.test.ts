// AR review: the engine server's log is a file stream. One that cannot be opened or written must not end the
// server, which every TUI on it shares.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { setStderrSink } from "../io-mode.js";
import { engineAddress, readOrCreateKey } from "./address.js";
import { connectEngine } from "./client.js";
import { EngineServer } from "./server.js";

describe("the engine server's log", () => {
  it("is dropped, said once, when it cannot be opened, and the server keeps serving", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-engine-log-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const address = engineAddress(dir);
    mkdirSync(address.logPath, { recursive: true }); // a folder where the log file goes: opening it fails
    const said: string[] = [];
    t.after(setStderrSink((text) => said.push(text)));
    const server = new EngineServer({ address, idleSeconds: 60, globalDir: dir, registryPath: join(dir, "projects.json"), trust: async () => "stored" });
    await server.listen();
    try {
      await sleep(100);
      const conn = await connectEngine(server.address, readOrCreateKey(address));
      try {
        assert.ok(Array.isArray(await conn.request("sessions.list", {})));
      } finally {
        conn.close();
      }
      assert.equal(said.filter((l) => l.includes("logging stops")).length, 1, said.join(""));
    } finally {
      await server.stop("test");
    }
  });
});
