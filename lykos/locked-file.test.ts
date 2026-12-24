import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { replaceFile, writeFileAtomic } from "./locked-file.js";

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

describe("replaceFile", () => {
  it("replaces a file whole, writes a hard link in place, and leaves nothing beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-replace-"));
    try {
      const path = join(dir, "a.txt");
      replaceFile(path, "one");
      replaceFile(path, "two");
      const linked = join(dir, "b.txt");
      linkSync(path, linked);
      replaceFile(path, "three");
      assert.equal(readFileSync(linked, "utf8"), "three", "both names are still one file");
      assert.deepEqual(readdirSync(dir), ["a.txt", "b.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows a link, and refuses a file that may not be written", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-replace-"));
    try {
      const real = join(dir, "real.sh");
      writeFileSync(real, "one", { mode: 0o755 });
      symlinkSync(real, join(dir, "link.sh"));
      replaceFile(join(dir, "link.sh"), "two");
      assert.equal(readFileSync(real, "utf8"), "two");
      assert.equal(statSync(real).mode & 0o777, 0o755);
      chmodSync(real, 0o444);
      assert.throws(() => replaceFile(real, "three"), /EACCES/);
      assert.equal(readFileSync(real, "utf8"), "two");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
