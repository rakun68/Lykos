// Lykos spawns its own subagents. D3.4: a child spawned here is a Lykos session
// with a Lykos identity and a Lykos transcript — `session/session.ts` called
// recursively, not `engine-subagents`.
//
// `agent` blocks until the child finishes, or with `background: true` hands it to the
// session's `JobRegistry` and returns: the answer then arrives as a job's notice does.
// A child may start its own, down to `delegation.subagent_depth` levels.
//
// Cost: the child writes its own ledger rows via the same
// `ingestDelegateSnapshot()` path; the parent does NOT also fold the
// child's tokens into `nested*` (T39.2). Budget: before each spawn, T7's
// kill switch checks the *task* total, not the node (T39.4).

import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@lykos/coding-agent";
import type { McpHub } from "../mcp-client/hub.js";
import type { ResolvedConfig, ThinkingLevel } from "../config/types.js";
import { resolveSpecialist, THINKING_LEVELS } from "../config/specialists.js";
import { applySpecialist, type SpecialistFields } from "../session/specialist-apply.js";
import type { BootDeps } from "../session/boot.js";
import { openLedger, openLedgerSync, type Ledger } from "../ledger/use.js";
import { resolveProject } from "../session/identity.js";
import { admit, finish, giveBack, isLive, ownerLiveness, ownerRow, takeOver, type Admission } from "../delegate/ownership.js";
import { confirmQuiescence } from "../process/quiescence.js";
import { breakDeadClaim } from "../session/claim.js";
import { INTERRUPTED_TURN } from "../session/interrupted.js";
import type { SessionProgressEvent } from "../session/progress-events.js";
import { prepareSubagentResume, type SubagentResume } from "../session/resume-plan.js";
import type { AgentJournal } from "./agent-journal.js";
import { childLineOf, type LineRefusal } from "./child-line.js";
import { extractJsonText, type JsonValue } from "./json-text.js";
import type { JobRegistry } from "./job-runner.js";
import { checkAgainstSchema } from "./yield-tool.js";
import { specCheckSpawnRefusal, type SpecCheckGate } from "../delegate/spec-check.js";
import {
  guardToolCall,
  type BudgetVerdict,
} from "../ledger/budget.js";
import { parseProviderModel } from "../ledger/ingest.js";
import { resolveCallAccounting } from "../config/providers.js";
import { resolvePathRulesAndContext, type ApprovalGate } from "../gate/approval.js";
import { getAllowedPatterns, getGateVerifyCommand, inheritPermissions, SubagentGate } from "../gate/delegated.js";
import { isInteractionMode, type InteractionMode } from "../gate/modes.js";
import type { PathRule, PathDecision } from "../gate/path-rules.js";
import type { PeerBus } from "./mailbox.js";
import type { TrustSource } from "../gate/trust.js";
import type { ProjectExecutor } from "./executor.js";
import { loadConfig } from "../config/load.js";
import type { ContainmentLevel, ContainmentRecord } from "../containment/containment.js";
import { resolveChildContainment, type ChildContainment } from "../containment/request.js";
import type { ContainerRuntimeDriver } from "../containment/runtime.js";
import type { Provider } from "../session/model-runtime.js";
import type { LiveSpend } from "../session/spend.js";
import { stderrWrite } from "../io-mode.js";
import type { WorkTree } from "../session/session.js";

