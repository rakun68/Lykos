import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  newStagnationState,
  observeToolCall,
  stagnationEnabledFromEnv,
  stagnationThresholdFromEnv,
  targetKey,
} from "./stagnation.js";

describe("targetKey", () => {
  it("keys bash on the command so different failing commands do not collide", () => {
    assert.equal(targetKey({ toolName: "bash", input: { command: "npm test" } }), "bash:npm test");
    assert.notEqual(
      targetKey({ toolName: "bash", input: { command: "npm test" } }),
      targetKey({ toolName: "bash", input: { command: "npm run lint" } }),
    );
  });

  it("keys file tools on the path", () => {
    assert.equal(targetKey({ toolName: "edit", input: { path: "a.ts" } }), "edit:a.ts");
    assert.equal(targetKey({ toolName: "write", input: { file_path: "b.ts" } }), "write:b.ts");
  });

  it("returns undefined when there is no recoverable target", () => {
    assert.equal(targetKey({ toolName: "edit", input: {} }), undefined);
    assert.equal(targetKey({ toolName: "edit" }), undefined);
  });
});

describe("observeToolCall", () => {
  const failing = { toolName: "edit", input: { path: "a.ts" }, isError: true };

  it("stays quiet below the threshold", () => {
    const s = newStagnationState();
    assert.equal(observeToolCall(s, failing, "stale anchor").action, "none");
    assert.equal(observeToolCall(s, failing, "stale anchor").action, "none");
  });

  it("warns on the third consecutive identical failure and quotes the error", () => {
    const s = newStagnationState();
    observeToolCall(s, failing, "stale anchor");
    observeToolCall(s, failing, "stale anchor");
    const v = observeToolCall(s, failing, "stale anchor");
    assert.equal(v.action, "warn");
    if (v.action !== "warn") return;
    assert.equal(v.failures, 3);
    assert.ok(v.note.includes("a.ts"));
    assert.ok(v.note.includes("stale anchor"));
    assert.ok(v.note.includes("A bare retry is not available"));
    assert.equal(s.trips, 1);
  });

  it("a success clears the counter completely", () => {
    const s = newStagnationState();
    observeToolCall(s, failing, "boom");
    observeToolCall(s, failing, "boom");
    observeToolCall(s, { toolName: "edit", input: { path: "a.ts" }, isError: false }, undefined);
    assert.equal(observeToolCall(s, failing, "boom").action, "none");
  });

  it("does not count a failure whose result changed, or one with a changed file between", () => {
    const s = newStagnationState();
    const test = (result: string) => ({ toolName: "bash", input: { command: "npm test" }, isError: true, result });
    for (const left of ["5 failing", "4 failing", "3 failing", "2 failing", "1 failing"]) {
      assert.equal(observeToolCall(s, test(left), left).action, "none", "fewer failures each time is progress");
    }
    for (let i = 0; i < 6; i++) {
      assert.equal(observeToolCall(s, test("TypeError"), "TypeError").action, "none");
      observeToolCall(s, { toolName: "edit", input: { path: `${i}.ts` }, isError: false, result: "ok", changedFiles: true }, undefined);
    }
    assert.equal(s.trips, 0);
  });

  it("does not trip on three different failing targets", () => {
    const s = newStagnationState();
    for (const p of ["a.ts", "b.ts", "c.ts"]) {
      assert.equal(observeToolCall(s, { toolName: "edit", input: { path: p }, isError: true }, "x").action, "none");
    }
    assert.equal(s.trips, 0);
  });

  it("gives a grace window after the warning before escalating", () => {
    const s = newStagnationState();
    for (let i = 0; i < 3; i++) observeToolCall(s, failing, "stale anchor");
    // Failures 4 and 5 stay quiet: the model may be part-way through a
    // genuinely different approach that happens to fail once more.
    assert.equal(observeToolCall(s, failing, "stale anchor").action, "none");
    assert.equal(observeToolCall(s, failing, "stale anchor").action, "none");
  });

  it("escalates to stop at twice the threshold", () => {
    const s = newStagnationState();
    for (let i = 0; i < 5; i++) observeToolCall(s, failing, "stale anchor");
    const v = observeToolCall(s, failing, "stale anchor");
    assert.equal(v.action, "stop");
    if (v.action !== "stop") return;
    assert.ok(v.note.includes("handing back to the human"));
    assert.equal(s.stopped, true);
  });

  it("stops exactly once, never in a loop of its own", () => {
    const s = newStagnationState();
    for (let i = 0; i < 10; i++) observeToolCall(s, failing, "stale anchor");
    const after = observeToolCall(s, failing, "stale anchor");
    assert.equal(after.action, "none");
  });

  it("keys a call with no target on its arguments, so only identical calls collide (PR 88 finding 29)", () => {
    const s = newStagnationState();
    const search = (query: string) => ({ toolName: "web_search", input: { query }, isError: true });
    assert.equal(observeToolCall(s, search("a"), "x").action, "none");
    assert.equal(observeToolCall(s, search("b"), "x").action, "none");
    assert.equal(observeToolCall(s, search("c"), "x").action, "none");
    assert.equal(s.trips, 0, "different searches are progress");
    observeToolCall(s, search("a"), "x");
    const third = observeToolCall(s, search("a"), "rate limited");
    assert.equal(third.action, "warn", "the same search failing three times trips");
    assert.match(third.action === "warn" ? third.note : "", /web_search \{"query":"a"\}/);
  });

  it("notes a call that succeeds with the same result three times in a row, and stops at six (PR 88 finding 29)", () => {
    const s = newStagnationState();
    const read = { toolName: "read", input: { path: "a.ts" }, isError: false, result: "same text" };
    assert.equal(observeToolCall(s, read, undefined).action, "none");
    assert.equal(observeToolCall(s, read, undefined).action, "none");
    const third = observeToolCall(s, read, undefined);
    assert.equal(third.action, "warn");
    assert.match(third.action === "warn" ? third.note : "", /returned the same result 3 times in a row/);
    observeToolCall(s, read, undefined);
    observeToolCall(s, read, undefined);
    assert.equal(observeToolCall(s, read, undefined).action, "stop");
  });

  it("does not count a repeat whose result changed, or one with another call between", () => {
    const s = newStagnationState();
    const status = (result: string) => ({ toolName: "bash", input: { command: "git status" }, isError: false, result });
    observeToolCall(s, status("a"), undefined);
    observeToolCall(s, status("b"), undefined);
    assert.equal(observeToolCall(s, status("c"), undefined).action, "none", "a changing result is progress");
    observeToolCall(s, status("c"), undefined);
    observeToolCall(s, { toolName: "edit", input: { path: "x.ts" }, isError: false, result: "ok" }, undefined);
    assert.equal(observeToolCall(s, status("c"), undefined).action, "none", "work in between resets the run");
    assert.equal(s.trips, 0);
  });
});

