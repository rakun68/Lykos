// P24 T319 (#79): job wake (D13), headless waits (D15), and /rewind stopping jobs (D16).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SHIPPED_DEFAULTS } from "../config/defaults.js";
import { createCheckpoint, listCheckpoints } from "../loop/checkpoint.js";
import { newRetryObservation } from "../loop/retry-observer.js";
import { runInteractiveLoop, type InteractiveSession, type LineSource } from "../session/interactive.js";
import { JobWakeQueue } from "../session/job-wake.js";
import { LiveRewind } from "../session/rewind.js";
import type { StandaloneSessionState } from "../session/session.js";
import { readTranscript, type UserMessageEvent } from "../session/transcript.js";
import type { AgentUi } from "../surface/s0.js";
import { buildCheckpointTools, newCheckpointProposalState } from "../tools/checkpoint-tools.js";
import { JobRegistry } from "../tools/job-runner.js";
import { call, lastToolResult, reply, runScriptedSession, say } from "./scripted-session.js";

function bgConfig(bgAfterMs: number): string {
  return [
    "engine:",
    "  codemode:",
    "    enabled: true",
    `    background_after_ms: ${bgAfterMs}`,
    "    max_background: 4",
    "",
  ].join("\n");
}

function sleepCmd(ms: number, tag = "slept"): string {
  return `node -e "setTimeout(() => console.log('${tag}-${ms}'), ${ms})"`;
}

function captureUi(): AgentUi & { systemTexts: string[]; userTexts: string[] } {
  return {
    view: { blocks: [], hud: null, toolsCollapsed: true, thinkingCollapsed: false },
    streamed: false,
    systemTexts: [],
    userTexts: [],
    writeUser(text: string) {
      this.userTexts.push(text);
    },
    writeSystem(text: string) {
      this.systemTexts.push(text);
    },
    writeHud() {
      return null as never;
    },
    renderApproval() {
      return "";
    },
    attach() {
      return () => {};
    },
    snapshotJson() {
      return "{}";
    },
  };
}

class ScriptedLineSource implements LineSource {
  private queue: string[] = [];
  private waiters: Array<(v: string | null) => void> = [];
  private closed = false;

  push(line: string): void {
    const w = this.waiters.shift();
    if (w) w(line);
    else this.queue.push(line);
  }

  next(): Promise<string | null> {
    return new Promise((resolve) => {
      if (this.queue.length > 0) {
        resolve(this.queue.shift()!);
        return;
      }
      if (this.closed) {
        resolve(null);
        return;
      }
      this.waiters.push(resolve);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) w(null);
  }
}

class QuickFakeSession implements InteractiveSession {
  readonly sessionId = "sess-t319";
  readonly systemPrompt = "system";
  readonly sessionManager = { getLeafId: () => null, getBranch: () => [] };
  isIdle = true;
  readonly promptCalls: string[] = [];
  private listeners = new Set<(event: unknown) => void>();

  async prompt(text: string): Promise<void> {
    this.isIdle = false;
    this.promptCalls.push(text);
    this.isIdle = true;
    for (const l of this.listeners) l({ type: "agent_end" });
  }
  async waitForIdle(): Promise<void> {}
  async steer(): Promise<void> {}
  async abort(): Promise<void> {}
  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getActiveToolNames(): string[] {
    return ["read", "bash"];
  }
  dispose(): void {}
}

function freshState(): StandaloneSessionState {
  return {
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      nestedInput: 0,
      nestedOutput: 0,
      nestedCacheRead: 0,
      nestedCacheWrite: 0,
      calls: [],
    },
    toolCalls: [],
    turns: 0,
    lastText: "",
    humanInterventions: 0,
    retry: newRetryObservation(),
  };
}

