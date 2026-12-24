// A flag that takes a number refuses anything else by name, and runs nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setStderrSink } from "../io-mode.js";
import { findCommand } from "./commands.js";

describe("flags that take a number", () => {
  it("refuse a word, a negative number and a missing value", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lykos-flags-"));
    let err = "";
    const restore = setStderrSink((text) => void (err += text));
    try {
      const cases: [string, string[], string][] = [
        ["search", ["x", "--limit", "many"], '--limit expects a non-negative number, got "many"'],
        ["search", ["x", "--min-cost=-1"], '--min-cost expects a non-negative number, got "-1"'],
        ["archive", ["--days"], '--days expects a non-negative number, got ""'],
      ];
      for (const [name, args, said] of cases) {
        err = "";
        assert.equal(await findCommand(name)!.run(args, { cwd }), 1, `${name} ${args.join(" ")}`);
        assert.ok(err.includes(said), err);
      }
    } finally {
      restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
