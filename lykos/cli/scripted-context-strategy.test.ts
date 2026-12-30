// P4 T150: the context strategy and `lykos-continuation`, proven through the
// scripted-model session (T142's seam). What is checked is what a person could
// observe — the ledger's session rows, what the model was sent, what the session
// printed — never which function ran.
//
// Every scenario sets `compaction.threshold` far below what the first request
// already uses, so continuation's threshold is crossed on the first turn. The
// only thing that differs between them is `context_strategy`, which is the
// point: exactly one strategy runs, and only `continue` acts on the crossing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoApproveGate, type ApprovalDecision, type ApprovalRequest } from "../gate/approval.js";
import { rememberMode } from "../gate/permissions.js";
import { openLedgerSync } from "../ledger/use.js";
import { runResume } from "./resume.js";
import { runInteractiveStandaloneSession, type LineSource } from "../session/interactive.js";
import { runStandaloneTask } from "../session/session.js";
import { call, reply, runScriptedSession, say, SCRIPTED_MODEL, scriptedWorld, type ScriptedSession, type ScriptedSessionOptions } from "./scripted-session.js";

/** One turn that opens a two-item list and changes a file — continuation's preconditions — then a finish. */
const TURN_ONE = reply(
  call("todo", { add: [{ text: "write a.txt" }, { text: "write b.txt" }] }),
  call("write", { path: "a.txt", content: "a\n" }),
);

function config(strategy: string | undefined, extra = ""): string {
  return `${strategy !== undefined ? `context_strategy: ${strategy}\n` : ""}compaction:\n  threshold: 0.001\n${extra}`;
}

/** Runs a scripted session, returning what it wrote to stderr alongside it. */
async function withStderr(opts: ScriptedSessionOptions): Promise<{ run: ScriptedSession; stderr: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderr += String(chunk);
    return (original as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    return { run: await runScriptedSession(opts), stderr };
  } finally {
    process.stderr.write = original;
  }
}

function sessions(run: ScriptedSession): Array<{ id: string; resumed_from: string | null; continuations_used: number | null }> {
  return run.query(`SELECT id, resumed_from, continuations_used FROM sessions ORDER BY started_utc, rowid`);
}