function waitFor(pred: () => boolean, timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("P24 T319: job wake, headless waits, rewind stops jobs", () => {
  it("D15 headless: a run whose agent ends its turn while a background script runs continues when the script ends and records automatic_turns", async () => {
    let sawWakePrompt = "";
    const run = await runScriptedSession({
      config: bgConfig(200),
      files: { "a.txt": "alpha\n" },
      script: [
        reply(
          call("codemode", {
            code: `await tools.bash({ command: ${JSON.stringify(sleepCmd(700, "wake"))} }); return "BG_SCRIPT_FINISHED";`,
          }),
        ),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /still running in the background/);
          // End turn immediately while the background script is still running.
          return reply(say("waiting for background work"));
        },
        (ctx) => {
          // D15 wakes the headless session with the script's result notice.
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
          sawWakePrompt = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((p) => (p.type === "text" ? p.text : "")).join("")
              : "";
          return reply(say("got background result"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(sawWakePrompt, /BG_SCRIPT_FINISHED/);

    const row = run.session();
    assert.equal(row.automatic_turns, 1, "ledger sessions.automatic_turns records the automatic wake turn");

    const { events } = readTranscript(String(row.transcript_path));
    const autoMsgs = events.filter(
      (e): e is typeof e & UserMessageEvent => e.kind === "user_message" && e.automatic === true,
    );
    assert.equal(autoMsgs.length, 1);
    assert.match(autoMsgs[0]!.text, /BG_SCRIPT_FINISHED/);
  });

  it("D13 mid-turn: a background job finishing during a turn rides the next tool result", async () => {
    let sawNoticeOnToolResult = "";
    const run = await runScriptedSession({
      config: bgConfig(0),
      files: { "a.txt": "hello\n" },
      script: [
        // Start a fast shell job via hub start.
        reply(call("tool_call", { name: "hub", arguments: { op: "start", command: `node -e "setTimeout(() => console.log('midturn'), 150)"` } })),
        // Bash polls until the job's process is gone (reaped by the session), then waits a little for its close to
        // land, so the job ends inside this turn however slow the machine (fixed sleeps lost the race on CI).
        (ctx) => {
          const pid = /pid (\d+)/.exec(lastToolResult(ctx).text)?.[1];
          assert.ok(pid !== undefined, "hub start reports the job's pid");
          return reply(call("bash", { command: `node -e "const t = setInterval(() => { try { process.kill(${pid}, 0) } catch { clearInterval(t); setTimeout(() => console.log('wait'), 500) } }, 20)"` }));
        },
        // The next tool result carries the job completion notice
        (ctx) => {
          sawNoticeOnToolResult = lastToolResult(ctx).text;
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.match(sawNoticeOnToolResult, /exited with code 0; `hub logs job-/);
    assert.equal(run.session().automatic_turns, 0, "mid-turn notice rode tool result without starting an automatic turn");
  });

  it("D13 idle interactive: job ending starts 1 automatic turn, hub stop starts none, and max_automatic_turns pauses notices until user input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-t319-wake-"));
    const jobWake = new JobWakeQueue();
    const jobs = new JobRegistry({
      cwd: dir,
      onEnd: (job) => jobWake.onJobEnd(job),
    });
    try {
      const session = new QuickFakeSession();
      const lineSource = new ScriptedLineSource();
      const state = freshState();
      const ui = captureUi();
      const config = {
        ...SHIPPED_DEFAULTS,
        jobs: { max_automatic_turns: 2 },
      };

      const loopPromise = runInteractiveLoop({
        session,
        lineSource,
        state,
        ledgerPath: join(dir, ".lykos", "ledger.db"),
        config,
        modelSpec: "faux/scripted-1",
        ui,
        jobs,
        jobWake,
      });

      // 1. A job stopped with hub stop starts NO turn.
      const stoppedJob = jobs.start({ command: sleepCmd(5000, "stopped") });
      await jobs.stop(stoppedJob.id);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(session.promptCalls.length, 0, "stopped job must start no turn");

      // 2. A job ending on its own starts 1 automatic turn carrying the notice.
      jobs.start({ command: sleepCmd(120, "auto1") });
      await waitFor(() => session.promptCalls.length === 1);
      assert.match(session.promptCalls[0]!, /exited with code 0; `hub logs job-/);

      // 3. Second automatic turn in a row (reaches max_automatic_turns = 2).
      jobs.start({ command: sleepCmd(120, "auto2") });
      await waitFor(() => session.promptCalls.length === 2);

      // 4. Third job ends while consecutive automatic turns === 2: must NOT start a 3rd turn,
      //    and must report "1 job result waiting".
      const third = jobs.start({ command: sleepCmd(120, "auto3") });
      await waitFor(() => jobs.get(third.id)?.status !== "running");
      await waitFor(() => ui.systemTexts.some((n) => /1 job result waiting/.test(n)));
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(session.promptCalls.length, 2, "past max_automatic_turns, notice waits for user message");

      // 5. User sends a message -> resets consecutive automatic counter, then queued notice fires on next idle cycle.
      lineSource.push("thanks");
      await waitFor(() => session.promptCalls.length >= 3);
      assert.equal(session.promptCalls[2], "thanks");

      await waitFor(() => session.promptCalls.length === 4);
      assert.match(session.promptCalls[3]!, /exited with code 0; `hub logs job-/);

      lineSource.push("/exit");
      const res = await loopPromise;
      assert.equal(res.runState, "done");
    } finally {
      jobWake.close();
      await jobs.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("D16 /rewind with a running job asks once, stops it, and restores checkpoint files; model rewind tool refuses while jobs run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-t319-rewind-"));
    const jobWake = new JobWakeQueue();
    const jobs = new JobRegistry({
      cwd: dir,
      onEnd: (job) => jobWake.onJobEnd(job),
    });
    try {
      // Initialize a real git repository and take a real checkpoint.
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@lykos.local"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Lykos Test"], { cwd: dir });
      writeFileSync(join(dir, "tracked.txt"), "original-content\n", "utf8");
      execFileSync("git", ["add", "tracked.txt"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });

      const cp = createCheckpoint({ cwd: dir }, "turn 1");
      assert.equal(cp.status, "created", "checkpoint created");

      // Mutate the file after the checkpoint.
      writeFileSync(join(dir, "tracked.txt"), "mutated-content\n", "utf8");

      // Start a real running background job.
      const runningJob = jobs.start({ command: sleepCmd(15000, "rewind-victim") });
      assert.equal(jobs.list().filter((j) => j.status === "running").length, 1);

      // 1. Model's `rewind` tool refuses while jobs run and names the running job.
      const [, rewindTool] = buildCheckpointTools({
        cwd: dir,
        state: newCheckpointProposalState(),
        view: { list: () => listCheckpoints({ cwd: dir }) },
        jobs,
      });
      assert.ok(rewindTool);
      const toolResult = await rewindTool.execute("tc-1", { report: "want to rewind" }, undefined, undefined, {} as never);
      const refusalText = toolResult.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      assert.match(refusalText, /lykos rewind: refused — 1 background job still running/);
      assert.match(refusalText, new RegExp(runningJob.id));
      assert.match(refusalText, /hub stop <id>/);

      // 2. Interactive `/rewind` asks once, stops the running job, and restores `tracked.txt`.
      const session = new QuickFakeSession();
      const lineSource = new ScriptedLineSource();
      const state = freshState();
      const ui = captureUi();
      const rewind = new LiveRewind(dir);
      rewind.promptSent(session, "edit tracked.txt");
      rewind.turnStarted(1, cp.commit);

      const loopPromise = runInteractiveLoop({
        session,
        lineSource,
        state,
        ledgerPath: join(dir, ".lykos", "ledger.db"),
        config: SHIPPED_DEFAULTS,
        modelSpec: "faux/scripted-1",
        ui,
        jobs,
        jobWake,
        rewind,
        pickRewind: async () => ({ index: 0, restore: "code" }),
      });

      // Trigger `/rewind` -> asks once to stop running job -> answer "y" -> picker restores code to checkpoint.
      lineSource.push("/rewind");
      await waitFor(() => ui.systemTexts.some((n) => /Stop 1 running job and rewind\? \(y\/N\)/.test(n)));
      lineSource.push("y");
      await waitFor(() => readFileSync(join(dir, "tracked.txt"), "utf8") === "original-content\n");

      // Job was stopped and did NOT wake the session.
      assert.equal(jobs.list().filter((j) => j.status === "running").length, 0);
      assert.equal(jobs.get(runningJob.id)?.status, "stopped");
      assert.equal(session.promptCalls.length, 0, "job stopped by /rewind must not start a wake turn");

      lineSource.push("/exit");
      const res = await loopPromise;
      assert.equal(res.runState, "done");
    } finally {
      jobWake.close();
      await jobs.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/rewind stops no job when its picker is cancelled, and restores nothing under a job that did not stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-rewind-jobs-"));
    let stopCalls = 0;
    const job = { id: "j1", command: "sleep 99", status: "running" };
    // A registry whose one job will not die: `stopAll` reports it, as a tree kill that failed does.
    const jobs = {
      list: () => [job],
      stopAll: async () => {
        stopCalls += 1;
        return { stopped: [], notStopped: [job] };
      },
    } as unknown as JobRegistry;
    try {
      const session = new QuickFakeSession();
      const lineSource = new ScriptedLineSource();
      const ui = captureUi();
      const rewind = new LiveRewind(undefined);
      rewind.promptSent(session, "first");
      rewind.turnStarted(1, undefined);
      let rewound = 0;
      const realRewind = rewind.rewind.bind(rewind);
      rewind.rewind = (async (...args: Parameters<typeof realRewind>) => {
        rewound += 1;
        return realRewind(...args);
      }) as typeof rewind.rewind;
      const picks = [undefined, { index: 0, restore: "conversation" as const }];
      const loopPromise = runInteractiveLoop({
        session,
        lineSource,
        state: freshState(),
        ledgerPath: join(dir, ".lykos", "ledger.db"),
        config: SHIPPED_DEFAULTS,
        modelSpec: "faux/scripted-1",
        ui,
        jobs,
        rewind,
        pickRewind: async () => picks.shift(),
      });
      lineSource.push("/rewind");
      await waitFor(() => ui.systemTexts.some((n) => /rewind cancelled; nothing was changed/.test(n)));
      assert.equal(stopCalls, 0, "cancelling the picker leaves the job running");

      lineSource.push("/rewind");
      await waitFor(() => ui.systemTexts.some((n) => /Stop 1 running job and rewind\? \(y\/N\)/.test(n)));
      lineSource.push("y");
      await waitFor(() => ui.systemTexts.some((n) => /j1 \(sleep 99\) did not stop/.test(n)));
      assert.equal(stopCalls, 1);
      assert.equal(rewound, 0, "nothing is restored while the job may still write");

      lineSource.push("/exit");
      assert.equal((await loopPromise).runState, "done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BFR-11 /fork, /__fork, /__rewind, /undo and /redo ask once before stopping running background jobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-bfr11-jobs-"));
    const jobWake = new JobWakeQueue();
    const jobs = new JobRegistry({
      cwd: dir,
      onEnd: (job) => jobWake.onJobEnd(job),
    });
    try {
      const runningJob = jobs.start({ command: sleepCmd(15000, "bfr11-job") });
      assert.equal(jobs.list().filter((j) => j.status === "running").length, 1);

      const session = new QuickFakeSession();
      const lineSource = new ScriptedLineSource();
      const state = freshState();
      const ui = captureUi();
      const rewind = new LiveRewind(undefined);
      rewind.continues({
        earlierPrompts: [{ text: "first prompt", turn: 0 }],
        firstTurn: 1,
        undos: { count: 1 },
      });

      const loopPromise = runInteractiveLoop({
        session,
        lineSource,
        state,
        ledgerPath: join(dir, ".lykos", "ledger.db"),
        config: SHIPPED_DEFAULTS,
        modelSpec: "faux/scripted-1",
        ui,
        jobs,
        jobWake,
        rewind,
      });

      // Declining each of /fork, /__fork, /__rewind, /undo, /redo keeps the job running and does not exit.
      const cases: Array<[string, RegExp]> = [
        ["/fork", /Stop 1 running job and fork\? \(y\/N\)/],
        ["/__fork 0 first prompt", /Stop 1 running job and fork\? \(y\/N\)/],
        ["/__rewind 0 first prompt", /Stop 1 running job and revert\? \(y\/N\)/],
        ["/undo", /Stop 1 running job and undo\? \(y\/N\)/],
        ["/redo", /Stop 1 running job and redo\? \(y\/N\)/],
      ];
      for (const [cmd, pattern] of cases) {
        const before = ui.systemTexts.length;
        lineSource.push(cmd);
        await waitFor(() => ui.systemTexts.slice(before).some((n) => pattern.test(n)), 2000);
        lineSource.push("n");
        await waitFor(() => ui.systemTexts.slice(before).some((n) => /cancelled; nothing was changed/.test(n)), 2000);
        assert.equal(jobs.list().filter((j) => j.status === "running").length, 1, `declining ${cmd} must leave job running`);
      }

      // Accepting /fork stops the job and exits with forkRequested.
      const beforeAccept = ui.systemTexts.length;
      lineSource.push("/fork");
      await waitFor(() => ui.systemTexts.slice(beforeAccept).some((n) => /Stop 1 running job and fork\? \(y\/N\)/.test(n)), 2000);
      lineSource.push("y");
      const res = await loopPromise;
      assert.equal(res.forkRequested, true);
      assert.equal(jobs.list().filter((j) => j.status === "running").length, 0);
      assert.equal(jobs.get(runningJob.id)?.status, "stopped");
    } finally {
      jobWake.close();
      await jobs.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
