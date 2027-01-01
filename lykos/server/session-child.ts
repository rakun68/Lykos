/**
 * One server session, in its own process (P5 #35): `lykos server-session`, spawned by the engine server with an
 * IPC channel. A process per session keeps each session's module-level registries (skill and specialist names, the
 * commands extensions registered) its own, and a crash in one session from taking the others down.
 *
 * It runs the ordinary interactive session (`runInteractiveStandaloneSession`) on the append-only surface, with
 * three seams swapped: lines come from the server, approvals and questions are asked over the server, and what the
 * surface would print becomes protocol events (`event-ui.ts`).
 */
import { readFileSync, statSync } from "node:fs";
import { createTwoFilesPatch } from "diff";
import type { McpServerConfig } from "@lykos/mcp";
import { projectIdForCwd } from "../gate/project-id.js";
import { TerminalApprovalGate, type ApprovalRequest } from "../gate/approval.js";
import { holdGitAnswers, resolveProject } from "../session/identity.js";
import { alwaysOption, onceLabel, type InteractionMode } from "../gate/modes.js";
import { resolveApprovalGate, type ImageAttachment } from "../session/session.js";
import type { ForkAt, InteractiveHandle, LaunchResult, LineSource, ResumePlan, ResumeRunner } from "../session/interactive.js";
import { defaultLedgerPath } from "../ledger/ledger.js";
import { TerminalAsk, type AskRequest } from "../tools/ask.js";
import { slashCandidates } from "../surface/commands.js";
import type { AsideAnswer, AsidePurpose } from "../session/aside.js";
import type { SessionOptions } from "../session/session-options.js";
import { createEventUi, toolEndData } from "./event-ui.js";
import { toolSummary } from "../surface/tool-line.js";
import type { ShellRun } from "../session/shell-mode.js";
import { emitBranch, emitHistory } from "./transcript-events.js";
import type { ProviderAddQuestion } from "../config/provider-add.js";
import type { ResumePreflight } from "../session/resume-preflight.js";
import type { EventData, JobLogResult, RequestData, SessionStatus } from "./protocol.js";
import type { JobRegistry } from "../tools/job-runner.js";

/** What the server sends a session child. */
export type ToChild =
  | { kind: "start"; params: ChildStartParams }
  | { kind: "prompt"; text: string; images?: ImageAttachment[] }
  | { kind: "interrupt"; target?: "compaction" | "shell" }
  | { kind: "answer"; requestId: string; answer: string }
  | { kind: "aside"; id: string; text: string; purpose?: AsidePurpose }
  /** `!` shell mode: the person's own command, run in the session's folder. */
  | { kind: "shell"; id: string; command: string }
  | { kind: "options"; id: string }
  /** P5 #48: a job's log, a job's stop, or the running shell calls to the background. */
  | { kind: "job"; id: string; op: "logs" | "stop" | "background"; jobId?: string; offset?: number }
  /** The project's saved permissions changed: reload them now, between turns or mid-turn alike. */
  | { kind: "permissions"; mode?: InteractionMode }
  | { kind: "close" };

/** What a session child sends the server. */
export type FromChild =
  | { kind: "event"; data: EventData }
  | { kind: "status"; status: SessionStatus; ledgerSessionId?: string; model?: string; title?: string | null }
  | { kind: "aside"; id: string; answer?: string; model?: string; error?: string }
  | { kind: "shell"; id: string; exitCode?: number | null; error?: string }
  | { kind: "options"; id: string; options?: SessionOptions; error?: string }
  | { kind: "job"; id: string; result?: unknown; error?: string }
  | { kind: "exit"; ok: boolean; message?: string; ledgerSessionId?: string };

export interface ChildStartParams {
  cwd: string;
  /** The ledger the session writes: the project's, also for a Lykos worktree (`history.ts`'s `ledgerFor`). */
  ledgerPath?: string;
  /** P5 #42: a ledger session to resume, as `lykos resume` does, or to fork with `fork`. */
  resume?: string;
  fork?: boolean;
  model?: string;
  mode?: InteractionMode;
  autoApprove?: boolean;
  trustSource: "stored" | "flag" | "prompt";
  /** false: the client shows the conversation already (the server read it from the transcript), so a resume does not. */
  history?: false;
  /** The MCP servers the client gives this session, beside the configured ones (an ACP client's `mcpServers`). */
  mcpServers?: Record<string, McpServerConfig>;
}

