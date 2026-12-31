// `lykos bench report`: one finished run as the files a benchmark harness reads. `trajectory.json` is the run's
// conversation in ATIF v1.8, the format Harbor shows and validates. `report.json` holds its tokens, its cost and what it
// asked of the network (`lookups.ts`).
//
// Everything is read from the ledger and the transcripts after the run, on whatever machine they were copied to. A
// number the ledger does not hold is absent or null, never estimated.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "../ledger/ledger.js";
import { isRecord } from "../is-record.js";
import { activeBranch } from "../session/active-branch.js";
import { resultText } from "../session/export-markdown.js";
import type { TranscriptRecord } from "../session/replay.js";
import { readTranscript, resolveTranscriptFile, transcriptDir, transcriptFilePath } from "../session/transcript.js";
import { resolveActualToolArgs, resolveActualToolName } from "../tools/tool-call-name.js";
import { lykosVersion } from "../version.js";
import { lookupOf, type Lookup } from "./lookups.js";

// --- ATIF v1.8, the part written here. Its validator refuses unknown fields: anything of ours goes under `extra`. ---

export interface AtifMetrics {
  /** Cached tokens included. */
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  cost_usd?: number;
}

export interface AtifStep {
  step_id: number;
  timestamp: string;
  source: "system" | "user" | "agent";
  message: string;
  model_name?: string;
  reasoning_content?: string;
  tool_calls?: { tool_call_id: string; function_name: string; arguments: Record<string, unknown>; extra?: Record<string, unknown> }[];
  observation?: {
    results: { source_call_id: string; content: string; subagent_trajectory_ref?: { trajectory_id: string }[] }[];
  };
  metrics?: AtifMetrics;
  extra?: Record<string, unknown>;
}

export interface AtifTrajectory {
  schema_version: "ATIF-v1.8";
  session_id: string;
  trajectory_id: string;
  agent: { name: "lykos"; version: string; model_name?: string };
  steps: AtifStep[];
  final_metrics: {
    total_prompt_tokens: number;
    total_completion_tokens: number;
    total_cached_tokens: number;
    total_cost_usd?: number;
    total_steps: number;
  };
  subagent_trajectories?: AtifTrajectory[];
}

// --- The report ---

export interface ModelUsage {
  calls: number;
  /** Cached tokens included. */
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  /** Null when no call had a known price. */
  cost_usd: number | null;
  /** Calls with no known price: `cost_usd` leaves them out. */
  unpriced_calls: number;
}

export interface BenchReport {
  session: string;
  /** The version that wrote the report. */
  lykos: string;
  /** False when a session of the run has no recorded end: the run was killed. Its calls are counted. */
  ended: boolean;
  /** Subagents at every level. */
  subagents: number;
  total: ModelUsage;
  models: Record<string, ModelUsage>;
  /** For a person to read. A lookup is not a verdict. */
  network: (Lookup & { session: string; state: "ok" | "error" | "unknown" })[];
}

interface SessionRow {
  id: string;
  model: string | null;
  ended_utc: string | null;
  transcript_path: string | null;
}

interface CallRow {
  provider: string;
  model: string;
  phase: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
}

/** The newest run in the ledger: a session no other session started or continued into. */
export function latestRun(ledger: Pick<Ledger, "db">): string | undefined {
  const row = ledger.db
    .prepare("SELECT id FROM sessions WHERE parent_session_id IS NULL AND resumed_from IS NULL ORDER BY started_utc DESC LIMIT 1")
    .get() as { id: string } | undefined;
  return row?.id;
}

const SESSION_COLUMNS = "id, model, ended_utc, transcript_path";