/** Mutable handle shared by the parent session and every Agent call it makes. */
export interface SpawnContext {
  parentSessionId: string;
  /** The project's root: where config, the ledger and `.lykos` state are. A child's state lives here, never in a worktree. */
  workspace: string;
  /** T184: when the parent works on a worktree of its own, a child works on the same one. `workspace` stays the root. */
  workTree?: WorkTree;
  ledgerPath: string;
  config: ResolvedConfig;
  modelSpec: string;
  gate: ApprovalGate;
  autoApprove: boolean;
  parentMode?: InteractionMode | (() => InteractionMode);
  /** Filled on first spawn when the parent row is ensured. */
  taskId?: string;
  projectId?: string;
  /** Brief the parent will ingest under — used when ensuring the parent row early. */
  parentBrief: string;
  executionShape: "standalone" | "subagent";
  /** How many sessions are above this one. A context exists only while `delegation.subagent_depth` allows one more level. */
  depth: number;
  /** Whether the session is read-only now, so its subagents must be too. A plan the person accepts ends it. */
  readOnly?: () => boolean;
  /** The context of the session nobody spawned: the budget is the whole tree's. Absent, this is it. */
  root?: SpawnContext;
  /** Models of this tree's subagents the person was told no spend cap can stop. Read and written on the root. */
  unpricedTold?: Set<string>;
  /** A script's record of its subagents, so a script that died goes on (`tools/agent-journal.ts`). */
  journal?: AgentJournal;
  /** What this session's subagents do, as they do it. */
  onEvent?: (event: SessionProgressEvent) => void;
  /**
   * P10.5 (ticket 17, D2): the peer bus of the session family this context
   * represents.
   *
   * It is HERE and nowhere else because this object is the family: it is
   * created once per parent session, it is what every Agent call goes through,
   * and it is therefore the only thing that knows which sessions are relatives
   * and which are strangers sharing a process. A child joins it on the way in
   * and leaves it on the way out, so a family's roster is exactly the agents
   * that are actually running.
   */
  bus?: PeerBus;
  /** ADR-0070: the parent's MCP connections. A child uses them through its own gate and never closes them. */
  mcpHub?: McpHub;
  bootDeps?: BootDeps;
  /** T172: the parent's executor, inherited by every child it spawns so a child's commands run where the parent's do. */
  executor?: ProjectExecutor;
  /**
   * T182: what the parent asked of containment and got. A child inherits its `requested` level unless the call
   * names one, and a child that keeps the parent's level shares `executor` and this record. Absent, a child
   * simply shares `executor`, as before.
   */
  containment?: ContainmentRecord;
  /** T182: the container runtimes a child that needs its own container may use. Tests only; absent means the machine's. */
  containmentDrivers?: readonly ContainerRuntimeDriver[];
  /** Native providers the parent's model runtime was given, handed to a child so it resolves the same models. Tests only. */
  nativeProviders?: readonly Provider[];
  /** T194: the parent is a delegated session; its children are too, so the untrusted-project narrowing applies to them. */
  delegated?: boolean;
  /** T259: the parent's spec check. Until it is recorded, a specialist that can write is not spawned. */
  specCheck?: Pick<SpecCheckGate, "recorded">;
  /** T194: how the parent crossed the trust boundary, handed to every child. */
  trustSource?: TrustSource;
  /** Environment the child's credential check reads. Omitted = `process.env`. Tests only. */
  env?: NodeJS.ProcessEnv;
  /** LIVE-6: notified whenever a spawned child completes a model call so the parent's live session cost includes subagent spend. */
  onChildCall?: (call: { costUsd: number | null }) => void;
  /** What the parent has spent and the ledger does not hold yet, set once its usage is counted. */
  liveSpend?: () => LiveSpend;
}

/**
 * Ensure the parent session row (and its task) exist so a child's
 * `parent_session_id` FK can resolve. Standalone sessions otherwise only
 * land in the ledger at end-of-run ingest (T33); the first Agent call has
 * to promote that to "row exists now."
 */
export function ensureParentSessionForSpawn(
  ledger: Ledger,
  ctx: SpawnContext,
): { taskId: string; projectId: string } {
  const existing = ledger.db
    .prepare(`SELECT id, task_id, project_id FROM sessions WHERE id = ?`)
    .get(ctx.parentSessionId) as
    | { id: string; task_id: string | null; project_id: string | null }
    | undefined;

  if (existing?.task_id && existing.project_id) {
    ctx.taskId = existing.task_id;
    ctx.projectId = existing.project_id;
    return { taskId: existing.task_id, projectId: existing.project_id };
  }

  const resolved = resolveProject(ctx.workspace);
  ledger.ensureProject({
    id: resolved.id,
    rootPath: resolved.record.root_path,
    gitRemote: resolved.record.git_remote,
    firstCommit: resolved.record.first_commit,
    name: resolved.record.name,
    createdUtc: resolved.record.created_utc,
    lastSeenUtc: resolved.record.last_seen_utc,
  });

  const taskId =
    existing?.task_id ??
    ctx.taskId ??
    ledger.startTask({ projectId: resolved.id, brief: ctx.parentBrief });
  const projectId = existing?.project_id ?? resolved.id;

  if (!existing) {
    const modelId = ctx.modelSpec.includes("/") ? ctx.modelSpec.split("/")[1]! : ctx.modelSpec;
    ledger.startSession({
      id: ctx.parentSessionId,
      taskId,
      projectId,
      brief: ctx.parentBrief,
      workspace: ctx.workspace,
      executionShape: ctx.executionShape,
      runtime: "host",
      model: modelId,
      agentRole: "worker",
      resumable: true,
      flags: { delegation: true, cacheStableHead: true },
    });
  } else if (!existing.task_id || !existing.project_id) {
    // Row was somehow created without identity — backfill the FKs we need.
    ledger.db
      .prepare(`UPDATE sessions SET task_id = COALESCE(task_id, ?), project_id = COALESCE(project_id, ?) WHERE id = ?`)
      .run(taskId, projectId, ctx.parentSessionId);
  }

  ctx.taskId = taskId;
  ctx.projectId = projectId;
  return { taskId, projectId };
}

/**
 * P10.6 (ticket 20, D3): what one child run needs, and nothing about how the
 * answer is rendered.
 *
 * This was the body of `Agent`'s `execute` until `new_context` needed the same
 * thing. D3 says to reuse the spawn machinery rather than build a second child
 * mechanism, and the only way to actually do that is for the machinery to be a
 * function rather than a closure inside one tool's definition. `Agent` and
 * `new_context` differ in exactly two ways — the default specialist, and how
 * much of the result the parent is shown — and both of those are above this
 * line, not inside it.
 */