/** A line source the server feeds. */
class QueuedLines implements LineSource {
  /** The client sends what a person typed, when they typed it: a prompt during a run steers it. */
  readonly live = true;
  /** The client's input box sends whole prompts: a prompt ending in `\` (a Windows path) is sent, not held. */
  readonly whole = true;
  private readonly lines: Array<{ text: string; images?: ImageAttachment[] }> = [];
  private readonly waiting: Array<(line: string | null) => void> = [];
  private lastImages: ImageAttachment[] = [];
  private closed = false;
  /** The client closed the session: no successor reads from this source again. */
  private ended = false;

  /** Lines the loop took and has not dealt with yet. */
  private open = 0;

  /** P5 #42: a prompt put back in the input box (a rewind or an undo) goes to the client's prompt. */
  constructor(
    private readonly onPrefill: (text: string) => void,
    private readonly onDealtWith: (count: number) => void,
  ) {}

  taken(): void {
    this.open += 1;
  }

  dealtWith(): void {
    if (this.open > 0) this.onDealtWith(this.open);
    this.open = 0;
  }

  prefill(text: string): void {
    this.onPrefill(text);
  }

  push(line: string, images?: ImageAttachment[]): void {
    const w = this.waiting.shift();
    if (w) {
      this.lastImages = images !== undefined ? [...images] : [];
      w(line);
    } else {
      this.lines.push(images !== undefined ? { text: line, images } : { text: line });
    }
  }

  takeImages(): ImageAttachment[] {
    const out = this.lastImages;
    this.lastImages = [];
    return out;
  }

  /** Set once the child can open requests: a secret is asked as a request the client masks. */
  secret: (() => Promise<string | null>) | undefined;

  /** Set once the child can open requests: a question in a dialog of its own. */
  question: ((q: ProviderAddQuestion) => Promise<string | null>) | undefined;

  ask(q: ProviderAddQuestion): Promise<string | null> {
    return this.question !== undefined ? this.question(q) : this.next();
  }

  nextSecret(): Promise<string | null> {
    return this.secret !== undefined ? this.secret() : this.next();
  }

