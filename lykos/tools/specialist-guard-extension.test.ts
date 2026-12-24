import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolCallEvent } from "@lykos/coding-agent";
import { DenialLog } from "../gate/approval.js";
import { buildSpecialistRefusal, createSpecialistGuardHandler, type SpecialistRestriction } from "./specialist-guard-extension.js";

const fakeCall = (toolName: string): ToolCallEvent =>
  ({
    type: "tool_call",
    toolCallId: "call-1",
    toolName,
    input: {},
  } as ToolCallEvent);

describe("buildSpecialistRefusal (D3)", () => {
  it("includes the specialist name, the disallowed tool, and allowed alternatives", () => {
    const msg = buildSpecialistRefusal("plan", "write", ["read", "bash"]);
    assert.match(msg, /lykos: refused/);
    assert.match(msg, /"plan"/);
    assert.match(msg, /does not allow write/);
    assert.match(msg, /Allowed here: read, bash/);
  });

  it("handles empty allowed tools", () => {
    const msg = buildSpecialistRefusal("strict", "write", []);
    assert.match(msg, /Allowed here: \(none\)/);
  });
});

describe("specialist guard handler (D1, D2, D8)", () => {
  it("returns undefined immediately when no off-limits tools are set", () => {
    const handler = createSpecialistGuardHandler();
    const res = handler(fakeCall("write"));
    assert.equal(res, undefined);
  });

  it("returns undefined for tools that are not off limits", () => {
    const handler = createSpecialistGuardHandler({
      restriction: { specialistName: "reviewer", offLimitTools: ["write", "edit"], allowedTools: ["read", "grep"] },
    });
    const res = handler(fakeCall("read"));
    assert.equal(res, undefined);
  });

  it("blocks disallowed tool under tools_mode: append where tool is in requestToolNames (D8)", () => {
    const handler = createSpecialistGuardHandler({
      restriction: { specialistName: "reviewer", offLimitTools: ["write", "edit"], allowedTools: ["read", "grep"] },
    });
    const res = handler(fakeCall("write"));
    assert.ok(res !== undefined);
    assert.equal(res.block, true);
    assert.equal(res.terminate, undefined);
    assert.match(res.reason ?? "", /lykos: refused/);
    assert.match(res.reason ?? "", /"reviewer"/);
    assert.match(res.reason ?? "", /does not allow write/);
    assert.match(res.reason ?? "", /Allowed here: read, grep/);
  });

  it("reads the restriction at each call, so a switch of specialist holds from the next one", () => {
    const restriction: SpecialistRestriction = {};
    const handler = createSpecialistGuardHandler({ restriction });
    assert.equal(handler(fakeCall("bash")), undefined);
    Object.assign(restriction, { specialistName: "explore", offLimitTools: ["write", "bash"], allowedTools: ["read"] });
    assert.match(handler(fakeCall("bash"))?.reason ?? "", /"explore" specialist does not allow bash[^]*Allowed here: read/);
  });

  it("records refusals in DenialLog with specialist_restricted reason (D7)", () => {
    const denials = new DenialLog();
    const handler = createSpecialistGuardHandler({
      restriction: { specialistName: "read-only", offLimitTools: ["write"], allowedTools: ["read"] },
      denials,
    });

    handler(fakeCall("write"));
    assert.equal(denials.specialistRestricted, 1);
    assert.equal(denials.total, 1);
    assert.match(denials.last ?? "", /write read-only \(specialist_restricted\)/);
  });

  it("blocks a tool whose residency is off in the registry and records refusal in DenialLog (D3)", () => {
    const denials = new DenialLog();
    const handler = createSpecialistGuardHandler({
      restriction: { specialistName: "plan" },
      denials,
    });

    const res = handler(fakeCall("subagent_workflow"));
    assert.ok(res !== undefined);
    assert.equal(res.block, true);
    assert.ok((res.reason ?? "").includes("lykos: refused"));
    assert.ok((res.reason ?? "").includes('"plan"'));
    assert.ok((res.reason ?? "").includes("subagent_workflow"));
    assert.equal(denials.specialistRestricted, 1);
    assert.equal(denials.total, 1);
    assert.ok((denials.last ?? "").includes("subagent_workflow plan (specialist_restricted)"));
  });

  it("blocks off tool configured via registryOffTools option", () => {
    const denials = new DenialLog();
    const handler = createSpecialistGuardHandler({
      restriction: { specialistName: "reviewer" },
      registryOffTools: ["custom_tool"],
      denials,
    });

    const res = handler(fakeCall("custom_tool"));
    assert.ok(res !== undefined);
    assert.equal(res.block, true);
    assert.equal(denials.specialistRestricted, 1);
    assert.ok((denials.last ?? "").includes("custom_tool reviewer (specialist_restricted)"));
  });
});
