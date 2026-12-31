// Subagents by default, levels of them, background ones, messages to them, answers of a fixed shape, and a script's
// journal of them: real sessions on a scripted model that answers by what each session was asked.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../config/load.js";
import type { SessionProgressEvent } from "../session/progress-events.js";
import { AgentJournal, agentJournalPath, journaledScript } from "../tools/agent-journal.js";
import type { ChildRunOutcome, ChildRunRequest, SpawnContext } from "../tools/spawn.js";
import { call, lastToolResult, mounted, reply, runScriptedSession, say, toolResults, type ModelContext, type ScriptedReply, type ScriptStep } from "./scripted-session.js";

const CONFIG = "models:\n  delegate: parent\n";

const userTexts = (ctx: ModelContext): string[] =>
  ctx.messages
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : (m.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("\n")));

/** One script for every session in the tree: each answers by the task it was given. */
function route(steps: number, answer: (task: string, ctx: ModelContext) => ScriptedReply): ScriptStep[] {
  return Array.from({ length: steps }, () => ((ctx: ModelContext) => answer(userTexts(ctx).join("\n---\n"), ctx)));
}

const agent = (prompt: string, more: Record<string, unknown> = {}) => mounted("agent", { prompt, description: prompt.slice(0, 20), ...more });

describe("subagents are on by default, to delegation.subagent_depth levels", () => {
  it("a subagent starts its own, and that one is told it is at the limit", async () => {
    const seen: string[] = [];
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      script: route(12, (task, ctx) => {
        const results = toolResults(ctx);
        if (task.includes("LEVEL2")) {
          if (results.length === 0) return reply(agent("LEVEL3", { subagent_type: "general" }));
          seen.push(results[0]!.text);
          return reply(say("two"));
        }
        if (task.includes("LEVEL1")) return results.length === 0 ? reply(agent("LEVEL2", { subagent_type: "general" })) : reply(say(`one+${results[0]!.text}`));
        return results.length === 0 ? reply(agent("LEVEL1", { subagent_type: "general" })) : reply(say(results[0]!.text));
      }),
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(run.result.status === "ok" ? (run.result.text ?? "") : "", /one\+[\s\S]*two/);
    assert.match(seen[0]!, /cannot start subagents: it is at the level limit \(delegation\.subagent_depth\)/);
    const rows = run.query<{ id: string; parent_session_id: string | null; task_id: string }>("SELECT id, parent_session_id, task_id FROM sessions");
    assert.equal(rows.length, 3);
    const child = rows.find((r) => r.parent_session_id === run.sessionId)!;
    assert.ok(rows.some((r) => r.parent_session_id === child.id), "the grandchild hangs under the child");
    assert.equal(new Set(rows.map((r) => r.task_id)).size, 1, "one task");
  });

  for (const [name, extra, config] of [
    ["delegation.subagent_depth: 0", {}, `${CONFIG}delegation:\n  subagent_depth: 0\n`],
    ["--no-subagents", { subagents: false }, CONFIG],
  ] as const) {
    it(`${name} switches them off`, async () => {
      const run = await runScriptedSession({
        config,
        extra,
        script: [reply(agent("X")), (ctx) => (assert.match(lastToolResult(ctx).text, /cannot start subagents/), reply(say("alone")))],
      });
      assert.equal(run.result.status, "ok", JSON.stringify(run.result));
      assert.equal(run.query("SELECT id FROM sessions").length, 1);
    });
  }

  it("a tool the project removes is refused to the session and to its subagents, the mounted ones too", async () => {
    const refusals: string[] = [];
    const github = mounted("github", { op: "search_code", query: "q" });
    const run = await runScriptedSession({
      config: `${CONFIG}tools_remove: [github]\n`,
      prompt: "ROOT",
      script: route(6, (task, ctx) => {
        const results = toolResults(ctx);
        if (results.length === 0) return reply(github);
        if (results.length === 1) refusals.push(results[0]!.text);
        if (task.includes("CHILD") || results.length === 2) return reply(say("end"));
        return reply(agent("CHILD", { subagent_type: "general" }));
      }),
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(refusals.length, 2, "the session and its subagent");
    for (const text of refusals) assert.match(text, /does not allow github/);
  });

  it("a read-only session has agent on the wire and may start only read-only ones", async () => {
    const refusals: string[] = [];
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      extra: { specialist: "explore", readOnly: true, delegated: true },
      script: route(8, (task, ctx) => {
        if (task.includes("LOOK")) return reply(say("seen"));
        const results = toolResults(ctx);
        if (results.length === 0) {
          assert.ok(ctx.tools?.some((t) => t.name === "agent"), "agent is on the wire");
          return reply(call("agent", { prompt: "WRITE", description: "w", subagent_type: "general" }));
        }
        if (results.length === 1) {
          refusals.push(results[0]!.text);
          return reply(call("agent", { prompt: "LOOK", description: "l" }));
        }
        return reply(say(results[1]!.text));
      }),
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(refusals[0]!, /read-only, so its subagents must be/);
    assert.match(run.result.status === "ok" ? (run.result.text ?? "") : "", /seen/);
  });

  it("a cap full of parents refuses one waiting subagent instead of hanging", async () => {
    const run = await runScriptedSession({
      config: `${CONFIG}delegation:\n  max_sessions: 2\n`,
      prompt: "ROOT",
      script: route(20, (task, ctx) => {
        const results = toolResults(ctx);
        if (task.includes("LEAF")) return reply(say("leaf"));
        if (task.includes("PARENT")) return results.length === 0 ? reply(agent(`LEAF ${task}`, { subagent_type: "general" })) : reply(say(results[0]!.text));
        return results.length === 0
          ? reply(agent("PARENT a", { subagent_type: "general" }), agent("PARENT b", { subagent_type: "general" }))
          : reply(say(results.map((r) => r.text).join("\n")));
      }),
    });
    const text = run.result.status === "ok" ? (run.result.text ?? "") : JSON.stringify(run.result);
    assert.match(text, /no slot can come free while this waits/);
    assert.match(text, /\bleaf\b/, "the other parent's subagent then ran");
  });
});

describe("agent: background, messages, schema, effort", () => {
  it("a background subagent returns at once and its answer arrives by itself", async () => {
    let parentWentOn = false;
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      files: { "a.txt": "a\n" },
      script: route(200, (task, ctx) => {
        // It works until its parent has gone on without it.
        if (task.startsWith("SLOW")) return parentWentOn ? reply(say("slow answer")) : reply(call("read", { path: "a.txt" }));
        if (task.includes("slow answer")) return reply(say(`got: ${userTexts(ctx).at(-1)}`));
        const results = toolResults(ctx);
        if (results.length === 0) return reply(agent("SLOW", { background: true }));
        assert.match(results[0]!.text, /runs in the background as job-/);
        parentWentOn = true;
        return reply(say("going on"));
      }),
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(run.result.status === "ok" ? (run.result.text ?? "") : "", /got: background subagent [\s\S]*slow answer/);
  });

  it("session_id goes on with a finished subagent, which remembers", async () => {
    let id = "";
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      script: route(8, (task, ctx) => {
        const last = userTexts(ctx).at(-1)!;
        if (last === "SECOND") return reply(say(`remembers: ${JSON.stringify(ctx.messages).includes("FIRST")}`));
        if (last === "FIRST") return reply(say("one"));
        const results = toolResults(ctx);
        if (results.length === 0) return reply(agent("FIRST"));
        if (results.length === 1) {
          id = /subagent (\S+) /.exec(results[0]!.text)![1]!;
          return reply(agent("SECOND", { session_id: id }));
        }
        void task;
        return reply(say(results[1]!.text));
      }),
    });
    const text = run.result.status === "ok" ? (run.result.text ?? "") : JSON.stringify(run.result);
    assert.match(text, /remembers: true/);
    assert.ok(text.includes(id), "the same session went on");
    assert.equal(run.query("SELECT id FROM sessions WHERE parent_session_id IS NOT NULL").length, 1);
  });

  it("session_id reaches a running subagent at its next step, and refuses another session's", async () => {
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      files: { "a.txt": "a\n" },
      script: route(200, (task, ctx) => {
        if (task.startsWith("WORK")) return task.includes("CHANGED PLAN") ? reply(say("follows the changed plan")) : reply(call("read", { path: "a.txt" }));
        const results = toolResults(ctx);
        if (results.length === 0) return reply(agent("WORK", { background: true }));
        const id = /subagent (\S+) runs/.exec(results[0]!.text)![1]!;
        if (results.length === 1) return reply(agent("CHANGED PLAN", { session_id: id }));
        if (results.length === 2) {
          assert.match(results[1]!.text, /is running and reads this at its next step/);
          return reply(agent("X", { session_id: "someone-else" }));
        }
        assert.match(results[2]!.text, /no subagent session someone-else/);
        // The answer comes with a tool result or as a message of its own, whichever is next.
        return reply(say(JSON.stringify(ctx.messages).includes("follows the changed plan") ? "heard" : "waiting"));
      }),
    });
    assert.equal(run.result.status === "ok" ? run.result.text : JSON.stringify(run.result), "heard");
  });

  it("session_id wakes a subagent that waits for its own background job", async () => {
    let parked = false;
    let told = false;
    const until = async (what: () => boolean): Promise<void> => {
      for (const end = Date.now() + 20_000; !what(); await sleep(50)) assert.ok(Date.now() < end, "it was not woken");
    };
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      script: Array.from({ length: 12 }, () => async (ctx: ModelContext): Promise<ScriptedReply> => {
        const task = userTexts(ctx).join("\n---\n");
        const results = toolResults(ctx);
        // Its job ends only once it has read the message, so waiting for the job would never end.
        if (task.startsWith("DEEP")) {
          await until(() => told);
          return reply(say("deep done"));
        }
        if (task.startsWith("WORK")) {
          told ||= task.includes("CHANGED PLAN");
          if (told) return reply(say("follows the changed plan"));
          if (results.length === 0) return reply(agent("DEEP", { background: true }));
          parked = true;
          return reply(say("parked"));
        }
        if (results.length === 0) return reply(agent("WORK", { background: true, subagent_type: "general" }));
        if (results.length === 1) {
          await until(() => parked);
          // Its turn is over a moment after its last words, and then it waits.
          await sleep(1500);
          return reply(agent("CHANGED PLAN", { session_id: /subagent (\S+) runs/.exec(results[0]!.text)![1]! }));
        }
        return reply(say(JSON.stringify(ctx.messages).includes("follows the changed plan") ? "heard" : "waiting"));
      }),
    });
    assert.equal(run.result.status === "ok" ? run.result.text : JSON.stringify(run.result), "heard");
  });

  it("a subagent sent on another turn is stopped by its tree's budget, not its own", async () => {
    const { resolved } = loadConfig({ cwd: mkdtempSync(join(tmpdir(), "lykos-tree-budget-")) });
    const spawnRoot = {
      config: { ...resolved, budget: { ...resolved.budget, per_run_usd: 0.1 } },
      liveSpend: () => ({ ownUsd: 0.2, runUsd: 0.2, todayUsd: 0 }),
    } as unknown as SpawnContext;
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      extra: { spawnRoot, followUp: () => "again" },
      script: [reply(say("first"))],
    });
    assert.match(run.result.status === "error" ? run.result.message : JSON.stringify(run.result), /per-run spend cap reached: \$0\.20.* cap/);
  });

  it("schema: a wrong answer is sent back to the same subagent, and a script gets the value", async () => {
    const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
    let asked = 0;
    const run = await runScriptedSession({
      config: `${CONFIG}engine:\n  codemode:\n    enabled: true\n`,
      prompt: "ROOT",
      script: route(8, (task, ctx) => {
        if (task.startsWith("COUNT")) {
          asked += 1;
          if (asked === 1) return reply(say("it is seven"));
          assert.match(task, /was not accepted: it is not JSON/);
          return reply(say('```json\n{"n": 7}\n```'));
        }
        const results = toolResults(ctx);
        if (results.length > 0) return reply(say(results[0]!.text));
        return reply(call("codemode", { code: `const r = await tools.agent({ prompt: "COUNT", description: "count", schema: ${JSON.stringify(schema)} }); return "N=" + (r.n + 1);` }));
      }),
    });
    assert.match(run.result.status === "ok" ? (run.result.text ?? "") : JSON.stringify(run.result), /N=8/);
    assert.equal(asked, 2);
    assert.equal(run.query("SELECT id FROM sessions WHERE parent_session_id IS NOT NULL").length, 1, "one subagent, asked twice");
  });

  it("schema: an answer still wrong after the retries is an error that shows it", async () => {
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      script: route(8, (task, ctx) => {
        if (task.startsWith("COUNT")) return reply(say("seven"));
        const results = toolResults(ctx);
        if (results.length === 0) return reply(agent("COUNT", { schema: { type: "number" }, retries: 1 }));
        assert.equal(results[0]!.isError, true);
        return reply(say(results[0]!.text));
      }),
    });
    assert.match(run.result.status === "ok" ? (run.result.text ?? "") : "", /it is not JSON[\s\S]*Its answer:\nseven/);
  });

  it("onEvent hears the whole tree", async () => {
    const events: SessionProgressEvent[] = [];
    const run = await runScriptedSession({
      config: CONFIG,
      prompt: "ROOT",
      extra: { onEvent: (e) => events.push(e) },
      script: route(6, (task, ctx) => (task.startsWith("KID") ? reply(say("kid says")) : toolResults(ctx).length === 0 ? reply(agent("KID")) : reply(say("done")))),
    });
    assert.equal(run.result.status, "ok");
    const kid = events.find((e) => e.type === "subagent_start")!;
    assert.ok(kid.type === "subagent_start" && kid.parent === run.sessionId && kid.specialist === "explore");
    assert.ok(events.some((e) => e.type === "text" && e.session === kid.session && e.text === "kid says"));
    assert.ok(events.some((e) => e.type === "subagent_end" && e.session === kid.session && e.status === "done"));
    assert.ok(events.some((e) => e.type === "tool_start" && e.session === run.sessionId));
  });
});

