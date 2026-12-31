// P24 T324 (#83, D10): `delegate()` from scripts, schema validation, budget exhaustion, and `delegation.max_sessions` FIFO semaphore.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAgentSession } from "@lykos/coding-agent";
import { admit } from "../delegate/ownership.js";
import { openLedgerSync } from "../ledger/use.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

function cmConfig(extra = ""): string {
  return [
    "engine:",
    "  codemode:",
    "    enabled: true",
    "models:",
    "  delegate: parent",
    extra,
    "",
  ].join("\n");
}

function script(code: string) {
  return reply(call("codemode", { code }));
}

const DECISION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    action: { type: "string", enum: ["keep", "migrate"] },
  },
  required: ["id", "action"],
  additionalProperties: false,
};

describe("P24 T324: delegate() from scripts and delegation.max_sessions semaphore", () => {
  it("applies a deterministic rule to clear cases and delegates 3 ambiguous ones; decisions validate against schema", async () => {
    const run = await runScriptedSession({
      config: cmConfig(),
      extra: { subagents: true },
      script: [
        // Parent step 1: script handles 2 clear cases locally and delegates 3 ambiguous ones.
        script(
          [
            'const all = [{ id: "c1", clear: true }, { id: "c2", clear: true }, { id: "a1", clear: false }, { id: "a2", clear: false }, { id: "a3", clear: false }];',
            'const clearDecisions = all.filter((x) => x.clear).map((x) => ({ id: x.id, action: "keep" }));',
            "const ambiguous = all.filter((x) => !x.clear);",
            "const delegated = await tools.delegate({",
            '  specialist: "explore",',
            '  question: "Decide keep or migrate for each ambiguous case.",',
            "  cases: ambiguous,",
            `  schema: ${JSON.stringify(DECISION_SCHEMA)},`,
            "});",
            'return "TOTAL=" + (clearDecisions.length + delegated.length) + "|DEL=" + delegated.map((d) => d.id + ":" + d.action).join(",");',
          ].join("\n"),
        ),
        // Child step (explore specialist): returns valid JSON array of 3 decisions.
        reply(
          say(
            JSON.stringify([
              { id: "a1", action: "migrate" },
              { id: "a2", action: "keep" },
              { id: "a3", action: "migrate" },
            ]),
          ),
        ),
        // Parent step 2: inspect script result and finish.
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /TOTAL=5\|DEL=a1:migrate,a2:keep,a3:migrate/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);

    // Child session is recorded under the parent in the ledger.
    const children = run.query("SELECT id, parent_session_id, agent_role FROM sessions WHERE parent_session_id = ?", run.result.sessionId);
    assert.equal(children.length, 1);
    assert.equal((children[0] as { agent_role: string }).agent_role, "explore");
  });

  it("rejects a decision that fails the schema and applies nothing", async () => {
    const run = await runScriptedSession({
      config: cmConfig(),
      extra: { subagents: true },
      script: [
        script(
          [
            "let applied = false;",
            "try {",
            "  await tools.delegate({",
            '    specialist: "explore",',
            '    question: "Decide keep or migrate.",',
            '    cases: [{ id: "a1" }, { id: "a2" }],',
            `    schema: ${JSON.stringify(DECISION_SCHEMA)},`,
            "  });",
            "  applied = true;",
            '  return "APPLIED";',
            "} catch (err) {",
            '  return "REJECTED:" + applied + ":" + err.message;',
            "}",
          ].join("\n"),
        ),
        // Child returns an invalid action ("delete" not in enum ["keep", "migrate"]).
        reply(
          say(
            JSON.stringify([
              { id: "a1", action: "keep" },
              { id: "a2", action: "delete" },
            ]),
          ),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /REJECTED:false:.*schema validation failed/i);
          assert.match(text, /case\[1\]/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
  });

  it("Promise.all over 6 delegations with delegation.max_sessions: 2 runs at most 2 children at once", async () => {
    let ledgerPathRef = "";
    let maxObservedRunningOwners = 0;
    let childCallbacksRun = 0;

    const childReply = (id: string) => () => {
      childCallbacksRun += 1;
      const ledger = openLedgerSync(ledgerPathRef);
      try {
        const row = ledger.db.prepare("SELECT COUNT(*) as n FROM owners WHERE state = 'running'").get() as { n: number };
        if (row.n > maxObservedRunningOwners) maxObservedRunningOwners = row.n;
      } finally {
        ledger.close();
      }
      return reply(say(JSON.stringify([{ id, action: "keep" }])));
    };

    const run = await runScriptedSession({
      config: cmConfig("delegation:\n  max_sessions: 2\n"),
      extra: { subagents: true },
      setup: (ws) => {
        ledgerPathRef = `${ws}/.lykos/ledger.db`;
      },
      script: [
        // Parent launches 6 concurrent delegate() calls via Promise.all.
        script(
          [
            "const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) =>",
            "  tools.delegate({",
            '    specialist: "explore",',
            '    question: "Classify item " + n,',
            "    cases: [{ id: 'x' + n }],",
            `    schema: ${JSON.stringify(DECISION_SCHEMA)},`,
            "  })",
            "));",
            'return "COUNT=" + results.length + "|OK=" + results.every((r) => r.length === 1);',
          ].join("\n"),
        ),
        // 6 child responses (one per delegated child), each checking live `owners` count in the ledger.
        childReply("x1"),
        childReply("x2"),
        childReply("x3"),
        childReply("x4"),
        childReply("x5"),
        childReply("x6"),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /COUNT=6\|OK=true/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
    assert.equal(childCallbacksRun, 6, "all 6 delegated children ran");
    assert.ok(maxObservedRunningOwners >= 1 && maxObservedRunningOwners <= 2, `expected 1..2 concurrent running owners, observed ${maxObservedRunningOwners}`);
    // After completion, all 6 owner rows are finished (0 running).
    const stillRunning = run.query("SELECT COUNT(*) as n FROM owners WHERE state = 'running'")[0] as { n: number };
    assert.equal(stillRunning.n, 0);
  });
});

describe("a fan-out from a session that holds a delegation.max_sessions slot itself", () => {
  /** Takes the slot `lykos run` and the MCP server take for the parent before it starts. */
  const holdParentSlot = (ws: string, projectCap: number): string => {
    const path = `${ws}/.lykos/ledger.db`;
    const ledger = openLedgerSync(path);
    try {
      assert.deepEqual(admit(ledger, { sessionId: "the-parent", owner: "run", specialist: "general", projectCap }), { ok: true });
    } finally {
      ledger.close();
    }
    return path;
  };

  it("runs all 6 agents at a cap of 4, never more than 4 sessions at once", { timeout: 120_000 }, async () => {
    let ledgerPath = "";
    let maxRunning = 0;
    const childReply = () => {
      const ledger = openLedgerSync(ledgerPath);
      try {
        const row = ledger.db.prepare("SELECT COUNT(*) as n FROM owners WHERE state = 'running'").get() as { n: number };
        maxRunning = Math.max(maxRunning, row.n);
      } finally {
        ledger.close();
      }
      return reply(say("child answer"));
    };
    const run = await runScriptedSession({
      config: cmConfig("delegation:\n  max_sessions: 4\n"),
      extra: { subagents: true },
      setup: (ws) => {
        ledgerPath = holdParentSlot(ws, 4);
      },
      script: [
        script(
          [
            "const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) =>",
            '  tools.agent({ description: "item " + n, prompt: "Answer for item " + n })));',
            'return "ANSWERED=" + answers.filter((a) => a.includes("child answer")).length;',
          ].join("\n"),
        ),
        ...Array.from({ length: 6 }, () => childReply),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /ANSWERED=6/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
    assert.ok(maxRunning >= 2 && maxRunning <= 4, `expected 2..4 running owners, observed ${maxRunning}`);
    assert.deepEqual(run.query("SELECT session_id FROM owners WHERE state = 'running'"), [{ session_id: "the-parent" }]);
  });

  it("refuses every agent, and never hangs, when no running child can free a slot", { timeout: 120_000 }, async () => {
    const run = await runScriptedSession({
      config: cmConfig("delegation:\n  max_sessions: 1\n"),
      extra: { subagents: true },
      setup: (ws) => {
        holdParentSlot(ws, 1);
      },
      script: [
        script(
          [
            "const settled = await Promise.allSettled([1, 2, 3].map((n) =>",
            '  tools.agent({ description: "item " + n, prompt: "Answer for item " + n })));',
            'return settled.map((s) => s.status + ":" + (s.reason?.message ?? "")).join("|");',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.equal(text.match(/rejected:/g)?.length, 3, text);
          assert.match(text, /delegation\.max_sessions \(1\) reached; running sessions: the-parent/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
  });
});

describe("P24 T324: budget exhaustion inside script", () => {
  it("when task spend already exceeds budget.per_run_usd, delegate rejects and the script catches it and continues", async () => {
    let seeded = false;
    let ledgerPathRef = "";
    const seedOnParentBoot: typeof createAgentSession = async (opts) => {
      const res = await createAgentSession(opts);
      if (!seeded && ledgerPathRef) {
        seeded = true;
        const origPrompt = res.session.prompt.bind(res.session);
        res.session.prompt = (async (...args: Parameters<typeof origPrompt>) => {
          // Record a $0.05 call under this parent session so the run cap trips on $0.01 cap.
          const ledger = openLedgerSync(ledgerPathRef);
          try {
            ledger.recordCall({
              sessionId: res.session.sessionId,
              agent: "worker",
              provider: "deepseek",
              model: "deepseek-v4-flash",
              tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
            });
            ledger.db.prepare("UPDATE calls SET cost_usd = 0.05 WHERE session_id = ?").run(res.session.sessionId);
          } finally {
            ledger.close();
          }
          return await origPrompt(...args);
        }) as typeof res.session.prompt;
      }
      return res;
    };

    const run = await runScriptedSession({
      config: cmConfig("budget:\n  per_run_usd: 0.01\n"),
      extra: {
        subagents: true,
        bootDeps: { createSession: seedOnParentBoot },
      },
      setup: (ws) => {
        ledgerPathRef = `${ws}/.lykos/ledger.db`;
      },
      script: [
        script(
          [
            "let caught = '';",
            "try {",
            "  await tools.delegate({",
            '    specialist: "explore",',
            '    question: "Decide.",',
            '    cases: [{ id: "a1" }],',
            `    schema: ${JSON.stringify(DECISION_SCHEMA)},`,
            "  });",
            "} catch (err) {",
            "  caught = err.message;",
            "}",
            'return "SCRIPT_CONTINUED:" + caught;',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /SCRIPT_CONTINUED:.*blocked.*per-run spend cap/i);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
  });
});
