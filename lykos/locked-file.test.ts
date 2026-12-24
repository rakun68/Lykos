import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeFileAtomic } from "./locked-file.js";

describe("writeFileAtomic", () => {
  // Windows keeps no such bits: a replaced file takes its folder's permissions there.
  it("keeps the permissions of the file it replaces", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-atomic-"));
    try {
      const path = join(dir, "private.json");
      writeFileSync(path, "{}");
      for (const mode of [0o600, 0o640]) {
        chmodSync(path, mode);
        writeFileAtomic(path, "new");
        assert.equal(statSync(path).mode & 0o777, mode);
      }
      assert.equal(readFileSync(path, "utf8"), "new");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
