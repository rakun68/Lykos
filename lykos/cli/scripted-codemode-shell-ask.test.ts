// P24 T320 (#81): `$` shell template tag in scripts and `engine.codemode.ask: true` whole-script approval.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from "../gate/approval.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

function cmConfig(ask = false): string {
  return [
    "engine:",
    "  codemode:",
    "    enabled: true",
    `    ask: ${ask ? "true" : "false"}`,
    "    breaker_failures: 2",
    "",
  ].join("\n");
}

function script(code: string) {
  return reply(call("codemode", { code }));
}

function recordingGate(decide: (req: ApprovalRequest) => ApprovalDecision): {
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

describe("P24 T320: $ in scripts and optional whole-script approval", () => {
  it("$ quotes interpolated values as single POSIX arguments, prints literally, and shows the rendered command to the gate", async () => {
    const { gate, requests } = recordingGate(() => "allow");
    const run = await runScriptedSession({
      config: cmConfig(false),
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script(
          [
            'const arg = "a; rm -rf x";',
            "const r1 = await $`echo ${arg}`;",
            'const quoted = "it\'s safe";',
            "const r2 = await $`echo ${quoted}`;",
            'return "R1=" + r1.output.trim() + "|CODE=" + r1.exit_code + "|R2=" + r2.output.trim();',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /R1=a; rm -rf x\|CODE=0\|R2=it's safe/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));

    const bashReqs = requests.filter((r) => r.kind === "bash");
    assert.equal(bashReqs.length, 2, `expected 2 bash gate requests, got ${JSON.stringify(bashReqs)}`);
    assert.equal(bashReqs[0]!.detail, "echo 'a; rm -rf x'");
    assert.equal(bashReqs[1]!.detail, "echo 'it'\\''s safe'");
  });

  it("$ rejects on non-zero exit and .nothrow() resolves with output and exit_code", async () => {
    const { gate } = recordingGate(() => "allow");
    const run = await runScriptedSession({
      config: cmConfig(false),
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script(
          [
            "let threw = null;",
            "try {",
            "  await $`node -e ${\"console.log('boom'); process.exit(7)\"}`;",
            "} catch (err) {",
            '  threw = String(err.exit_code) + ":" + String(err.output ?? "").trim();',
            "}",
            "const ok = await $`node -e ${\"console.log('soft'); process.exit(3)\"}`.nothrow();",
            'return "THREW=" + threw + "|NOTHROW=" + ok.exit_code + ":" + ok.output.trim();',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /THREW=7:boom\|NOTHROW=3:soft/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
  });

  it("ask: true asks once for the whole script, then per-call decisions for two writes", async () => {
    const { gate, requests } = recordingGate(() => "allow");
    const code = [
      'await tools.write({ path: "one.txt", content: "first\\n" });',
      'await tools.write({ path: "two.txt", content: "second\\n" });',
      'return "WROTE_TWO";',
    ].join("\n");

    const run = await runScriptedSession({
      config: cmConfig(true),
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script(code),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /WROTE_TWO/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));

    assert.equal(requests.length, 3, `expected 1 script + 2 write requests, got ${JSON.stringify(requests.map((r) => r.kind))}`);
    assert.equal(requests[0]!.kind, "eval");
    assert.equal(requests[0]!.body, code);
    assert.equal(requests[1]!.kind, "write");
    assert.equal(requests[2]!.kind, "write");

    assert.equal(readFileSync(join(run.workspace, "one.txt"), "utf8"), "first\n");
    assert.equal(readFileSync(join(run.workspace, "two.txt"), "utf8"), "second\n");
  });

  it("ask: true — denying the script runs nothing and does not count toward the breaker", async () => {
    let scriptAsks = 0;
    const { gate, requests } = recordingGate((req) => {
      if (req.kind === "eval") {
        scriptAsks += 1;
        // Deny the first two scripts (breaker_failures is 2!), allow the third.
        return scriptAsks <= 2 ? "deny" : "allow";
      }
      return "allow";
    });

    const run = await runScriptedSession({
      config: cmConfig(true),
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script('await tools.write({ path: "never.txt", content: "bad\\n" }); return "BAD";'),
        (ctx) => {
          const res = lastToolResult(ctx);
          assert.equal(res.isError, true);
          assert.match(res.text, /declined/i);
          return script('await tools.write({ path: "never2.txt", content: "bad\\n" }); return "BAD2";');
        },
        (ctx) => {
          const res = lastToolResult(ctx);
          assert.equal(res.isError, true);
          assert.match(res.text, /declined/i);
          // Breaker limit is 2; if denials counted, this 3rd script would be refused by the breaker.
          return script('return "STILL_ALLOWED"');
        },
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /STILL_ALLOWED/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(existsSync(join(run.workspace, "never.txt")), false, "denied script must write nothing");
    assert.equal(existsSync(join(run.workspace, "never2.txt")), false, "denied script must write nothing");
    assert.equal(requests.filter((r) => r.kind === "write").length, 0, "no nested write ran for denied scripts");
    assert.equal(run.session().script_failures, 0, "denied scripts must not count toward script_failures / breaker");
  });
});