function firstUserText(context: { messages: Array<{ role: string; content: unknown }> }): string {
  const user = context.messages.find((m) => m.role === "user");
  if (user === undefined) return "";
  if (typeof user.content === "string") return user.content;
  return (user.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("");
}

describe("context strategy (T150)", () => {
  it("continue: lykos-continuation stops the session at the boundary and a successor starts from disk", async () => {
    const { run, stderr } = await withStderr({
      files: { "package.json": "{}\n" },
      config: config("continue"),
      // Turn one crosses the threshold; the successor finishes the list.
      script: [TURN_ONE, reply(call("write", { path: "b.txt", content: "b\n" }), call("todo", { done: [1, 2] })), reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0);
    assert.doesNotMatch(stderr, /context_strategy/, "an active strategy prints no fallback note");
    assert.match(stderr, /context boundary reached; starting continuation 1\/1/);

    const rows = sessions(run);
    assert.equal(rows.length, 2, "the boundary was crossed into exactly one successor");
    const [first, second] = rows as [(typeof rows)[0], (typeof rows)[0]];
    assert.equal(second.resumed_from, first.id);
    assert.equal(second.continuations_used, 1);
    // The predecessor stopped after one model call: the abort landed before a second request.
    assert.equal(run.sent.length, 3);
    assert.match(firstUserText(run.sent[1]!), /Continue the unfinished task after context boundary 1/);
    assert.match(firstUserText(run.sent[1]!), /write b\.txt/, "the successor reads the open item from the persisted list");
    assert.equal(run.file("a.txt"), "a\n");
    assert.equal(run.file("b.txt"), "b\n");
  });

  it("engine: the same crossing leaves Engine in charge — no stop, no successor", async () => {
    const { run, stderr } = await withStderr({
      files: { "package.json": "{}\n" },
      config: config("engine"),
      script: [TURN_ONE, reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(run.unusedSteps, 0, "the session ran on past the threshold");
    assert.equal(run.sent.length, 2);
    assert.equal(sessions(run).length, 1);
    assert.equal(sessions(run)[0]!.resumed_from, null);
    assert.doesNotMatch(stderr, /context_strategy|context boundary/);
  });

  it("the default is self-compact (T152: built), active and silent, with continuation not running beside it", async () => {
    const { run, stderr } = await withStderr({
      files: { "package.json": "{}\n" },
      config: config(undefined),
      script: [TURN_ONE, reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.doesNotMatch(stderr, /context_strategy|context boundary/, "the active strategy prints no fallback note");
    assert.equal(run.unusedSteps, 0);
    assert.equal(sessions(run).length, 1, "continuation did not run alongside it");
  });

  it("continue without its extension declared falls back to engine and says so", async () => {
    const { run, stderr } = await withStderr({
      files: { "package.json": "{}\n" },
      config: config("continue", "extensions: []\n"),
      script: [TURN_ONE, reply(say("done"))],
    });
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(stderr, /needs the lykos-continuation extension, which is not declared/);
    assert.equal(run.unusedSteps, 0);
    assert.equal(sessions(run).length, 1);
  });
});

/** A source the engine server's shape: lines as typed, closed when a loop ends, and open again for a successor. */
class ReopenableLines implements LineSource {
  private closed = false;
  reopened = 0;
  constructor(private readonly lines: string[]) {}
  async next(): Promise<string | null> {
    if (this.closed) return null;
    return this.lines.shift() ?? null;
  }
  close(): void {
    this.closed = true;
  }
  reopen(): void {
    this.closed = false;
    this.reopened += 1;
  }
}

describe("an interactive continuation keeps a source that can be read again (the engine server's)", () => {
  it("the successor reads what is typed next from the same source, and asks the same gate", { timeout: 90_000 }, async () => {
    const world = await scriptedWorld({
      files: { "package.json": "{}\n" },
      config: config("continue"),
      script: [
        TURN_ONE,
        reply(call("write", { path: "b.txt", content: "b\n" }), call("todo", { done: [1, 2] })),
        reply(say("done")),
        reply(say("answered after the continuation")),
      ],
    });
    const lines = new ReopenableLines(["write a.txt and b.txt", "and now?", "/exit"]);
    let asked = 0;
    class CountingGate extends AutoApproveGate {
      override request(req: ApprovalRequest): Promise<ApprovalDecision> {
        asked += 1;
        return super.request(req);
      }
    }
    const counting = new CountingGate();
    const result = await runInteractiveStandaloneSession({
      workspace: world.workspace,
      ledgerPath: world.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [world.provider],
      lineSource: lines,
      approvalGate: counting,
      askOutcome: false,
    });
    world.check();
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(world.unusedSteps(), 0, "the successor read the next line from the same source");
    assert.ok(lines.reopened >= 1);
    assert.ok(asked >= 2, `the successor's write asked the same gate (${asked} checks)`);
    assert.equal(readFileSync(join(world.workspace, "b.txt"), "utf8").replace(/\r\n/g, "\n"), "b\n");
  });

  it("the successor is in the mode /mode switched to, not the one the session started in", { timeout: 90_000 }, async () => {
    const world = await scriptedWorld({
      files: { "package.json": "{}\n" },
      config: config("continue"),
      script: [
        TURN_ONE,
        reply(call("write", { path: "b.txt", content: "b\n" }), call("todo", { done: [1, 2] })),
        reply(say("done")),
        reply(say("answered after the continuation")),
      ],
    });
    const permissionsPath = join(mkdtempSync(join(tmpdir(), "lykos-continue-mode-")), "permissions.json");
    // The project's mode changes once the session has booted, as `/mode` or `/permissions` from another tab changes it.
    class SwitchingLines extends ReopenableLines {
      private switched = false;
      override next(): Promise<string | null> {
        if (!this.switched) {
          this.switched = true;
          const file = JSON.parse(readFileSync(permissionsPath, "utf8")) as { projects: Record<string, unknown> };
          for (const id of Object.keys(file.projects)) rememberMode(id, "manual", { permissionsPath });
        }
        return super.next();
      }
    }
    const result = await runInteractiveStandaloneSession({
      workspace: world.workspace,
      ledgerPath: world.ledgerPath,
      model: SCRIPTED_MODEL,
      nativeProviders: [world.provider],
      lineSource: new SwitchingLines(["write a.txt and b.txt", "and now?", "/exit"]),
      approvalGate: { request: async () => "allow" as const },
      mode: "full-access",
      interactionModes: true,
      permissionsOpts: { permissionsPath },
      askOutcome: false,
    });
    world.check();
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(world.unusedSteps(), 0, "the continuation ran");
    const modes = [...readFileSync(permissionsPath, "utf8").matchAll(/"mode":\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(modes, ["manual"], "the successor did not put the starting mode back");
  });

  for (const when of ["before the successor boots", "while the successor boots"] as const) {
    it(`a tab closed ${when} sends no continuation prompt`, { timeout: 90_000 }, async () => {
      const world = await scriptedWorld({
        files: { "package.json": "{}\n" },
        config: config("continue"),
        script: [TURN_ONE, reply(say("the continuation prompt was sent"))],
      });
      class ClosingLines extends ReopenableLines {
        isEnded = false;
        override reopen(): void {
          if (when === "while the successor boots") this.isEnded = true;
          super.reopen();
        }
      }
      const lines = new ClosingLines(["write a.txt and b.txt", "/exit"]);
      const result = await runInteractiveStandaloneSession({
        workspace: world.workspace,
        ledgerPath: world.ledgerPath,
        model: SCRIPTED_MODEL,
        nativeProviders: [world.provider],
        lineSource: lines,
        approvalGate: {
          request: async () => {
            if (when === "before the successor boots") lines.isEnded = true;
            return "allow" as const;
          },
        },
        askOutcome: false,
      });
      world.check();
      assert.equal(result.status, "ok", JSON.stringify(result));
      assert.equal(world.unusedSteps(), 1, "the successor's prompt reached no model");
      const ledger = openLedgerSync(world.ledgerPath);
      try {
        const rows = (ledger.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
        // Closed before the boundary was crossed: no successor booted. Closed while it booted: it has its row.
        assert.equal(rows, when === "before the successor boots" ? 1 : 2);
      } finally {
        ledger.close();
      }
    });
  }

  it("a resumed session's successor is a session of its own, linked to it, not the resumed one again", { timeout: 120_000 }, async () => {
    const world = await scriptedWorld({
      files: { "package.json": "{}\n" },
      config: config("continue"),
      script: [
        reply(say("hello")),
        TURN_ONE,
        reply(call("write", { path: "b.txt", content: "b\n" }), call("todo", { done: [1, 2] })),
        reply(say("done")),
      ],
    });
    const run = (lines: string[], resume?: Parameters<typeof runInteractiveStandaloneSession>[0]["resume"]) =>
      runInteractiveStandaloneSession({
        ...(resume === undefined ? { tools: ["read", "write", "todo"] } : {}),
        workspace: world.workspace,
        ledgerPath: world.ledgerPath,
        model: SCRIPTED_MODEL,
        nativeProviders: [world.provider],
        lineSource: new ReopenableLines(lines),
        approvalGate: new AutoApproveGate(),
        askOutcome: false,
        ...(resume !== undefined ? { resume } : {}),
      });
    const first = await run(["say hello", "/exit"]);
    assert.equal(first.status, "ok", JSON.stringify(first));
    const resumedId = first.status === "ok" ? first.sessionId : "";
    const code = await runResume(world.workspace, world.ledgerPath, resumedId, {
      yes: true,
      launch: async (input) => {
        const result = await run(["write a.txt and b.txt", "/exit"], input.resume);
        return result.status === "ok" ? { status: "ok", sessionId: result.sessionId } : { status: "error", message: result.message };
      },
    });
    world.check();
    assert.equal(code, 0);
    assert.equal(world.unusedSteps(), 0, "the successor ran");
    for (const [i, sent] of world.sent.entries()) {
      assert.deepEqual((sent.tools ?? []).map((t) => t.name).filter((n) => ["bash", "edit", "agent"].includes(n)), [], `request ${i + 1} keeps the session's own tools`);
    }
    const ledger = openLedgerSync(world.ledgerPath);
    try {
      const rows = ledger.db.prepare("SELECT id, resumed_from FROM sessions ORDER BY started_utc, rowid").all() as Array<{ id: string; resumed_from: string | null }>;
      assert.equal(rows.length, 2, `the resumed session and its successor: ${JSON.stringify(rows)}`);
      assert.notEqual(rows[1]!.id, resumedId);
      const calls = ledger.db.prepare("SELECT session_id, COUNT(*) AS n FROM calls GROUP BY session_id").all() as Array<{ session_id: string; n: number }>;
      assert.ok(calls.some((c) => c.session_id === rows[1]!.id && c.n > 0), `the successor's calls are its own: ${JSON.stringify(calls)}`);
    } finally {
      ledger.close();
    }
  });
});

describe("a resumed run that crosses the context boundary", () => {
  it("keeps the session's own tools, and its successor is a session of its own that continues it", { timeout: 90_000 }, async () => {
    const world = await scriptedWorld({
      files: { "package.json": "{}\n" },
      config: config("continue"),
      script: [
        reply(say("ready")),
        TURN_ONE,
        reply(call("write", { path: "b.txt", content: "b\n" }), call("todo", { done: [1, 2] })),
        reply(say("done")),
      ],
    });
    const run = { workspace: world.workspace, ledgerPath: world.ledgerPath, model: SCRIPTED_MODEL, nativeProviders: [world.provider], approvalGate: new AutoApproveGate() };
    const tools = ["read", "write", "todo"];
    const first = await runStandaloneTask({ ...run, prompt: "get ready", tools });
    assert.equal(first.status, "ok", JSON.stringify(first));
    const firstId = first.status === "ok" ? first.sessionId : "";
    const code = await runResume(world.workspace, world.ledgerPath, firstId, {
      yes: true,
      launch: async (input) => {
        const result = await runStandaloneTask({ ...run, prompt: "write a.txt and b.txt", resume: input.resume });
        return result.status === "ok" ? { status: "ok", sessionId: result.sessionId } : { status: "error", message: JSON.stringify(result) };
      },
    });
    world.check();
    assert.equal(code, 0);
    assert.equal(world.unusedSteps(), 0);
    for (const [i, sent] of world.sent.entries()) {
      assert.deepEqual((sent.tools ?? []).map((t) => t.name).filter((n) => ["bash", "edit", "agent"].includes(n)), [], `request ${i + 1}`);
    }
    const ledger = openLedgerSync(world.ledgerPath);
    try {
      const rows = ledger.db.prepare("SELECT id, resumed_from FROM sessions ORDER BY started_utc, rowid").all() as Array<{ id: string; resumed_from: string | null }>;
      assert.equal(rows.length, 2, JSON.stringify(rows));
      assert.notEqual(rows[1]!.id, firstId);
      assert.equal(rows[1]!.resumed_from, firstId);
    } finally {
      ledger.close();
    }
  });
});
