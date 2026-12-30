// The engine server (P5 #35) against a scripted session child: the handshake, events in order to two clients,
// resync after a drop, and when it exits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { aclIsOwnerOnly, engineAddress, readOrCreateKey } from "./address.js";
import { connectEngine, type EngineConnection } from "./client.js";
import { EventLog } from "./event-log.js";
import { EngineServer } from "./server.js";
import { PROTOCOL_VERSION, type Event, type EventData, type KeybindsResult, type ProvidersResult, type SessionOptions, type SessionSummary } from "./protocol.js";
import { WorkspaceTrustError } from "../gate/trust.js";
import { Ledger } from "../ledger/ledger.js";
import { appendCallJournal } from "../session/call-journal.js";
import { osProcessAlive } from "../tools/process-probe.js";

const fixture = fileURLToPath(new URL("./scripted-child.fixture.ts", import.meta.url));
const child = { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), fixture] };

function setup(idleSeconds = 60, trusted = true, firstClientMs?: number, env: NodeJS.ProcessEnv = {}): { server: EngineServer; key: Buffer; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "lykos-engine-"));
  const address = engineAddress(dir);
  const server = new EngineServer({
    address,
    idleSeconds,
    ...(firstClientMs !== undefined ? { firstClientMs } : {}),
    child,
    env,
    globalDir: dir,
    log: () => {},
    trust: async (cwd, flag) => {
      if (trusted || flag) return trusted ? "stored" : "flag";
      throw new WorkspaceTrustError(cwd);
    },
  });
  return { server, key: readOrCreateKey(address), dir };
}

