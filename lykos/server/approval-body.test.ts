// What a client is sent to show for an approval (`approvalBody`): a write's new content becomes a diff of the file on
// disk, and a body that is already what to show (`bodyKind: "text"`, from `authorizeEditBody`) is sent as it is.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ModeGate } from "../gate/mode-gate.js";
import type { ApprovalRequest } from "../gate/approval.js";
import { approvalBody, approvalOptions } from "./session-child.js";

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

describe("approvalOptions (driven from ModeGate's decision)", () => {
  async function optionsViaModeGate(req: ApprovalRequest) {
    let seen: ApprovalRequest | undefined;
    const gate = new ModeGate({
      request: async (r) => {
        seen = r;
        return "deny";
      },
    });
    gate.setMode("manual");
    await gate.request(req);
    assert.ok(seen, "request should have asked");
    return approvalOptions(seen);
  }

  it("bash with patterns names the exact patterns and project scope", async () => {
    const opts = await optionsViaModeGate({ kind: "bash", summary: "npm test", detail: "npm test -- --watch" });
    const a = opts.find((o) => o.value === "a");
    assert.deepEqual(a, {
      value: "a",
      label: "Yes, and don't ask again for: npm test",
      note: "Remembered for this project: npm test.",
    });
  });

  it("write and edit offer session-only allow all edits", async () => {
    for (const kind of ["write", "edit"] as const) {
      const opts = await optionsViaModeGate({ kind, summary: `${kind} a.ts`, detail: "/proj/a.ts" });
      const a = opts.find((o) => o.value === "a");
      assert.deepEqual(a, {
        value: "a",
        label: "Yes, allow all edits this session",
        note: "Allows every write and edit for the rest of this session.",
      });
    }
  });

  it("omits 'a' when nothing can be stored (destructive, opaque, powershell, github, eval, extension, pathAsk)", async () => {
    const cases: ApprovalRequest[] = [
      { kind: "bash", summary: "rm", detail: "rm -rf build" },
      { kind: "bash", summary: "node", detail: 'node -e "1"' },
      { kind: "bash", summary: "ps", detail: "Get-ChildItem", shell: "powershell" },
      { kind: "github", summary: "pr", detail: "gh pr create" },
      { kind: "eval", summary: "eval", detail: "1+1" },
      { kind: "extension", summary: "ext", detail: "demo" },
      { kind: "write", summary: "outside", detail: "/outside/a.txt", pathAsk: { rule: "outside the project directory" } },
      { kind: "write", summary: "protected", detail: "/proj/.git/config", pathAsk: { rule: ".git/**", protected: true } },
    ];
    for (const req of cases) {
      const opts = await optionsViaModeGate(req);
      assert.equal(opts.find((o) => o.value === "a"), undefined, `must not offer 'a' for ${req.kind} (${req.detail})`);
    }
  });
});
