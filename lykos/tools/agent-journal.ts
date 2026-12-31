/**
 * What a script's subagents did, on disk, so a script whose process died can be run again without paying for the
 * finished ones twice: a finished call answers from the journal, one that was running goes on where it stopped, and
 * only a call the first run never made starts anew. One file per script session, append-only.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { transcriptDir } from "../session/transcript.js";
import type { ChildRunOutcome, ChildRunRequest } from "./spawn.js";

type Finished = Extract<ChildRunOutcome, { status: "finished" }>;

type JournalLine =
  | { kind: "script"; code: string; specialist: string }
  | { kind: "started"; call: string; sessionId: string }
  /** The call ended without an answer. Run again, it starts anew. */
  | { kind: "failed"; call: string }
  | { kind: "finished"; call: string; outcome: Finished };

export function agentJournalPath(ledgerPath: string, scriptSessionId: string): string {
  return join(transcriptDir(ledgerPath, scriptSessionId), "agents.jsonl");
}

function readLines(path: string): JournalLine[] {
  if (!existsSync(path)) return [];
  const out: JournalLine[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as JournalLine);
    } catch {
      // The line the dead process was writing.
    }
  }
  return out;
}

/** The script a session ran, or undefined when it ran none. */
export function journaledScript(ledgerPath: string, sessionId: string): { code: string; specialist: string } | undefined {
  return readLines(agentJournalPath(ledgerPath, sessionId)).filter((l) => l.kind === "script").at(-1);
}

/** What makes two calls the same call. A continued subagent's id is part of it. */
function fingerprint(req: ChildRunRequest): string {
  const { prompt, role, description, model, effort, containment, continues } = req;
  return createHash("sha256").update(JSON.stringify([prompt, role, description, model, effort, containment, continues])).digest("hex").slice(0, 24);
}

export class AgentJournal {
  private readonly started = new Map<string, string>();
  private readonly finished = new Map<string, Finished>();
  /** How often each request was made in this run: the same request made twice is two calls. */
  private readonly seen = new Map<string, number>();

  constructor(private readonly path: string) {
    for (const line of readLines(path)) {
      if (line.kind === "started") this.started.set(line.call, line.sessionId);
      else if (line.kind === "failed") this.started.delete(line.call);
      else if (line.kind === "finished") this.finished.set(line.call, line.outcome);
    }
  }

  recordScript(code: string, specialist: string): void {
    this.append({ kind: "script", code, specialist });
  }

  async run(req: ChildRunRequest, start: (req: ChildRunRequest) => Promise<ChildRunOutcome>): Promise<ChildRunOutcome> {
    const print = fingerprint(req);
    const nth = this.seen.get(print) ?? 0;
    this.seen.set(print, nth + 1);
    const call = `${print}:${nth}`;

    const known = this.finished.get(call);
    if (known !== undefined) return known;

    const interrupted = this.started.get(call);
    if (interrupted !== undefined) {
      const outcome = await start({ ...req, continues: interrupted, interrupted: true });
      // One killed before it had a session of its own has nothing to go on from. Any other refusal may leave it
      // running or able to go on later, so a second one is not started beside it.
      if (outcome.status !== "refused") return this.settle(call, req, outcome);
      if (outcome.lost !== true) return outcome;
    }
    const sessionId = req.continues ?? req.sessionId ?? randomUUID();
    this.append({ kind: "started", call, sessionId });
    return this.settle(call, req, await start(req.continues !== undefined ? req : { ...req, sessionId }));
  }

  private settle(call: string, req: ChildRunRequest, outcome: ChildRunOutcome): ChildRunOutcome {
    const answered = outcome.status === "finished" && (req.accepts?.(outcome.text ?? "") ?? true);
    if (answered) this.append({ kind: "finished", call, outcome });
    // One its caller stopped was interrupted, not failed: it goes on in the next run.
    else if (req.signal?.aborted !== true) this.append({ kind: "failed", call });
    return outcome;
  }

  private append(line: JournalLine): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }
}
