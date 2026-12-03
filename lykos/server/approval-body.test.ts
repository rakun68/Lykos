// What a client is sent to show for an approval (`approvalBody`): a write's new content becomes a diff of the file on
// disk, and a body that is already what to show (`bodyKind: "text"`, from `authorizeEditBody`) is sent as it is.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { approvalBody } from "./session-child.js";

describe("approvalBody", () => {
  const dir = mkdtempSync(join(tmpdir(), "lykos-approval-body-"));
  const file = join(dir, "worker.ts");
  writeFileSync(file, "return oldApi(jobId);\n");

  it("a write's body is the new content: sent as a diff against the file", () => {
    const out = approvalBody({ kind: "write", summary: "write", detail: file, body: "return newApi(jobId, {});\n" });
    assert.match(out.patch ?? "", /^-return oldApi\(jobId\);$/m);
    assert.match(out.patch ?? "", /^\+return newApi\(jobId, \{\}\);$/m);
  });

  it("an apply_plan body is sent as text, never diffed against its first file", () => {
    const body = "=== Group: core (src/worker.ts) ===\n-oldApi(jobId)\n+newApi(jobId, {})\n\n=== Script ===\nawait tools.apply_plan({ plan_id })";
    const out = approvalBody({ kind: "edit", summary: "apply_plan plan-1 (1 file, 1 group)", detail: file, body, bodyKind: "text" });
    assert.equal(out.patch, undefined);
    assert.equal(out.body, body);
  });
});