/** The session, then the sessions that went on with its task from a context boundary. */
function withSuccessors(ledger: Pick<Ledger, "db">, id: string): SessionRow[] {
  const first = ledger.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
  if (first === undefined) return [];
  const chain = [first];
  const next = ledger.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE resumed_from = ? AND forked_from IS NULL ORDER BY started_utc`);
  for (const row of chain) chain.push(...(next.all(row.id) as SessionRow[]).filter((r) => !chain.some((c) => c.id === r.id)));
  return chain;
}

function childrenOf(ledger: Pick<Ledger, "db">, id: string): string[] {
  const rows = ledger.db.prepare("SELECT id FROM sessions WHERE parent_session_id = ? AND resumed_from IS NULL ORDER BY started_utc").all(id) as { id: string }[];
  return rows.map((r) => r.id);
}

function callsOf(ledger: Pick<Ledger, "db">, id: string): CallRow[] {
  return ledger.db
    .prepare(
      `SELECT provider, model, phase, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
       FROM calls WHERE session_id = ? ORDER BY ts_utc, rowid`,
    )
    .all(id) as CallRow[];
}

/** Lykos counts input without the cache. Harbor and ATIF count it with. */
function promptTokens(c: CallRow): number {
  return c.input_tokens + c.cache_read_tokens + c.cache_write_tokens;
}

function noUsage(): ModelUsage {
  return { calls: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: null, unpriced_calls: 0 };
}

function addCall(to: ModelUsage, c: CallRow): void {
  to.calls += 1;
  to.input_tokens += promptTokens(c);
  to.cached_tokens += c.cache_read_tokens;
  to.output_tokens += c.output_tokens;
  if (c.cost_usd === null) to.unpriced_calls += 1;
  else to.cost_usd = (to.cost_usd ?? 0) + c.cost_usd;
}

function metricsOf(c: CallRow): AtifMetrics {
  return {
    prompt_tokens: promptTokens(c),
    completion_tokens: c.output_tokens,
    cached_tokens: c.cache_read_tokens,
    ...(c.cost_usd !== null ? { cost_usd: c.cost_usd } : {}),
  };
}

/** The session's conversation. The ledger may have been copied from a container, whose paths mean nothing here. */
function recordsOf(ledger: Ledger, session: SessionRow): TranscriptRecord[] {
  const beside = transcriptFilePath(ledger.path, session.id);
  const path = resolveTranscriptFile(beside) !== null ? beside : session.transcript_path;
  if (path === null || resolveTranscriptFile(path) === null) return [];
  return readTranscript(path).events;
}

/** A call too long for its transcript line: `{ args, result }` is in a file beside it, and `args` or `result` names the file. */
function wholeCall(ledger: Ledger, sessionId: string, call: { args?: unknown; result?: unknown }): { args: unknown; result: unknown } {
  const inline = { args: call.args, result: call.result };
  for (const value of [call.args, call.result]) {
    if (!isRecord(value) || value.truncated !== true || typeof value.artifact !== "string" || !/^artifacts\/[\w.-]+$/.test(value.artifact)) continue;
    try {
      const stored: unknown = JSON.parse(readFileSync(join(transcriptDir(ledger.path, sessionId), value.artifact), "utf8"));
      if (isRecord(stored)) return { args: stored.args, result: stored.result };
    } catch {
      // The file did not survive: the pointer to it is what is left.
    }
  }
  return inline;
}

/** A session's steps, numbered from 1. One agent step is one model call, which `turn_start` marks. */
function stepsOf(ledger: Ledger, session: SessionRow, childIds: readonly string[]): AtifStep[] {
  const steps: AtifStep[] = [];
  const agentSteps: AtifStep[] = [];
  /** The step each call was made in, for a result that arrives after a later step began. */
  const madeIn = new Map<string, AtifStep>();
  let current: AtifStep | undefined;
  let unnamed = 0;

  const push = (step: Omit<AtifStep, "step_id">): AtifStep => {
    const full = { step_id: 0, ...step };
    steps.push(full);
    return full;
  };
  const agent = (ts: string): AtifStep => (current ??= push({ timestamp: ts, source: "agent", message: "" }));
  const observe = (step: AtifStep, id: string, result: unknown): void => {
    const content = result === undefined ? "" : resultText(result);
    const refs = childIds.filter((child) => content.includes(child)).map((child) => ({ trajectory_id: child }));
    step.observation ??= { results: [] };
    step.observation.results.push({ source_call_id: id, content, ...(refs.length > 0 ? { subagent_trajectory_ref: refs } : {}) });
  };

  for (const e of activeBranch(recordsOf(ledger, session))) {
    switch (e.kind) {
      case "user_message":
      case "steer":
        current = undefined;
        push({ timestamp: e.ts_utc, source: "user", message: e.text, ...(e.kind === "user_message" && e.automatic === true ? { extra: { automatic: true } } : {}) });
        break;
      case "turn_start":
        current = undefined;
        agentSteps.push(agent(e.ts_utc));
        break;
      case "thinking": {
        const step = agent(e.ts_utc);
        step.reasoning_content = step.reasoning_content === undefined ? e.text : `${step.reasoning_content}\n${e.text}`;
        break;
      }
      case "assistant_message": {
        const step = agent(e.ts_utc);
        step.message = step.message === "" ? e.text : `${step.message}\n${e.text}`;
        if (e.model !== undefined) step.model_name = e.model;
        break;
      }
      case "tool_call": {
        const step = agent(e.ts_utc);
        const id = e.tool_call_id ?? `unnamed-${++unnamed}`;
        const { args, result } = wholeCall(ledger, session.id, e);
        const actual = resolveActualToolArgs(e.name, args);
        step.tool_calls ??= [];
        step.tool_calls.push({
          tool_call_id: id,
          function_name: resolveActualToolName(e.name, args) ?? e.name,
          arguments: isRecord(actual) ? actual : actual === undefined ? {} : { value: actual },
          ...(e.parent_tool_call_id !== undefined ? { extra: { parent_tool_call_id: e.parent_tool_call_id } } : {}),
        });
        madeIn.set(id, step);
        if (result !== undefined) observe(step, id, result);
        break;
      }
      case "tool_result": {
        const step = e.tool_call_id !== undefined ? madeIn.get(e.tool_call_id) : undefined;
        if (step !== undefined) observe(step, e.tool_call_id!, e.result);
        break;
      }
      case "error":
        current = undefined;
        push({ timestamp: e.ts_utc, source: "system", message: e.message });
        break;
      default:
        break;
    }
  }

  // Joined by order, so only when every model call has its step: a compaction's call has none.
  const calls = callsOf(ledger, session.id).filter((c) => c.phase === null);
  if (calls.length === agentSteps.length) agentSteps.forEach((step, i) => (step.metrics = metricsOf(calls[i]!)));
  steps.forEach((step, i) => (step.step_id = i + 1));
  return steps;
}

/** The run's conversation, each subagent's inside its caller's. Undefined when no transcript survived. */
export function trajectoryOf(ledger: Ledger, sessionId: string): AtifTrajectory | undefined {
  const chain = withSuccessors(ledger, sessionId);
  const steps: AtifStep[] = [];
  const children: AtifTrajectory[] = [];
  const own = noUsage();
  for (const session of chain) {
    const childIds = childrenOf(ledger, session.id);
    for (const child of childIds) {
      const inner = trajectoryOf(ledger, child);
      if (inner !== undefined) children.push(inner);
    }
    const readable = childIds.filter((id) => children.some((c) => c.trajectory_id === id));
    steps.push(...stepsOf(ledger, session, readable));
    for (const c of callsOf(ledger, session.id)) addCall(own, c);
  }
  if (steps.length === 0) return undefined;
  steps.forEach((step, i) => (step.step_id = i + 1));
  const first = callsOf(ledger, sessionId)[0];
  const model = first !== undefined ? `${first.provider}/${first.model}` : chain[0]!.model;
  return {
    schema_version: "ATIF-v1.8",
    session_id: sessionId,
    trajectory_id: sessionId,
    agent: { name: "lykos", version: lykosVersion(), ...(model !== null ? { model_name: model } : {}) },
    steps,
    final_metrics: {
      total_prompt_tokens: own.input_tokens,
      total_completion_tokens: own.output_tokens,
      total_cached_tokens: own.cached_tokens,
      ...(own.cost_usd !== null ? { total_cost_usd: own.cost_usd } : {}),
      total_steps: steps.length,
    },
    ...(children.length > 0 ? { subagent_trajectories: children } : {}),
  };
}

/** The run's tokens, cost and network use, its subagents' included. */
export function benchReport(ledger: Ledger, sessionId: string): BenchReport {
  const report: BenchReport = { session: sessionId, lykos: lykosVersion(), ended: true, subagents: 0, total: noUsage(), models: {}, network: [] };
  const visit = (id: string): void => {
    for (const session of withSuccessors(ledger, id)) {
      if (session.ended_utc === null) report.ended = false;
      for (const c of callsOf(ledger, session.id)) {
        addCall(report.total, c);
        addCall((report.models[`${c.provider}/${c.model}`] ??= noUsage()), c);
      }
      // Every record, a rewound turn's too: what it looked up, it saw.
      const records = recordsOf(ledger, session);
      const states = new Map<string, "ok" | "error">();
      for (const e of records) if (e.kind === "tool_result" && e.tool_call_id !== undefined) states.set(e.tool_call_id, e.state);
      for (const e of records) {
        if (e.kind !== "tool_call") continue;
        const found = lookupOf(e.name, wholeCall(ledger, session.id, e).args);
        if (found !== undefined) report.network.push({ ...found, session: session.id, state: states.get(e.tool_call_id ?? "") ?? "unknown" });
      }
      for (const child of childrenOf(ledger, session.id)) {
        report.subagents += 1;
        visit(child);
      }
    }
  };
  visit(sessionId);
  return report;
}