export interface ChildRunRequest {
  prompt: string;
  /** Short label, used for the child's session name in the ledger and the UI. */
  description: string;
  /** Specialist to run as. A continued child keeps the one it ran as. */
  role: string;
  /** `provider/modelId`. Omitted, the child inherits whatever the specialist and config resolve to. */
  model?: string;
  /** Thinking effort. Omitted, the specialist's own, else the parent's. */
  effort?: ThinkingLevel;
  /** The id the child gets. Omitted, a new one. */
  sessionId?: string;
  /** The id of a child of this session to go on with, instead of a new one: `prompt` is its next message. */
  continues?: string;
  /** The continued child's process died while it ran: it is told so, and its crashed ownership is taken over. */
  interrupted?: boolean;
  /** Asked with each answer the child finishes on: text to send it back with, or undefined to accept the answer. */
  followUp?: (answer: string) => string | undefined;
  /** Whether the caller can use the answer the child finished on. Omitted, any will do. */
  accepts?: (answer: string) => boolean;
  /** T182: the containment level the child is to run at. Omitted, it inherits the parent's, under the same floor. */
  containment?: ContainmentLevel;
  /** LIVE-6: notified whenever the child starts a tool call, so the `agent` tool can emit progress updates. */
  onToolStart?: (toolName: string) => void;
  /** The turn's: Esc stops the child too. */
  signal?: AbortSignal;
}

/**
 * The four ways a child run ends. Deliberately not a thrown error: every one
 * of these is something the model has to read and act on, and a thrown error
 * would reach it as a failed tool call with no structure.
 */
export type ChildRunOutcome =
  /** `lost`: the child to go on with never got a session, or its record cannot be read. Nothing of it runs. */
  | { status: "refused"; message: string; details: Record<string, unknown>; lost?: true }
  | { status: "blocked"; message: string; details: Record<string, unknown> }
  | { status: "error"; message: string; details: Record<string, unknown> }
  | { status: "finished"; sessionId: string; role: string; text: string | undefined; peer?: string };

/** What asking for a slot gave: the child's ids, or the outcome that ends the run. */
type ChildEntry = { kind: "admitted"; taskId: string; projectId: string } | { kind: "stopped"; outcome: ChildRunOutcome };

/** A child running in this process. `steer` answers false once it no longer reads messages. */
interface LiveChild {
  parent: string;
  steer: (message: string) => boolean;
}

const liveChildren = new Map<string, LiveChild>();

/** Sends a running child of this session a message. False: it is not running here, so it can be continued. */
export function steerChild(ctx: SpawnContext, sessionId: string, message: string): boolean {
  const child = liveChildren.get(sessionId);
  return child !== undefined && child.parent === ctx.parentSessionId && child.steer(message);
}

/** Says once per model of a tree that the spend caps cannot see it: they count known prices only. */
function tellUnpriced(ctx: SpawnContext, modelSpec: string): void {
  const told = ((ctx.root ?? ctx).unpricedTold ??= new Set());
  if (told.has(modelSpec)) return;
  const { provider, model } = parseProviderModel(modelSpec);
  if (resolveCallAccounting(provider, model, ctx.config.providers).priceBasis !== "unpriced") return;
  told.add(modelSpec);
  stderrWrite(
    `lykos: warning: ${modelSpec} has no known price, so budget.per_run_usd and budget.per_day_usd cannot stop its subagents. ` +
      "delegation.max_sessions limits how many run at once.\n",
  );
}

/** What a continued child was: its specialist, or why it cannot go on. */
function continuedChild(ctx: SpawnContext, sessionId: string): { role: string } | { refused: string; lost?: true } {
  const ledger = openLedgerSync(ctx.ledgerPath);
  try {
    const row = ledger.db.prepare("SELECT parent_session_id, agent_role FROM sessions WHERE id = ?").get(sessionId) as
      | { parent_session_id: string | null; agent_role: string | null }
      | undefined;
    if (row === undefined) return { refused: `lykos: no subagent session ${sessionId}`, lost: true };
    if (row.parent_session_id !== ctx.parentSessionId) return { refused: `lykos: session ${sessionId} is not a subagent of this session` };
    return { role: row.agent_role ?? "explore" };
  } finally {
    ledger.close();
  }
}

/**
 * Takes a child whose process died over, once all it started is confirmed gone. Undefined: it was not running. `undo`
 * gives it back to its dead owner, for a run that is then refused.
 */
async function takeOverDead(ledger: Ledger, sessionId: string): Promise<{ undo: () => void } | { refused: string } | undefined> {
  const row = ownerRow(ledger, sessionId);
  if (row === undefined || !isLive(row.state) || ownerLiveness(row) !== "dead") return undefined;
  const quiet = await confirmQuiescence(ledger, sessionId);
  if (!quiet.quiet) return { refused: `lykos: what subagent ${sessionId} started before its process died is not confirmed stopped` };
  const taken = takeOver(ledger, row);
  if (!taken.ok) return { refused: `lykos: ${taken.reason}` };
  breakDeadClaim(ledger.path, sessionId);
  return { undo: () => void giveBack(ledger, row, taken.crashes) };
}

