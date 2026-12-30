import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AutoApproveGate, PostureGate, ReadOnlyGate, type ApprovalRequest } from "./approval.js";
import { DelegatedGate, SubagentGate, inheritPermissions, type DeniedAction } from "./delegated.js";
import { ModeGate } from "./mode-gate.js";
import { decidePath, type PathContext } from "./path-rules.js";

const CTX: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
const write: ApprovalRequest = { kind: "write", summary: "write a file", detail: "/work/proj/a.ts" };
const read: ApprovalRequest = { kind: "read", summary: "read a file", detail: "/work/proj/a.ts" };

function child(parentGate: SubagentGate["parentGate"]) {
  return new SubagentGate({ name: "general", parentGate, mode: "auto", rules: [], ctx: CTX });
}

describe("SubagentGate under a parent that refuses by rule", () => {
  it("a subagent of a read-only Plan session cannot write, though its own mode would allow it", async () => {
    const plan = new PostureGate(new AutoApproveGate(), { readOnly: true });
    const sub = child(plan);
    assert.equal(await sub.request(write), "deny");
    assert.equal(await sub.request(read), "allow");
    assert.match(sub.denialReason(write) ?? "", /read-only/);
  });

  it("the posture lifting (exit_plan) lifts it for the subagent too", async () => {
    const posture = { readOnly: true };
    const sub = child(new PostureGate(new AutoApproveGate(), posture));
    posture.readOnly = false;
    assert.equal(await sub.request(write), "allow");
  });

  it("holds through a nested subagent and under a read-only child gate", async () => {
    const nested = child(child(new PostureGate(new AutoApproveGate(), { readOnly: true })));
    assert.equal(await nested.request(write), "deny");
    assert.equal(await child(new ReadOnlyGate()).request(write), "deny");
  });
});

describe("SubagentGate and a protected path", () => {
  it("says that nobody was asked when the parent let it through unasked", () => {
    const session = new ModeGate({ asksHuman: true, request: async () => "deny" });
    const asked: ApprovalRequest = { ...write, pathAsk: { rule: ".vscode/**", protected: true } as NonNullable<ApprovalRequest["pathAsk"]> };
    const sub = child(child(new PostureGate(session, { readOnly: false })));
    session.setMode("full-access");
    assert.equal(sub.allowsUnasked(asked), true);
    session.setMode("accept-edits");
    assert.equal(sub.allowsUnasked(asked), false);
  });
});

describe("inheritPermissions keeps a child's rules in its own source", () => {
  it("a child negation labelled global cannot cancel the parent's global deny", () => {
    const parentRules = [{ pattern: "private/**", access: "read" as const, decision: "deny" as const, source: "global" }];
    const inherited = inheritPermissions(
      { mode: "auto", rules: parentRules, ctx: CTX },
      { rules: [{ pattern: "!private/**", access: "read", decision: "deny", source: "global" }] },
    );
    assert.equal(decidePath("/work/proj/private/a.md", "read", inherited.rules, inherited.ctx).decision, "deny");
  });
});

describe("a new site under Manual, away from the main session", () => {
  const open: ApprovalRequest = { kind: "read", summary: "fetch https://docs.example/", detail: "https://docs.example/", site: "docs.example" };

  it("a subagent's fetch reaches the person, a read-only subagent's and a Plan session's too, and one yes covers them all", async () => {
    let asked = 0;
    const session = new ModeGate({ asksHuman: true, request: async () => ((asked += 1), "allow") });
    session.setMode("manual");
    const parent = new PostureGate(session, { readOnly: true });
    for (const readOnly of [true, false]) {
      const sub = new SubagentGate({ name: "explore", parentGate: parent, mode: "manual", rules: [], ctx: CTX, readOnly });
      assert.equal(await sub.request(open), "allow");
    }
    assert.equal(asked, 1);
  });

  it("a read-only subagent's fetch is refused when the person says no", async () => {
    const session = new ModeGate({ asksHuman: true, request: async () => "deny" });
    session.setMode("manual");
    const sub = new SubagentGate({ name: "explore", parentGate: session, mode: "manual", rules: [], ctx: CTX, readOnly: true });
    assert.equal(await sub.request(open), "deny");
  });

  it("a delegated Manual run, with nobody to ask, refuses it and says why; Auto opens it", async () => {
    const denied: DeniedAction[] = [];
    const manual = new DelegatedGate({ mode: "manual", allowed: new Set(), denied });
    assert.equal(await manual.request(open), "deny");
    assert.match(manual.denialReason(open), /manual mode: opening a new site/);
    assert.equal(denied[0]?.rule, "manual mode: opening a new site");
    const auto = new DelegatedGate({ mode: "auto", allowed: new Set(), denied });
    assert.equal(await auto.request(open), "allow");
  });
});
