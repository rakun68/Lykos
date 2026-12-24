// PR 88 finding 65: two sessions recording memory at once both keep their entries.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseMemoryEntries } from "./entries.js";
import { appendMemoryEntry } from "./store.js";

describe("appendMemoryEntry across processes", () => {
  it("keeps every entry two processes append at once", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "lykos-memory-")), "gotchas.md");
    const module = pathToFileURL(fileURLToPath(new URL("./store.ts", import.meta.url))).href;
    const run = (tag: string): Promise<number | null> =>
      new Promise((done) => {
        const script = `const m = await import(${JSON.stringify(module)}); for (let i = 0; i < 30; i++) m.appendMemoryEntry(${JSON.stringify(path)}, "${tag} gotcha " + i);`;
        spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", done);
      });
    assert.deepEqual(await Promise.all([run("a"), run("b")]), [0, 0]);
    assert.equal(parseMemoryEntries(readFileSync(path, "utf8")).length, 60);
  });
});

describe("a new entry", () => {
  it("goes above the ones already there, so a full token cap leaves out the oldest", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-memory-order-"));
    try {
      const path = join(dir, "gotchas.md");
      for (const text of ["first", "second", "third"]) appendMemoryEntry(path, text);
      const raw = readFileSync(path, "utf8");
      assert.deepEqual(parseMemoryEntries(raw).map((e) => e.text), ["third", "second", "first"]);
      assert.ok(raw.indexOf("third") > 0 && raw.startsWith("#"), "under the file's heading");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