/**
 * Runs one child session to completion: specialist resolution, the budget
 * checks, the ledger rows, the family's bus seat and the recursive
 * `runStandaloneTask`. Everything a child run is, and no rendering.
 */
export async function runChildSession(ctx: SpawnContext, req: ChildRunRequest): Promise<ChildRunOutcome> {
  return ctx.journal === undefined ? runChild(ctx, req) : ctx.journal.run(req, (next) => runChild(ctx, next));
}

async function runChild(ctx: SpawnContext, req: ChildRunRequest): Promise<ChildRunOutcome> {
  let role = req.role;
  if (req.continues !== undefined) {
    const was = continuedChild(ctx, req.continues);
    if ("refused" in was) {
      return { status: "refused", message: was.refused, details: { error: was.refused }, ...(was.lost === true ? { lost: true } : {}) };
    }
    role = was.role;
  }
  let resolvedSpecialist;
  try {
    resolvedSpecialist = resolveSpecialist(role, ctx.workspace);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "refused", message: msg, details: { error: msg } };
  }

  if (resolvedSpecialist.file.delegate === false) {
    const msg = `lykos: specialist "${role}" declines to configure a delegated agent`;
    return { status: "refused", message: msg, details: { error: msg } };
  }

  // T259: the child writes in the parent's tree and has no `spec_checked` of its own, so the parent's gate holds here.
  const specialistReadOnly = resolvedSpecialist.file.read_only === true;
  if (ctx.readOnly?.() === true && !specialistReadOnly) {
    const msg = `lykos: this session is read-only, so its subagents must be: specialist "${role}" can change files. Use a read-only one, such as explore.`;
    return { status: "refused", message: msg, details: { error: msg } };
  }
  if (!specialistReadOnly && ctx.specCheck !== undefined && !ctx.specCheck.recorded()) {
    const msg = specCheckSpawnRefusal(role);
    return { status: "refused", message: msg, details: { error: msg } };
  }

  // T182: the child's containment, decided once and before a row, a budget check or a seat on the bus: the
  // level it runs at, the floor, and whether the parent's container is the right one (resolveChildContainment).
  const level = req.containment ?? ctx.containment?.requested;
  let childContainment: ChildContainment = { kind: "unmanaged" };
  if (level !== undefined) {
    try {
      const { resolved, layers } = loadConfig({
        cwd: ctx.workspace,
        specialistName: role,
        flags: { containment: { level } },
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      });
      childContainment = resolveChildContainment({ parent: ctx.containment, asked: req.containment, config: resolved, layers });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "refused", message: msg, details: { error: msg } };
    }
    if (childContainment.kind === "refused") {
      return { status: "refused", message: childContainment.message, details: { error: childContainment.message } };
    }
  }

  const specialistFields: SpecialistFields = {
    ...(resolvedSpecialist.file.instructions !== undefined
      ? { instructions: resolvedSpecialist.file.instructions }
      : {}),
    ...(resolvedSpecialist.file.prompt_mode !== undefined
      ? { prompt_mode: resolvedSpecialist.file.prompt_mode }
      : {}),
    ...(resolvedSpecialist.file.tools_mode !== undefined
      ? { tools_mode: resolvedSpecialist.file.tools_mode }
      : {}),
    ...(resolvedSpecialist.file.provider !== undefined
      ? { provider: resolvedSpecialist.file.provider }
      : {}),
    ...(resolvedSpecialist.file.model !== undefined
      ? { model: resolvedSpecialist.file.model }
      : {}),
  };

  const app = applySpecialist({
    name: role,
    specialist: specialistFields,
    context: "subagent",
    parentModel: ctx.modelSpec,
    ...(req.model !== undefined ? { callerModel: req.model } : {}),
    ...(ctx.config.models.delegate !== undefined ? { delegateModel: ctx.config.models.delegate } : {}),
    defaultToolNames: [],
  });

  const projectCap = ctx.config.delegation.max_sessions;
  const inMemory = ctx.ledgerPath === ":memory:";
  const line = projectCap !== undefined ? childLineOf(inMemory ? ctx.workspace : ctx.ledgerPath) : undefined;

  const childSessionId = req.continues ?? req.sessionId ?? randomUUID();
  let admitted = false;
  let finalOwnerState: "done" | "error" | "stopped" = "error";
  let childMailbox: ReturnType<PeerBus["join"]> | undefined;
  let resumed: SubagentResume | undefined;

  try {
    let warned = false;
    const enter = async (): Promise<{ admitted: boolean; value: ChildEntry } | "full"> => {
      const stopped = (outcome: ChildRunOutcome): { admitted: false; value: ChildEntry } => ({ admitted: false, value: { kind: "stopped", outcome } });
      const ledger = await openLedger(ctx.ledgerPath);
      try {
        const ids = ensureParentSessionForSpawn(ledger, ctx);

        // T39.4: the budget applies to the tree. The ledger holds finished sessions; the live parent adds its own calls,
        // and its count of its children's calls holds those of a child still running.
        const root = ctx.root ?? ctx;
        const live = root.liveSpend?.();
        const recordedUsd = ledger.taskCallTotals(root.parentSessionId).costUsd ?? 0;
        const preflight: BudgetVerdict = guardToolCall({
          toolName: "spawn",
          args: { prompt: req.prompt, model: app.model ?? ctx.modelSpec },
          ledgerPath: ctx.ledgerPath,
          budget: root.config.budget,
          defaultModel: ctx.modelSpec,
          trippedSessions: new Set(),
          taskSpentUsd: Math.max(recordedUsd + (live?.ownUsd ?? 0), live?.runUsd ?? 0),
          ...(live !== undefined ? { unrecordedSpentUsd: live.todayUsd, liveSessionId: root.parentSessionId } : {}),
        });
        if (!preflight.tripped && preflight.warning !== undefined && !warned) {
          warned = true;
          stderrWrite(`lykos: warning: ${preflight.warning}\n`);
        }
        if (preflight.tripped) {
          return stopped({
            status: "blocked",
            message: `lykos: blocked — ${preflight.reason}`,
            details: { blocked: true, capKind: preflight.capKind },
          });
        }

        // P24 T324 (D10): cross-process ledger admission, against `delegation.max_sessions` when it is set.
        if (inMemory) {
          if (projectCap !== undefined && line!.runningCount >= projectCap) return "full";
        } else {
          const tookOver = req.continues !== undefined ? await takeOverDead(ledger, childSessionId) : undefined;
          if (tookOver !== undefined && "refused" in tookOver) {
            return stopped({ status: "refused", message: tookOver.refused, details: { error: tookOver.refused } });
          }
          let admission: Admission;
          try {
            admission = admit(ledger, {
              sessionId: childSessionId,
              owner: "run",
              specialist: role,
              ...(projectCap !== undefined ? { projectCap } : {}),
              ...(tookOver !== undefined ? { adopt: true } : {}),
            });
          } catch (err) {
            tookOver?.undo();
            throw err;
          }
          if (!admission.ok) {
            tookOver?.undo();
            if (admission.kind === "cap") {
              capReason = admission.reason;
              return "full";
            }
            const reason = admission.kind === "duplicate" ? `session ${admission.sessionId} already admitted` : admission.reason;
            return stopped({ status: "refused", message: `lykos: delegation refused — ${reason}`, details: { error: reason } });
          }
        }
        admitted = true;
        if (req.continues !== undefined) {
          const next = prepareSubagentResume(ledger, {
            sessionId: req.continues,
            workspace: ctx.workTree?.path ?? ctx.workspace,
            ...(req.model !== undefined ? { model: req.model } : {}),
          });
          if ("refused" in next) {
            finalOwnerState = "stopped";
            const msg = `lykos: could not continue subagent ${req.continues}: ${next.refused}`;
            return stopped({ status: "refused", message: msg, details: { error: msg }, ...(next.unreadable === true ? { lost: true } : {}) });
          }
          resumed = next;
        }
        return { admitted: true, value: { kind: "admitted", ...ids } };
      } finally {
        ledger.close();
      }
    };

    let capReason = `delegation.max_sessions (${String(projectCap)}) reached`;
    const alone = async (): Promise<ChildEntry | LineRefusal> => {
      const answer = await enter();
      return answer === "full" ? answer : answer.value;
    };
    const entry = line === undefined ? await alone() : await line.enter(childSessionId, ctx.parentSessionId, enter, req.signal);
    if (entry === "aborted") {
      return { status: "error", message: "lykos: subagent error — stopped while it waited for a slot", details: { error: "aborted" } };
    }
    if (entry === "full") {
      return {
        status: "refused",
        message: `lykos: delegation refused — ${capReason}, and no slot can come free while this waits. Do this part here.`,
        details: { error: capReason },
      };
    }
    if (entry.kind === "stopped") return entry.outcome;
    const { taskId, projectId } = entry;

    // P10.5 (ticket 17, D2): the child joins the family's bus under its
    // specialist's name before it boots, so the parent can address it and it
    // can address the parent, and leaves in the `finally` below — a child
    // that stayed on the roster after it finished would be a name every
    // later `send` failed against for a reason nothing explained.
    childMailbox = ctx.bus?.join(role);
    // Dynamic import breaks the session.ts ↔ spawn.ts load cycle: spawn's
    // execute is the only place that needs runStandaloneTask, and session
    // statically imports loadTools at boot.
    const { runStandaloneTask } = await import("../session/session.js");

    const toolCwd = ctx.workTree?.path ?? ctx.workspace;
    const { rules: parentRules, ctx: parentPathCtx } =
      ctx.gate.pathRules !== undefined && ctx.gate.pathContext !== undefined
        ? { rules: ctx.gate.pathRules, ctx: ctx.gate.pathContext }
        : await resolvePathRulesAndContext(toolCwd);

    let parentMode: InteractionMode;
    if (ctx.parentMode !== undefined) {
      parentMode = typeof ctx.parentMode === "function" ? ctx.parentMode() : ctx.parentMode;
    } else if (ctx.gate.mode !== undefined && isInteractionMode(ctx.gate.mode)) {
      parentMode = ctx.gate.mode;
    } else {
      parentMode = ctx.autoApprove ? "auto" : "manual";
    }

    const childRules: PathRule[] = [];
    const rawRules = "path_rules" in resolvedSpecialist.file
      ? (resolvedSpecialist.file as { path_rules?: Record<string, Record<string, string>> }).path_rules
      : undefined;
    if (rawRules && typeof rawRules === "object") {
      for (const access of ["read", "write"] as const) {
        const accessRules = rawRules[access];
        if (accessRules && typeof accessRules === "object") {
          for (const [pattern, decision] of Object.entries(accessRules)) {
            childRules.push({
              pattern,
              access,
              decision: decision as PathDecision,
              source: "subagent",
            });
          }
        }
      }
    }

    const inherited = inheritPermissions(
      { mode: parentMode, rules: parentRules, ctx: parentPathCtx },
      {
        rules: childRules,
      },
    );

    const childGate = new SubagentGate({
      name: role,
      parentGate: ctx.gate,
      mode: inherited.mode,
      rules: inherited.rules,
      ctx: inherited.ctx,
      allowed: getAllowedPatterns(ctx.gate),
      readOnly: specialistReadOnly,
      verifyCommand: getGateVerifyCommand(ctx.gate),
    });

    let steer: ((message: string) => boolean) | undefined;
    const early: string[] = [];
    liveChildren.set(childSessionId, {
      parent: ctx.parentSessionId,
      steer: (message) => {
        if (steer !== undefined) return steer(message);
        early.push(message);
        return true;
      },
    });
    ctx.onEvent?.({ type: "subagent_start", session: childSessionId, parent: ctx.parentSessionId, specialist: role, description: req.description });

    // A specialist that names no effort runs at its parent's, whatever flag or specialist set that.
    const effort = req.effort ?? (resolvedSpecialist.file.thinkingLevel === undefined ? ctx.config.thinkingLevel : undefined);
    const model = resumed?.model ?? app.model;
    tellUnpriced(ctx, model ?? ctx.modelSpec);
    const prompt = req.interrupted === true ? `${INTERRUPTED_TURN}\n\nThe task, again: ${req.prompt}` : req.prompt;
    const result = await runStandaloneTask({
      sessionId: childSessionId,
      workspace: ctx.workspace,
      ...(ctx.workTree !== undefined ? { workTree: ctx.workTree } : {}),
      prompt,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
      ...(resumed !== undefined ? { resume: resumed.plan } : { label: `${req.description} — ${role}` }),
      spawnDepth: ctx.depth + 1,
      spawnRoot: ctx.root ?? ctx,
      ...(effort !== undefined ? { effort } : {}),
      ...(req.followUp !== undefined ? { followUp: req.followUp } : {}),
      onSteerable: (deliver) => {
        steer = deliver;
        for (const message of early.splice(0)) deliver(message);
      },
      ...(ctx.onEvent !== undefined ? { onEvent: ctx.onEvent } : {}),
      ledgerPath: ctx.ledgerPath,
      autoApprove: ctx.autoApprove,
      parentSessionId: ctx.parentSessionId,
      taskId,
      projectId,
      agentRole: role,
      specialist: role,
      specialistContext: "subagent",
      specialistFields,
      executionShape: "subagent",
      gate: childGate,
      interactionMode: inherited.mode,
      ...(specialistReadOnly ? { readOnly: true } : {}),
      ...(childMailbox !== undefined ? { mailbox: childMailbox } : {}),
      ...(ctx.mcpHub !== undefined ? { mcpHub: ctx.mcpHub } : {}),
      ...(ctx.bootDeps !== undefined ? { bootDeps: ctx.bootDeps } : {}),
      ...(ctx.delegated === true ? { delegated: true } : {}),
      ...(ctx.trustSource !== undefined ? { trustSource: ctx.trustSource } : {}),
      ...(childContainment.kind === "own"
        ? {
            containmentLevel: childContainment.level,
            containmentAskedFrom: req.containment !== undefined ? "the spawn call" : "the parent session",
            ...(childContainment.network !== undefined ? { containmentNetwork: childContainment.network } : {}),
            ...(ctx.containmentDrivers !== undefined ? { containmentDrivers: ctx.containmentDrivers } : {}),
          }
        : {
            ...(ctx.executor !== undefined ? { executor: ctx.executor } : {}),
            ...(childContainment.kind === "share" ? { containmentRecord: childContainment.record } : {}),
          }),
      ...(ctx.nativeProviders !== undefined ? { nativeProviders: ctx.nativeProviders } : {}),
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(app.modelSource !== undefined ? { modelSource: app.modelSource } : {}),
      ...(ctx.onChildCall !== undefined ? { onChildCall: ctx.onChildCall } : {}),
      ...(req.onToolStart !== undefined ? { onChildToolStart: req.onToolStart } : {}),
    });

    if (result.status === "blocked") {
      finalOwnerState = "stopped";
      return { status: "blocked", message: `lykos: blocked — ${result.reason}`, details: { blocked: true } };
    }
    if (result.status === "error") {
      finalOwnerState = req.signal?.aborted === true ? "stopped" : "error";
      return {
        status: "error",
        message: `lykos: subagent error — ${result.message}`,
        details: { error: result.message },
      };
    }

    finalOwnerState = "done";
    return {
      status: "finished",
      sessionId: result.sessionId,
      role,
      text: result.text,
      ...(childMailbox !== undefined ? { peer: childMailbox.name } : {}),
    };
  } finally {
    // Idempotent, and deliberately belt-and-braces with the child's own
    // teardown: a child that threw on its way up must still come off the
    // roster, or every later `send` to that name fails against a ghost.
    childMailbox?.leave();
    resumed?.release();
    if (liveChildren.delete(childSessionId)) {
      ctx.onEvent?.({ type: "subagent_end", session: childSessionId, parent: ctx.parentSessionId, status: finalOwnerState });
    }
    if (admitted && !inMemory) {
      try {
        const ledger = await openLedger(ctx.ledgerPath);
        try {
          finish(ledger, childSessionId, finalOwnerState, undefined);
        } finally {
          ledger.close();
        }
      } catch {
        // Best-effort ledger release; the line still releases below.
      }
    }
    line?.release(childSessionId);
  }
}

