// The sealed test command: a time limit of its own, file names the shell cannot read as code, and a file that does not load.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { localExecutor } from "../tools/executor.js";
import { processGone } from "../tools/lsp-test-workspace.js";
import { runSealedTests } from "./runner.js";

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "lykos-seal-limits-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries({ "package.json": '{"type":"module"}', ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const run = (dir: string, file: string, timeoutMs?: number) =>
  runSealedTests({ executor: localExecutor, dir, files: [file], template: "node --test {files}", mode: "green", timeoutMs });

const PASSES = 'import { test } from "node:test";\ntest("works", () => {});\n';

describe("the sealed test command", () => {
  it("is killed with everything it started when it does not end", { timeout: 60_000 }, async () => {
    const dir = project({
      "test/hangs.test.js": `import { test } from "node:test";
import { writeFileSync } from "node:fs";
writeFileSync(new URL("../pid", import.meta.url), String(process.pid));
test("never ends", () => new Promise(() => setInterval(() => {}, 1000)));
`,
    });
    const res = await run(dir, "test/hangs.test.js", 4_000);
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.match(res.errors.join("\n"), /did not finish in 4s and was stopped/);
    // The kill is a signal on Linux and macOS: the process is gone a moment after it was sent.
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    for (const until = Date.now() + 10_000; !processGone(pid) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    assert.equal(processGone(pid), true, "the test's own process is gone too");
  });

  for (const name of ["test/$id.test.js", "test/$(touch PWNED).test.js", "test/it's `x`.test.js"]) {
    it(`runs a file named ${name}`, { timeout: 60_000 }, async () => {
      const dir = project({ [name]: PASSES });
      const res = await run(dir, name);
      assert.deepEqual(res.errors, []);
      assert.equal(res.tests[0]?.name, "works");
      assert.equal(existsSync(join(dir, "PWNED")), false, "the name was not run");
    });
  }

  it("says why a file did not load", { timeout: 60_000 }, async () => {
    const dir = project({ "test/crash.test.js": 'import "./not-there.js";\n' });
    const res = await run(dir, "test/crash.test.js");
    assert.equal(res.tests.length, 0, "a file that did not load is not a failing test");
    assert.match(res.errors.join("\n"), /not-there/);
  });
});
