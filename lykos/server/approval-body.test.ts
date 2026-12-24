// What a client is sent to show for an approval (`approvalBody`): a write's new content becomes a diff of the file on
// disk, and a body that is already what to show (`bodyKind: "text"`, from `authorizeEditBody`) is sent as it is.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ModeGate } from "../gate/mode-gate.js";
import {
  authorizeCommit,
  buildBashOperations,
  buildWriteOperations,
  folderOfPath,
  TerminalApprovalGate,
  type ApprovalRequest,
} from "../gate/approval.js";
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

  it("a change too large to diff says its size, and never holds the session up", () => {
    const body = Array.from({ length: 60_000 }, (_, i) => `line ${i * 7919}`).join("\n");
    const out = approvalBody({ kind: "write", summary: "write", detail: file, body });
    assert.equal(out.patch, undefined);
    assert.match(out.body ?? "", /too large to show as a diff: the file would hold 60,000 lines/);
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

  it("a new site names the site in both yeses, and says how it is remembered", async () => {
    const options = await optionsViaModeGate({ kind: "read", summary: "fetch https://docs.example/a", detail: "https://docs.example/a", site: "docs.example" });
    assert.deepEqual(options, [
      { value: "y", label: "Allow docs.example for this session" },
      { value: "a", label: "Yes, and don't ask again for docs.example", note: "Remembered for this project as web_fetch:docs.example." },
      { value: "n", label: "Deny" },
    ]);
  });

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

  it("BUG-2: offers 'f' only for real-path requests whose folder will be remembered, naming that folder", async () => {
    // Non-path requests (bash, powershell, commit, github, eval, extension) must NOT offer 'f'.
    const nonPath: ApprovalRequest[] = [
      { kind: "bash", summary: "run command", detail: "npm test" },
      { kind: "bash", summary: "run command", detail: "Get-ChildItem", shell: "powershell" },
      { kind: "github", summary: "pr", detail: "gh pr create" },
      { kind: "eval", summary: "eval", detail: "1+1" },
      { kind: "extension", summary: "ext", detail: "demo" },
    ];
    for (const req of nonPath) {
      const opts = await optionsViaModeGate(req);
      assert.equal(opts.find((o) => o.value === "f"), undefined, `must not offer 'f' for ${req.kind} (${req.detail})`);
    }

    // Through real authorize(): bash and commit omit 'f', while write sets the real folder and offers 'f'.
    const work = mkdtempSync(join(tmpdir(), "lykos-bug2-"));
    const targetFile = join(work, "sub", "a.txt");
    const seen: ApprovalRequest[] = [];
    const capturingGate = {
      async request(req: ApprovalRequest) {
        seen.push(req);
        return "deny" as const;
      },
    };
    const bashOps = buildBashOperations(work, capturingGate);
    await assert.rejects(() => bashOps.exec("npm test", work, { onData: () => {} }));
    assert.equal(approvalOptions(seen.at(-1)!).find((o) => o.value === "f"), undefined, "bash authorize omits 'f'");

    await assert.rejects(() => authorizeCommit(work, capturingGate, "commit", "git commit -m hi", "hi"));
    assert.equal(approvalOptions(seen.at(-1)!).find((o) => o.value === "f"), undefined, "commit authorize omits 'f'");

    const writeOps = buildWriteOperations(work, capturingGate);
    await assert.rejects(() => writeOps.writeFile(targetFile, "hello"));
    const writeReq = seen.at(-1)!;
    const fOpt = approvalOptions(writeReq).find((o) => o.value === "f");
    const expectedFolder = folderOfPath(targetFile);
    assert.ok(fOpt, "real-path write must offer 'f'");
    assert.ok(fOpt.note?.includes(expectedFolder), `note must name ${expectedFolder}, got: ${fOpt.note}`);

    // TerminalApprovalGate's plain-text prompt also omits [f] when no folder is rememberable.
    let bashPrompt = "";
    const termGate = new TerminalApprovalGate(async () => "n", { write: (s) => (bashPrompt += s) });
    await termGate.request({ kind: "bash", summary: "run command", detail: "npm test" });
    assert.doesNotMatch(bashPrompt, /allow this folder/);
  });
});
