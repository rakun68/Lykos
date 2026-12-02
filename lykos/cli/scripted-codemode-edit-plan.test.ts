// P24 T323 (#82, S9, S10): preview-then-apply edit plans (`edit_plan` + `apply_plan`) on the real path.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from "../gate/approval.js";
import { readTranscript, type ToolResultEvent } from "../session/transcript.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

const ENABLED = "engine:\n  codemode:\n    enabled: true\n";
const cliPath = join(import.meta.dirname, "..", "cli.ts");
const tsxCli = join(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");

function sh(cwd: string, cmd: string, ...args: string[]): void {
  execFileSync(cmd, args, { cwd, stdio: "pipe" });
}

function lykosCli(cwd: string, ...args: string[]): void {
  execFileSync(process.execPath, [tsxCli, cliPath, ...args], { cwd, stdio: "pipe" });
}

function putFile(ws: string, rel: string, content: string): void {
  const full = join(ws, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function script(code: string) {
  return reply(call("codemode", { code }));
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

describe("P24 T323: edit_plan and apply_plan", () => {
  it("a 50-edit plan over 20 files takes one approval (showing grouped diffs and script), writes all 20 files, and records 20 paths", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) {
      // Files 1..10 have 3 edits each (30), files 11..20 have 2 edits each (20) => 50 edits total over 20 files.
      files[`f${i}.txt`] =
        i <= 10
          ? `lineA OLD_ONE_${i}\nlineB OLD_TWO_${i}\nlineC OLD_THREE_${i}\n`
          : `lineA OLD_ONE_${i}\nlineB OLD_TWO_${i}\n`;
    }

    const { gate, requests } = recordingGate(() => "allow");
    const scriptCode = [
      "const edits = [];",
      "for (let i = 1; i <= 20; i++) {",
      '  edits.push({ path: `f${i}.txt`, old_text: `OLD_ONE_${i}`, new_text: `NEW_ONE_${i}`, group: "rename-one" });',
      '  edits.push({ path: `f${i}.txt`, old_text: `OLD_TWO_${i}`, new_text: `NEW_TWO_${i}`, group: "rename-two" });',
      "  if (i <= 10) {",
      '    edits.push({ path: `f${i}.txt`, old_text: `OLD_THREE_${i}`, new_text: `NEW_THREE_${i}`, group: "rename-three" });',
      "  }",
      "}",
      "const plan = await tools.edit_plan({ edits });",
      "const applied = await tools.apply_plan({ plan_id: plan.plan_id });",
      'return "APPLIED=" + applied.paths.length + "|GROUPS=" + plan.groups.length + "|PLAN=" + plan.plan_id;',
    ].join("\n");

    const run = await runScriptedSession({
      config: ENABLED,
      files,
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script(scriptCode),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /APPLIED=20\|GROUPS=3\|PLAN=plan-/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));

    // Exactly ONE approval for all 50 edits across 20 files, showing grouped diffs and the parent script.
    assert.equal(requests.length, 1, `expected 1 approval, got ${requests.length}`);
    assert.equal(requests[0]!.kind, "edit");
    assert.match(requests[0]!.body ?? "", /=== Group: rename-one/);
    assert.match(requests[0]!.body ?? "", /=== Group: rename-two/);
    assert.match(requests[0]!.body ?? "", /=== Group: rename-three/);
    assert.match(requests[0]!.body ?? "", /=== Script ===/);
    assert.match(requests[0]!.body ?? "", /tools\.edit_plan/);

    // All 20 files written with all 50 edits applied.
    for (let i = 1; i <= 20; i++) {
      const content = readFileSync(join(run.workspace, `f${i}.txt`), "utf8");
      assert.match(content, new RegExp(`NEW_ONE_${i}`));
      assert.match(content, new RegExp(`NEW_TWO_${i}`));
      if (i <= 10) assert.match(content, new RegExp(`NEW_THREE_${i}`));
    }

    // Transcript records 20 changed paths on the apply_plan tool_result event.
    const { events } = readTranscript(String(run.session().transcript_path));
    const applyRes = events.find(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.name === "apply_plan",
    );
    assert.ok(applyRes, "apply_plan tool_result in transcript");
    assert.equal(applyRes.changes_files, true);
    assert.equal(applyRes.paths?.length, 20, `expected 20 paths, got ${JSON.stringify(applyRes.paths)}`);
  });

  it("a file changed between edit_plan and apply_plan writes nothing and names the changed file", async () => {
    let wsPath = "";
    const { gate, requests } = recordingGate(() => "allow");
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "alpha\n", "b.txt": "beta\n" },
      autoApprove: false,
      extra: { approvalGate: gate },
      setup: (ws) => {
        wsPath = ws;
      },
      script: [
        // Step 1: create plan (writes nothing to disk).
        script(
          [
            "const plan = await tools.edit_plan({ edits: [",
            '  { path: "a.txt", old_text: "alpha", new_text: "ALPHA" },',
            '  { path: "b.txt", old_text: "beta", new_text: "BETA" },',
            "] });",
            'return "PLAN=" + plan.plan_id;',
          ].join("\n"),
        ),
        (ctx) => {
          const m = /PLAN=(plan-[a-f0-9]+)/.exec(lastToolResult(ctx).text);
          assert.ok(m?.[1], lastToolResult(ctx).text);
          const planId = m[1];
          // Mutate b.txt externally between plan and apply!
          writeFileSync(join(wsPath, "b.txt"), "beta-modified\n", "utf8");
          return script(
            [
              "try {",
              `  await tools.apply_plan({ plan_id: ${JSON.stringify(planId)} });`,
              '  return "UNEXPECTED_OK";',
              "} catch (err) {",
              '  return "REFUSED:" + err.message;',
              "}",
            ].join("\n"),
          );
        },
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /REFUSED:.*changed since plan/);
          assert.match(text, /b\.txt/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    // Nothing was written and gate was never even asked.
    assert.equal(requests.length, 0);
    assert.equal(readFileSync(join(run.workspace, "a.txt"), "utf8"), "alpha\n");
    assert.equal(readFileSync(join(run.workspace, "b.txt"), "utf8"), "beta-modified\n");
  });

  it("a plan touching a sealed file is refused before any write", async () => {
    const sealConfig = [
      "engine:",
      "  codemode:",
      "    enabled: true",
      "seal:",
      "  base: main",
      '  test_command: "node --test {files}"',
      "containment:",
      "  level: off",
      "feedback:",
      "  enabled: false",
      "gate:",
      '  command: "node -e 0"',
      "",
    ].join("\n");

    const run = await runScriptedSession({
      env: { NODE_TEST_CONTEXT: undefined },
      config: sealConfig,
      extra: { specialist: "build" },
      setup: (ws) => {
        writeFileSync(join(ws, ".gitignore"), ".lykos/*\n!.lykos/config.yaml\n!.lykos/seals/\n");
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "track config");
        lykosCli(ws, "seal", "key", "init");
        sh(ws, "git", "checkout", "-q", "-b", "feat");
        putFile(ws, "safe.txt", "safe-before\n");
        putFile(ws, "test/sealed.test.mjs", 'import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe("s", () => { it("sealed", () => { assert.equal(1, 2); }); });\n');
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "red: sealed");
        lykosCli(ws, "seal", "create");
      },
      script: [
        script(
          [
            "const plan = await tools.edit_plan({ edits: [",
            '  { path: "safe.txt", old_text: "safe-before", new_text: "safe-after" },',
            '  { path: "test/sealed.test.mjs", old_text: "assert.equal(1, 2)", new_text: "assert.equal(1, 1)" },',
            "] });",
            "try {",
            "  await tools.apply_plan({ plan_id: plan.plan_id });",
            '  return "UNEXPECTED_OK";',
            "} catch (err) {",
            '  return "SEAL_REFUSED:" + err.message;',
            "}",
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /SEAL_REFUSED:.*(sealed|dispute_test)/i);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    // Neither file was modified.
    assert.equal(readFileSync(join(run.workspace, "safe.txt"), "utf8"), "safe-before\n");
    assert.match(readFileSync(join(run.workspace, "test/sealed.test.mjs"), "utf8"), /assert\.equal\(1, 2\)/);
  });

  it("a plan id used twice or from another session is refused, and an unapplied plan is archived in the transcript", async () => {
    let firstPlanId = "";
    const run1 = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "one\n", "b.txt": "two\n" },
      script: [
        script(
          [
            'const p1 = await tools.edit_plan({ edits: [{ path: "a.txt", old_text: "one", new_text: "ONE" }] });',
            "await tools.apply_plan({ plan_id: p1.plan_id });",
            "let secondErr = '';",
            "try {",
            "  await tools.apply_plan({ plan_id: p1.plan_id });",
            "} catch (err) {",
            "  secondErr = err.message;",
            "}",
            // Create a second plan and leave it unapplied (S10).
            'const p2 = await tools.edit_plan({ edits: [{ path: "b.txt", old_text: "two", new_text: "TWO" }] });',
            'return "P1=" + p1.plan_id + "|P2=" + p2.plan_id + "|SECOND=" + secondErr;',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /SECOND=.*already been applied/);
          const m = /P2=(plan-[a-f0-9]+)/.exec(text);
          assert.ok(m?.[1], text);
          firstPlanId = m[1];
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run1.unusedSteps, 0);
    assert.equal(run1.result.status, "ok", JSON.stringify(run1.result));
    // S10: unapplied plan p2 is archived in run1's transcript.
    const { events } = readTranscript(String(run1.session().transcript_path));
    const planResults = events.filter(
      (e): e is typeof e & ToolResultEvent => e.kind === "tool_result" && e.name === "edit_plan",
    );
    assert.equal(planResults.length, 2);
    assert.match(JSON.stringify(planResults[1]!.result), new RegExp(firstPlanId));

    // Session 2 tries to apply run1's unapplied plan id -> refused!
    const run2 = await runScriptedSession({
      config: ENABLED,
      files: { "b.txt": "two\n" },
      script: [
        script(
          [
            "try {",
            `  await tools.apply_plan({ plan_id: ${JSON.stringify(firstPlanId)} });`,
            '  return "UNEXPECTED_OK";',
            "} catch (err) {",
            '  return "CROSS_SESSION_REFUSED:" + err.message;',
            "}",
          ].join("\n"),
        ),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /CROSS_SESSION_REFUSED:.*does not exist in this session/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run2.unusedSteps, 0);
    assert.equal(run2.result.status, "ok", JSON.stringify(run2.result));
    assert.equal(readFileSync(join(run2.workspace, "b.txt"), "utf8"), "two\n");
  });
});