describe("env resolution", () => {
  it("is on by default and off only on an explicit 0", () => {
    assert.equal(stagnationEnabledFromEnv({} as NodeJS.ProcessEnv), true);
    assert.equal(stagnationEnabledFromEnv({ LYKOS_STAGNATION_BRAKE: "0" } as NodeJS.ProcessEnv), false);
  });

  it("refuses a threshold below 2, which would trip on a first failure", () => {
    assert.equal(stagnationThresholdFromEnv({ LYKOS_STAGNATION_THRESHOLD: "1" } as NodeJS.ProcessEnv), 3);
    assert.equal(stagnationThresholdFromEnv({ LYKOS_STAGNATION_THRESHOLD: "5" } as NodeJS.ProcessEnv), 5);
  });
});

describe("a write repeated with the same result", () => {
  it("is warned about once and then stopped, though each one changes a file", () => {
    const s = newStagnationState();
    const write = { toolName: "write", input: { path: "a.ts", content: "x" }, isError: false, changedFiles: true };
    const actions = Array.from({ length: 12 }, () => observeToolCall(s, write, "Wrote a.ts").action);
    assert.equal(actions.filter((a) => a === "warn").length, 1, actions.join(" "));
    assert.ok(actions.some((a) => a !== "none" && a !== "warn"), actions.join(" "));
  });
});
