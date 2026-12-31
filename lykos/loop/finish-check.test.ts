// The finish check (ADR-0069): the decision as a pure function, then the real headless session against a scripted model.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { call, mounted, reply, runScriptedSession, say, type ModelContext, type ScriptedSessionOptions } from "../cli/scripted-session.js";
import { finishCheckMessage, wantsFinishCheck, type FinishedCall } from "./finish-check.js";

const wants = (toolCalls: FinishedCall[], over: { enabled?: boolean; treeChanged?: boolean } = {}): boolean =>
  wantsFinishCheck({ enabled: true, treeChanged: false, toolCalls, ...over });

describe("wantsFinishCheck", () => {
  it("asks after an edit, a command that may write, and a change no call of this session shows", () => {
    assert.equal(wants([{ name: "write", args: { path: "a" }, state: "ok" }]), true);
    assert.equal(wants([{ name: "bash", args: { command: "make install" }, state: "ok" }]), true);
    assert.equal(wants([{ name: "bash", args: { command: "make install" }, state: "error" }]), true, "a failed command may have written first");
    assert.equal(wants([{ name: "tool_call", args: { name: "ast_edit", arguments: { path: "a" } }, state: "ok" }]), true);
    assert.equal(wants([], { treeChanged: true }), true, "a subagent's edit");
  });

  it("does not ask when nothing was changed, when it is off, or when the session gave up", () => {
    assert.equal(wants([]), false);
    assert.equal(wants([{ name: "read", args: { path: "a" }, state: "ok" }, { name: "bash", args: { command: "ls -la" }, state: "ok" }]), false);
    assert.equal(wants([{ name: "write", args: { path: "a" }, state: "error" }]), false, "a refused edit");
    assert.equal(wants([{ name: "write", args: { path: "a" }, state: "ok" }], { enabled: false }), false);
    assert.equal(wants([{ name: "write", args: { path: "a" }, state: "ok" }, { name: "give_up", args: { question: "?" }, state: "ok" }], { treeChanged: true }), false);
  });
});

/** The suite's environment turns the check off (scripts/test-env.mjs): here the default decides. */
const DEFAULT_ENV = { LYKOS_FINISH_CHECK: undefined };
const QUIET = "feedback:\n  enabled: false\ngate:\n  enabled: false\n";
const HEADLESS: NonNullable<ScriptedSessionOptions["extra"]> = { delegated: true, trustSource: "stored" };
const asked = (sent: readonly ModelContext[]): number => sent.filter((c) => JSON.stringify(c.messages.at(-1)).includes("Before you finish, test your work")).length;

describe("a headless session's finish check", () => {
  it("is asked once with the task, and the answer after it is the session's", async () => {
    const run = await runScriptedSession({
      config: QUIET,
      env: DEFAULT_ENV,
      extra: HEADLESS,
      prompt: "Write two lines to b.txt",
      script: [
        reply(call("write", { path: "b.txt", content: "one\n" })),
        reply(say("done")),
        (ctx) => {
          assert.ok(JSON.stringify(ctx.messages.at(-1)).includes("Write two lines to b.txt"), "the task is in the message");
          return reply(call("write", { path: "b.txt", content: "one\ntwo\n" }));
        },
        reply(say("b.txt has two lines")),
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
    assert.equal(asked(run.sent), 1, "asked once, though it wrote again");
    assert.equal(run.result.status === "ok" ? run.result.text : "", "b.txt has two lines");
    assert.equal(run.file("b.txt"), "one\ntwo\n");
  });

  it("is asked when only a subagent changed something, and the subagent is not asked", async () => {
    const run = await runScriptedSession({
      config: QUIET,
      env: DEFAULT_ENV,
      extra: { ...HEADLESS, interactionMode: "full-access" },
      prompt: "ROOT",
      script: [
        reply(mounted("agent", { prompt: "WRITE", description: "w", subagent_type: "general" })),
        reply(call("write", { path: "b.txt", content: "one\n" })),
        reply(say("written")),
        reply(say("done")),
        reply(say("checked")),
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.file("b.txt"), "one\n");
    assert.equal(asked(run.sent), 1);
    assert.equal(run.result.status === "ok" ? run.result.text : "", "checked");
  });

  it("is not asked of a run that changed nothing, of a read-only one, of one a person runs, or when it is off", async () => {
    const edit = [reply(call("write", { path: "b.txt", content: "one\n" })), reply(say("done"))];
    const cases: [string, Partial<ScriptedSessionOptions>][] = [
      ["changed nothing", { extra: HEADLESS, script: [reply(call("read", { path: "a.txt" })), reply(say("done"))] }],
      ["read-only", { extra: { ...HEADLESS, readOnly: true }, script: [reply(call("bash", { command: "ls" })), reply(say("done"))] }],
      ["not headless", { script: edit }],
      ["off in the config", { extra: HEADLESS, config: `${QUIET}  finish_check: false\n`, script: edit }],
      ["off in the environment", { extra: HEADLESS, env: { LYKOS_FINISH_CHECK: "off" }, script: edit }],
    ];
    for (const [name, over] of cases) {
      const run = await runScriptedSession({ config: QUIET, files: { "a.txt": "a\n" }, env: DEFAULT_ENV, script: [], ...over });
      assert.equal(run.result.status, "ok", `${name}: ${JSON.stringify(run.result)}`);
      assert.equal(run.modelCalls, 2, name);
    }
  });
});

it("the message quotes the task whole", () => {
  assert.match(finishCheckMessage("  line one\nline two\n"), /<task>\nline one\nline two\n<\/task>/);
});
