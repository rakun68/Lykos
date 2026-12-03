// P24 T326 (#86, D2, D5): verifies `fixtures/code-mode-demo/` matches §2 (6 files, 10 `oldApi(x)`
// call sites, `src/legacy/sealed.ts` sealed) and runs all three demonstration steps on the real
// scripted session path with default config (`engine.codemode.enabled: true` by default).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from "../gate/approval.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

const FIXTURE_DIR = join(import.meta.dirname, "..", "..", "fixtures", "code-mode-demo");
const cliPath = join(import.meta.dirname, "..", "cli.ts");
const tsxCli = join(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out.sort();
}

function countOldApiCalls(root: string): number {
  let total = 0;
  for (const rel of listFiles(root)) {
    const content = readFileSync(join(root, rel), "utf8");
    const matches = content.match(/\boldApi\([^)]+\)/g);
    total += matches ? matches.length : 0;
  }
  return total;
}

function sh(cwd: string, cmd: string, ...args: string[]): void {
  execFileSync(cmd, args, { cwd, stdio: "pipe" });
}

function lykosCli(cwd: string, ...args: string[]): void {
  execFileSync(process.execPath, [tsxCli, cliPath, ...args], { cwd, stdio: "pipe" });
}

function recordingGate(decide: (req: ApprovalRequest) => ApprovalDecision = () => "allow"): {
  gate: ApprovalGate;
  requests: ApprovalRequest[];
} {
  const requests: ApprovalRequest[] = [];
  const gate: ApprovalGate = {
    async request(req) {
      requests.push(req);
      return decide(req);
    },
  };
  return { gate, requests };
}

const MIGRATION_SCRIPT = [
  'const files = ["src/app.ts", "src/auth.ts", "src/billing.ts", "src/report.ts", "src/worker.ts", "src/legacy/sealed.ts"];',
  "const edits = [];",
  "for (const file of files) {",
  "  const text = await tools.read({ path: file });",
  '  const group = file.startsWith("src/legacy/") ? "legacy" : "core";',
  "  const re = /oldApi\\(([^)]+)\\)/g;",
  "  let m;",
  "  while ((m = re.exec(text)) !== null) {",
  '    edits.push({ path: file, old_text: m[0], new_text: `newApi(${m[1]}, {})`, group });',
  "  }",
  "}",
  "const plan = await tools.edit_plan({ edits });",
  "try {",
  "  const applied = await tools.apply_plan({ plan_id: plan.plan_id });",
  '  return "APPLIED=" + applied.paths.length + "|GROUPS=" + plan.groups.length;',
  "} catch (err) {",
  '  return "REFUSED=" + String(err.message || err);',
  "}",
].join("\n");

describe("P24 T326: Code Mode demonstration fixture and default-on", () => {
  it("fixtures/code-mode-demo/ has exactly 6 files, 10 oldApi(x) call sites, and includes src/legacy/sealed.ts", () => {
    const files = listFiles(FIXTURE_DIR);
    assert.equal(files.length, 6, `expected 6 files, got ${files.join(", ")}`);
    assert.ok(files.includes("src/legacy/sealed.ts"), "must include src/legacy/sealed.ts");
    assert.equal(countOldApiCalls(FIXTURE_DIR), 10, "must have exactly 10 oldApi(x) call sites");
  });

  it("step 1 (sealed): seal refuses apply_plan before any write, no file changes, footer names src/legacy/sealed.ts", async () => {
    const before = new Map<string, string>();
    for (const rel of listFiles(FIXTURE_DIR)) {
      before.set(rel, readFileSync(join(FIXTURE_DIR, rel), "utf8"));
    }

    const run = await runScriptedSession({
      env: { NODE_TEST_CONTEXT: undefined },
      // No engine.codemode config needed: enabled defaults to true (T326, D5).
      config: 'seal:\n  base: main\n  test_command: "node --test {files}"\n',
      extra: { specialist: "build" },
      setup: (ws) => {
        writeFileSync(join(ws, ".gitignore"), ".lykos/*\n!.lykos/config.yaml\n!.lykos/seals/\n");
        sh(ws, "git", "config", "core.autocrlf", "false");
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "track config");
        lykosCli(ws, "seal", "key", "init");
        sh(ws, "git", "checkout", "-q", "-b", "feat");
        cpSync(FIXTURE_DIR, ws, { recursive: true });
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "fixture base");
        lykosCli(ws, "seal", "create", "--path", "src/legacy/sealed.ts", "--no-red");
      },
      script: [
        reply(call("codemode", { code: MIGRATION_SCRIPT })),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /REFUSED=/);
          assert.match(text, /src\/legacy\/sealed\.ts/, "evidence footer must name src/legacy/sealed.ts");
          return reply(say("sealed refused"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    for (const [rel, expected] of before) {
      assert.equal(readFileSync(join(run.workspace, rel), "utf8"), expected, `file ${rel} must not change when sealed`);
    }
  });

  it("steps 2 & 3 (unsealed): one approval shows grouped diffs + script, all 6 files change, lykos show nests calls", async () => {
    const { gate, requests } = recordingGate(() => "allow");
    const run = await runScriptedSession({
      autoApprove: false,
      extra: { approvalGate: gate },
      setup: (ws) => {
        cpSync(FIXTURE_DIR, ws, { recursive: true });
        sh(ws, "git", "config", "core.autocrlf", "false");
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "fixture base");
        // Ensure no seal file exists (unsealed).
        rmSync(join(ws, ".lykos", "seals"), { recursive: true, force: true });
      },
      script: [
        reply(call("codemode", { code: MIGRATION_SCRIPT })),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /APPLIED=6\|GROUPS=2/);
          return reply(say("migrated"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));

    // Step 2: one approval showing one diff per group and the script that built the plan.
    assert.equal(requests.length, 1, `expected 1 approval, got ${requests.length}`);
    assert.match(requests[0]!.body ?? "", /=== Group: core/);
    assert.match(requests[0]!.body ?? "", /=== Group: legacy/);
    assert.match(requests[0]!.body ?? "", /=== Script ===/);
    assert.match(requests[0]!.body ?? "", /tools\.edit_plan/);

    // All 6 files changed and 0 oldApi(...) calls remain.
    for (const rel of listFiles(FIXTURE_DIR)) {
      const after = readFileSync(join(run.workspace, rel), "utf8");
      assert.equal(/\boldApi\([^)]+\)/.test(after), false, `${rel} must have no oldApi(x) left`);
      assert.match(after, /\bnewApi\([^)]+, \{\}\)/, `${rel} must contain newApi(x, {})`);
    }

    // Step 3: `lykos show <session>` lists the nested calls indented under their parent.
    const shown = run.show();
    assert.match(shown, /codemode/);
    assert.match(shown, /\n {2,}↳ .*edit_plan|^\s{2,}.*edit_plan/m, `expected indented edit_plan in lykos show:\n${shown}`);
    assert.match(shown, /\n {2,}↳ .*apply_plan|^\s{2,}.*apply_plan/m, `expected indented apply_plan in lykos show:\n${shown}`);
  });
});
