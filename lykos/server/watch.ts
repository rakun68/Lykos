/**
 * MCP and `lykos run` sessions in the TUI (P5 #51). A delegated session keeps running in the process that owns it,
 * an MCP server or `lykos run`: its owner row, its tree lock and recovery stay as the delegation core keeps them
 * (T243, T246). The engine server reads what that core writes, the owner row and the live transcript, and turns it
 * into the events a server session sends, so the TUI lists the session, shows it as it runs, steers it as `lykos
 * steer` does and stops it as `lykos stop` does.
 *
 * Loaded when first used, so the server starts without the delegation core and the old TUI's renderers.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { ownerViews, steerElsewhere, stopElsewhere } from "../delegate/owner-views.js";
import { observedOwnerLiveness, type SessionView } from "../delegate/ownership.js";
import { defaultLedgerPath } from "../ledger/ledger.js";
import type { TranscriptRecord } from "../session/replay.js";
import { readTranscriptBytes, transcriptFilePath } from "../session/transcript.js";
import { TranscriptEvents } from "./transcript-events.js";
import type { DelegatedInfo, EventData, SessionStatus } from "./protocol.js";
import type { FromChild, ToChild } from "./session-child.js";

/** How often a watch reads the owner row and the transcript: `lykos wait` reads the ledger every 250 ms. */
const POLL_MS = 250;

/** The project's delegated sessions that run now, by ledger session id. */
export function delegatedLive(workspace: string): Record<string, DelegatedInfo> {
  const out: Record<string, DelegatedInfo> = {};
  for (const v of ownerViews(workspace, undefined, observedOwnerLiveness)) {
    if (v.state === "running" || v.state === "waiting") out[v.session_id] = { owner: v.owner, state: v.state, startedAt: v.started_at, specialist: v.specialist };
  }
  return out;
}

/** Whether the project's ledger has a delegated session `id`, and its owner. */
export function delegatedView(workspace: string, id: string): SessionView | undefined {
  return ownerViews(workspace, [id], observedOwnerLiveness)[0];
}

export interface WatchOptions {
  /** The project the delegation core keeps the session in: its ledger holds the owner row and the transcript. */
  workspace: string;
  id: string;
  /** What a session child would send the server. */
  onMessage: (msg: FromChild) => void;
  /** Called once, when the watch ends. */
  onExit: () => void;
  pollMs?: number;
}

/**
 * One watched session, in the server's place for a session child: it takes the messages a child takes and answers
 * with the ones a child sends.
 */
export class DelegatedWatch {
  connected = true;
  private readonly path: string;
  private offset = 0;
  /** The compressed transcript was read, and no raw one has come back since. */
  private archivedRead = false;
  private partial = "";
  /** Holds a character the writer had only half written at the last read. */
  private readonly decoder = new StringDecoder("utf8");
  private readonly events = new TranscriptEvents((data) => this.emit(data));
  private state: SessionView["state"] | "missing" | undefined;
  private question: string | null = null;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  /** The session ended: nothing more comes, so the watch reads no more. */
  private ended = false;

  constructor(private readonly opts: WatchOptions) {
    this.path = transcriptFilePath(defaultLedgerPath(opts.workspace), opts.id);
  }

  start(): void {
    this.poll();
    // A session that had already ended on the first read never gets a timer: clearing one that did not exist yet
    // left this interval polling forever.
    if (this.connected && !this.ended) this.timer = setInterval(() => this.poll(), this.opts.pollMs ?? POLL_MS);
  }

