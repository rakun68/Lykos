// P24 T313 (#77): unit table over every script outcome (refused and not), breaker streak/reset/trip,
// and evidence footer formatting.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CodemodeOutcome } from "@lykos/coding-agent";
import { CodemodeBreaker } from "./breaker.js";
import { formatEvidenceFooter } from "./footer.js";
import { classifyScript } from "./refusals.js";

describe("P24 T313: classifyScript unit table over every outcome", () => {
  const cases: Array<{
    name: string;
    outcome: CodemodeOutcome;
    errorText?: string;
    refused: string[];
    agentSetTimeout: boolean;
    expectedCounts: boolean;
  }> = [
    { name: "ok never counts", outcome: "ok", refused: [], agentSetTimeout: true, expectedCounts: false },
    { name: "syntax error counts", outcome: "syntax", errorText: "Unexpected token", refused: [], agentSetTimeout: true, expectedCounts: true },
    { name: "syntax error counts even if a refusal existed", outcome: "syntax", errorText: "Unexpected token", refused: ["sealed"], agentSetTimeout: true, expectedCounts: true },
    { name: "script error with no refusal counts", outcome: "script", errorText: "ReferenceError: x is not defined", refused: [], agentSetTimeout: true, expectedCounts: true },
    { name: "script error unrelated to refusal counts", outcome: "script", errorText: "Cannot read properties of null", refused: ["lykos: sealed file"], agentSetTimeout: true, expectedCounts: true },
    {
      name: "script that does not catch a seal refusal does NOT count",
      outcome: "script",
      errorText: "lykos-seal: test/add.test.mjs is sealed; use dispute_test",
      refused: ["lykos-seal: test/add.test.mjs is sealed; use dispute_test"],
      agentSetTimeout: true,
      expectedCounts: false,
    },
    {
      name: "script that does not catch a gate denial does NOT count",
      outcome: "script",
      errorText: "lykos: the human declined this write",
      refused: ["lykos: the human declined this write"],
      agentSetTimeout: true,
      expectedCounts: false,
    },
    { name: "timeout from agent timeout_ms counts", outcome: "timeout", refused: [], agentSetTimeout: true, expectedCounts: true },
    { name: "timeout without agent timeout_ms does not count", outcome: "timeout", refused: [], agentSetTimeout: false, expectedCounts: false },
    { name: "aborted never counts", outcome: "aborted", refused: [], agentSetTimeout: true, expectedCounts: false },
    { name: "sandbox failure never counts", outcome: "sandbox", refused: [], agentSetTimeout: true, expectedCounts: false },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const res = classifyScript(
        { outcome: c.outcome, ...(c.errorText !== undefined ? { errorText: c.errorText } : {}) },
        c.refused,
        c.agentSetTimeout,
      );
      assert.equal(res.outcome, c.outcome);
      assert.equal(res.counts, c.expectedCounts);
    });
  }
});

describe("P24 T313: CodemodeBreaker", () => {
  it("3 counted failures trip, refusal does not count, success resets streak", () => {
    const b = new CodemodeBreaker(3, "on");
    assert.equal(b.record("script", true).justTripped, false);
    assert.equal(b.consecutiveFailures, 1);
    // Refusal leaves streak untouched.
    assert.equal(b.record("script", false).justTripped, false);
    assert.equal(b.consecutiveFailures, 1);
    // Success resets streak.
    assert.equal(b.record("ok", false).justTripped, false);
    assert.equal(b.consecutiveFailures, 0);
    // 3 consecutive counted failures trip on the 3rd.
    assert.equal(b.record("syntax", true).justTripped, false);
    assert.equal(b.record("script", false).justTripped, false);
    assert.equal(b.record("timeout", true).justTripped, false);
    assert.equal(b.record("script", true).justTripped, true);
    assert.equal(b.isTripped, true);
    assert.equal(b.countedFailures, 4);
    assert.equal(b.statusLine(), "codemode off: 3 failed");
    assert.match(b.message(), /Code Mode is off for this session: 3 scripts failed in a row/);
  });

  it("only mode message names scripts-only mode", () => {
    const b = new CodemodeBreaker(2, "only");
    b.record("syntax", true);
    assert.equal(b.record("script", true).justTripped, true);
    assert.match(b.message(), /this model failed 2 scripts in a row in scripts-only mode/);
  });
});

describe("P24 T313: formatEvidenceFooter (D12)", () => {
  it("returns undefined for a clean script", () => {
    const out = formatEvidenceFooter({
      calls: [{ id: "c1/1", name: "read", args: '{"path":"a.ts"}', status: "ok" }],
      refusedCallIds: new Set(),
      argsByCallId: new Map([["c1/1", { path: "a.ts" }]]),
      sessionId: "sess-1",
      toolCallId: "c1",
    });
    assert.equal(out, undefined);
  });

  it("summarizes failed, refused, and cancelled nested calls with paths and Trace handle", () => {
    const out = formatEvidenceFooter({
      calls: [
        { id: "c1/1", name: "read", args: '{"path":"src/ok.ts"}', status: "ok" },
        { id: "c1/2", name: "read", args: '{"path":"src/a.ts"}', status: "error", error: "ENOENT: no such file" },
        { id: "c1/3", name: "edit", args: '{"path":"src/legacy/sealed.ts"}', status: "error", error: "sealed" },
        { id: "c1/4", name: "bash", args: '{"command":"sleep 9"}', status: "cancelled" },
      ],
      refusedCallIds: new Set(["c1/3"]),
      argsByCallId: new Map([
        ["c1/1", { path: "src/ok.ts" }],
        ["c1/2", { path: "src/a.ts" }],
        ["c1/3", { path: "src/legacy/sealed.ts" }],
        ["c1/4", { command: "sleep 9" }],
      ]),
      sessionId: "sess-42",
      toolCallId: "c1",
    });
    assert.ok(out);
    assert.match(out, /^Nested calls: 1 ok, 1 failed, 1 refused, 1 cancelled$/m);
    assert.match(out, /^failed: read src\/a\.ts: ENOENT: no such file$/m);
    assert.match(out, /^refused: edit src\/legacy\/sealed\.ts: sealed$/m);
    assert.match(out, /^Trace: lykos show sess-42 --call c1$/m);
  });
});