/** The seal disputes a child filed, as lines for its caller, or "" when it filed none. */
function disputesOf(ledgerPath: string, sessionId: string): string {
  try {
    const ledger = openLedgerSync(ledgerPath);
    try {
      const disputes = ledger.db
        .prepare("SELECT paths, detail FROM seal_events WHERE session_id = ? AND kind = 'dispute filed' ORDER BY id ASC")
        .all(sessionId) as Array<{ paths: string; detail: string | null }>;
      if (disputes.length === 0) return "";
      const lines = disputes.map((d) => {
        let said: { name?: string; reason?: string; evidence?: string } = {};
        try {
          said = JSON.parse(d.detail ?? "{}") as typeof said;
        } catch {}
        const reason = said.reason ? ` (reason: ${said.reason})` : "";
        const evidence = said.evidence ? ` (evidence: ${said.evidence})` : "";
        return `disputed test: ${said.name ?? d.paths}${reason}${evidence}`;
      });
      return `\n\nstatus: disputed\nDisputes:\n${lines.join("\n")}\n`;
    } finally {
      ledger.close();
    }
  } catch {
    return "";
  }
}

/** How often a child whose answer does not fit the schema is sent back, unless the call says. */
export const SCHEMA_RETRIES = 2;

function schemaBrief(prompt: string, schema: unknown): string {
  return `${prompt}\n\nFinish with ONLY a JSON value matching this JSON Schema, with no text around it:\n${JSON.stringify(schema, null, 2)}`;
}