describe("a delegated session's test command and a script's stand-in model", () => {
  it("a delegated session runs exactly the test command its caller gave, and is verified with it", async () => {
    const run = await runScriptedSession({
      config: CONFIG,
      files: { "check.js": "console.log('checked')\n", "other.js": "console.log('other')\n" },
      autoApprove: false,
      extra: { delegated: true, interactionMode: "auto", trustSource: "flag", verifyCommand: "node check.js" },
      script: [
        reply(call("bash", { command: "node check.js" })),
        (ctx) => {
          const ran = lastToolResult(ctx);
          assert.equal(ran.isError, false, ran.text);
          assert.match(ran.text, /checked/);
          return reply(call("bash", { command: "node other.js" }));
        },
        (ctx) => (assert.equal(lastToolResult(ctx).isError, true), reply(say("done"))),
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
  });

  it("subagents of a stand-in model take the model the session would have had", async () => {
    const run = await runScriptedSession({
      config: "models:\n  default: faux/scripted-2\n  delegate: parent\n",
      prompt: "ROOT",
      extra: { standInModel: true },
      script: route(6, (task, ctx) => (task.startsWith("KID") ? reply(say("kid")) : toolResults(ctx).length === 0 ? reply(agent("KID")) : reply(say("done")))),
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    const models = run.query<{ model: string }>("SELECT DISTINCT c.model FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.parent_session_id IS NOT NULL");
    assert.deepEqual(models, [{ model: "scripted-2" }]);
  });
});

describe("a script's journal of its subagents", () => {
  const request = (prompt: string): ChildRunRequest => ({ prompt, description: "d", role: "explore" });
  const finished = (sessionId: string): ChildRunOutcome => ({ status: "finished", sessionId, role: "explore", text: `answer of ${sessionId}` });

  it("a second run answers finished calls from the record, goes on with interrupted ones and starts failed ones anew", async () => {
    const ledgerPath = join(mkdtempSync(join(tmpdir(), "lykos-journal-")), "ledger.db");
    const path = agentJournalPath(ledgerPath, "s1");
    const first = new AgentJournal(path);
    first.recordScript("return 1", "general");
    await first.run(request("a"), async (r) => finished(r.sessionId!));
    await first.run(request("a"), async (r) => finished(r.sessionId!));
    await first.run(request("bad"), async () => ({ status: "error", message: "boom", details: {} }));
    let cut = "";
    void first.run(request("cut"), (r) => ((cut = r.sessionId!), new Promise(() => {})));

    const started: ChildRunRequest[] = [];
    const second = new AgentJournal(path);
    const start = async (r: ChildRunRequest): Promise<ChildRunOutcome> => (started.push(r), finished(r.continues ?? r.sessionId!));
    const one = await second.run(request("a"), start);
    const two = await second.run(request("a"), start);
    assert.equal(started.length, 0, "both finished calls came from the record");
    assert.notDeepEqual(one, two, "two equal calls are two calls");
    await second.run(request("bad"), start);
    assert.equal(started[0]!.continues, undefined);
    await second.run(request("cut"), start);
    assert.equal(started[1]!.continues, cut);
    assert.equal(started[1]!.interrupted, true);
    assert.deepEqual(journaledScript(ledgerPath, "s1"), { kind: "script", code: "return 1", specialist: "general" });
    assert.equal(journaledScript(ledgerPath, "s2"), undefined);
  });

  it("starts no second subagent beside one it may not go on with yet, and does so when that one never had a session", async () => {
    const path = agentJournalPath(join(mkdtempSync(join(tmpdir(), "lykos-journal-")), "ledger.db"), "s1");
    void new AgentJournal(path).run(request("cut"), () => new Promise(() => {}));
    const started: ChildRunRequest[] = [];
    const refuse = (lost: boolean) => async (r: ChildRunRequest): Promise<ChildRunOutcome> => {
      started.push(r);
      if (r.continues === undefined) return finished(r.sessionId!);
      return { status: "refused", message: "still running", details: {}, ...(lost ? { lost: true as const } : {}) };
    };
    assert.equal((await new AgentJournal(path).run(request("cut"), refuse(false))).status, "refused");
    assert.equal(started.length, 1, "no second one");
    assert.equal((await new AgentJournal(path).run(request("cut"), refuse(true))).status, "finished");
    assert.deepEqual(started.map((r) => r.continues !== undefined), [true, true, false], "the refusal left it to go on with");
  });

  it("an answer its caller cannot use is not kept: the next run asks anew", async () => {
    const path = agentJournalPath(join(mkdtempSync(join(tmpdir(), "lykos-journal-")), "ledger.db"), "s1");
    const picky: ChildRunRequest = { ...request("a"), accepts: (answer) => answer.startsWith("{") };
    await new AgentJournal(path).run(picky, async (r) => finished(r.sessionId!));
    let ran = 0;
    const good = async (r: ChildRunRequest): Promise<ChildRunOutcome> => (ran++, { status: "finished", sessionId: r.sessionId!, role: "explore", text: "{}" });
    await new AgentJournal(path).run(picky, good);
    await new AgentJournal(path).run(picky, good);
    assert.equal(ran, 1, "asked again once, then answered from the record");
  });
});