  next(): Promise<string | null> {
    // Once the client closed the session, what it typed before is not run: not by this session, not by a successor.
    if (this.ended) return Promise.resolve(null);
    if (this.lines.length > 0) {
      const next = this.lines.shift()!;
      this.lastImages = next.images !== undefined ? [...next.images] : [];
      return Promise.resolve(next.text);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /**
   * A session's loop closes its source when it ends, to release a pending read. `/fork` and a rewind past the process
   * continue in a successor that reads this same source: it is open again for that one, unless the client ended it.
   */
  close(): void {
    this.closed = true;
    while (this.waiting.length > 0) this.waiting.shift()!(null);
  }

  reopen(): void {
    if (!this.ended) this.closed = false;
  }

  /** The client closed the session: every read from now on, a successor's too, ends, and nothing typed waits. */
  end(): void {
    this.ended = true;
    this.lines.length = 0;
    this.close();
  }

  /** Whether the client closed the session: a fork or a rewind that has not booted yet does not boot. */
  get isEnded(): boolean {
    return this.ended;
  }
}

/** The approval decisions `TerminalApprovalGate` reads, per request shape; the gate's own prompt lists the same. */
export function approvalOptions(
  req: Pick<ApprovalRequest, "kind" | "detail" | "pathAsk" | "always" | "folder">,
): RequestData["options"] {
  if ((req.kind === "bash" && req.pathAsk !== undefined) || req.pathAsk?.protected) {
    return [
      { value: "y", label: req.pathAsk?.protected ? "Allow for this session" : "Allow once" },
      { value: "n", label: "Deny" },
    ];
  }
  const always = alwaysOption(req.always);
  return [
    { value: "y", label: onceLabel(req.always) },
    ...(always !== undefined ? [{ value: "a", label: always.label, note: always.note }] : []),
    ...(req.folder !== undefined
      ? [{ value: "f", label: "Allow this folder", note: `This will allow every ${req.kind} in ${req.folder} for this project.` }]
      : []),
    { value: "n", label: "Deny" },
  ];
}

/**
 * P5 #46: what an approval shows besides its title (OpenCode `routes/session/permission.tsx` `EditBody`): a write or
 * an edit as a diff of the file on disk against what it would hold, anything else with its body.
 */
export function approvalBody(req: ApprovalRequest): Pick<RequestData, "body" | "patch"> {
  const rule = req.pathAsk !== undefined ? `rule: ${req.pathAsk.rule}` : undefined;
  if ((req.kind === "write" || req.kind === "edit") && req.body !== undefined && req.bodyKind !== "text") {
    const patch = approvalPatch(req.detail, req.body);
    if (patch !== undefined) return { patch, ...(rule !== undefined ? { body: rule } : {}) };
    const lines = req.body.split("\n").length;
    const said = `This change is too large to show as a diff: the file would hold ${lines.toLocaleString("en-US")} lines (${Math.ceil(Buffer.byteLength(req.body, "utf8") / 1024).toLocaleString("en-US")} KB).`;
    return { body: [said, rule].filter((s) => s !== undefined).join("\n") };
  }
  const body = [req.body, rule].filter((s) => s !== undefined).join("\n");
  return body.length > 0 ? { body } : {};
}

/** A diff past either is not read by anyone, and making it would hold up the session's events and its Esc. */
const PATCH_MAX_BYTES = 512 * 1024;
const PATCH_MS = 500;

/** The unified diff of `path` on disk against `after`, or undefined when either is too large or it takes too long. */
function approvalPatch(path: string, after: string): string | undefined {
  let before = "";
  try {
    if (statSync(path).size > PATCH_MAX_BYTES) return undefined;
    before = readFileSync(path, "utf8");
  } catch {
    // A new file: everything in it is added.
  }
  if (after.length > PATCH_MAX_BYTES) return undefined;
  const patch: string | undefined = createTwoFilesPatch(path, path, before, after, undefined, undefined, { context: 3, timeout: PATCH_MS });
  return patch !== undefined && patch.length <= PATCH_MAX_BYTES ? patch : undefined;
}

/** P5 #48: the composer's calls on a session's jobs: a log window, a stop (the process tree), or the move to the background. */
export async function answerJobCall(jobs: JobRegistry | undefined, msg: Extract<ToChild, { kind: "job" }>): Promise<unknown> {
  if (jobs === undefined) throw new Error("the session has not started");
  if (msg.op === "background") return { jobs: jobs.backgroundAll().map((j) => j.id) };
  const id = msg.jobId ?? "";
  if (jobs.get(id) === undefined) throw new Error(`no job ${id}`);
  if (msg.op === "stop") {
    const record = await jobs.stop(id, "stopped by the user");
    if (record?.exited === false) throw new Error(`job ${id} was told to stop and has not exited${record.pid !== undefined ? ` (pid ${record.pid})` : ""}`);
    return { status: record?.status };
  }
  const offset = msg.offset;
  const window = offset !== undefined ? jobs.logs(id, { offset }) : jobs.logs(id, { lines: 10_000 });
  return { text: window?.text ?? "", nextOffset: window?.nextOffset ?? 0, size: window?.size ?? 0 } satisfies JobLogResult;
}

/** P5 #48: the jobs event, whole, on every change to a session's jobs, batched to one per tick. */
export function watchJobs(jobs: JobRegistry, emit: (data: EventData) => void): void {
  let queued = false;
  jobs.watch(() => {
    if (queued) return;
    queued = true;
    setImmediate(() => {
      queued = false;
      emit({
        type: "jobs",
        jobs: jobs.list().map((j) => ({
          id: j.id,
          command: j.command,
          status: j.status,
          startedAt: j.startedAt,
          ...(j.exitCode !== undefined ? { exitCode: j.exitCode } : {}),
          ...(j.kind !== undefined ? { kind: j.kind } : {}),
        })),
        foreground: jobs.foregroundShells().map((f) => ({ id: f.id, command: f.command })),
      });
    });
  });
}

/**
 * What a tab is shown from a resume's preflight: a session opened from the list, its conversation so far; a fork or a
 * rewind continuing (`continued`), a reset first, its own branch, then what the fork said. A refused resume starts
 * nothing, so the tab keeps what it shows and the refusal follows.
 */
export function preflightEvents(pre: ResumePreflight, opts: { continued: boolean; endNotice?: string }, emit: (data: EventData) => void): void {
  if (pre.overall === "refuse") return;
  if (opts.continued) emit({ type: "transcript.reset" });
  emitBranch(pre.branch?.records ?? [], emit);
  if (!opts.continued) return;
  emit({ type: "transcript.replayed" });
  if (opts.endNotice !== undefined) emit({ type: "system", text: opts.endNotice });
}

export async function runSessionChild(
  send: (msg: FromChild) => void,
  receive: (fn: (msg: ToChild) => void) => void,
  runResume: ResumeRunner,
): Promise<number> {
  const params = await new Promise<ChildStartParams>((resolve) => {
    receive((msg) => {
      if (msg.kind === "start") resolve(msg.params);
    });
  });
  const lines = new QueuedLines(
    (text) => emit({ type: "prompt.set", text }),
    (count) => emit({ type: "prompt.done", count }),
  );
  const answers = new Map<string, (answer: string | null) => void>();
  const early = new Map<string, string>();
  let handle: InteractiveHandle | undefined;
  let requestSeq = 0;
  let current: string | undefined;
  /** The requests the client shows: the session waits until every one has an answer. */
  const unresolved = new Set<string>();
  let aside: ((question: string, purpose?: AsidePurpose) => Promise<AsideAnswer>) | undefined;
  let options: (() => SessionOptions) | undefined;
  let shell: ((command: string, signal?: AbortSignal) => Promise<ShellRun>) | undefined;
  // The `!` commands still running: an interrupt stops them.
  const shells = new Set<AbortController>();
  /** The ledger session running now: a fork's own once it booted, not the one it was forked from. */
  let ledgerSessionId: string | undefined;
  /** Only the first process applies the mode the client started with; a fork or a rewind keeps the project's, which `/mode` may have changed since. */
  let launched = false;
  const emit = (data: EventData): void => send({ kind: "event", data });
  /** One turn of the event loop: the client's messages already sent are received before it resolves. */
  const messagesIn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const status = (s: SessionStatus): void => send({ kind: "status", status: s });

  receive((msg) => {
    switch (msg.kind) {
      case "prompt":
        lines.push(msg.text, msg.images);
        break;
      case "interrupt":
        // A `!` command runs only while the session is idle, where an interrupt arms the session's exit: stopping
        // the command is all this one does. A compaction's cancel is for the compaction only.
        // `target: "shell"` is the TUI's Esc on a `!` command: when the command already ended it does nothing, so a
        // late Esc never arms the session's exit.
        if (msg.target === "shell" || (shells.size > 0 && msg.target !== "compaction")) {
          for (const c of shells) c.abort();
          break;
        }
        handle?.interrupt(msg.target);
        break;
      case "answer": {
        const resolve = answers.get(msg.requestId);
        if (resolve) {
          answers.delete(msg.requestId);
          resolve(msg.answer);
        } else if (msg.requestId === current && unresolved.has(msg.requestId)) early.set(msg.requestId, msg.answer);
        // Else it is a second client's answer to a request already settled.
        break;
      }
      case "aside": {
        const id = msg.id;
        if (aside === undefined) {
          send({ kind: "aside", id, error: "the session has not started" });
          break;
        }
        aside(msg.text, msg.purpose).then(
          (a) => send({ kind: "aside", id, answer: a.answer, model: a.model }),
          (err: unknown) => send({ kind: "aside", id, error: err instanceof Error ? err.message : String(err) }),
        );
        break;
      }
      case "shell": {
        const { id, command } = msg;
        if (shell === undefined) {
          send({ kind: "shell", id, error: "the session has not started" });
          break;
        }
        // One at a time, as the TUI runs them: a second client's command waits for the first to end.
        if (shells.size > 0) {
          send({ kind: "shell", id, error: "a ! command is still running" });
          break;
        }
        // Shown as the shell call it is: its command, then its output once it ends.
        const toolId = `shell-${id}`;
        const args = { command };
        const controller = new AbortController();
        shells.add(controller);
        const started = Date.now();
        emit({ type: "tool.start", toolId, name: "bash", summary: toolSummary("bash", args), args });
        shell(command, controller.signal).then(
          (run) => {
            shells.delete(controller);
            const output = run.truncated ? `… earlier output cut\n${run.output}` : run.output;
            const text = run.exitCode === 0 ? output : `${output}${output.length > 0 && !output.endsWith("\n") ? "\n" : ""}exit code ${run.exitCode ?? "none"}`;
            emit(toolEndData(toolId, "bash", args, { content: [{ type: "text", text }] }, run.exitCode !== 0, { durationMs: Date.now() - started }));
            send({ kind: "shell", id, exitCode: run.exitCode });
          },
          (err: unknown) => {
            shells.delete(controller);
            const message = err instanceof Error ? err.message : String(err);
            emit(toolEndData(toolId, "bash", args, message, true, { durationMs: Date.now() - started }));
            send({ kind: "shell", id, error: message });
          },
        );
        break;
      }
      case "options":
        if (options === undefined) send({ kind: "options", id: msg.id, error: "the session has not started" });
        else {
          try {
            send({ kind: "options", id: msg.id, options: options() });
          } catch (err) {
            send({ kind: "options", id: msg.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
        break;
      case "job":
        void jobCall(msg).then(
          (result) => send({ kind: "job", id: msg.id, result }),
          (err: unknown) => send({ kind: "job", id: msg.id, error: err instanceof Error ? err.message : String(err) }),
        );
        break;
      case "permissions":
        handle?.reloadPermissions?.(msg.mode);
        break;
      case "close":
        for (const c of shells) c.abort();
        lines.end();
        for (const resolve of answers.values()) resolve(null);
        answers.clear();
        handle?.interrupt();
        break;
      default:
        break;
    }
  });

  const jobCall = (msg: Extract<ToChild, { kind: "job" }>): Promise<unknown> => answerJobCall(handle?.jobs, msg);

  /** Opens a request: the event goes out, and the next read waits for its answer. */
  const open = (data: Omit<RequestData, "requestId">): void => {
    current = `r${++requestSeq}`;
    unresolved.add(current);
    emit({ type: "request", request: { requestId: current, ...data } });
    status("waiting");
  };
  /** `then` is what the session does once no request is open: a turn's goes on, a command's typed while idle does not. */
  const answer = (secret = false, then: SessionStatus = "running"): Promise<string | null> => {
    const id = current;
    if (id === undefined) return Promise.resolve(null);
    const settle = (value: string | null): string | null => {
      emit({ type: "request.resolved", requestId: id, answer: secret ? "" : (value ?? "") });
      unresolved.delete(id);
      status(unresolved.size > 0 ? "waiting" : then);
      return value;
    };
    const ready = early.get(id);
    if (ready !== undefined) {
      early.delete(id);
      return Promise.resolve(settle(ready));
    }
    return new Promise((resolve) => answers.set(id, (v) => resolve(settle(v))));
  };
  const silent = { write: (): boolean => true };
  // `/login <provider> --api-key` asks for the key here. `/login` runs only while the session is idle, so it is idle
  // again once the key is in.
  lines.secret = async () => {
    open({ kind: "question", title: "API key", detail: "The key itself, $VAR to read an environment variable, or !command to run one.", options: [], secret: true });
    return answer(true, "idle");
  };
  // `/provider add` asks its questions here, also only while the session is idle.
  lines.question = async (q) => {
    open({ kind: "question", title: q.title, detail: q.detail, options: q.options ? [...q.options] : [] });
    return answer(false, "idle");
  };

  const gate = resolveApprovalGate({
    autoApprove: params.autoApprove === true,
    interactiveGate: new TerminalApprovalGate(
      () => answer(),
      silent,
      (req) =>
        open({
          kind: "approval",
          title: `${req.kind}: ${req.summary}`,
          detail: req.detail,
          ...approvalBody(req),
          options: approvalOptions(req),
        }),
      { projectId: projectIdForCwd(params.cwd), cwd: params.cwd },
    ),
  });
  const ask = new TerminalAsk(() => answer(), silent, (req: AskRequest) =>
    open({
      kind: "question",
      title: req.question,
      detail: "",
      options: req.options.map((o, i) => ({ value: String(i + 1), label: o })),
      assumption: req.assumption,
    }),
  ).ask;

  const { runInteractiveStandaloneSession } = await import("../session/interactive.js");
  const ledgerPath = params.ledgerPath;
  /** One process of the session on the server's seams: a new session, or the plan a resume made. */
  const launch = async (input: { model?: string | undefined; resume?: ResumePlan }): Promise<LaunchResult> => {
    // A fork or a rewind's successor reads what is typed next: the loop before it closed the source when it ended.
    lines.reopen();
    const first = !launched;
    launched = true;
    const result = await runInteractiveStandaloneSession({
      workspace: params.cwd,
      ...(ledgerPath !== undefined ? { ledgerPath } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(first && params.mode !== undefined ? { mode: params.mode } : {}),
      interactionModes: true,
      ...(input.resume?.tools !== undefined ? { tools: input.resume.tools } : {}),
      ...(input.resume !== undefined ? { resume: input.resume } : {}),
      trustSource: params.trustSource,
      ...(params.mcpServers !== undefined ? { mcpServers: params.mcpServers } : {}),
      lineSource: lines,
      approvalGate: gate,
      askHuman: ask,
      createUi: (opts, session, askAside, listOptions, runShell) => {
        aside = askAside;
        options = listOptions;
        shell = runShell;
        ledgerSessionId = session.sessionId;
        releaseGit();
        send({
          kind: "status",
          status: "idle",
          ledgerSessionId: session.sessionId,
          model: opts.header.model,
          ...(input.resume?.fork !== undefined ? { title: input.resume.fork.title ?? null } : {}),
        });
        // The surface registered this session's skills and extension commands before it made the UI.
        emit({ type: "commands", commands: slashCandidates("/skill:").map((c) => ({ name: c.name, description: c.description, source: c.source })) });
        const ui = createEventUi(opts, session, { emit, status });
        // A rewind in place shows the conversation as it now is, as a rebuild's does: what was undone leaves the tab.
        ui.conversationReplaced = () => {
          emit({ type: "transcript.reset" });
          emitHistory(opts.ledgerPath, session.sessionId, emit);
          emit({ type: "transcript.replayed" });
        };
        return ui;
      },
      onReady: (h) => {
        handle = h;
        if (h.jobs !== undefined) watchJobs(h.jobs, emit);
      },
    });
    // The session has ended: an interrupt, an aside or a list until the next one boots is not the ended one's. A
    // double interrupt reaching its handle would close the source the successor reads.
    handle = undefined;
    aside = undefined;
    options = undefined;
    shell = undefined;
    // A `!` command still running stops with the run that started it: a fork or a rewind does not inherit it.
    for (const c of shells) c.abort();
    // A fork or a rewind continues in a successor: until it is idle, the session is starting, not idle.
    if (result.status === "ok" && (result.forkRequested === true || result.rewindRebuild !== undefined) && !lines.isEnded) status("starting");
    return result.status === "ok"
      ? {
          status: "ok",
          sessionId: result.sessionId,
          ...(result.forkRequested ? { forkRequested: true } : {}),
          ...(result.forkAt !== undefined ? { forkAt: result.forkAt } : {}),
          ...(result.rewindRebuild !== undefined ? { rewindRebuild: result.rewindRebuild } : {}),
          ...(result.endNotice !== undefined ? { endNotice: result.endNotice } : {}),
          ...(result.carriedEdits !== undefined ? { carriedEdits: result.carriedEdits } : {}),
        }
      : { status: "error", message: result.message };
  };
  /** P5 #42: `lykos resume` on these seams: the preflight's agreement is a question to the client. */
  const resume = async (
    id: string,
    opts: {
      fork?: boolean;
      forkAt?: ForkAt;
      inputText?: string;
      show?: boolean;
      continuation?: boolean;
      endNotice?: string;
      carriedEdits?: readonly string[];
    },
  ): Promise<number> => {
    let refusal: string | undefined;
    let preflights = 0;
    const code = await runResume(params.cwd, ledgerPath ?? defaultLedgerPath(params.cwd), id, {
      // Typing into a session opened from the list, or forking it, is the agreement: what the preflight would ask
      // (its rebuild cost, a moved tree, an edited file that is gone) is agreed to, as engine-server.md says and
      // Claude Code's resume does. A refusal still stops it.
      askMissingFiles: true,
      confirm: async () => true,
      // The client closed the session while a fork or a rewind was on its way: its successor is not opened. The ended
      // session's last steps ran without a turn of the event loop, so a close that came meanwhile is read first.
      stillWanted: async () => {
        await messagesIn();
        return !lines.isEnded;
      },
      ...(opts.fork === true ? { fork: true } : {}),
      ...(opts.forkAt !== undefined ? { forkAt: opts.forkAt.turn, inputText: opts.forkAt.inputText } : {}),
      // A session opened from the list shows its conversation so far, unless the server showed it already. A fork or a
      // rewind (this process's, or one `runResume` continues into) replaces what the tab shows with its own branch:
      // the copy cut where it was forked, not the conversation it was forked from.
      onPreflight: (pre: ResumePreflight, endNotice?: string) => {
        const continued = preflights++ > 0 || opts.continuation === true;
        if (continued || opts.show === true) preflightEvents(pre, { continued, ...(endNotice !== undefined ? { endNotice } : {}) }, emit);
      },
      ...(opts.inputText !== undefined ? { inputText: opts.inputText } : {}),
      ...(opts.endNotice !== undefined ? { endNotice: opts.endNotice } : {}),
      ...(opts.carriedEdits !== undefined ? { carriedEdits: opts.carriedEdits } : {}),
      onRefusal: (reason) => {
        refusal = reason;
      },
      launch: (input) => launch({ model: input.model, resume: input.resume }),
    });
    if (code !== 0) send({ kind: "exit", ok: false, message: refusal ?? "the session could not be resumed" });
    return code;
  };

  // The boot's git questions are asked once each, until the session is idle (`holdGitAnswers`).
  const releaseGit = holdGitAnswers();

  try {
    return await run();
  } catch (err) {
    // A session that throws while it boots still ends with a reason the client is shown.
    send({ kind: "exit", ok: false, message: err instanceof Error ? err.message : String(err) });
    return 1;
  } finally {
    // A boot that never reached idle (a refused resume, an error) asks git afresh after it too.
    releaseGit();
  }

  async function run(): Promise<number> {
    if (params.resume !== undefined) {
      const code = await resume(params.resume, { ...(params.fork === true ? { fork: true } : {}), show: params.history !== false });
      if (code === 0) send({ kind: "exit", ok: true, ...(ledgerSessionId !== undefined ? { ledgerSessionId } : {}) });
      return code;
    }
    const result = await launch(params.model !== undefined ? { model: params.model } : {});
    if (result.status === "error") {
      send({ kind: "exit", ok: false, message: result.message ?? "the session ended in error" });
      return 1;
    }
    // `/fork` and a rewind past this process continue as `lykos run` continues them, through a resume.
    let code = 0;
    const carried = result.carriedEdits !== undefined ? { carriedEdits: result.carriedEdits } : {};
    if (result.forkRequested === true && result.sessionId !== undefined) {
      code = await resume(result.sessionId, {
        fork: true,
        continuation: true,
        ...(result.forkAt !== undefined ? { forkAt: result.forkAt } : {}),
        ...(result.endNotice !== undefined ? { endNotice: result.endNotice } : {}),
        ...carried,
      });
    } else if (result.rewindRebuild !== undefined && result.sessionId !== undefined) {
      code = await resume(result.sessionId, { inputText: result.rewindRebuild.inputText, continuation: true, ...carried });
    }
    // The session the tab ends on: a fork or a rewind's rebuild is a later one than the session this process began.
    const last = ledgerSessionId ?? result.sessionId;
    if (code === 0) send({ kind: "exit", ok: true, ...(last !== undefined ? { ledgerSessionId: last } : {}) });
    return code;
  }
}