/** Checks a child's answer against the schema: the value, or what to tell the child. */
function readAnswer(schema: unknown, answer: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  const check = checkAgainstSchema(schema, extractJsonText(answer));
  if (check.status === "ok") return { ok: true, value: check.value };
  return { ok: false, problem: check.status === "mismatch" ? `it does not match the schema:\n${check.errors.join("\n")}` : `it is not JSON: ${check.message}` };
}

const text = (s: string): Array<{ type: "text"; text: string }> => [{ type: "text", text: s }];

/**
 * Lykos-owned spawn tool. The wire name is `agent`. `canonicalToolName`
 * still accepts Engine's `Agent` on an old allowlist. The implementation is
 * recursive `runStandaloneTask`, not engine-subagents.
 */
export function buildAgentTool(ctx: SpawnContext, jobs?: JobRegistry): ToolDefinition {
  return defineTool({
    name: "agent",
    label: "agent",
    description:
      "Start a Lykos subagent: its own session with a fresh context, so open-ended search and separate pieces of work " +
      "stay out of this conversation. Returns its final answer. Calls made in one turn run at the same time. " +
      "`background: true` returns at once, and the answer arrives by itself when it is ready. `session_id` sends " +
      "`prompt` to a subagent you started: a running one reads it at its next step, a finished one goes on with it. " +
      "`schema` makes the answer JSON of that shape. The default specialist, explore, is read-only.",
    promptSnippet: "Spawn a resumable Lykos subagent (fresh context, read-only by default)",
    parameters: Type.Object({
      prompt: Type.String({ description: "The task for the subagent to perform, or the message for the one `session_id` names." }),
      description: Type.String({
        description: "A short (3-5 word) description of the task (shown in UI).",
      }),
      subagent_type: Type.Optional(
        Type.String({
          description: 'Specialist name to run as. Default "explore".',
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: 'Optional model override as "provider/modelId". Omit to inherit the parent.',
        }),
      ),
      effort: Type.Optional(
        Type.Union(
          THINKING_LEVELS.map((level) => Type.Literal(level)),
          { description: "Thinking effort. Omit for the specialist's own, else this session's." },
        ),
      ),
      background: Type.Optional(Type.Boolean({ description: "Return now and get the answer as a notice when the subagent finishes." })),
      session_id: Type.Optional(Type.String({ description: "The session id of a subagent of this session, to message or continue it instead of starting one." })),
      schema: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: "JSON Schema the final answer must match. A script gets the value itself, not text.",
        }),
      ),
      retries: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 10, description: `With \`schema\`: how often an answer that does not match is sent back. Default ${SCHEMA_RETRIES}.` }),
      ),
      containment: Type.Optional(
        Type.Union([Type.Literal("auto"), Type.Literal("required"), Type.Literal("off")], {
          description:
            "Where the subagent's commands run: required (in a container, refuse without a runtime), auto (in a container " +
            "when a runtime works, else on this machine) or off (on this machine). Omit to inherit this session's level. " +
            "A level below the configured floor is refused.",
        }),
      ),
    }),
    // A script gets `structuredContent` for a `schema` call and the text for any other.
    outputSchema: Type.Unknown(),
    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      const { schema, session_id: continues } = params;
      const failed = (message: string, details: Record<string, unknown> = { error: message }) => ({ content: text(message), isError: true, details });
      if (schema !== undefined) {
        const check = checkAgainstSchema(schema, "null");
        if (check.status === "unusable") return failed(`lykos: \`schema\` is not a usable JSON Schema: ${check.message}. Nothing was started.`);
      }
      const prompt = schema !== undefined ? schemaBrief(params.prompt, schema) : params.prompt;
      if (continues !== undefined && steerChild(ctx, continues, prompt)) {
        return { content: text(`subagent ${continues} is running and reads this at its next step.`), details: { sessionId: continues, steered: true } };
      }

      const role = params.subagent_type ?? "explore";
      let sendBacks = params.retries ?? SCHEMA_RETRIES;
      const request: ChildRunRequest = {
        prompt,
        description: params.description,
        role,
        ...(continues !== undefined ? { continues } : { sessionId: randomUUID() }),
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
        ...(params.containment !== undefined ? { containment: params.containment } : {}),
        ...(schema !== undefined
          ? {
              followUp: (answer: string) => {
                const read = readAnswer(schema, answer);
                if (read.ok || sendBacks <= 0) return undefined;
                sendBacks -= 1;
                return `Your answer was not accepted: ${read.problem}\nAnswer again with ONLY the JSON value.`;
              },
              accepts: (answer: string) => readAnswer(schema, answer).ok,
            }
          : {}),
      };

      const finish = async (run: ChildRunRequest) => {
        const outcome = await runChildSession(ctx, run);
        if (outcome.status !== "finished") return failed(outcome.message, outcome.details);
        const disputes = disputesOf(ctx.ledgerPath, outcome.sessionId);
        const details = {
          sessionId: outcome.sessionId,
          role: outcome.role,
          resumable: true,
          ...(disputes !== "" ? { disputed: true } : {}),
          ...(outcome.peer !== undefined ? { peer: outcome.peer } : {}),
        };
        if (schema !== undefined) {
          const read = readAnswer(schema, outcome.text ?? "");
          if (!read.ok) return failed(`lykos: subagent ${outcome.sessionId} finished, but ${read.problem}\n\nIts answer:\n${outcome.text ?? "(no answer)"}`, details);
          return { content: text(JSON.stringify(read.value, null, 2) + disputes), structuredContent: read.value as JsonValue, details };
        }
        return {
          content: text(
            `subagent ${outcome.sessionId} (${outcome.role}) finished.\n` +
              `resumable=1 — Lykos-spawned child (T39.3).\n\n` +
              `${outcome.text ?? "(no answer)"}` +
              disputes,
          ),
          details,
        };
      };

      if (params.background === true) {
        if (jobs === undefined) return failed("lykos: this session has no background jobs. Nothing was started.");
        const stop = new AbortController();
        const job = jobs.adopt({ kind: "agent", command: `${role}: ${params.description}`, kill: () => stop.abort() });
        const id = continues ?? request.sessionId!;
        void finish({ ...request, signal: stop.signal, onToolStart: (tool) => job.write(Buffer.from(`${tool}\n`)) }).then(
          (result) => {
            const answer = result.content.map((c) => c.text).join("\n");
            job.end("isError" in result ? 1 : 0, `background subagent ${id} (${params.description}):\n${answer}`);
          },
          (err: unknown) => job.end(1, `background subagent ${id} (${params.description}) failed: ${err instanceof Error ? err.message : String(err)}`),
        );
        return {
          content: text(
            `subagent ${id} runs in the background as ${job.record.id}. Its answer arrives here when it is done; go on with other work. ` +
              `Message it with \`session_id\`; \`hub\` stops ${job.record.id}.`,
          ),
          details: { sessionId: id, jobId: job.record.id, background: true },
        };
      }

      let toolCount = 0;
      return finish({
        ...request,
        ...(signal !== undefined ? { signal } : {}),
        onToolStart: () => {
          toolCount += 1;
          onUpdate?.({
            content: text(`Running (${toolCount} ${toolCount === 1 ? "tool" : "tools"})`),
            details: { toolCount },
          });
        },
      });
    },
  }) as ToolDefinition;
}