  send(msg: ToChild): boolean {
    if (!this.connected) return false;
    switch (msg.kind) {
      case "prompt": {
        const r = steerElsewhere(this.opts.workspace, this.opts.id, msg.text);
        if ((msg.images?.length ?? 0) > 0) this.system("a watched session takes text only: the attached images were not sent");
        this.system(r?.steered === true ? `steer sent: the session reads it at its next step` : `not steered: the session is ${r?.state ?? "gone"}`);
        return true;
      }
      case "interrupt":
        // Esc on a `!` command stops that command only; a watched session runs none.
        if (msg.target === "shell") return true;
        // Esc on a compaction asks to cancel it, never to stop the session: its owner runs it, and stops it only whole.
        if (msg.target === "compaction") {
          this.system("a watched session's compaction is its owner's: not cancelled");
          return true;
        }
        this.system("stop asked, as lykos stop asks it");
        void stopElsewhere(this.opts.workspace, this.opts.id).then(
          (r) => this.system(`stopped: the session is ${r?.state ?? "gone"}`),
          (err: unknown) => this.system(`could not stop it: ${err instanceof Error ? err.message : String(err)}`),
        );
        return true;
      case "aside":
      case "options":
      case "job":
      case "shell":
        this.opts.onMessage({ kind: msg.kind, id: msg.id, error: "a watched session takes no side questions, options, jobs or ! commands: its owner runs it" });
        return true;
      case "answer":
        this.system("a watched session's question is answered by sending a prompt, as lykos steer answers it");
        return true;
      case "close":
        this.kill();
        return true;
      default:
        return true;
    }
  }

  kill(): boolean {
    if (!this.connected) return false;
    this.connected = false;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.opts.onExit();
    return true;
  }

  private emit(data: EventData): void {
    this.opts.onMessage({ kind: "event", data });
  }

  private system(text: string): void {
    this.emit({ type: "system", text });
  }

  private status(status: SessionStatus): void {
    this.opts.onMessage({ kind: "status", status, ledgerSessionId: this.opts.id });
  }

  private poll(): void {
    if (this.polling || !this.connected) return;
    this.polling = true;
    try {
      const view = delegatedView(this.opts.workspace, this.opts.id);
      this.readTranscript();
      const state = view?.state ?? "missing";
      if (state !== this.state) this.changed(state, view);
      // A crashed session keeps the question it had, and no prompt answers it.
      else if (view !== undefined && state !== "crashed" && view.question !== this.question) this.asked(view.question);
    } catch (err) {
      this.system(`cannot read the session: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.polling = false;
    }
  }

  private changed(state: SessionView["state"] | "missing", view: SessionView | undefined): void {
    const first = this.state === undefined;
    this.state = state;
    if (state === "running") return this.status("running");
    if (state === "waiting") {
      this.status("idle");
      return this.asked(view?.question ?? null);
    }
    this.endTurn();
    this.status("idle");
    if (state === "missing") this.system(`no delegated session ${this.opts.id} in this project`);
    else if (state === "crashed") this.system(`its owner is gone: lykos recover ${this.opts.id} takes it over`);
    else this.system(`the session ${first ? "had ended" : "ended"}: ${state}`);
    // A crashed session can be taken over by `lykos recover` and run on, so the watch keeps reading it. Nothing more
    // comes once it ended any other way: the transcript is read whole, so the watch stops reading.
    if (state === "crashed") return;
    this.ended = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private asked(question: string | null): void {
    this.question = question;
    if (question !== null) this.system(`the session asks: ${question}\nA prompt answers it.`);
  }

  private endTurn(): void {
    this.events.endTurn();
  }

  /** The transcript's lines written since the last read; a line still being written waits for the next. */
  private readTranscript(): void {
    if (!existsSync(this.path)) {
      // Archived, before the watch opened or between two reads: the file is compressed and whole.
      if (this.archivedRead || !existsSync(`${this.path}.gz`)) return;
      const rest = readTranscriptBytes(`${this.path}.gz`).subarray(this.offset);
      this.archivedRead = true;
      this.offset += rest.length;
      return this.take(rest);
    }
    this.archivedRead = false;
    const size = statSync(this.path).size;
    if (size <= this.offset) return;
    const fd = openSync(this.path, "r");
    let chunk: Buffer;
    try {
      chunk = Buffer.alloc(size - this.offset);
      chunk = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, this.offset));
    } finally {
      closeSync(fd);
    }
    this.offset += chunk.length;
    this.take(chunk);
  }

  private take(chunk: Buffer): void {
    const lines = (this.partial + this.decoder.write(chunk)).split("\n");
    this.partial = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      try {
        this.events.record(JSON.parse(line) as TranscriptRecord);
      } catch {
        // A line that is not JSON is the writer's to explain, not the watcher's: `lykos show` reports it.
      }
    }
  }
}