/** Collects one connection's events until `until` holds. */
function collect(conn: EngineConnection, until: (events: Event[]) => boolean, timeoutMs = 15000): Promise<Event[]> {
  const events: Event[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out with ${JSON.stringify(events.map((e) => e.event))}`)), timeoutMs);
    conn.onEvent((e) => {
      events.push(e);
      if (until(events)) {
        clearTimeout(timer);
        resolve(events);
      }
    });
  });
}

const idleAfterTurn = (events: Event[]): boolean => events.some((e) => e.event === "turn.end") && events.at(-1)?.event === "session.status" && (events.at(-1)!.data as { session: SessionSummary }).session.status === "idle";

/** Live events as the server keeps them: each run of one delta type as one event, at its last seq (finding 50). */
function foldDeltas(events: Event[]): Event[] {
  const out: Event[] = [];
  for (const e of events) {
    const prev = out.at(-1);
    const delta = e.event === "message.delta" || e.event === "thinking.delta";
    if (delta && prev !== undefined && prev.event === e.event) {
      const text = (prev.data as { text: string }).text + (e.data as { text: string }).text;
      out[out.length - 1] = { ...e, from: prev.from ?? prev.seq, data: { ...(e.data as { type: "message.delta" }), text } };
    } else {
      out.push(e);
    }
  }
  return out;
}

describe("engine server", () => {
  it("refuses a client without the key, and one of another protocol naming both versions", async () => {
    const { server, key } = setup();
    await server.listen();
    try {
      const ok = await connectEngine(server.address, key);
      assert.equal(ok.welcome.protocol, PROTOCOL_VERSION);
      ok.close();
      await assert.rejects(connectEngine(server.address, Buffer.alloc(32, 7)), /did not prove/);
      await assert.rejects(connectEngine(server.address, key, { protocol: 0 }), new RegExp(`protocol ${PROTOCOL_VERSION}; this client speaks 0`));
    } finally {
      await server.stop("test");
    }
  });

  it("cuts a session's title without splitting a character (TC-1)", async () => {
    const { server, key } = setup();
    await server.listen();
    try {
      const a = await connectEngine(server.address, key, { client: "a" });
      await a.request("subscribe");
      const got = collect(a, idleAfterTurn);
      const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
      await waitStatus(a, s.id, "idle");
      await a.request("session.prompt", { session: s.id, text: `${"x".repeat(79)}\u{1F600} and more` });
      await got;
      const title = (await a.request<SessionSummary[]>("sessions.list"))[0]?.title ?? "";
      assert.equal(title, "x".repeat(79), "the emoji the 80-unit cut lands inside is left out whole");
      a.close();
    } finally {
      await server.stop("test");
    }
  });

  it("gives two clients the same session's events in the same order", async () => {
    const { server, key } = setup();
    await server.listen();
    try {
      const a = await connectEngine(server.address, key, { client: "a" });
      const b = await connectEngine(server.address, key, { client: "b" });
      await a.request("subscribe");
      await b.request("subscribe");
      const gotA = collect(a, idleAfterTurn);
      const gotB = collect(b, idleAfterTurn);
      const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
      await waitStatus(a, s.id, "idle");
      await b.request("session.prompt", { session: s.id, text: "hello world" });
      const [ea, eb] = await Promise.all([gotA, gotB]);
      assert.deepEqual(ea, eb);
      assert.deepEqual(ea.map((e) => e.seq), ea.map((_, i) => i + 1), "seq counts from 1 with no gap");
      const text = ea.filter((e) => e.event === "message.delta").map((e) => (e.data as { text: string }).text).join("");
      assert.equal(text, "hello world");
      const list = await a.request<SessionSummary[]>("sessions.list");
      assert.equal(list[0]?.title, "hello world");
      assert.equal(list[0]?.ledgerSessionId, "ledger-1");
      a.close();
      b.close();
    } finally {
      await server.stop("test");
    }
  });

  it("replays what a dropped client missed, after the last seq it saw", async () => {
    const { server, key } = setup();
    await server.listen();
    try {
      const a = await connectEngine(server.address, key);
      await a.request("subscribe");
      const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
      const first = await collect(a, (ev) => ev.some((e) => e.event === "session.status" && (e.data as { session: SessionSummary }).session.status === "idle"));
      const seen = first.at(-1)!.seq;
      a.close();
      await a.closed;
      const watcher = await connectEngine(server.address, key);
      // Listening before subscribing: the replay can arrive in the same read as the subscribe response, and its
      // events are dispatched before the awaited response resumes this test.
      // `prompt.done` is the last event of a prompt.
      const done = collect(watcher, (ev) => ev.some((e) => e.event === "prompt.done"));
      await watcher.request("subscribe", { after: { [s.id]: seen } });
      await watcher.request("session.prompt", { session: s.id, text: "while you were away" });
      const all = await done;
      // PR 88 finding 50: the server keeps a finished run of deltas as one event, at the run's last seq.
      const folded = foldDeltas(all);
      const again = await connectEngine(server.address, key);
      const resynced = collect(again, (ev) => ev.length === folded.length);
      await again.request("subscribe", { after: { [s.id]: seen } });
      const replay = await resynced;
      assert.deepEqual(replay, folded, "the replay is what came after the last seq seen, each run of deltas as one");
      assert.ok(replay[0]!.seq > seen);
      watcher.close();
      again.close();
    } finally {
      await server.stop("test");
    }
  });

  it("stops writing to a client whose socket is full, and catches it up from the log when it drains (PR 88 finding 50)", () => {
    const { server } = setup();
    // The server's own state, driven directly: a socket that takes three writes before its buffer is full.
    const written: Event[] = [];
    let room = 3;
    const drainers: Array<() => void> = [];
    const socket = {
      destroyed: false,
      write: (line: string) => {
        written.push(JSON.parse(line) as Event);
        return --room > 0;
      },
      once: (name: string, fn: () => void) => {
        if (name === "drain") drainers.push(fn);
      },
    };
    const inner = server as unknown as {
      sessions: Map<string, { summary: { id: string }; events: EventLog }>;
      clients: Set<{ socket: unknown; name: string; follows: Set<string> | "all" | null }>;
      emit: (s: unknown, data: EventData) => void;
    };
    const live = { summary: { id: "s1" }, events: new EventLog("s1") };
    inner.sessions.set("s1", live);
    inner.clients.add({ socket, name: "slow", follows: "all" });
    for (const text of ["a", "b", "c", "d", "e"]) inner.emit(live, { type: "message.delta", text });
    inner.emit(live, { type: "message.end" });
    assert.deepEqual(written.map((e) => e.seq), [1, 2, 3], "nothing is written past a full buffer");
    assert.equal(drainers.length, 1, "one catch-up waits on the drain");
    room = 100;
    drainers.shift()!();
    assert.deepEqual(
      written.slice(3).map((e) => [e.from ?? e.seq, e.seq, "text" in e.data ? e.data.text : e.data.type]),
      [
        [4, 5, "de"],
        [6, 6, "message.end"],
      ],
      "the drain sends what was missed, from the log, the cut run as its rest",
    );
    inner.sessions.clear();
    inner.clients.clear();
  });

  it("delivers final events of a session that ended while the client was lagging, and does not stack drain listeners on resubscribe", async () => {
    const { server } = setup();
    const written: Event[] = [];
    let room = 1;
    const drainers: Array<() => void> = [];
    const socket = {
      destroyed: false,
      write: (line: string) => {
        written.push(JSON.parse(line) as Event);
        return --room > 0;
      },
      once: (name: string, fn: () => void) => {
        if (name === "drain") drainers.push(fn);
      },
    };
    const inner = server as unknown as {
      sessions: Map<string, { summary: SessionSummary; events: EventLog }>;
      clients: Set<{ socket: unknown; name: string; follows: Set<string> | "all" | null; lagging?: boolean; sent?: Map<string, number> }>;
      emit: (s: unknown, data: EventData) => void;
      releaseClosed: (s: unknown) => void;
      subscribe: (c: unknown, params: Record<string, unknown>) => unknown;
    };
    const summary: SessionSummary = { id: "s1", cwd: "/w", status: "running", model: "m", title: null, startedAt: "2026-01-01T00:00:00Z", origin: "tui", ledgerSessionId: null };
    const live = { summary, events: new EventLog("s1") };
    const client: { socket: unknown; name: string; follows: Set<string> | "all" | null; lagging?: boolean; sent?: Map<string, number> } = { socket, name: "slow", follows: "all" };
    inner.sessions.set("s1", live);
    inner.clients.add(client);
    inner.emit(live, { type: "message.delta", text: "a" });
    inner.emit(live, { type: "message.delta", text: "b" });
    // Session ends while client is still lagging: removed from sessions, closed status emitted, released.
    inner.sessions.delete("s1");
    summary.status = "closed";
    inner.emit(live, { type: "session.status", session: { ...summary } });
    inner.releaseClosed(live);
    assert.equal(drainers.length, 1);
    room = 100;
    drainers.shift()!();
    assert.deepEqual(
      written.map((e) => [e.seq, e.data.type]),
      [
        [1, "message.delta"],
        [2, "message.delta"],
        [3, "session.status"],
      ],
      "the closed session's trailing events reach the lagging client on drain",
    );
    assert.equal(client.sent?.has("s1"), false, "closed session's sent entry is dropped after catch-up");

    // Re-subscribing while lagging keeps the ended sessions it still follows, from where their events stopped.
    const s3 = { summary: { ...summary, id: "s3", status: "running" } as SessionSummary, events: new EventLog("s3") };
    inner.sessions.set("s3", s3);
    room = 1;
    inner.emit(s3, { type: "message.delta", text: "p" });
    inner.emit(s3, { type: "message.delta", text: "q" });
    inner.sessions.delete("s3");
    s3.summary.status = "closed";
    inner.emit(s3, { type: "session.status", session: { ...s3.summary } });
    inner.releaseClosed(s3);
    inner.subscribe(client, {});
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(drainers.length, 1);
    written.length = 0;
    room = 100;
    drainers.shift()!();
    assert.deepEqual(
      written.map((e) => [e.session, e.seq, e.data.type]),
      [
        ["s3", 2, "message.delta"],
        ["s3", 3, "session.status"],
      ],
      "a resubscribe while lagging still delivers an ended session's final events, once each",
    );
    assert.equal(client.sent?.has("s3"), false);

    // Re-subscribing while lagging must not write early or stack a second drain listener.
    const live2 = { summary: { ...summary, id: "s2", status: "running" as const }, events: new EventLog("s2") };
    inner.sessions.set("s2", live2);
    room = 1;
    inner.emit(live2, { type: "message.delta", text: "x" });
    inner.emit(live2, { type: "message.delta", text: "y" });
    assert.equal(drainers.length, 1);
    inner.subscribe(client, { after: { s2: 1 } });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(drainers.length, 1, "still one drain listener after resubscribe while lagging");
    room = 100;
    drainers.shift()!();
    assert.equal(written.at(-1)?.session, "s2");
    assert.equal(written.at(-1)?.seq, 2);
    inner.sessions.clear();
    inner.clients.clear();
  });

  it("sends a listed session's events though it ends before the subscription takes (PR 90 re-review)", async () => {
    const { server } = setup();
    const written: Event[] = [];
    const socket = { destroyed: false, write: (line: string) => (written.push(JSON.parse(line) as Event), true), once: () => {} };
    const inner = server as unknown as {
      sessions: Map<string, { summary: SessionSummary; events: EventLog }>;
      clients: Set<unknown>;
      emit: (s: unknown, data: EventData) => void;
      releaseClosed: (s: unknown) => void;
      subscribe: (c: unknown, params: Record<string, unknown>) => { sessions: SessionSummary[] };
    };
    const summary: SessionSummary = { id: "s1", cwd: "/w", status: "running", model: "m", title: null, startedAt: "2026-01-01T00:00:00Z", origin: "tui", ledgerSessionId: null };
    const live = { summary, events: new EventLog("s1") };
    const client = { socket, name: "late", follows: null };
    inner.sessions.set("s1", live);
    inner.clients.add(client);
    inner.emit(live, { type: "message.delta", text: "a" });
    assert.deepEqual(inner.subscribe(client, {}).sessions.map((s) => s.id), ["s1"]);
    // The session ends between the response and the replay.
    inner.sessions.delete("s1");
    summary.status = "closed";
    inner.emit(live, { type: "session.status", session: { ...summary } });
    inner.releaseClosed(live);
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(
      written.map((e) => [e.seq, e.data.type]),
      [
        [1, "message.delta"],
        [2, "session.status"],
      ],
    );
    inner.clients.clear();
  });

  it("sends the session's commands once it boots, and answers an aside without an event", async () => {
    const { server, key } = setup();
    await server.listen();
    try {
      const a = await connectEngine(server.address, key);
      await a.request("subscribe");
      const got = collect(a, (ev) => ev.some((e) => e.event === "commands"));
      const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
      const commands = (await got).find((e) => e.event === "commands")!.data as { commands: { name: string }[] };
      assert.deepEqual(commands.commands.map((c) => c.name), ["/help", "/skill:tdd"]);
      await waitStatus(a, s.id, "idle");
      const before = (await a.request<SessionSummary[]>("sessions.list"))[0];
      const seen: Event[] = [];
      a.onEvent((e) => seen.push(e));
      assert.deepEqual(await a.request("session.aside", { session: s.id, text: "why?" }), { answer: "aside: why?", model: "faux/scripted" });
      await assert.rejects(a.request("session.aside", { session: s.id, text: "fail" }), /overloaded/);
      await assert.rejects(a.request("session.aside", { session: s.id, text: " " }), /needs text/);
      // A recap goes to the child as a recap, with no text needed.
      assert.deepEqual(await a.request("session.recap", { session: s.id }), { answer: "recap: the task, then the next step", model: "faux/scripted" });
      const options = await a.request<SessionOptions>("session.options", { session: s.id });
      assert.equal(options.model, "faux/scripted");
      assert.deepEqual(options.models.map((m) => m.id), ["scripted", "other"]);
      assert.deepEqual([options.effort, options.specialist], ["medium", "build"]);
      assert.deepEqual(seen, [], "an aside and the options send no event");
      assert.deepEqual((await a.request<SessionSummary[]>("sessions.list"))[0], before);
      // `!` shell mode: the command, trimmed, runs in the child, which shows it as a shell call; an empty one is refused.
      assert.deepEqual(await a.request("session.shell", { session: s.id, command: " git status " }), { exitCode: 0 });
      assert.deepEqual(await a.request("session.shell", { session: s.id, command: "fail" }), { exitCode: 1 });
      await assert.rejects(a.request("session.shell", { session: s.id, command: "  " }), /needs a command/);
      assert.deepEqual(
        (seen as Event[]).map((e) => [e.data.type, (e.data as { summary?: string; ok?: boolean }).summary ?? (e.data as { ok?: boolean }).ok]),
        [["tool.start", "git status"], ["tool.end", true], ["tool.start", "fail"], ["tool.end", false]],
      );
      a.close();
    } finally {
      await server.stop("test");
    }
  });

  it("lists a session's jobs, reads and stops one, and moves a running shell call to the background (#48)", async () => {
    const { server, key, dir } = setup();
    await server.listen();
    const work = mkdtempSync(join(tmpdir(), "lykos-jobs-"));
    try {
      const a = await connectEngine(server.address, key);
      await a.request("subscribe");
      const s = await a.request<SessionSummary>("session.start", { cwd: work });
      await waitStatus(a, s.id, "idle");
      type Jobs = { jobs: { id: string; status: string }[]; foreground: { id: string }[] };
      const jobsWhere = (test: (j: Jobs) => boolean): Promise<Jobs> =>
        collect(a, (ev) => ev.some((e) => e.event === "jobs" && test(e.data as Jobs))).then((ev) => ev.filter((e) => e.event === "jobs" && test(e.data as Jobs)).at(-1)!.data as Jobs);
      const started = jobsWhere((j) => j.jobs.some((x) => x.status === "running"));
      await a.request("session.prompt", { session: s.id, text: "job" });
      const id = (await started).jobs[0]!.id;
      const readTickerPid = async (jobId: string): Promise<number> => {
        for (let i = 0; i < 100; i++) {
          const { text } = await a.request<{ text: string }>("session.job.logs", { session: s.id, jobId });
          const pid = /tick \d+ pid (\d+)/.exec(text)?.[1];
          if (pid !== undefined) return Number(pid);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.fail(`job ${jobId} did not print its workload PID`);
      };
      const backgroundPid = await readTickerPid(id);
      const stopped = jobsWhere((j) => j.jobs.some((x) => x.id === id && x.status === "stopped"));
      assert.deepEqual(await a.request("session.job.stop", { session: s.id, jobId: id }), { status: "stopped" });
      await stopped;
      assert.equal(await osProcessAlive(backgroundPid), false, "the stopped job's workload must be gone");
      await assert.rejects(a.request("session.job.stop", { session: s.id, jobId: "job-none" }), /no job job-none/);
      const holding = jobsWhere((j) => j.foreground.length === 1);
      await a.request("session.prompt", { session: s.id, text: "shell" });
      await holding;
      const back = collect(a, (ev) => ev.some((e) => e.event === "tool.end"));
      const moved = await a.request<{ jobs: string[] }>("session.background", { session: s.id });
      assert.equal(moved.jobs.length, 1);
      const end = (await back).find((e) => e.event === "tool.end")!.data as { preview: string };
      assert.match(end.preview, new RegExp(`moved this command to the background as ${moved.jobs[0]}`));
      const movedPid = await readTickerPid(moved.jobs[0]!);
      const gone = jobsWhere((j) => j.jobs.some((x) => x.id === moved.jobs[0] && x.status === "stopped"));
      await a.request("session.job.stop", { session: s.id, jobId: moved.jobs[0] });
      await gone;
      assert.equal(await osProcessAlive(movedPid), false, "the stopped shell workload must be gone");
      a.close();
    } finally {
      await server.stop("test");
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers config.keybinds with what each layer sets and where", async () => {
    const { server, key, dir } = setup();
    const work = mkdtempSync(join(tmpdir(), "lykos-keybinds-"));
    mkdirSync(join(work, ".lykos"));
    writeFileSync(join(dir, "config.yaml"), ["tui:", "  keybinds:", "    leader: ctrl+o", "    app.exit: none", ""].join("\n"));
    writeFileSync(join(work, ".lykos", "config.yaml"), ["tui:", "  keybinds:", "    app.exit: [ctrl+q]", "    input.undo: false", "  colors:", "    accent: '#ff8800'", ""].join("\n"));
    await server.listen();
    try {
      const a = await connectEngine(server.address, key);
      const got = await a.request<KeybindsResult>("config.keybinds", { cwd: work });
      assert.deepEqual(Object.fromEntries(Object.entries(got.keybinds).map(([k, v]) => [k, [v.value, v.source.split(" ")[0]]])), {
        leader: ["ctrl+o", "global"],
        "app.exit": [["ctrl+q"], "project"],
        "input.undo": [false, "project"],
      });
      assert.match(got.keybinds.leader?.source ?? "", /config\.yaml\)$/);
      // #58 items 9 and 10: the colours set, and what a new session starts with.
      assert.deepEqual([got.colors.accent?.value, got.colors.accent?.source.split(" ")[0]], ["#ff8800", "project"]);
      if (got.defaults) {
        assert.ok(got.defaults.specialist.length > 0 && got.defaults.effort.length > 0, JSON.stringify(got.defaults));
      }
      writeFileSync(join(work, ".lykos", "config.yaml"), ["tui:", "  colors:", "    accent: orange", ""].join("\n"));
      await assert.rejects(a.request("config.keybinds", { cwd: work }), /tui\.colors\.accent/);
      writeFileSync(join(work, ".lykos", "config.yaml"), ["tui:", "  keybinds:", "    app.exit: 3", ""].join("\n"));
      await assert.rejects(a.request("config.keybinds", { cwd: work }), /tui\.keybinds\.app\.exit must be/);
      a.close();
    } finally {
      await server.stop("test");
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("lists every provider, adds a custom one and stores a key, with no session open", async () => {
    const { server, key, dir } = setup();
    const work = mkdtempSync(join(tmpdir(), "lykos-providers-"));
    const before = process.env.LYKOS_CREDENTIALS_DB;
    process.env.LYKOS_CREDENTIALS_DB = join(dir, "credentials.db");
    await server.listen();
    try {
      const a = await connectEngine(server.address, key);
      const list = async () => (await a.request<ProvidersResult>("providers.list", { cwd: work })).providers;
      const first = await list();
      assert.ok(first.length > 30, `${first.length} providers`);
      assert.equal(first.find((p) => p.name === "anthropic")?.login, "oauth");
      assert.equal(first.find((p) => p.name === "groq")?.login, "api_key");
      // How each signs in comes from the runtime: Anthropic takes a browser sign-in or a key, Antigravity a browser only.
      const kinds = (name: string) => { const p = first.find((e) => e.name === name); return [p?.oauth, p?.apiKey]; };
      assert.deepEqual(kinds("anthropic"), [true, true]);
      assert.deepEqual(kinds("google-antigravity"), [true, false]);
      assert.deepEqual(kinds("groq"), [false, true]);
      await assert.rejects(a.request("provider.models", { cwd: work, provider: "omniroute" }), /omniroute has no endpoint/);

      const added = await a.request<{ path: string }>("provider.add", { cwd: work, scope: "project", id: "local", api: "openai-completions", baseUrl: "http://localhost:11434/v1", models: "qwen3:8b" });
      assert.equal(added.path, join(work, ".lykos", "config.yaml"));
      await assert.rejects(a.request("provider.add", { cwd: work, scope: "project", id: "groq", api: "openai-completions", baseUrl: "http://x", models: "m" }), /already exists/);
      // Models are optional: the model list's picker adds them later, to the file that declares the provider.
      await a.request("provider.add", { cwd: work, scope: "project", id: "omni", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: "" });
      const at = await a.request<{ path: string }>("provider.model.add", { cwd: work, provider: "omni", model: "auto/best-coding" });
      assert.equal(at.path, added.path);
      assert.match(readFileSync(at.path, "utf8"), /omni:\n(.*\n)*? {4}models:\n {6}- id: "auto\/best-coding"/);
      await assert.rejects(a.request("provider.model.add", { cwd: work, provider: "nowhere", model: "m" }), /nowhere is not declared in a config file/);

      const stored = await a.request<{ message: string }>("credential.add", { provider: "local", key: "sk-SERVER-SECRET" });
      assert.match(stored.message, /logged in to local as key#1/);
      assert.ok(!stored.message.includes("sk-SERVER-SECRET"));
      const local = (await list()).find((p) => p.name === "local");
      assert.deepEqual([local?.configured, local?.reason], [true, "1 credential in the pool"]);

      // A sign-in with no session: started, asked, answered and read by separate calls.
      const { login } = await a.request<{ login: string }>("provider.login", { provider: "omni", apiKey: true });
      type Status = { lines: string[]; ask?: { prompt: string; secret: boolean }; done?: { ok: boolean } };
      const until = async (ok: (s: Status) => boolean): Promise<Status> => {
        for (;;) {
          const s = await a.request<Status>("provider.login.status", { login });
          if (ok(s)) return s;
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      assert.deepEqual((await until((s) => s.ask !== undefined)).ask, { prompt: "omni API key, $VAR or !command", secret: true });
      await a.request("provider.login.answer", { login, answer: "sk-SECOND" });
      const signed = await until((s) => s.done !== undefined);
      assert.equal(signed.done?.ok, true);
      assert.match(signed.lines.join("\n"), /logged in to omni as key#[0-9]/);

      // A name with only a pool credential has no endpoint to call, so it is not offered.
      await a.request("credential.add", { provider: "pool-only", key: "sk-X" });
      assert.equal((await list()).find((p) => p.name === "pool-only"), undefined);

      // What a new session would offer, before one runs: a reasoning model's effort levels, and the specialists.
      const anthropic = (await a.request<{ models: { id: string; reasoning: boolean }[] }>("provider.models", { cwd: work, provider: "anthropic" })).models;
      const thinker = anthropic.find((m) => m.reasoning);
      assert.ok(thinker, "anthropic lists a reasoning model");
      type Preview = { efforts: string[]; specialists: { name: string }[] };
      const preview = await a.request<Preview>("session.preview", { cwd: work, model: `anthropic/${thinker.id}` });
      assert.ok(preview.efforts.includes("high"), preview.efforts.join(","));
      assert.ok(preview.specialists.length > 0);
      assert.deepEqual((await a.request<Preview>("session.preview", { cwd: work, model: "nowhere/none" })).efforts, []);

      // The accounts: listed without secrets, removed as `lykos logout` does (disabled, never deleted).
      const { credentials } = await a.request<{ credentials: { id: number; type: string; label: string }[] }>("credentials.list", { provider: "local" });
      assert.deepEqual(credentials.map((c) => [c.type, c.label]), [["api_key", "key#1"]]);
      assert.ok(!JSON.stringify(credentials).includes("sk-SERVER-SECRET"));
      const removed = await a.request<{ message: string }>("credential.remove", { provider: "local", id: credentials[0]!.id });
      assert.equal(removed.message, "logged out key#1 from local");
      await assert.rejects(a.request("credential.remove", { provider: "local", id: credentials[0]!.id }), /has no credential/);
      assert.equal((await list()).find((p) => p.name === "local")?.configured, false, "no credential left, and no key source declared");

      // The skills a session here would offer, before one starts: `.lykos/skills` among Engine's own places.
      mkdirSync(join(work, ".lykos", "skills", "fold-socks"), { recursive: true });
      writeFileSync(join(work, ".lykos", "skills", "fold-socks", "SKILL.md"), ["---", "name: fold-socks", "description: Folds the socks.", "---", "Fold them.", ""].join("\n"));
      const { skills } = await a.request<{ skills: { name: string; description: string }[] }>("skills.list", { cwd: work });
      assert.deepEqual(skills.find((k) => k.name === "/skill:fold-socks"), { name: "/skill:fold-socks", description: "Folds the socks." });
      a.close();
    } finally {
      if (before === undefined) delete process.env.LYKOS_CREDENTIALS_DB;
      else process.env.LYKOS_CREDENTIALS_DB = before;
      await server.stop("test");
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("refuses an untrusted workspace unless the start says trust", async () => {
    const { server, key } = setup(60, false);
    await server.listen();
    try {
      const a = await connectEngine(server.address, key);
      await assert.rejects(a.request("session.start", { cwd: process.cwd() }), /untrusted workspace/);
      const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd(), trust: true });
      assert.equal(s.status, "starting");
      a.close();
    } finally {
      await server.stop("test");
    }
  });

  it("exits at once with 0 after the last client leaves", async () => {
    const { server, key } = setup(0);
    await server.listen();
    const a = await connectEngine(server.address, key);
    const t = Date.now();
    a.close();
    assert.equal(await server.exited, "idle for 0s");
    assert.ok(Date.now() - t < 1000, `exited in ${Date.now() - t} ms`);
  });

  it("with idle 0, waits for its first client, and exits when none comes", async () => {
    const { server, key } = setup(0, true, 1500);
    await server.listen();
    let exited = false;
    void server.exited.then(() => (exited = true));
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(exited, false, "the client that started it has time to connect");
    const a = await connectEngine(server.address, key);
    a.close();
    assert.equal(await server.exited, "idle for 0s");

    const lone = setup(0, true, 500);
    await lone.server.listen();
    const t = Date.now();
    assert.equal(await lone.server.exited, "no client within 0.5s of starting");
    assert.ok(Date.now() - t >= 400, `exited after ${Date.now() - t} ms`);
  });

  it("waits the idle time, and never exits while a session runs", async () => {
    const { server, key } = setup(1);
    await server.listen();
    const a = await connectEngine(server.address, key);
    const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
    await waitStatus(a, s.id, "idle", true);
    await a.request("session.prompt", { session: s.id, text: "hold" });
    await waitStatus(a, s.id, "running");
    a.close();
    let exited = false;
    void server.exited.then(() => (exited = true));
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(exited, false, "a running session keeps the server up past the idle time");
    const b = await connectEngine(server.address, key);
    await b.request("session.prompt", { session: s.id, text: "release" });
    await waitStatus(b, s.id, "idle", true);
    const t = Date.now();
    b.close();
    await server.exited;
    const waited = Date.now() - t;
    assert.ok(waited >= 900 && waited < 3000, `waited ${waited} ms for an idle time of 1 s`);
  });

  it("stays up for a background job left running, and goes once it ends", async () => {
    const { server, key } = setup(0);
    await server.listen();
    const a = await connectEngine(server.address, key);
    const s = await a.request<SessionSummary>("session.start", { cwd: process.cwd() });
    await waitStatus(a, s.id, "idle", true);
    const started = collect(a, (events) => events.some((e) => e.data.type === "jobs" && e.data.jobs.some((j) => j.status === "running")));
    await a.request("subscribe", { sessions: [s.id] });
    await a.request("session.prompt", { session: s.id, text: "job" });
    const event = (await started).find((e) => e.data.type === "jobs" && e.data.jobs.length > 0)!;
    const jobId = event.data.type === "jobs" ? event.data.jobs[0]!.id : "";
    a.close();
    let exited = false;
    void server.exited.then(() => (exited = true));
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(exited, false, "the job keeps the server up");
    const b = await connectEngine(server.address, key);
    await b.request("session.job.stop", { session: s.id, jobId });
    b.close();
    await server.exited;
  });

  it("stops on server.shutdown while a client stays connected", async () => {
    const { server, key } = setup(60);
    await server.listen();
    const a = await connectEngine(server.address, key);
    const t = Date.now();
    await a.request("server.shutdown");
    assert.equal(await server.exited, "shutdown requested");
    assert.ok(Date.now() - t < 3000, `stopped in ${Date.now() - t} ms`);
    await a.closed;
  });

  it("refuses a second server on the same address", async () => {
    const { server, dir } = setup();
    await server.listen();
    try {
      const second = new EngineServer({ address: engineAddress(dir), idleSeconds: 60, child, log: () => {} });
      await assert.rejects(second.listen(), (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE");
    } finally {
      await server.stop("test");
    }
  });

  it("refuses a key file other users can read", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-engine-"));
    const address = engineAddress(dir);
    writeFileSync(address.keyPath, "00".repeat(32), { mode: 0o644 });
    assert.throws(() => readOrCreateKey(address), /readable by other users/);
  });

  it("gives a new key file an owner-only ACL on Windows", { skip: process.platform !== "win32" }, () => {
    const address = engineAddress(mkdtempSync(join(tmpdir(), "lykos-engine-")));
    readOrCreateKey(address);
    // icacls prints the path, then one "<account>:<rights>" entry per line, then a summary line.
    const entries = execFileSync("icacls", [address.keyPath], { encoding: "utf8" })
      .replace(address.keyPath, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes(":("));
    assert.deepEqual(entries.map((e) => e.split(":(")[0]!.split("\\").at(-1)), [userInfo().username], entries.join("; "));
    assert.ok(!entries[0]!.includes("(I)"), "not inherited");
  });

  // Outside the profile, where a directory's ACL lets other signed-in users read what it inherits (the checkout,
  // when it is not under the profile itself).
  const outside = join(fileURLToPath(new URL("../../", import.meta.url)), ".scratch");
  it("replaces an existing key file whose ACL is not owner-only, on Windows outside the profile", { skip: process.platform !== "win32" || !relative(homedir(), outside).startsWith("..") }, () => {
    mkdirSync(outside, { recursive: true });
    const address = engineAddress(mkdtempSync(join(outside, "lykos-engine-")));
    writeFileSync(address.keyPath, "00".repeat(32));
    assert.ok(!aclIsOwnerOnly(address.keyPath), "the planted key inherits its directory's ACL");
    const key = readOrCreateKey(address);
    assert.notDeepEqual(key, Buffer.alloc(32, 0));
    assert.ok(aclIsOwnerOnly(address.keyPath));
  });

  it("starts over a temp key file a dead server left under this pid", () => {
    const address = engineAddress(mkdtempSync(join(tmpdir(), "lykos-engine-")));
    mkdirSync(address.dir, { recursive: true });
    writeFileSync(`${address.keyPath}.${process.pid}.tmp`, "");
    assert.equal(readOrCreateKey(address).length, 32);
  });
});

/** Polls `sessions.list` until the session has `status`; with `subscribe` it also ignores events. */
async function waitStatus(conn: EngineConnection, id: string, status: SessionSummary["status"], _quiet = false): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const list = await conn.request<SessionSummary[]>("sessions.list");
    if (list.find((s) => s.id === id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`session ${id} never reached ${status}`);
}

describe("sessions, rename, archive, export and worktrees (P5 #42)", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

  /** A project with one recorded session, "s1", and a commit. */
  function project(): string {
    const cwd = mkdtempSync(join(tmpdir(), "lykos-engine-project-"));
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, "a.txt"), "a\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "first");
    mkdirSync(join(cwd, ".lykos"));
    const led = Ledger.open(join(cwd, ".lykos", "ledger.db"));
    led.startSession({ id: "s1", brief: "first go", startedUtc: "2026-09-01T00:00:00.000Z" });
    led.endSession({ id: "s1", endedUtc: "2026-09-01T00:30:00.000Z" });
    led.close();
    mkdirSync(join(cwd, ".lykos", "sessions", "s1"), { recursive: true });
    writeFileSync(join(cwd, ".lykos", "sessions", "s1", "transcript.jsonl"), "");
    return cwd;
  }

  it("lists, renames, exports and archives a recorded session; the archived one is listed only on request", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    try {
      const c = await connectEngine(server.address, key);
      type History = { rows: { id: string; title: string | null; archived: boolean }[]; live: Record<string, string> };
      const first = await c.request<History>("sessions.history", { cwd });
      assert.deepEqual(first.rows.map((r) => [r.id, r.title]), [["s1", "first go"]]);
      await c.request("session.rename", { cwd, ledgerSessionId: "s1", title: "the parser" });
      assert.equal((await c.request<History>("sessions.history", { cwd })).rows[0]!.title, "the parser");
      const exported = await c.request<{ markdown: string }>("session.export", { cwd, ledgerSessionId: "s1" });
      assert.match(exported.markdown, /^# Session s1/);
      const file = { cwd, ledgerSessionId: "s1", file: "s1.md" };
      const said = async (params: Record<string, unknown>): Promise<string> => (await c.request<{ path: string }>("session.export", params)).path;
      assert.equal(await said(file), join(cwd, "s1.md"));
      writeFileSync(join(cwd, "s1.md"), "# Session s1\nmy notes\n");
      assert.equal(await said(file), join(cwd, "s1-2.md"), "an export the user wrote in is not replaced");
      assert.equal(readFileSync(join(cwd, "s1.md"), "utf8"), "# Session s1\nmy notes\n");
      assert.equal(await said({ ...file, file: "a.txt" }), join(cwd, "a-2.txt"));
      assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "a\n");
      await c.request("session.archive", { cwd, ledgerSessionId: "s1" });
      assert.deepEqual((await c.request<History>("sessions.history", { cwd })).rows, []);
      const all = await c.request<History>("sessions.history", { cwd, archived: true });
      assert.deepEqual(all.rows.map((r) => [r.id, r.archived]), [["s1", true]]);
      await assert.rejects(c.request("session.rename", { cwd, ledgerSessionId: "nope", title: "x" }), /no session nope/);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("archiving a session that crashed writes the calls it made to the ledger first", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    const ledgerPath = join(cwd, ".lykos", "ledger.db");
    try {
      const led = Ledger.open(ledgerPath);
      led.startSession({ id: "crashed", brief: "went down", startedUtc: "2026-09-02T00:00:00.000Z" });
      led.close();
      appendCallJournal(ledgerPath, "crashed", { hop: "direct", source: "assistant_message", provider: "deepseek", model: "deepseek-v4-flash", input: 5000, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, costUsd: 0, ts: Date.parse("2026-09-02T00:01:00Z") });
      const c = await connectEngine(server.address, key);
      await c.request("session.archive", { cwd, ledgerSessionId: "crashed" });
      const after = Ledger.open(ledgerPath);
      const row = after.db.prepare(`SELECT COUNT(*) AS calls, SUM(cost_usd) AS usd FROM calls WHERE session_id = 'crashed'`).get() as { calls: number; usd: number | null };
      after.close();
      assert.equal(row.calls, 1);
      assert.ok((row.usd ?? 0) > 0);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("opens an old session from its transcript at once, and starts it only when it is sent a prompt", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    try {
      const dir = join(cwd, ".lykos", "sessions", "s9");
      mkdirSync(dir, { recursive: true });
      const records = [
        { kind: "user_message", text: "fix the parser", turn_index: 0, ts_utc: "2026-11-25T00:00:00.000Z" },
        { kind: "assistant_message", text: "fixed", turn_index: 1, ts_utc: "2026-11-25T00:00:01.000Z" },
      ];
      writeFileSync(join(dir, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const c = await connectEngine(server.address, key);
      const seen: Event[] = [];
      c.onEvent((e) => seen.push(e));
      await c.request("subscribe");
      const opened = await c.request<SessionSummary>("session.start", { cwd, resume: "s9" });
      assert.equal(opened.status, "idle");
      for (let i = 0; i < 100 && !seen.some((e) => e.session === opened.id && e.data.type === "message.delta"); i += 1) await new Promise((r) => setTimeout(r, 20));
      const shown = seen.filter((e) => e.session === opened.id).map((e) => e.data.type);
      assert.deepEqual(shown, ["session.status", "message.user", "message.delta", "message.end"], "the history, and no child");
      await c.request("session.prompt", { session: opened.id, text: "and the lexer" });
      let said: string[] = [];
      for (let i = 0; i < 300 && !said.includes("and the lexer"); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        said = seen.filter((e) => e.session === opened.id && (e.data.type === "system" || e.data.type === "message.user")).map((e) => (e.data as { text: string }).text);
      }
      assert.ok(said.includes("history shown by the server"), "the child does not show the history again");
      assert.equal(said.at(-1), "and the lexer", "the prompt that started it reaches it once it is ready");
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("names the model that last answered, and the specialist and effort its resume goes on with, on a reopened session's tab (PR 88 finding 25)", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    try {
      const dir = join(cwd, ".lykos", "sessions", "s8");
      mkdirSync(dir, { recursive: true });
      const records = [
        { kind: "user_message", text: "fix the parser", turn_index: 0, ts_utc: "2026-11-25T00:00:00.000Z" },
        { kind: "assistant_message", text: "fixed", final: true, model: "faux/later", turn_index: 1, ts_utc: "2026-11-25T00:00:01.000Z" },
        { kind: "intervention", action: "specialist", detail: "debug", turn_index: 2, ts_utc: "2026-11-25T00:00:02.000Z" },
        { kind: "intervention", action: "effort", detail: "low", turn_index: 2, ts_utc: "2026-11-25T00:00:02.000Z" },
      ];
      writeFileSync(join(dir, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const c = await connectEngine(server.address, key);
      const seen: Event[] = [];
      c.onEvent((e) => seen.push(e));
      await c.request("subscribe");
      const opened = await c.request<SessionSummary>("session.start", { cwd, resume: "s8" });
      const named = (): boolean => seen.some((e) => e.session === opened.id && e.data.type === "session.status" && (e.data as { session: SessionSummary }).session.model === "faux/later");
      for (let i = 0; i < 100 && !named(); i += 1) await new Promise((r) => setTimeout(r, 20));
      const last = seen.filter((e) => e.session === opened.id && e.data.type === "session.status").at(-1);
      const said = (last!.data as { session: SessionSummary }).session;
      assert.equal(said.model, "faux/later");
      assert.equal(said.specialist, "debug", "the footer names it before anything is typed");
      assert.equal(said.effort, "low");
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("moves a session keeping its ledger, checks the target before closing it, and never resumes one ledger session twice", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    const elsewhere = mkdtempSync(join(tmpdir(), "lykos-engine-elsewhere-"));
    try {
      const c = await connectEngine(server.address, key);
      // Every event from the subscribe on, so none is missed between a reply and a wait.
      const seen: Event[] = [];
      c.onEvent((e) => seen.push(e));
      await c.request("subscribe");
      const ledgerOf = async (id: string): Promise<string> => {
        for (let i = 0; i < 300; i += 1) {
          const said = seen.find((e) => e.session === id && e.data.type === "system");
          if (said !== undefined) return (said.data as { text: string }).text.replace(/^ledger /, "");
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`no ledger said by ${id}`);
      };
      await c.request("session.rename", { cwd, ledgerSessionId: "s1", title: "the parser" });
      const first = await c.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      assert.equal(first.title, "the parser", "a resumed session keeps its title, so its tab is named");
      // Opened, it only shows its history: no child runs until it is sent something.
      assert.equal(first.status, "idle");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(seen.filter((e) => e.session === first.id && e.data.type === "system").length, 0, "no child started");
      await assert.rejects(c.request("session.options", { session: first.id }), /not running yet/, "showing its tab starts nothing");
      await c.request("session.options", { session: first.id, wake: true });
      const ledger = await ledgerOf(first.id);
      assert.equal(ledger, join(cwd, ".lykos", "ledger.db"));
      await assert.rejects(c.request("session.start", { cwd, resume: "s1" }), /already open/, "one ledger session runs in one child");
      await assert.rejects(c.request("session.move", { session: first.id, cwd: join(cwd, "nope") }), /not a directory/);
      assert.equal((await c.request<SessionSummary[]>("sessions.list", {})).find((s) => s.id === first.id)?.status, "idle", "a bad target leaves it running");
      // cd outside the project, then move again: the ledger stays the project's.
      const moved = await c.request<SessionSummary>("session.move", { session: first.id, cwd: elsewhere });
      await c.request("session.options", { session: moved.id, wake: true });
      assert.equal(await ledgerOf(moved.id), ledger);
      const back = await c.request<SessionSummary>("session.move", { session: moved.id, cwd });
      await c.request("session.options", { session: back.id, wake: true });
      assert.equal(await ledgerOf(back.id), ledger);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("a move whose session cannot start there fails, and the session is open again where it was", async () => {
    const cwd = project();
    const elsewhere = mkdtempSync(join(tmpdir(), "lykos-move-"));
    const { server, key } = setup(60, true, undefined, { LYKOS_TEST_REFUSE_CWD: elsewhere });
    await server.listen();
    try {
      const c = await connectEngine(server.address, key);
      const first = await c.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      await assert.rejects(c.request("session.move", { session: first.id, cwd: elsewhere }), /could not start in/);
      const open = await c.request<SessionSummary[]>("sessions.list", {});
      assert.deepEqual(open.map((s) => [s.id, s.cwd, s.ledgerSessionId, s.status]), [[first.id, cwd, "s1", "idle"]], "under the id its tab has");
      const turn = collect(c, idleAfterTurn);
      await c.request("subscribe", { sessions: [first.id] });
      await c.request("session.prompt", { session: first.id, text: "still here" });
      await turn;
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("a prompt sent while a session moves reaches the session that continues it", async () => {
    const cwd = project();
    const elsewhere = mkdtempSync(join(tmpdir(), "lykos-move-"));
    const { server, key } = setup(60, true, undefined, { LYKOS_TEST_CHILD_EXIT_DELAY_MS: "1000" });
    await server.listen();
    try {
      const c = await connectEngine(server.address, key);
      const first = await c.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      await c.request("session.options", { session: first.id, wake: true });
      await c.request("subscribe");
      const turn = collect(c, (events) => events.some((e) => e.event === "turn.end"));
      const moving = c.request<SessionSummary>("session.move", { session: first.id, cwd: elsewhere });
      await new Promise((r) => setTimeout(r, 200));
      await c.request("session.prompt", { session: first.id, text: "typed meanwhile" });
      const moved = await moving;
      const events = await turn;
      assert.equal(events.find((e) => e.event === "turn.end")?.session, moved.id);
      assert.deepEqual((await c.request<SessionSummary[]>("sessions.list", {})).map((s) => s.id), [moved.id]);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("a session that is moving is not opened a second time, and what is asked of it meanwhile is answered", async () => {
    const cwd = project();
    const elsewhere = mkdtempSync(join(tmpdir(), "lykos-move-"));
    const { server, key } = setup(60, true, undefined, { LYKOS_TEST_CHILD_EXIT_DELAY_MS: "1000" });
    await server.listen();
    try {
      const c = await connectEngine(server.address, key);
      const first = await c.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      await c.request("session.options", { session: first.id, wake: true });
      const moving = c.request<SessionSummary>("session.move", { session: first.id, cwd: elsewhere });
      await new Promise((r) => setTimeout(r, 200));
      const asked = c.request("session.options", { session: first.id });
      asked.catch(() => {});
      await assert.rejects(c.request("session.start", { cwd, resume: "s1" }), /already open/);
      const moved = await moving;
      await asked;
      assert.deepEqual((await c.request<SessionSummary[]>("sessions.list", {})).map((s) => s.id), [moved.id]);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("says that a session's process ended by itself, with its exit code", async () => {
    const cwd = project();
    const { server, key } = setup(60, true, undefined, { LYKOS_TEST_DIE_ON_START: "1" });
    await server.listen();
    try {
      const c = await connectEngine(server.address, key);
      await c.request("subscribe");
      const seen = collect(c, (events) => events.some((e) => e.event === "session.status" && (e.data as { session: SessionSummary }).session.status === "closed"));
      await c.request("session.start", { cwd });
      const said = (await seen).flatMap((e) => (e.data.type === "system" ? [e.data] : []));
      assert.equal(said.length, 1);
      assert.match(said[0]!.text, /ended unexpectedly \(exit code 7\)/);
      assert.equal(said[0]!.level, "error");
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reopens a session as soon as its closed event is announced", async () => {
    const { server, key, dir } = setup(60, true, undefined, { LYKOS_TEST_CHILD_EXIT_DELAY_MS: "1000" });
    const cwd = project();
    await server.listen();
    try {
      const client = await connectEngine(server.address, key);
      await client.request("subscribe");
      const first = await client.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      await client.request("session.options", { session: first.id, wake: true });
      const closed = collect(client, (events) => events.some((event) =>
        event.session === first.id && event.data.type === "session.status" && event.data.session.status === "closed"));
      await client.request("session.close", { session: first.id });
      await closed;
      const reopened = await client.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      assert.equal(reopened.ledgerSessionId, "s1");
      // Archiving and reopening keeps the session's saved title (PR 88 finding 46).
      await client.request("session.close", { session: reopened.id });
      await client.request("session.rename", { cwd, ledgerSessionId: "s1", title: "Saved title" });
      await client.request("session.archive", { cwd, ledgerSessionId: "s1" });
      const reopenedArchived = await client.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      assert.equal(reopenedArchived.title, "Saved title", "an archived session keeps its title when reopened");
      client.close();
    } finally {
      await server.stop("test");
      await rm(cwd, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates, lists and removes a worktree; its work stays on its branch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-engine-wt-"));
    const address = engineAddress(dir);
    const server = new EngineServer({ address, idleSeconds: 60, child, globalDir: dir, log: () => {}, worktreesRoot: join(dir, "worktrees"), trust: async () => "stored" });
    await server.listen();
    const cwd = project();
    try {
      const c = await connectEngine(server.address, readOrCreateKey(address));
      const made = await c.request<{ path: string; branch: string }>("worktree.create", { cwd, name: "spike" });
      assert.equal(made.branch, "lykos/spike");
      const listed = await c.request<{ path: string; main: boolean }[]>("worktree.list", { cwd });
      assert.equal(listed.length, 2);
      writeFileSync(join(made.path, "a.txt"), "b\n");
      const removed = await c.request<{ removed: boolean; savedUncommitted: boolean }>("worktree.remove", { cwd, path: made.path });
      assert.deepEqual([removed.removed, removed.savedUncommitted], [true, true]);
      assert.equal(git(cwd, "show", "lykos/spike:a.txt"), "b");
      await assert.rejects(c.request("worktree.remove", { cwd, path: cwd }), /own checkout|not a worktree/);
      // P5 #46: the diff viewer's changes.
      writeFileSync(join(cwd, "a.txt"), "changed\n");
      const diff = await c.request<{ base: string; files: { file: string; patch: string }[] }>("vcs.diff", { cwd, mode: "working" });
      assert.equal(diff.base, "HEAD");
      assert.deepEqual(diff.files.map((f) => f.file), ["a.txt"]);
      assert.match(diff.files[0]!.patch, /^\+changed$/m);
      await assert.rejects(c.request("vcs.diff", { cwd, mode: "nope" }), /unknown mode/);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reads and updates project permissions via permissions.get and permissions.set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-engine-perm-"));
    const address = engineAddress(dir);
    const server = new EngineServer({ address, idleSeconds: 60, child, globalDir: dir, log: () => {}, trust: async () => "stored" });
    await server.listen();
    const cwd = project();
    try {
      const c = await connectEngine(server.address, readOrCreateKey(address));
      const initial = await c.request<{ mode: string; outside: { read: string; write: string }; extraDirs: string[]; allow: string[] }>("permissions.get", { cwd });
      assert.equal(initial.mode, "manual");
      const updated = await c.request<{ mode: string; outside: { read: string; write: string }; report?: string }>("permissions.set", { cwd, args: "mode accept-edits" });
      assert.equal(updated.mode, "accept-edits");
      assert.match(updated.report ?? "", /Accept edits/i);
      const afterOutside = await c.request<{ outside: { read: string; write: string } }>("permissions.set", { cwd, args: "outside read allow" });
      assert.equal(afterOutside.outside.read, "allow");
      const reloaded = await c.request<{ mode: string; outside: { read: string; write: string } }>("permissions.get", { cwd });
      assert.equal(reloaded.mode, "accept-edits");
      assert.equal(reloaded.outside.read, "allow");
      await assert.rejects(c.request("permissions.set", { cwd, args: "mode bogus" }), /unknown|invalid|usage/i);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a unique resume prefix to the full id before checking duplicates and reading its transcript, and refuses an ambiguous prefix listing matches (BFR-13)", async () => {
    const { server, key } = setup();
    await server.listen();
    const cwd = project();
    try {
      const led = Ledger.open(join(cwd, ".lykos", "ledger.db"));
      led.startSession({ id: "3f2a1111-aaaa", brief: "parser fix", startedUtc: "2026-09-02T00:00:00.000Z" });
      led.endSession({ id: "3f2a1111-aaaa", endedUtc: "2026-09-02T00:10:00.000Z" });
      led.startSession({ id: "3f2a2222-bbbb", brief: "lexer fix", startedUtc: "2026-09-03T00:00:00.000Z" });
      led.endSession({ id: "3f2a2222-bbbb", endedUtc: "2026-09-03T00:10:00.000Z" });
      led.close();
      for (const [sid, prompt] of [["3f2a1111-aaaa", "fix the parser"], ["3f2a2222-bbbb", "fix the lexer"]] as const) {
        const sdir = join(cwd, ".lykos", "sessions", sid);
        mkdirSync(sdir, { recursive: true });
        const records = [
          { kind: "user_message", text: prompt, turn_index: 0, ts_utc: "2026-09-02T00:00:00.000Z" },
          { kind: "assistant_message", text: "done", turn_index: 1, ts_utc: "2026-09-02T00:00:01.000Z" },
        ];
        writeFileSync(join(sdir, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      }
      const c = await connectEngine(server.address, key);
      const seen: Event[] = [];
      c.onEvent((e) => seen.push(e));
      await c.request("subscribe");

      // Ambiguous prefix lists the matching ids.
      await assert.rejects(
        c.request("session.start", { cwd, resume: "3f2a" }),
        (err: Error) => /ambiguous/i.test(err.message) && err.message.includes("3f2a1111-aaaa") && err.message.includes("3f2a2222-bbbb"),
      );

      // Unique prefix resolves to the full id, reads its transcript with no error, and keeps its title.
      const opened = await c.request<SessionSummary>("session.start", { cwd, resume: "3f2a1" });
      assert.equal(opened.ledgerSessionId, "3f2a1111-aaaa");
      assert.equal(opened.title, "parser fix");
      assert.equal(opened.status, "idle");
      for (let i = 0; i < 100 && !seen.some((e) => e.session === opened.id && e.data.type === "message.user"); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const sysErrors = seen.filter((e) => e.session === opened.id && e.data.type === "system");
      assert.deepEqual(sysErrors, [], "no 'could not be read' error before opening");
      assert.ok(seen.some((e) => e.session === opened.id && e.data.type === "message.user"));

      // Duplicate guard uses the full id: both full id and another prefix of the same session are refused.
      await assert.rejects(c.request("session.start", { cwd, resume: "3f2a1111-aaaa" }), /already open/);
      await assert.rejects(c.request("session.start", { cwd, resume: "3f2a11" }), /already open/);
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns held prompts via prompt.set when a shelved session's resume is refused (BFR-12)", async () => {
    const { server, key } = setup(60, true, undefined, { LYKOS_TEST_REFUSE_START: "claimed by another process" });
    await server.listen();
    const cwd = project();
    try {
      const dir = join(cwd, ".lykos", "sessions", "s1");
      const records = [
        { kind: "user_message", text: "earlier prompt", turn_index: 0, ts_utc: "2026-09-01T00:00:00.000Z" },
        { kind: "assistant_message", text: "earlier reply", turn_index: 1, ts_utc: "2026-09-01T00:00:01.000Z" },
      ];
      writeFileSync(join(dir, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const c = await connectEngine(server.address, key);
      const seen: Event[] = [];
      c.onEvent((e) => seen.push(e));
      await c.request("subscribe");
      const opened = await c.request<SessionSummary>("session.start", { cwd, resume: "s1" });
      assert.equal(opened.status, "idle");
      await c.request("session.prompt", { session: opened.id, text: "keep this long prompt" });
      for (let i = 0; i < 1000 && !seen.some((e) => e.session === opened.id && e.data.type === "session.status" && e.data.session.status === "closed"); i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const mine = seen.filter((e) => e.session === opened.id);
      const returned = mine.find((e) => e.data.type === "prompt.set");
      const closed = mine.find((e) => e.data.type === "session.status" && e.data.session.status === "closed");
      const reason = mine.find((e) => e.data.type === "system" && e.data.text.includes("claimed by another process"));
      assert.ok(reason, "refusal reason was emitted");
      assert.ok(returned?.data.type === "prompt.set" && returned.data.text === "keep this long prompt", `held prompt returned via prompt.set; got ${JSON.stringify(mine.map((e) => e.data))}`);
      assert.ok(closed && returned.seq < closed.seq, "prompt.set arrives before closed");
      c.close();
    } finally {
      await server.stop("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
