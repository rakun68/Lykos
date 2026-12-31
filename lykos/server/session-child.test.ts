// A real `lykos server-session` child under the engine server (P5 #35): a real interactive session against a fake
// model server, its events over the protocol, an approval asked and answered over it, and its ledger row.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { openCredentialDb } from "../credentials/db.js";
import { startFakeAnthropicServer, type FakeAnthropicServer } from "../credentials/fake-anthropic-server.js";
import { upsertCredential } from "../credentials/pool.js";
import { engineAddress, readOrCreateKey } from "./address.js";
import { connectEngine } from "./client.js";
import type { Event, SessionOptions, SessionSummary } from "./protocol.js";
import { EngineServer } from "./server.js";
import { defaultLedgerPath } from "../ledger/ledger.js";
import { openLedger } from "../ledger/use.js";
import { loadSessionSummary } from "../ledger/summary.js";
import { runStandaloneTask } from "../session/session.js";
import { SubagentGate } from "../gate/delegated.js";
import { TerminalApprovalGate } from "../gate/approval.js";
import { existsSync } from "node:fs";
import { transcriptFilePath } from "../session/transcript.js";

const PROVIDER = "fakeprov";
let model: FakeAnthropicServer;
before(async () => {
  model = await startFakeAnthropicServer();
});
after(async () => {
  await model.close();
});

