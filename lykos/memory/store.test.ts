// PR 88 finding 65: two sessions recording memory at once both keep their entries.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseMemoryEntries } from "./entries.js";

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