function world(): { root: string; workspace: string; env: NodeJS.ProcessEnv; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "lykos-server-session-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(join(home, ".lykos"), { recursive: true });
  mkdirSync(join(workspace, ".lykos"), { recursive: true });
  writeFileSync(
    join(workspace, ".lykos", "config.yaml"),
    ["providers:", `  ${PROVIDER}:`, "    auth: api_key", `    baseUrl: ${model.baseUrl}`, "    api: anthropic-messages", "    models:", "      - id: m1", ""].join("\n"),
  );
  writeFileSync(join(workspace, ".gitignore"), ".lykos/\n");
  writeFileSync(join(workspace, "README.md"), "fixture\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: workspace, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  const dbPath = join(root, "credentials.db");
  const db = openCredentialDb(dbPath, { create: true })!;
  try {
    upsertCredential(db, PROVIDER, { type: "api_key", key: "pooled-key" });
  } finally {
    db.close();
  }
  model.reset();
  return {
    root,
    workspace,
    dir: join(root, "run"),
    env: { HOME: home, USERPROFILE: home, LYKOS_CODING_AGENT_DIR: join(home, ".lykos", "agent"), LYKOS_CREDENTIALS_DB: dbPath },
  };
}

describe("a real session on the engine server", () => {
  it("streams a turn, asks an approval over the protocol, and closes into the ledger", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "ok", text: "pong" },
      { kind: "ok", text: "an aside" },
      { kind: "tool", name: "write", input: { path: "note.txt", content: "hi\n" } },
      { kind: "ok", text: "written" },
    ]);
    const address = engineAddress(w.dir);
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: () => {}, trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      const waiters: Array<() => void> = [];
      c.onEvent((e) => {
        events.push(e);
        for (const w of waiters.splice(0)) w();
      });
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}`);
          await new Promise<void>((r) => {
            waiters.push(r);
            setTimeout(r, 500);
          });
        }
      };
      const status = (s: SessionSummary["status"], from = 0) => (e: Event) => e.seq > from && e.data.type === "session.status" && e.data.session.status === s;
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const booted = await until(status("idle"), "boot");
      assert.ok(booted.data.type === "session.status" && booted.data.session.ledgerSessionId, "the ledger's session id is known once booted");

      await c.request("session.prompt", { session: s.id, text: "Reply with the word pong." });
      const turn = await until((e) => e.data.type === "turn.end", "turn.end");
      const reply = events.filter((e) => e.seq < turn.seq && e.data.type === "message.delta").map((e) => (e.data as { text: string }).text).join("");
      assert.match(reply, /pong/);
      const dealt = await until((e) => e.data.type === "prompt.done", "prompt.done");
      assert.ok(dealt.data.type === "prompt.done" && dealt.data.count === 1 && dealt.seq > turn.seq, "the prompt is done after its turn");
      // Each model call draws the status line; the run's end draws it last, after the turn ends.
      const usage = await until((e) => e.data.type === "usage" && e.seq > turn.seq, "usage");
      // P5 #53: the old footer's numbers ride the usage event, as the ledger's HUD read them.
      assert.ok(usage.data.type === "usage");
      assert.equal(typeof usage.data.usage.tokens.fresh, "number");
      assert.equal(typeof usage.data.usage.tokens.cacheWrite, "number");
      assert.ok(Array.isArray(usage.data.usage.alerts));
      const commands = await until((e) => e.data.type === "commands", "the commands event");
      assert.ok(commands.data.type === "commands" && commands.data.commands.some((c) => c.name === "/help" && c.source === "builtin"));

      // A side question: answered by the model, and kept out of the conversation the next turn sends.
      const before = events.length;
      assert.deepEqual(await c.request("session.aside", { session: s.id, text: "What did you just say?" }), { answer: "an aside", model: `${PROVIDER}/m1` });
      // LIVE-2: the aside's model call refreshes the figures, so a usage event may follow; nothing else does.
      assert.deepEqual(events.slice(before).filter((e) => e.data.type !== "usage").map((e) => e.data.type), [], "an aside adds no event but usage");
      // What the pickers list, read from the live session.
      const options = await c.request<SessionOptions>("session.options", { session: s.id });
      assert.equal(options.model, `${PROVIDER}/m1`);
      assert.ok(options.models.some((m) => m.provider === PROVIDER && m.id === "m1"), "the session's model is listed");
      assert.ok(options.specialists.some((p) => p.name === options.specialist), "the active specialist is listed");

      await c.request("session.prompt", { session: s.id, text: "Write note.txt." });
      const req = await until((e) => e.data.type === "request", "an approval request");
      assert.ok(req.data.type === "request");
      assert.equal(req.data.request.kind, "approval");
      assert.ok(req.data.request.options.some((o) => o.value === "y"));
      // P5 #46: a write shows its change as a diff, and the standing decisions say what they keep allowing.
      assert.match(req.data.request.patch ?? "", /^@@ -0,0 \+1(,1)? @@\n\+hi$/m, "a new file's lines are all added");
      const alwaysOpt = req.data.request.options.find((o) => o.value === "a");
      assert.equal(alwaysOpt?.label, "Yes, allow all edits this session");
      assert.match(alwaysOpt?.note ?? "", /every write and edit for the rest of this session/);
      await c.request("session.answer", { session: s.id, requestId: req.data.request.requestId, answer: "y" });
      await until((e) => e.data.type === "request.resolved", "request.resolved");
      await until((e) => e.data.type === "tool.end" && e.data.ok, "the write finishing");
      assert.ok(model.bodies.at(-1)!.includes("Write note.txt.") && !model.bodies.at(-1)!.includes("What did you just say?"), "the aside is not in the conversation");
      // The turn ends before the close: a close while it runs interrupts it, and an interrupted session is not gated.
      const second = await until((e) => e.seq > req.seq && e.data.type === "turn.end", "the second turn.end");
      // The status line moved after the tool call's model call, before the run ended.
      const wrote = events.find((e) => e.seq > req.seq && e.data.type === "tool.end")!;
      assert.ok(events.some((e) => e.seq > wrote.seq && e.seq < second.seq && e.data.type === "usage"), "a usage event inside the run");

      await c.request("session.close", { session: s.id });
      const closed = await until(status("closed"), "closed");
      // P5 #53: the gate's verdict at the session's end is a system line the client shows.
      assert.ok(
        events.some((e) => e.seq < closed.seq && e.data.type === "system" && e.data.text.startsWith("lykos gate:")),
        `the gate's line: ${JSON.stringify(events.filter((e) => e.data.type === "system").map((e) => e.data))}`,
      );
      c.close();
      // `crates/client`'s store is tested against this stream: LYKOS_RECORD_EVENTS=<file> rewrites it.
      if (process.env.LYKOS_RECORD_EVENTS) writeFileSync(process.env.LYKOS_RECORD_EVENTS, events.map((e) => `${JSON.stringify(e).split(JSON.stringify(w.root).slice(1, -1)).join("/fixture")}\n`).join(""));
      assert.ok(closed.data.type === "session.status");
      const ledgerId = closed.data.session.ledgerSessionId!;
      await new Promise((r) => setTimeout(r, 500));
      const ledger = await openLedger(defaultLedgerPath(w.workspace));
      try {
        const row = loadSessionSummary(ledger, ledgerId);
        assert.ok(row, "the session has its ledger row");
        assert.ok(row.session.ended_utc, "and it was ended when the session closed");
        assert.ok(row.session.turns >= 2, `both turns recorded: ${row.session.turns}`);
        const asides = ledger.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE session_id = ? AND phase = 'aside'").get(ledgerId) as { n: number };
        assert.equal(asides.n, 1, "the aside's call is in the ledger");
      } finally {
        ledger.close();
      }
    } finally {
      await server.stop("test");
    }
  });

  it("runs the old TUI's commands: /context, /mode, and /followup (P5 #55)", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "tool", name: "write", input: { path: "note.txt", content: "hi\n" } },
      { kind: "ok", text: "written" },
      { kind: "ok", text: "done" },
    ]);
    const address = engineAddress(w.dir);
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: () => {}, trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      const system = (re: RegExp) => (e: Event) => e.data.type === "system" && re.test(e.data.text);
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      await until((e) => e.data.type === "session.status" && e.data.session.status === "idle", "boot");

      await c.request("session.prompt", { session: s.id, text: "/context" });
      // A command's answer is a report the TUI shows in a popup, not a line of the conversation (#58).
      await until((e) => e.data.type === "report" && e.data.command === "context" && /^context /.test(e.data.text), "the context report");

      // Auto runs a write inside the workspace without asking, and the model is told the mode changed.
      await c.request("session.prompt", { session: s.id, text: "/mode auto" });
      await until(system(/^mode: Auto/), "the mode line");
      await c.request("session.prompt", { session: s.id, text: "Write note.txt." });
      const first = await until((e) => e.data.type === "turn.end", "the write's turn");
      assert.ok(events.some((e) => e.seq < first.seq && e.data.type === "tool.end" && e.data.ok), "the write ran");
      assert.ok(!events.some((e) => e.data.type === "request"), "Auto asked nothing");
      assert.ok(model.bodies.some((b) => b.includes("Interaction mode is now Auto")), "the model was told");

      await c.request("session.prompt", { session: s.id, text: "/followup Reply with done." });
      const second = await until((e) => e.seq > first.seq && e.data.type === "turn.end", "the follow-up's turn");
      const reply = events.filter((e) => e.seq > first.seq && e.seq < second.seq && e.data.type === "message.delta").map((e) => (e.data as { text: string }).text).join("");
      assert.match(reply, /done/);
      assert.ok(model.bodies.at(-1)!.includes("Reply with done."));

      await c.request("session.close", { session: s.id });
      await until((e) => e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("puts an undone prompt back in the client's prompt, and resumes the session it closed under the same id (P5 #42)", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "ok", text: "pong" },
      { kind: "ok", text: "again" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const first = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (id: string) => (e: Event) => e.session === id;
      await until((e) => mine(first.id)(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: first.id, text: "Reply with the word pong." });
      await until((e) => mine(first.id)(e) && e.data.type === "turn.end", "turn.end");
      await c.request("session.prompt", { session: first.id, text: "/undo" });
      const set = await until((e) => mine(first.id)(e) && e.data.type === "prompt.set", "prompt.set");
      assert.ok(set.data.type === "prompt.set" && set.data.text === "Reply with the word pong.");
      // The undone turn leaves the tab, as a rebuild's does: the conversation is shown again as it now is.
      const undone = events.find((e) => mine(first.id)(e) && e.data.type === "transcript.reset");
      assert.ok(undone !== undefined, "the undo replaced the shown conversation");
      assert.ok(!events.some((e) => mine(first.id)(e) && e.seq > undone.seq && e.data.type === "message.user"), "without the undone prompt");
      assert.ok(events.some((e) => mine(first.id)(e) && e.seq > undone.seq && e.data.type === "report" && /rewound the conversation/.test(e.data.text)), "and says what it did");
      // The end of the replay is said, so a client printing to scrollback knows what after it is new.
      const replayed = events.find((e) => mine(first.id)(e) && e.seq > undone.seq && e.data.type === "transcript.replayed");
      assert.ok(replayed !== undefined, "the replay's end is said");
      await c.request("session.prompt", { session: first.id, text: "Say it again." });
      await until((e) => mine(first.id)(e) && e.data.type === "turn.end" && events.filter((x) => mine(first.id)(x) && x.data.type === "turn.end").length === 2, "second turn.end");
      await c.request("session.close", { session: first.id });
      const closed = await until((e) => mine(first.id)(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      const ledgerId = closed.data.type === "session.status" ? closed.data.session.ledgerSessionId! : "";

      const again = await c.request<SessionSummary>("session.start", { cwd: w.workspace, resume: ledgerId });
      const boot = (e: Event) => mine(again.id)(e) && e.data.type === "session.status" && e.data.session.status === "idle";
      // A resume whose preflight needs agreement asks for it over the protocol.
      while (!events.some(boot)) {
        const ask = events.find((e) => mine(again.id)(e) && e.data.type === "request" && !events.some((r) => r.data.type === "request.resolved" && e.data.type === "request" && r.data.requestId === e.data.request.requestId));
        if (ask && ask.data.type === "request") await c.request("session.answer", { session: again.id, requestId: ask.data.request.requestId, answer: "y" });
        if (events.some((e) => mine(again.id)(e) && e.data.type === "session.status" && e.data.session.status === "closed")) {
          throw new Error(`the resume ended:\n${logs.slice(-40).join("\n")}`);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const booted = events.find(boot)!;
      assert.ok(booted.data.type === "session.status" && booted.data.session.ledgerSessionId === ledgerId, "the same ledger session continues");
      // The conversation so far shows in the resumed session, without the turn the undo took back.
      const said = events.filter((e) => mine(again.id)(e) && e.data.type === "message.user").map((e) => (e.data.type === "message.user" ? e.data.text : ""));
      assert.deepEqual(said, ["Say it again."]);
      assert.ok(events.some((e) => mine(again.id)(e) && e.data.type === "message.delta" && e.data.text === "again"), "the answer shows too");
      await c.request("session.close", { session: again.id });
      await until((e) => mine(again.id)(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed again");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("/fork continues in the same tab: the fork's own history replaces the shown one, and what is typed next goes to it", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "ok", text: "apple" },
      { kind: "ok", text: "after the fork" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: s.id, text: "Say apple." });
      await until((e) => mine(e) && e.data.type === "turn.end", "turn.end");
      const forkAt = events.length;
      await c.request("session.prompt", { session: s.id, text: "/fork" });
      const reset = await until((e) => mine(e) && e.data.type === "transcript.reset", "transcript.reset");
      // Between the parent's end and the fork's boot the session is starting, never idle.
      const changeover = events.slice(forkAt).filter((e) => mine(e) && e.data.type === "session.status").map((e) => (e.data.type === "session.status" ? e.data.session.status : ""));
      const forkBoot = await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "session.status" && e.data.session.status === "idle", "the fork's boot");
      const booted = events.slice(forkAt).filter((e) => mine(e) && e.data.type === "session.status").map((e) => (e.data.type === "session.status" ? e.data.session.status : ""));
      assert.ok(changeover.includes("starting"), `starting during the changeover: ${JSON.stringify(booted)}`);
      const since = booted.slice(booted.indexOf("starting"));
      assert.deepEqual(since.filter((x) => x === "idle"), ["idle"], `idle only once the fork booted: ${JSON.stringify(booted)}`);
      // BFR-9: immediately after /fork, the tab and the session list agree on a title derived from the parent's.
      assert.ok(forkBoot.data.type === "session.status" && forkBoot.data.session.title === "Say apple. (fork #1)", JSON.stringify(forkBoot.data));
      const forkLedgerId = forkBoot.data.type === "session.status" ? forkBoot.data.session.ledgerSessionId : null;
      assert.ok(forkLedgerId, "the fork has its own ledger session id");
      const hist = await c.request<{ rows: { id: string; title: string | null }[] }>("sessions.history", { cwd: w.workspace });
      assert.equal(hist.rows.find((r) => r.id === forkLedgerId)?.title, "Say apple. (fork #1)", "tab and session list agree on the fork's title");
      // The fork's history follows the reset: the turn it was copied with.
      const told = await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "message.user" && e.data.text === "Say apple.", "the fork's history");
      // The notice the reset cleared comes after the history, once: the tab says it is in a fork now.
      const replayed = await until((e) => mine(e) && e.seq > told.seq && e.data.type === "transcript.replayed", "the end of the fork's history");
      await until(
        (e) => mine(e) && e.seq > replayed.seq && e.data.type === "system" && e.data.text.includes("continuing in a fork of it"),
        "the fork's notice after its history",
      );
      const forkNotice = (e: Event) => e.data.type === "system" && e.data.text.includes("continuing in a fork of it");
      assert.equal(events.filter((e) => mine(e) && e.seq > reset.seq && forkNotice(e)).length, 1, "said once after the reset");
      assert.ok(!events.some((e) => mine(e) && e.data.type === "report" && e.data.text.includes("continuing in a fork")), "a line, not a toast");
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(!events.some((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed"), `the fork ended at once:\n${logs.slice(-40).join("\n")}`);
      await c.request("session.prompt", { session: s.id, text: "What did you say?" });
      await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "message.delta" && e.data.text === "after the fork", "the fork's answer");
      // The fork keeps its parent-derived title across prompts unless renamed.
      const titled = [...events].reverse().find((e) => mine(e) && e.data.type === "session.status");
      assert.ok(titled?.data.type === "session.status" && titled.data.session.title === "Say apple. (fork #1)", JSON.stringify(titled?.data));
      await c.request("session.close", { session: s.id });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a /followup typed mid-turn ending in a backslash is a follow-up, not a steer of the command's text", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "tool", name: "bash", input: { command: `node -e "setTimeout(() => {}, 4000)"` } },
      { kind: "ok", text: "slept" },
      { kind: "ok", text: "checked" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1`, mode: "full-access" });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: s.id, text: "Sleep a while." });
      await until((e) => mine(e) && e.data.type === "tool.start", "the sleep");
      await c.request("session.prompt", { session: s.id, text: "/followup check C:\\temp\\" });
      await until((e) => mine(e) && e.data.type === "message.delta" && e.data.text === "checked", "the follow-up's answer");
      const followups = events.filter((e) => mine(e) && e.data.type === "message.followup").map((e) => (e.data.type === "message.followup" ? e.data.text : ""));
      assert.deepEqual(followups, ["check C:\\temp\\"]);
      assert.ok(!events.some((e) => mine(e) && e.data.type === "message.user" && e.data.text.startsWith("/followup")), "the command is not sent as a steer");
      await c.request("session.close", { session: s.id });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a prompt ending in a backslash is sent as typed, not held as a line continuation", async () => {
    const w = world();
    model.script.set("pooled-key", [{ kind: "ok", text: "looked" }]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      const typed = "Look in C:\\temp\\";
      await c.request("session.prompt", { session: s.id, text: typed });
      await until((e) => mine(e) && e.data.type === "turn.end", "the turn");
      const said = events.filter((e) => mine(e) && e.data.type === "message.user").map((e) => (e.data.type === "message.user" ? e.data.text : ""));
      assert.deepEqual(said, [typed]);
      assert.ok(model.bodies.some((b) => b.includes("Look in C:\\\\temp\\\\")), "the model is sent the backslash");
      await c.request("session.close", { session: s.id });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a session closed while its fork is on the way runs nothing typed before the close", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "ok", text: "apple" },
      { kind: "ok", text: "should never be asked" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: s.id, text: "Say apple." });
      await until((e) => mine(e) && e.data.type === "turn.end", "turn.end");
      const asked = model.bodies.length;
      // Sent together, as a person typing on and closing the tab at once. The child may finish the /fork before it
      // reads the close, and then the fork boots and ends at once: either way, nothing typed before the close runs.
      // That the fork is not opened when the close came first (`stillWanted`) is resume.test.ts's, where it can be
      // ordered.
      await Promise.all([
        c.request("session.prompt", { session: s.id, text: "/fork" }),
        c.request("session.prompt", { session: s.id, text: "Are you there?" }),
        c.request("session.close", { session: s.id }),
      ]);
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      assert.equal(model.bodies.length, asked, "the line typed before the close reached no model");
      const ledger = await openLedger(defaultLedgerPath(w.workspace));
      try {
        const n = (ledger.db.prepare("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n;
        assert.equal(n, 1, "the parent's one call, and no other");
      } finally {
        ledger.close();
      }
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a session opened from the list and closed as its first prompt boots it runs that prompt nowhere", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "ok", text: "apple" },
      { kind: "ok", text: "should never be asked" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const first = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (id: string) => (e: Event) => e.session === id;
      const closedOf = (id: string) => (e: Event) => mine(id)(e) && e.data.type === "session.status" && e.data.session.status === "closed";
      await until((e) => mine(first.id)(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: first.id, text: "Say apple." });
      await until((e) => mine(first.id)(e) && e.data.type === "turn.end", "turn.end");
      await c.request("session.close", { session: first.id });
      const closed = await until(closedOf(first.id), "closed");
      const ledgerId = closed.data.type === "session.status" ? closed.data.session.ledgerSessionId! : "";
      const asked = model.bodies.length;

      const again = await c.request<SessionSummary>("session.start", { cwd: w.workspace, resume: ledgerId });
      // Typed, then the tab closed at once: the prompt starts the session, and the close arrives while it starts.
      await Promise.all([
        c.request("session.prompt", { session: again.id, text: "Are you there?" }),
        c.request("session.close", { session: again.id }),
      ]);
      await until(closedOf(again.id), "closed again");
      assert.equal(model.bodies.length, asked, "the prompt typed before the close reached no model");

      // A side question wakes it the same way: the close drops it too, and its caller hears so.
      const third = await c.request<SessionSummary>("session.start", { cwd: w.workspace, resume: ledgerId });
      const [aside] = await Promise.allSettled([
        c.request("session.aside", { session: third.id, text: "Are you there?" }),
        c.request("session.close", { session: third.id }),
      ]);
      await until(closedOf(third.id), "closed a third time");
      assert.equal(aside.status, "rejected", "the side question was not answered");
      assert.equal(model.bodies.length, asked, "the side question asked before the close reached no model");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a fork keeps the mode /mode switched to, not the one the tab started with", async () => {
    const w = world();
    model.script.set("pooled-key", [{ kind: "ok", text: "apple" }]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1`, mode: "manual" });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: s.id, text: "/mode auto" });
      await c.request("session.prompt", { session: s.id, text: "Say apple." });
      await until((e) => mine(e) && e.data.type === "turn.end", "turn.end");
      await c.request("session.prompt", { session: s.id, text: "/fork" });
      const reset = await until((e) => mine(e) && e.data.type === "transcript.reset", "transcript.reset");
      await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "session.status" && e.data.session.status === "idle", "the fork's boot");
      await c.request("session.prompt", { session: s.id, text: "/mode" });
      const said = await until(
        (e) => mine(e) && e.seq > reset.seq && (e.data.type === "system" || e.data.type === "report") && /interaction mode is/.test(e.data.text),
        "the fork's mode",
      );
      assert.ok((said.data.type === "system" || said.data.type === "report") && /interaction mode is Auto/.test(said.data.text), JSON.stringify(said.data));
      await c.request("session.close", { session: s.id });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("a /fork whose copy cannot be read leaves the tab as it was: no reset, no notice under a history", async () => {
    const w = world();
    model.script.set("pooled-key", [{ kind: "ok", text: "apple" }]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (e: Event) => e.session === s.id;
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: s.id, text: "Say apple." });
      await until((e) => mine(e) && e.data.type === "turn.end", "turn.end");
      const live = await until((e) => mine(e) && e.data.type === "session.status" && typeof e.data.session.ledgerSessionId === "string", "the ledger id");
      assert.ok(live.data.type === "session.status");
      const ledgerId = live.data.session.ledgerSessionId!;
      // The copy cannot read a transcript that is not a file.
      const ledger = await openLedger(defaultLedgerPath(w.workspace));
      const transcript = transcriptFilePath(ledger.path, ledgerId);
      ledger.close();
      rmSync(transcript);
      mkdirSync(transcript);
      await c.request("session.prompt", { session: s.id, text: "/fork" });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      assert.ok(!events.some((e) => mine(e) && e.data.type === "transcript.reset"), "the tab keeps what it showed");
      assert.ok(!events.some((e) => mine(e) && e.data.type === "system" && e.data.text.includes("continuing in a fork")), "and claims no fork");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("resumes on the first thing typed without a question, even with an edited file gone, where the CLI refuses without --force", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "tool", name: "write", input: { path: "note.txt", content: "hi\n" } },
      { kind: "ok", text: "written" },
    ]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      await c.request("subscribe");
      const first = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (id: string) => (e: Event) => e.session === id;
      await until((e) => mine(first.id)(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      await c.request("session.prompt", { session: first.id, text: "/mode auto" });
      await c.request("session.prompt", { session: first.id, text: "Write note.txt." });
      await until((e) => mine(first.id)(e) && e.data.type === "turn.end", "the write's turn");
      await c.request("session.close", { session: first.id });
      const closed = await until((e) => mine(first.id)(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      const ledgerId = closed.data.type === "session.status" ? closed.data.session.ledgerSessionId! : "";
      rmSync(join(w.workspace, "note.txt"));

      // Opened from the list, the session starts on the first thing typed: here /context, as the user reported.
      const again = await c.request<SessionSummary>("session.start", { cwd: w.workspace, resume: ledgerId });
      await c.request("session.prompt", { session: again.id, text: "/context" });
      await until((e) => mine(again.id)(e) && e.data.type === "report" && e.data.command === "context", "the context report");
      assert.ok(!events.some((e) => mine(again.id)(e) && e.data.type === "request"), "no resume question");
      assert.ok(!events.some((e) => mine(again.id)(e) && e.data.type === "system" && /could not start/.test(e.data.text)), "no refusal");
      await c.request("session.close", { session: again.id });
      await until((e) => mine(again.id)(e) && e.data.type === "session.status" && e.data.session.status === "closed", "closed again");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("approval options match what ModeGate remembers: bash patterns persist per project, edits stay per session, un-rememberable requests omit 'a'", async () => {
    const w = world();
    model.script.set("pooled-key", [
      // Session 1 (Manual mode): inspect options for npm test, rm -rf, opaque node, then remember mkdir and edits.
      { kind: "tool", name: "bash", input: { command: "npm test" } },
      { kind: "tool", name: "bash", input: { command: "rm -rf build" } },
      { kind: "tool", name: "bash", input: { command: 'node -e "1"' } },
      { kind: "tool", name: "bash", input: { command: "mkdir -p ./sub1" } },
      { kind: "tool", name: "bash", input: { command: "mkdir -p ./sub2" } },
      { kind: "tool", name: "write", input: { path: "one.txt", content: "1\n" } },
      { kind: "tool", name: "write", input: { path: "two.txt", content: "2\n" } },
      { kind: "ok", text: "session1-done" },
      // Session 2 (Manual mode, same workspace): mkdir is still allowed, write asks again.
      { kind: "tool", name: "bash", input: { command: "mkdir -p ./sub3" } },
      { kind: "tool", name: "write", input: { path: "three.txt", content: "3\n" } },
      { kind: "ok", text: "session2-done" },
    ]);
    const address = engineAddress(w.dir);
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: () => {}, trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      const waiters: Array<() => void> = [];
      c.onEvent((e) => {
        events.push(e);
        for (const fn of waiters.splice(0)) fn();
      });
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}`);
          await new Promise<void>((r) => {
            waiters.push(r);
            setTimeout(r, 200);
          });
        }
      };
      await c.request("subscribe");
      const s1 = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1`, mode: "manual" });
      const mine1 = (e: Event) => e.session === s1.id;
      await until((e) => mine1(e) && e.data.type === "session.status" && e.data.session.status === "idle", "s1 boot");
      await c.request("session.prompt", { session: s1.id, text: "Run the scripted approvals." });

      let cursor = 0;
      const nextRequest = async (mine: (e: Event) => boolean, what: string) => {
        const ev = await until((e) => e.seq > cursor && mine(e) && e.data.type === "request", what);
        cursor = ev.seq;
        assert.equal(ev.data.type, "request");
        return ev.data.request;
      };

      // 1. npm test: offers 'a' naming the pattern and project scope
      const rNpm = await nextRequest(mine1, "npm test request");
      const aNpm = rNpm.options.find((o) => o.value === "a");
      assert.equal(aNpm?.label, "Yes, and don't ask again for: npm test");
      assert.equal(aNpm?.note, "Remembered for this project: npm test.");
      await c.request("session.answer", { session: s1.id, requestId: rNpm.requestId, answer: "n" });
      cursor = (await until((e) => e.seq > cursor && mine1(e) && e.data.type === "turn.end", "turn.end after npm denial")).seq;
      await c.request("session.prompt", { session: s1.id, text: "Next." });

      // 2. rm -rf build (destructive): no 'a' option
      const rRm = await nextRequest(mine1, "rm -rf request");
      assert.equal(rRm.options.find((o) => o.value === "a"), undefined, "destructive command must not offer 'a'");
      await c.request("session.answer", { session: s1.id, requestId: rRm.requestId, answer: "n" });
      cursor = (await until((e) => e.seq > cursor && mine1(e) && e.data.type === "turn.end", "turn.end after rm denial")).seq;
      await c.request("session.prompt", { session: s1.id, text: "Next." });

      // 3. node -e "1" (opaque, no pattern): no 'a' option
      const rNode = await nextRequest(mine1, "opaque node request");
      assert.equal(rNode.options.find((o) => o.value === "a"), undefined, "opaque command with no pattern must not offer 'a'");
      await c.request("session.answer", { session: s1.id, requestId: rNode.requestId, answer: "n" });
      cursor = (await until((e) => e.seq > cursor && mine1(e) && e.data.type === "turn.end", "turn.end after node denial")).seq;
      await c.request("session.prompt", { session: s1.id, text: "Next." });

      // 4. mkdir -p ./sub1: offers 'a' for 'mkdir'; answering 'a' allows mkdir -p ./sub2 without asking
      const rMkdir = await nextRequest(mine1, "mkdir request");
      const aMkdir = rMkdir.options.find((o) => o.value === "a");
      assert.equal(aMkdir?.label, "Yes, and don't ask again for: mkdir");
      assert.equal(aMkdir?.note, "Remembered for this project: mkdir.");
      await c.request("session.answer", { session: s1.id, requestId: rMkdir.requestId, answer: "a" });

      // 5. write one.txt: offers 'a' for session edits; answering 'a' allows write two.txt without asking
      const rWrite1 = await nextRequest(mine1, "write one.txt request");
      assert.equal(rWrite1.detail.endsWith("one.txt"), true, `expected one.txt, got ${rWrite1.detail}`);
      const aWrite = rWrite1.options.find((o) => o.value === "a");
      assert.equal(aWrite?.label, "Yes, allow all edits this session");
      assert.equal(aWrite?.note, "Allows every write and edit for the rest of this session.");
      await c.request("session.answer", { session: s1.id, requestId: rWrite1.requestId, answer: "a" });

      await until((e) => mine1(e) && e.data.type === "message.delta" && e.data.text === "session1-done", "session1 done");
      await until((e) => e.seq > cursor && mine1(e) && e.data.type === "turn.end", "session1 turn.end");
      // Exactly 5 requests total in session 1: mkdir sub2 and write two.txt did not ask.
      assert.equal(events.filter((e) => mine1(e) && e.data.type === "request").length, 5);

      await c.request("session.close", { session: s1.id });
      await until((e) => mine1(e) && e.data.type === "session.status" && e.data.session.status === "closed", "s1 closed");

      // Session 2 (new ModeGate, Manual mode): remembered 'mkdir' runs without asking, while write asks again.
      cursor = 0;
      const s2 = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1`, mode: "manual" });
      const mine2 = (e: Event) => e.session === s2.id;
      await until((e) => mine2(e) && e.data.type === "session.status" && e.data.session.status === "idle", "s2 boot");
      await c.request("session.prompt", { session: s2.id, text: "Run session 2." });

      const rWrite3 = await nextRequest(mine2, "write three.txt request");
      assert.equal(rWrite3.detail.endsWith("three.txt"), true, `new session must ask for write, not mkdir; got ${rWrite3.detail}`);
      await c.request("session.answer", { session: s2.id, requestId: rWrite3.requestId, answer: "y" });

      await until((e) => mine2(e) && e.data.type === "message.delta" && e.data.text === "session2-done", "session2 done");
      await until((e) => mine2(e) && e.data.type === "turn.end", "session2 turn.end");
      assert.equal(events.filter((e) => mine2(e) && e.data.type === "request").length, 1);

      await c.request("session.close", { session: s2.id });
      await until((e) => mine2(e) && e.data.type === "session.status" && e.data.session.status === "closed", "s2 closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("GAP-3: denying an approval stops the turn and tells the model to wait; next prompt carries the denial", async () => {
    const w = world();
    model.script.set("pooled-key", [
      { kind: "tool", name: "write", input: { path: "denied.txt", content: "nope\n" } },
      { kind: "ok", text: "after-user-next-prompt" },
    ]);
    const address = engineAddress(w.dir);
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: () => {}, trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      const waiters: Array<() => void> = [];
      c.onEvent((e) => {
        events.push(e);
        for (const fn of waiters.splice(0)) fn();
      });
      const until = async (pred: (e: Event) => boolean, what: string): Promise<Event> => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}`);
          await new Promise<void>((r) => {
            waiters.push(r);
            setTimeout(r, 200);
          });
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1`, mode: "manual" });
      await until((e) => e.data.type === "session.status" && e.data.session.status === "idle", "boot");

      await c.request("session.prompt", { session: s.id, text: "Write denied.txt." });
      const req = await until((e) => e.data.type === "request", "write approval");
      assert.equal(req.data.type, "request");
      await c.request("session.answer", { session: s.id, requestId: req.data.request.requestId, answer: "n" });

      const toolEnd = await until((e) => e.seq > req.seq && e.data.type === "tool.end", "denied tool.end");
      assert.equal(toolEnd.data.type, "tool.end");
      assert.equal(toolEnd.data.ok, false);
      assert.match(toolEnd.data.preview ?? "", /the human declined/i);
      assert.match(toolEnd.data.preview ?? "", /wait for the user/i);
      assert.doesNotMatch(toolEnd.data.preview ?? "", /Try a different approach/i);

      const firstTurnEnd = await until((e) => e.seq > req.seq && e.data.type === "turn.end", "first turn.end");
      assert.equal(model.bodies.length, 1, "denial must stop the turn without a follow-up model call");
      assert.equal(existsSync(join(w.workspace, "denied.txt")), false, "denied write must not touch disk");

      // Control returns to the user; their next prompt carries the denial result to the model.
      await c.request("session.prompt", { session: s.id, text: "Do something else instead." });
      const secondTurnEnd = await until((e) => e.seq > firstTurnEnd.seq && e.data.type === "turn.end", "second turn.end");
      assert.equal(model.bodies.length, 2, "next user prompt starts the second model call");
      assert.match(model.bodies[1]!, /wait for the user/i);
      const reply = events
        .filter((e) => e.seq > firstTurnEnd.seq && e.seq < secondTurnEnd.seq && e.data.type === "message.delta")
        .map((e) => (e.data as { text: string }).text)
        .join("");
      assert.match(reply, /after-user-next-prompt/);

      await c.request("session.close", { session: s.id });
      await until((e) => e.data.type === "session.status" && e.data.session.status === "closed", "closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("emits usage at boot after /fork (with zero totals) and after resume (seeded from the ledger's earlier calls) (BFR-10, LIVE-5)", async () => {
    const w = world();
    model.script.set("pooled-key", [{ kind: "ok", text: "alpha" }]);
    const address = engineAddress(w.dir);
    const logs: string[] = [];
    const server = new EngineServer({ address, idleSeconds: 60, env: w.env, log: (l) => logs.push(l), trust: async () => "flag" });
    await server.listen();
    try {
      const c = await connectEngine(address, readOrCreateKey(address));
      const events: Event[] = [];
      c.onEvent((e) => events.push(e));
      const until = async (pred: (e: Event) => boolean, what: string, timeoutMs = 60_000): Promise<Event> => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > deadline) throw new Error(`no ${what} in ${JSON.stringify(events.map((e) => e.data), null, 1)}\n${logs.slice(-40).join("\n")}`);
          await new Promise((r) => setTimeout(r, 150));
        }
      };
      await c.request("subscribe");
      const s = await c.request<SessionSummary>("session.start", { cwd: w.workspace, model: `${PROVIDER}/m1` });
      const mine = (e: Event) => e.session === s.id;
      const firstBoot = await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "idle", "boot");
      const origLedgerId = firstBoot.data.type === "session.status" ? firstBoot.data.session.ledgerSessionId : null;
      assert.ok(origLedgerId, "original session has ledger id");

      // Run one turn so the original session records a call in the ledger.
      await c.request("session.prompt", { session: s.id, text: "Say alpha." });
      const turn = await until((e) => mine(e) && e.data.type === "turn.end", "turn.end");
      const turnUsage = await until((e) => mine(e) && e.seq > turn.seq && e.data.type === "usage", "turn usage");
      assert.ok(turnUsage.data.type === "usage");
      const origCalls = turnUsage.data.usage.calls;
      const origTokens = turnUsage.data.usage.tokens.fresh + turnUsage.data.usage.tokens.output;
      assert.ok(origCalls >= 1, "original session recorded at least one call");
      assert.ok(origTokens > 0, "original session recorded tokens");

      // /fork: BFR-10 usage arrives immediately at boot (before any turn); LIVE-5 fork starts its own totals at zero.
      await c.request("session.prompt", { session: s.id, text: "/fork" });
      const reset = await until((e) => mine(e) && e.data.type === "transcript.reset", "transcript.reset");
      await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "session.status" && e.data.session.status === "idle", "fork boot");
      const forkUsage = await until((e) => mine(e) && e.seq > reset.seq && e.data.type === "usage", "fork boot usage", 5_000);
      assert.ok(forkUsage.data.type === "usage");
      assert.equal(forkUsage.data.usage.calls, 0, "a fork starts its own call count at zero");
      assert.equal(forkUsage.data.usage.runUsd, 0, "a fork starts its own cost at zero");

      await c.request("session.close", { session: s.id });
      await until((e) => mine(e) && e.data.type === "session.status" && e.data.session.status === "closed", "fork closed");

      // Resume the original session and wake it: BFR-10 usage arrives at boot; LIVE-5 totals include its earlier calls.
      const resumed = await c.request<SessionSummary>("session.start", { cwd: w.workspace, resume: origLedgerId });
      const mineResumed = (e: Event) => e.session === resumed.id;
      await c.request("session.options", { session: resumed.id, wake: true });
      const resumedUsage = await until((e) => mineResumed(e) && e.data.type === "usage", "resumed boot usage", 15_000);
      assert.ok(resumedUsage.data.type === "usage");
      assert.equal(resumedUsage.data.usage.calls, origCalls, "resumed session restores prior call count from ledger");
      assert.equal(
        resumedUsage.data.usage.tokens.fresh + resumedUsage.data.usage.tokens.output,
        origTokens,
        "resumed session restores prior token counts from ledger",
      );

      await c.request("session.close", { session: resumed.id });
      await until((e) => mineResumed(e) && e.data.type === "session.status" && e.data.session.status === "closed", "resumed closed");
      c.close();
    } finally {
      await server.stop("test");
    }
  });

  it("GAP-3: subagent approval denied by the user stops the subagent run, while a rule denial keeps going", async () => {
    const w = world();
    const prevCredDb = process.env.LYKOS_CREDENTIALS_DB;
    process.env.LYKOS_CREDENTIALS_DB = w.env.LYKOS_CREDENTIALS_DB;
    try {
      // 1. User denies subagent's write -> subagent stops immediately (1 model call, not 2).
      model.script.set("pooled-key", [
        { kind: "tool", name: "write", input: { path: "sub-denied.txt", content: "nope\n" } },
        { kind: "ok", text: "subagent should not continue after human denial" },
      ]);
      const humanDenies = new TerminalApprovalGate(async () => "n", { write: () => true });
      const subGate = new SubagentGate({
        name: "coder",
        parentGate: humanDenies,
        mode: "manual",
        rules: [],
        ctx: { cwd: w.workspace, home: w.env.HOME!, extraDirs: [], outside: { read: "ask", write: "ask" } },
      });
      const res1 = await runStandaloneTask({
        workspace: w.workspace,
        prompt: "Write sub-denied.txt.",
        ledgerPath: defaultLedgerPath(w.workspace),
        model: `${PROVIDER}/m1`,
        gate: subGate,
        env: w.env,
        trustSource: "flag",
        executionShape: "subagent",
      });
      assert.equal(res1.status, "ok", JSON.stringify(res1));
      assert.equal(model.bodies.length, 1, "human denial must stop the subagent run without a second model call");
      assert.equal(existsSync(join(w.workspace, "sub-denied.txt")), false);

      // 2. Read-only rule denies subagent's write -> subagent keeps going (2 model calls).
      model.reset();
      model.script.set("pooled-key", [
        { kind: "tool", name: "write", input: { path: "sub-ro.txt", content: "nope\n" } },
        { kind: "ok", text: "read-only rule kept going" },
      ]);
      const roSubGate = new SubagentGate({
        name: "reviewer",
        parentGate: humanDenies,
        mode: "manual",
        rules: [],
        ctx: { cwd: w.workspace, home: w.env.HOME!, extraDirs: [], outside: { read: "ask", write: "ask" } },
        readOnly: true,
      });
      const res2 = await runStandaloneTask({
        workspace: w.workspace,
        prompt: "Try writing sub-ro.txt.",
        ledgerPath: defaultLedgerPath(w.workspace),
        model: `${PROVIDER}/m1`,
        gate: roSubGate,
        env: w.env,
        trustSource: "flag",
        executionShape: "subagent",
      });
      assert.equal(res2.status, "ok", JSON.stringify(res2));
      assert.equal(model.bodies.length, 2, "rule denial must keep today's behaviour and continue the turn");
      assert.match(res2.text ?? "", /read-only rule kept going/);
    } finally {
      if (prevCredDb === undefined) delete process.env.LYKOS_CREDENTIALS_DB;
      else process.env.LYKOS_CREDENTIALS_DB = prevCredDb;
    }
  });
});
