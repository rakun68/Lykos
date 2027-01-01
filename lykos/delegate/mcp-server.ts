// `lykos mcp`'s tool contract: `lykos_implement`/`refactor`/`debug`/`review`.
// docs/reference/mcp.md is the contract.
//
// T181 (spec #22, ADR-0036, ADR-0038): each call runs a delegated session, an
// ordinary Lykos session, in a `lykos session-child` process of its own. This
// file holds only the MCP surface: the tool schemas and descriptions, the trust
// gate, and the mapping between a call and a `SessionRunner`. The runner is the
// seam: production starts a process (session-process.ts); tests, and P3's
// spec, pass a stand-in. Nothing here runs a session in this process, so a
// session that crashes cannot take the server down, and nothing a session
// writes can reach the MCP transport's stdout.

import { isStoreTrusted } from "../gate/trust.js";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { lykosHomeDir } from "../config/home.js";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig } from "../config/load.js";
import {
  DEFAULT_SPECIALIST,
  discoverSpecialists,
  isReservedAsyncTool,
  resolveSpecialist,
  resolveSpecialistToolWinners,
  specialistToolName,
  THINKING_LEVELS,
  type SpecialistLocation,
} from "../config/specialists.js";
import { judgeSessionClaims } from "./session-claims.js";
import { commitOf, recordSessionBase, sessionBaseOf } from "./session-base.js";
import { specCheckOf } from "./spec-check.js";
import { CAUSES, DECISIONS, decideAt } from "./decisions.js";
import { defaultLedgerPath, openLedgerSync, withLedgerSync, type Ledger, type SealEventRow } from "../ledger/use.js";
import type { ThinkingLevel } from "../config/types.js";
import { readLiveSnapshot } from "../ledger/live.js";
import { progressLine, type SessionProgressEvent } from "../session/progress-events.js";
import { confirmQuiescence } from "../process/quiescence.js";
import { breakDeadClaim } from "../session/claim.js";
import { AgentJournal, agentJournalPath, journaledScript } from "../tools/agent-journal.js";
import { sweepCallJournals } from "../session/call-journal.js";
import { readTranscript, transcriptFilePath, type TranscriptEventInput, type TranscriptEventRecord } from "../session/transcript.js";
import { activeSeals, type ActiveSeal } from "../seal/active.js";
import { sealCreate } from "../seal/create.js";
import { createTemporaryWorktree, fallbackGitIdentity, getBranchOrNull, gitExec, resolveRef } from "../seal/git.js";
import { addedLines, changeFlags, parseNameStatus, type ChangedPath } from "./result-flags.js";
import { verifySeals } from "../seal/verify.js";
import { ensureWorkspaceTrust, type TrustSource } from "../gate/trust.js";
import type { Provider } from "../session/model-runtime.js";
import type { InteractionMode } from "../gate/modes.js";
import {
  admit,
  askQuestion,
  closeQuestions,
  finish,
  isLive,
  ownerLiveness,
  ownerRow,
  stopRequested,
  giveBack,
  takeOver,
  takeInbox,
  type Admission,
  type OwnerKind
} from "./ownership.js";
import { stderrWrite } from "../io-mode.js";
import { createProcessRunner, createWarmPool, type WarmPool } from "./session-process.js";
import { ledgerDetails, ledgerViews, waitForSessions } from "./views.js";
import { stopElsewhere, steerElsewhere } from "./owner-views.js";
import { rootSessionOf } from "./work-target.js";
import {
  modeOfTool,
  PROTOCOL_VERSION,
  specialistOfTool,
  type ContainmentChoice,
  type DiffStat,
  type NextToken, type SealStatus,
  type SessionFlag,
  type SessionOutcome,
  type SessionRequest,
  type SessionRunner,
  type SessionSealReport,
  type SessionVerification,
  ASK_TIMEOUT_NOTICE
} from "./session-protocol.js";

export type LykosToolName = "lykos_implement" | "lykos_refactor" | "lykos_debug" | "lykos_review";

export interface ToolDef {
  name: string;
  description: string;
  framing?: string | undefined;
  specialist?: string | undefined;
  isAlias?: boolean | undefined;
  readOnly?: boolean | undefined;
}

const CONTINUE_NOTE =
  "A result carries a sessionId whenever a session was started (not when the call was refused before one); pass it back as session_id to continue that session with a follow-up brief.";
const SESSION_NOTE =
  "It runs as a Lykos session of its own, with Lykos's tools, gate, extensions and ledger. Its commands run in a container " +
  "when the containment level asks for one and a runtime is available.";
const BRANCH_NOTE =
  "It writes on a worktree and a lykos/ branch of its own, never in your tree: the result names the branch and its commits for you to review and merge, " +
  "and a continuation (session_id) adds commits to the same branch. In a folder that is not a git repository it refuses, unless write_in_place is set, " +
  "which writes in your folder with no commits.";
const READ_ONLY_NOTE =
  "Its tools are read-only (read, grep, glob): it cannot edit, write, run commands or commit, its mount is read-only, and it needs no worktree or git repository.";

const TOOL_DEFS: ToolDef[] = [
  {
    name: "lykos_implement",
    description: `Delegate an implementation task to a Lykos session. ${SESSION_NOTE} ${BRANCH_NOTE} ${CONTINUE_NOTE} Deprecated: use lykos_implementer or lykos_general instead.`,
    framing: "Implement the following change. Make the change in the workspace and report what you did.",
    isAlias: true,
  },
  {
    name: "lykos_refactor",
    description: `Delegate a refactoring task to a Lykos session. ${SESSION_NOTE} ${BRANCH_NOTE} ${CONTINUE_NOTE} Deprecated: use lykos_general instead.`,
    framing: "Refactor the following, preserving behavior. Make the change in the workspace and report what you did.",
    isAlias: true,
  },
  {
    name: "lykos_debug",
    description: `Delegate a diagnosis task to a Lykos session. ${SESSION_NOTE} ${BRANCH_NOTE} ${CONTINUE_NOTE} Deprecated: use lykos_general instead.`,
    framing: "Diagnose the following. Find the root cause and report it with the evidence; fix it if the brief asks.",
    isAlias: true,
  },
  {
    name: "lykos_review",
    description: `Delegate a code-review task to a Lykos session. ${SESSION_NOTE} ${READ_ONLY_NOTE} ${CONTINUE_NOTE} Deprecated: the framed alias and model input are deprecated.`,
    framing: "Review the following for correctness, simplification, and efficiency issues. Report findings; do not modify files.",
    specialist: "review",
    isAlias: true,
    readOnly: true,
  },
];

const TaskInputShape = {
  brief: z.string().min(1).describe("The task to delegate: a specific, self-contained brief."),
  constraints: z.string().optional().describe("Additional constraints, conventions, or context the session should follow."),
  model: z.string().optional().describe('Model override, e.g. "deepseek/deepseek-v4-pro". Defaults to the configured model.'),
  effort: z.enum(THINKING_LEVELS).optional().describe("Thinking effort for this session. Omit for the specialist's own, else the configured one. A level the model does not offer becomes the nearest one it does."),
  budget: z.number().positive().optional().describe("Per-run USD cap override for this call only."),
  max_steps: z.number().int().positive().optional().describe("Stop the session after this many model turns. Default: no cap."),
  request_id: z.string().min(1).optional().describe("Your id for this request. A retry with the same id finds the session it started instead of starting another."),
  sealed: z.array(z.string().min(1)).optional().describe("T254: test files, as they are in your tree, to seal before the model runs. They are committed over the base as the writer commit and must fail first: one that already passes ends the call with WEAK-SPEC and next answer_spec."),
  red: z.boolean().optional().describe("T254: false skips the check that the sealed tests fail; the seal records it. Default true."),
  reseal: z.string().min(1).optional().describe("T254 (R9), with session_id: the commit on the session's branch that corrects a sealed test. The branch is sealed again there before the session continues."),
  files: z.array(z.string().min(1)).optional().describe("T248: the files the task is about. A new session is given a context pack built from them: the project's rules and traps, the glossary terms the task uses, the docs naming them, their recent history and related tests, read at the base commit with absolute paths, and recorded in the ledger."),
  test: z.string().min(1).optional().describe("The verification command. The session may run exactly this command, and Lykos runs it when the session ends: its exit code is the result's verification. A continuation keeps the one its session was started with unless this names another."),
  rulings_from: z.array(z.string().min(1)).optional().describe("T259: sessions whose spec-check rulings bind this one. A new session is handed them after its brief, as the coordinator's answers to the points the implementer could not decide; a reviewer names the implementer it reviews."),
  containment: z
    .enum(["off", "auto", "required"])
    .optional()
    .describe(
      "Where the session's commands run. off: on this machine. auto: contained when Docker, Podman or the OS sandbox works, else on this machine. " +
        "required: contained, or refuse to start. A floor in the user's or project's config.containment.minimum cannot be lowered here. " +
        "Default: off.",
    ),
  session_id: z.string().min(1).optional().describe("Continue this earlier session (the sessionId of a previous result) instead of starting a new one."),
  write_in_place: z.boolean().optional().describe(
      "Opt in to the session writing in your own working tree instead of on a branch of its own. The result then has no branch to review: its changes are in your tree, and a commit it made is on your current branch. Needed to write in a folder that is not a git repository, where it writes with no commits and the result says so. Ignored by a review.",
    ),
  specialist: z.string().optional().describe("Specialist to run. lykos_implement defaults to implementer when starting from a branch with an active seal and build otherwise. An explicit specialist always wins."),
  base: z.string().optional().describe("The starting branch for a new worktree. Ignored when continuing a session (session_id). Default: HEAD."),
  scope: z.array(z.string()).optional().describe("Glob patterns for repo-relative paths the change is expected to touch. A changed file outside scope raises an OUT-OF-SCOPE flag."),
};

const StartInputShape = {
  specialist: z.string().min(1).describe("Specialist to run (required)."),
  model: z.string().min(1).optional().describe('Model for this session, as "provider/model". Omit for the specialist\'s own, else the configured default.'),
  effort: z.enum(THINKING_LEVELS).optional().describe("Thinking effort for this session. Omit for the specialist's own, else the configured one. A level the model does not offer becomes the nearest one it does."),
  brief: z.string().min(1).describe("The task to delegate: a specific, self-contained brief."),
  constraints: z.string().optional().describe("Additional constraints, conventions, or context the session should follow."),
  budget: z.number().positive().optional().describe("Per-run USD cap override for this call only."),
  max_steps: z.number().int().positive().optional().describe("Stop the session after this many model turns. Default: no cap."),
  request_id: z.string().min(1).optional().describe("Your id for this request. A retry with the same id finds the session it started instead of starting another."),
  sealed: z.array(z.string().min(1)).optional().describe("T254: test files, as they are in your tree, to seal before the model runs. They are committed over the base as the writer commit and must fail first: one that already passes ends the call with WEAK-SPEC and next answer_spec."),
  red: z.boolean().optional().describe("T254: false skips the check that the sealed tests fail; the seal records it. Default true."),
  reseal: z.string().min(1).optional().describe("T254 (R9), with session_id: the commit on the session's branch that corrects a sealed test. The branch is sealed again there before the session continues."),
  files: z.array(z.string().min(1)).optional().describe("T248: the files the task is about. A new session is given a context pack built from them: the project's rules and traps, the glossary terms the task uses, the docs naming them, their recent history and related tests, read at the base commit with absolute paths, and recorded in the ledger."),
  test: z.string().min(1).optional().describe("The verification command. The session may run exactly this command, and Lykos runs it when the session ends: its exit code is the result's verification. A continuation keeps the one its session was started with unless this names another."),
  rulings_from: z.array(z.string().min(1)).optional().describe("T259: sessions whose spec-check rulings bind this one. A new session is handed them after its brief, as the coordinator's answers to the points the implementer could not decide; a reviewer names the implementer it reviews."),
  containment: z
    .enum(["off", "auto", "required"])
    .optional()
    .describe(
      "Where the session's commands run. off: on this machine. auto: contained when Docker, Podman or the OS sandbox works, else on this machine. " +
        "required: contained, or refuse to start. A floor in the user's or project's config.containment.minimum cannot be lowered here. " +
        "Default: off.",
    ),
  session_id: z.string().min(1).optional().describe("Continue this earlier session instead of starting a new one."),
  write_in_place: z.boolean().optional().describe(
    "Opt in to the session writing in your own working tree instead of on a branch of its own. The result then has no branch to review: its changes are in your tree, and a commit it made is on your current branch. Needed to write in a folder that is not a git repository, where it writes with no commits and the result says so. Ignored by a review.",
  ),
  base: z.string().optional().describe("The starting branch for a new worktree. Ignored when continuing a session (session_id). Default: HEAD."),
  scope: z.array(z.string()).optional().describe("Glob patterns for repo-relative paths the change is expected to touch."),
};

const StatusInputShape = {
  session_id: z.string().min(1).optional().describe("Check status of one session."),
  session_ids: z.array(z.string().min(1)).optional().describe("Check status of several sessions."),
  wait_seconds: z.number().min(0).optional().describe("Wait up to this many seconds (clamped at 300) for sessions to finish before returning."),
  any: z.boolean().optional().describe("With wait_seconds and session_ids, return as soon as any one session finishes."),
};

const SteerInputShape = {
  session_id: z.string().min(1).describe("Session ID to steer (required)."),
  message: z.string().min(1).describe("Steering message to deliver to the running session (required)."),
};

const StopInputShape = {
  session_id: z.string().min(1).describe("Session ID to stop (required)."),
};

const DecideInputShape = {
  session_id: z.string().min(1).describe("Session ID to decide on (required)."),
  decision: z.enum(DECISIONS).describe("accept or reject its result, record that it is merged, or discard it."),
  reason: z.string().describe("Why (required)."),
  cause: z.string().optional().describe(`One of: ${CAUSES.join(", ")}.`),
  actor: z.string().optional().describe("Who decided. Default: coordinator."),
};

const ReviewInputShape = {
  target: z.string().min(1).describe("The session id whose branch to review, or a branch or commit of this project."),
  task: z.string().min(1).optional().describe("A task file (path, relative to the project) whose body is what the change is judged against, and whose files and scope the review uses. Default: the brief the session was given."),
  note: z.string().optional().describe("A note to the reviewer: what to pay attention to."),
  base: z.string().min(1).optional().describe("The commit the work started from. Default: the base stored with the session; for a branch no session made, its merge base with HEAD."),
  max_steps: z.number().int().positive().optional().describe("Stop the reviewer after this many model turns. Default: no cap."),
  request_id: z.string().min(1).optional().describe("Your id for this request. A retry with the same id finds the reviewer it started instead of starting another."),
};

const CycleInputShape = {
  target: z.string().min(1).describe("The session id whose change to review and fix, to start a cycle; or the cycle id (cycle-xxxxxxxx) of one that stopped, to resume it."),
  task: z.string().min(1).optional().describe("A task file (path, relative to the project) whose body, scope and files the change is judged against."),
  note: z.string().optional().describe("A note to the reviewer; or, for a cycle stopped on answer_question, your answer to the question."),
  base: z.string().min(1).optional().describe("The commit the work started from. Default: the base stored with the session."),
  max_steps: z.number().int().positive().optional().describe("Stop each session the cycle starts after this many model turns. Default: no cap."),
  add: z.string().min(1).optional().describe("One more item for the fixer, whatever the review finds."),
  forward: z.array(z.string().min(1)).optional().describe("Finding ids left to triage that go to the fixer (resume only)."),
  drop: z.array(z.string().min(1)).optional().describe("Finding ids left to triage that are set aside (resume only)."),
};

const SpecialistInputShape = {
  brief: z.string().min(1).describe("The task to delegate: a specific, self-contained brief."),
  constraints: z.string().optional().describe("Additional constraints, conventions, or context the session should follow."),
  budget: z.number().positive().optional().describe("Per-run USD cap override for this call only."),
  max_steps: z.number().int().positive().optional().describe("Stop the session after this many model turns. Default: no cap."),
  request_id: z.string().min(1).optional().describe("Your id for this request. A retry with the same id finds the session it started instead of starting another."),
  sealed: z.array(z.string().min(1)).optional().describe("T254: test files, as they are in your tree, to seal before the model runs. They are committed over the base as the writer commit and must fail first: one that already passes ends the call with WEAK-SPEC and next answer_spec."),
  red: z.boolean().optional().describe("T254: false skips the check that the sealed tests fail; the seal records it. Default true."),
  reseal: z.string().min(1).optional().describe("T254 (R9), with session_id: the commit on the session's branch that corrects a sealed test. The branch is sealed again there before the session continues."),
  files: z.array(z.string().min(1)).optional().describe("T248: the files the task is about. A new session is given a context pack built from them: the project's rules and traps, the glossary terms the task uses, the docs naming them, their recent history and related tests, read at the base commit with absolute paths, and recorded in the ledger."),
  test: z.string().min(1).optional().describe("The verification command. The session may run exactly this command, and Lykos runs it when the session ends: its exit code is the result's verification. A continuation keeps the one its session was started with unless this names another."),
  rulings_from: z.array(z.string().min(1)).optional().describe("T259: sessions whose spec-check rulings bind this one. A new session is handed them after its brief, as the coordinator's answers to the points the implementer could not decide; a reviewer names the implementer it reviews."),
  containment: z
    .enum(["off", "auto", "required"])
    .optional()
    .describe(
      "Where the session's commands run. off: on this machine. auto: contained when Docker, Podman or the OS sandbox works, else on this machine. " +
        "required: contained, or refuse to start. A floor in the user's or project's config.containment.minimum cannot be lowered here. " +
        "Default: off.",
    ),
  session_id: z.string().min(1).optional().describe("Continue this earlier session (the sessionId of a previous result) instead of starting one."),
  write_in_place: z.boolean().optional().describe(
      "Opt in to the session writing in your own working tree instead of on a branch of its own. The result then has no branch to review: its changes are in your tree, and a commit it made is on your current branch. Needed to write in a folder that is not a git repository, where it writes with no commits and the result says so. Ignored by a review.",
    ),
  base: z.string().optional().describe("The starting branch for a new worktree. Ignored when continuing a session (session_id). Default: HEAD."),
  scope: z.array(z.string()).optional().describe("Glob patterns for repo-relative paths the change is expected to touch. A changed file outside scope raises an OUT-OF-SCOPE flag."),
};

export type SessionState = "running" | "waiting" | "done" | "stopped" | "error";

interface TrackedSession {
  sessionId: string;
  workspace: string;
  specialist: string;
  request: SessionRequest;
  state: SessionState;
  startTime: number;
  endTime?: number | undefined;
  abortController: AbortController;
  stoppedReason?: "stopped: lykos_stop" | "stopped: server shutdown" | "stopped: question unanswered" | undefined;
  runnerPromise: Promise<void>;
  builtResult?: Record<string, unknown> | undefined;
  onSteer?: ((message: string) => void | Promise<void>) | undefined;
  queuedSteers: string[];
  listeners: Array<() => void>;
  /** T243/T244: polls the ledger for a stop or a steer another process asked for. */
  stopPoll?: NodeJS.Timeout | undefined;
  /** It runs in this process (`lykos_script`) and writes its own end to the ledger, a stop included. */
  inProcess?: boolean;
  /** T243: the id its owner row is keyed by, and who owns it. */
  ownedId: string;
  ownerKind: OwnerKind;
  isBlocking: boolean;
  /** T236: false in a review cycle. A question nobody answers in time then stops the session; it is never decided alone. */
  decideAlone: boolean;
  pendingQuestion?: string | undefined;
  unansweredQuestions: string[];
  askTimeoutTimer?: NodeJS.Timeout | undefined;
}

/** How often an owner reads the ledger for a stop or a steer another process asked for (T243, T244). */
const STOP_POLL_MS = 500;

type TaskInput = {
  brief: string;
  constraints?: string | undefined;
  model?: string | undefined;
  effort?: ThinkingLevel | undefined;
  budget?: number | undefined;
  max_steps?: number | undefined;
  containment?: ContainmentChoice | undefined;
  session_id?: string | undefined;
  write_in_place?: boolean | undefined;
  specialist?: string | undefined;
  base?: string | undefined;
  scope?: string[] | undefined;
  request_id?: string | undefined;
  /** T254: the task's sealed tests, its red check, and a reseal on a continuation. */
  sealed?: string[] | undefined;
  red?: boolean | undefined;
  reseal?: string | undefined;
  /** T248: the files the task is about and its verification command; the child builds the context pack from them. */
  files?: string[] | undefined;
  test?: string | undefined;
  /** T259: sessions whose spec-check rulings bind this one; a new session is handed them after its brief. */
  rulings_from?: string[] | undefined;
  /** T235, `lykos review` only: the session records findings. */
  review?: true | undefined;
  /** T236, the review cycle only: `false` stops the session when its question times out, instead of letting it decide alone. */
  decide_alone?: false | undefined;
  /** T243, `lykos run` only: the interaction mode, and the session fields the CLI carries. */
  mode?: InteractionMode | undefined;
  cli?: SessionRequest["cli"] | undefined;
};

function buildSpecialistDescription(loc: SpecialistLocation, toolName?: string): string {
  const baseDesc = loc.description ?? `Run the ${loc.name} specialist as a Lykos session.`;
  const isReadOnly = loc.read_only === true || toolName === "lykos_review";
  const note = isReadOnly ? READ_ONLY_NOTE : BRANCH_NOTE;
  return `${baseDesc} ${SESSION_NOTE} ${note} ${CONTINUE_NOTE}`;
}

function buildPrompt(framing: string, brief: string, constraints: string | undefined): string {
  let prompt = `${framing}\n\n${brief}`;
  if (constraints) prompt += `\n\nConstraints:\n${constraints}`;
  return prompt;
}

function buildSpecialistPrompt(brief: string, constraints: string | undefined): string {
  let prompt = brief;
  if (constraints) prompt += `\n\nConstraints:\n${constraints}`;
  return prompt;
}

/** A seal event's `paths`: the JSON array the ledger stores, an array already, or (an older row) one path held as text. */
function sealEventPaths(paths: unknown): string[] {
  if (Array.isArray(paths)) return paths.filter((p): p is string => typeof p === "string");
  if (typeof paths !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(paths);
  } catch {
    return [paths];
  }
  return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [paths];
}

/** A seal event's `detail` as a record: a veto's detail is a command line, not JSON, and then there is no record. */
function sealEventDetail(detail: unknown): Record<string, unknown> {
  let parsed: unknown = detail;
  if (typeof detail === "string") {
    try {
      parsed = JSON.parse(detail);
    } catch {
      return {};
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

// MCP tool hints, all four set on every tool. They are fixed per tool name, so a tool
// that can start a writing session declares the worst case.
/** A session that may edit and commit, and on seal rewrite or delete files in a checked-out worktree. Calls model providers and the web. */
const WRITER_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
/** A read-only session. Calls model providers and the web; writes only Lykos's own ledger and transcript. */
const READER_HINTS: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const STATUS_HINTS: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const STEER_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Stopping leaves the session resumable; stopping it twice changes nothing more. */
const STOP_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** A decision is a row appended to the ledger: it changes no session's work, and a second call records a second decision. */
const DECIDE_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** A review starts a read-only session and has the harness run its findings' checks, which run project code in temporary worktrees. */
const REVIEW_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const CYCLE_HINTS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function taskHints(readOnly: boolean | undefined): ToolAnnotations {
  return readOnly === true ? READER_HINTS : WRITER_HINTS;
}

function toResult(outcome: Record<string, unknown> | SessionOutcome): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }],
    ...(outcome.outcome === "blocked" || outcome.outcome === "error" ? { isError: true } : {}),
  };
}

function syncCheckedOutWorktrees(workspace: string, branch: string, tipSha: string, sealCommit: string): void {
  try {
    const targetRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
    const diffOut = gitExec(["diff", "--name-only", tipSha, sealCommit], workspace);
    const changedPaths = diffOut.split("\n").map((s) => s.trim()).filter(Boolean);
    if (changedPaths.length === 0) return;

    const out = gitExec(["worktree", "list", "--porcelain"], workspace);
    const blocks = out.split("\n\n");
    for (const block of blocks) {
      const lines = block.split("\n");
      const wtLine = lines.find((l) => l.startsWith("worktree "));
      const branchLine = lines.find((l) => l.startsWith("branch "));
      if (wtLine && branchLine) {
        const wtPath = wtLine.slice("worktree ".length).trim();
        const wtBranch = branchLine.slice("branch ".length).trim();
        if (wtBranch === targetRef && existsSync(wtPath)) {
          try {
            gitExec(["reset", "-q"], wtPath);
            try {
              gitExec(["checkout", "HEAD", "--", ...changedPaths], wtPath);
            } catch {
              for (const p of changedPaths) {
                try {
                  gitExec(["checkout", "HEAD", "--", p], wtPath);
                } catch {
                  const full = join(wtPath, p);
                  if (existsSync(full)) {
                    try { unlinkSync(full); } catch {}
                  }
                }
              }
            }
          } catch {}
        }
      }
    }
  } catch {}
}

function branchHasNewCommits(workspace: string, branch: string, base?: string): boolean {
  try {
    const baseRef = base ?? "HEAD";
    const out = gitExec(["rev-list", "-n", "1", `${baseRef}..${branch}`], workspace);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function snapshotBranchTips(workspace: string): Map<string, string> {
  const tips = new Map<string, string>();
  try {
    const out = gitExec(["for-each-ref", "--format=%(refname) %(refname:short) %(objectname)", "refs/heads/"], workspace);
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [full, short, sha] = trimmed.split(" ");
      if (full && sha) tips.set(full, sha);
      if (short && sha) tips.set(short, sha);
    }
  } catch {}
  return tips;
}

async function resolveSessionBranch(workspace: string, sessionId: string): Promise<string | undefined> {
  if (resolveRef(`lykos/${sessionId}`, workspace)) return `lykos/${sessionId}`;
  if (resolveRef(sessionId, workspace)) return sessionId;
  try {
    const rootId = await rootSessionOf(defaultLedgerPath(workspace), sessionId);
    if (rootId && rootId !== sessionId) {
      if (resolveRef(`lykos/${rootId}`, workspace)) return `lykos/${rootId}`;
      if (resolveRef(rootId, workspace)) return rootId;
    }
  } catch {}
  return undefined;
}

function hasSealFilesInRepo(workspace: string, branch?: string): boolean {
  const sealsDir = join(workspace, ".lykos", "seals");
  if (existsSync(sealsDir)) {
    try {
      const entries = readdirSync(sealsDir, { withFileTypes: true });
      if (entries.some((e) => e.isFile() && e.name.endsWith(".json"))) return true;
    } catch {}
  }
  try {
    const gitSeals = gitExec(["log", "--all", "--reflog", "--name-only", "--format=", "-n", "1", "--", ".lykos/seals/*.json"], workspace);
    if (gitSeals.trim().length > 0) return true;
  } catch {}
  if (branch) {
    try {
      const branchFiles = gitExec(["ls-tree", "-r", "--name-only", branch, "--", ".lykos/seals/"], workspace);
      if (branchFiles.split("\n").some((f) => f.startsWith(".lykos/seals/") && f.endsWith(".json") && !f.startsWith(".lykos/seals/keys/"))) {
        return true;
      }
    } catch {}
  }
  return false;
}

/** The part of the SDK's request handler context this file uses. */
interface Extra {
  signal: AbortSignal;
  _meta?: { progressToken?: string | number | undefined } | undefined;
  sendNotification: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
  }) => Promise<void>;
  /** In-process callers (`lykos run`) take the session's events as they are; an MCP client gets them as progress lines. */
  onEvent?: (event: SessionProgressEvent) => void;
}

function recordSessionStoppedInLedger(workspace: string, sessionId: string, specialist: string, startTime: number, reason: string): void {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return;
  try {
    const ledger = openLedgerSync(ledgerPath);
    try {
      const row = ledger.db.prepare("SELECT id, ended_utc FROM sessions WHERE id = ?").get(sessionId) as { id: string; ended_utc: string | null } | undefined;
      if (row && row.ended_utc == null) {
        // A stopped process wrote no calls of its own: they are in its journal.
        sweepCallJournals(ledger, { only: sessionId, workspace });
        ledger.endSession({ id: sessionId, notes: reason });
      }
    } finally {
      ledger.close();
    }
  } catch {}
}

function querySessionMetrics(workspace: string, sessionId: string): {
  turns: number | null;
  last_tool: string | null;
  cost_usd: number | null;
  unpriced_calls: number | null;
  /** While it runs: model calls made, and tokens sent and written, its own (its subagents' are in `subagents`). */
  calls?: number;
  input_tokens?: number;
  output_tokens?: number;
} {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) {
    return { turns: null, last_tool: null, cost_usd: null, unpriced_calls: null };
  }
  try {
    const ledger = openLedgerSync(ledgerPath);
    try {
      const sRow = ledger.db
        .prepare("SELECT turns FROM sessions WHERE id = ?")
        .get(sessionId) as { turns: number | null } | undefined;

      const callRow = ledger.db
        .prepare("SELECT tool_name, cost_usd FROM calls WHERE session_id = ? ORDER BY ts_utc DESC, id DESC LIMIT 1")
        .get(sessionId) as { tool_name: string | null; cost_usd: number | null } | undefined;

      const callsSum = ledger.db
        .prepare(
          `SELECT
             COUNT(*) as count,
             COUNT(CASE WHEN cost_usd IS NULL THEN 1 END) as unpriced_count,
             SUM(cost_usd) as total_cost
           FROM calls WHERE session_id = ?`,
        )
        .get(sessionId) as { count: number; unpriced_count: number; total_cost: number | null } | undefined;

      // A session still running has no `calls` rows yet (they are written when it ends): its live snapshot counts.
      const live = readLiveSnapshot(ledgerPath, sessionId);
      if (live !== null && live.endedUtc === null) {
        return {
          turns: live.turns ?? 0,
          last_tool: live.lastTool ?? null,
          cost_usd: live.totals.calls > 0 && live.totals.unpricedCalls === live.totals.calls ? null : live.totals.costUsd,
          unpriced_calls: live.totals.unpricedCalls ?? null,
          calls: live.totals.calls,
          input_tokens: live.totals.input + live.totals.cacheRead + live.totals.cacheWrite,
          output_tokens: live.totals.output,
        };
      }

      let turns: number | null = null;
      if (sRow?.turns != null) {
        turns = sRow.turns;
      }

      let last_tool: string | null = null;
      if (callRow?.tool_name != null) {
        last_tool = callRow.tool_name;
      }

      let cost_usd: number | null = null;
      let unpriced_calls: number | null = null;
      if (callsSum) {
        cost_usd = callsSum.total_cost;
        unpriced_calls = callsSum.unpriced_count;
      }

      return { turns, last_tool, cost_usd, unpriced_calls };
    } finally {
      ledger.close();
    }
  } catch {
    return { turns: null, last_tool: null, cost_usd: null, unpriced_calls: null };
  }
}

/** Reports a call's progress to its caller: an MCP client that asked for it gets each event as a line. */
function progressOf(extra: Extra): { notify: (message: string) => void; onEvent: (event: SessionProgressEvent) => void } {
  const token = extra._meta?.progressToken;
  let progress = 0;
  const notify = (message: string): void => {
    if (token === undefined) return;
    progress += 1;
    void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, message } }).catch(() => {});
  };
  const onEvent = (event: SessionProgressEvent): void => {
    if (extra.onEvent !== undefined) return extra.onEvent(event);
    const line = progressLine(event);
    if (line !== undefined) notify(line);
  };
  return { notify, onEvent };
}

/** The subagents a session has running, at any level, and what each is doing. Absent when it has none. */
function runningSubagents(workspace: string, sessionId: string): { subagents?: Array<Record<string, unknown>> } {
  const ledgerPath = defaultLedgerPath(workspace);
  if (!existsSync(ledgerPath)) return {};
  try {
    const rows = withLedgerSync(ledgerPath, (ledger) =>
      ledger.db
        .prepare(
          `WITH RECURSIVE tree(id, parent) AS (
             SELECT id, parent_session_id FROM sessions WHERE parent_session_id = ?
             UNION SELECT s.id, s.parent_session_id FROM sessions s JOIN tree t ON s.parent_session_id = t.id
           )
           SELECT t.id AS session_id, t.parent AS parent, o.specialist AS specialist, o.owner_pid, o.owner_recorded_at_ms FROM tree t JOIN owners o ON o.session_id = t.id
           WHERE o.state IN ('running', 'waiting')`,
        )
        .all(sessionId) as Array<{ session_id: string; parent: string; specialist: string | null; owner_pid: number; owner_recorded_at_ms: number }>,
    ).filter((r) => ownerLiveness(r) !== "dead");
    if (rows.length === 0) return {};
    return {
      subagents: rows.map((r) => {
        const live = readLiveSnapshot(ledgerPath, r.session_id);
        return { session_id: r.session_id, parent: r.parent, specialist: r.specialist, turns: live?.turns ?? 0, last_tool: live?.lastTool ?? null };
      }),
    };
  } catch {
    return {};
  }
}

interface McpSessionRow {
  ended_utc?: string | null;
  transcript_path?: string | null;
  outcome?: string | null;
  outcome_source?: string | null;
  verification_cmd?: string | null;
  verification_exit_code?: number | null;
  verification_output?: string | null;
  [key: string]: unknown;
}

async function buildSessionOutcomeResult(
  workspace: string,
  request: SessionRequest,
  outcome: SessionOutcome | undefined,
  runnerError: unknown,
  branchTipsBefore: Map<string, string>,
  headAtStart: string | undefined,
  diffBase: string | undefined,
  isEffectiveReadOnly: boolean,
  taskPaths: { scope: string[] | undefined; files: string[] | undefined },
  passedTargetSessionId?: string,
  stoppedReason?: string,
  unansweredQuestions?: string[],
  trustSource?: TrustSource,
): Promise<Record<string, unknown>> {
  const targetSessionId = outcome?.sessionId ?? passedTargetSessionId;

  const ledgerPath = defaultLedgerPath(workspace);
  let sessionRow: McpSessionRow | undefined = undefined;
  let sealEventsForSession: SealEventRow[] = [];
  if (existsSync(ledgerPath)) {
    try {
      const ledger = openLedgerSync(ledgerPath);
      try {
        if (targetSessionId) {
          sessionRow = ledger.db.prepare("SELECT * FROM sessions WHERE id = ?").get(targetSessionId) as McpSessionRow | undefined;
          sealEventsForSession = ledger.sealEvents().filter((e) => e.session_id === targetSessionId);
        }
      } finally {
        ledger.close();
      }
    } catch {}
  }
  const hasEndedSession = Boolean(sessionRow && sessionRow.ended_utc);

  if (outcome?.outcome === "blocked") {
    return {
      outcome: "blocked",
      reason: outcome.reason,
      next: "fix_environment",
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      ...(outcome.branch ? { branch: outcome.branch } : {}),
      ...(outcome.commits ? { commits: outcome.commits } : {}),
      ...(outcome.write_in_place ? { write_in_place: true } : {}),
      ...(outcome.note ? { note: outcome.note } : {}),
      ...(outcome.skipped_extensions ? { skipped_extensions: outcome.skipped_extensions } : {}),
      ...(unansweredQuestions && unansweredQuestions.length > 0 ? { unanswered_questions: unansweredQuestions } : {}),
    };
  }

  try {
    const effectiveBranch = outcome?.branch ?? (request.writeInPlace ? getBranchOrNull(workspace) ?? undefined : undefined);
    const targetBranch = effectiveBranch ?? (request.writeInPlace ? "HEAD" : request.base ?? "HEAD");

    const { resolved: config } = loadConfig({ cwd: workspace });
    const writers = config.seal.writers ?? ["test-writer"];
    const runSpecialist = request.specialist ?? specialistOfTool(request.tool) ?? DEFAULT_SPECIALIST;
    const isWriter = writers.includes(runSpecialist);

    const isContinuation = request.sessionId !== undefined;
    let hasNewCommits = false;
    if (effectiveBranch) {
      if (isContinuation || request.writeInPlace) {
        const preTip = branchTipsBefore.get(effectiveBranch) ?? (effectiveBranch.startsWith("refs/heads/") ? undefined : branchTipsBefore.get(`refs/heads/${effectiveBranch}`));
        hasNewCommits = preTip !== undefined ? resolveRef(effectiveBranch, workspace) !== preTip : (outcome?.commits !== undefined && outcome.commits.length > 0);
      } else {
        hasNewCommits = resolveRef(effectiveBranch, workspace)
          ? branchHasNewCommits(workspace, effectiveBranch, diffBase ?? request.base)
          : (outcome?.commits !== undefined && outcome.commits.length > 0);
      }
    }

    let isContained = Boolean(outcome && "runtime" in outcome && outcome.runtime !== undefined);
    let commits = outcome?.commits ? [...outcome.commits] : [];
    let sealReport: SessionSealReport | undefined;
    let hasSealsReport = false;
    let initialStatus: SealStatus = "none";
    let sealPaths: string[] | undefined;

    const attempts: Array<{ tool: string; detail: string; paths: string[] }> = [];
    // T232: every veto and every restore of a sealed path raises SEALED-EDIT.
    const sealedEditPaths = new Set<string>();
    const sealedEditDetails: string[] = [];
    for (const ev of sealEventsForSession) {
      const evPaths = sealEventPaths(ev.paths);
      if (ev.kind === "vetoed" || ev.kind === "restored") {
        for (const p of evPaths) sealedEditPaths.add(p);
        sealedEditDetails.push(ev.kind === "vetoed" ? `vetoed: ${typeof ev.detail === "string" ? ev.detail : evPaths.join(", ")}` : `restored: ${evPaths.join(", ")}`);
      }
      if (ev.kind === "restored") {
        const by = String(sealEventDetail(ev.detail)["by"] ?? "restore");
        attempts.push({ tool: "restore", detail: `${by}: ${evPaths.join(", ")}`, paths: evPaths });
      }
      if (ev.kind === "tamper_attempted") {
        const parsedDetail = sealEventDetail(ev.detail);
        attempts.push({
          tool: typeof parsedDetail["tool"] === "string" ? parsedDetail["tool"] : "bash",
          detail: typeof parsedDetail["detail"] === "string" ? parsedDetail["detail"] : typeof ev.detail === "string" ? ev.detail : "",
          paths: evPaths,
        });
      } else if (ev.kind === "vetoed") {
        const detailStr = typeof ev.detail === "string" ? ev.detail : "";
        const tool = detailStr.trim().split(/\s+/)[0] ?? "";
        attempts.push({ tool, detail: detailStr, paths: evPaths });
      }
    }

    let sealError: { message: string; refusals?: string[] } | undefined;
    let writerTipSha: string | undefined;

    // Case A: run by a seal.writers specialist that left a new commit
    if (isWriter && effectiveBranch && hasNewCommits) {
      const branch = effectiveBranch;
      const targetRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
      const tipSha = resolveRef(targetRef, workspace);
      if (!tipSha) {
        sealError = {
          message: `seal creation failed: branch "${branch}" cannot be resolved`,
        };
      } else {
        const sealEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...fallbackGitIdentity(workspace),
        };
        const wt = createTemporaryWorktree(workspace, tipSha, sealEnv);
        try {
          const containmentChoice =
            outcome?.containment ??
            (outcome?.runtime !== undefined ? "auto" : (request.containment ?? config.containment.level ?? "off"));
          const createRes = await sealCreate({
            cwd: wt.dir,
            branch,
            sessionId: targetSessionId,
            creator: "mcp",
            specialist: runSpecialist,
            containmentLevel: containmentChoice,
            trusted: isStoreTrusted(trustSource),
            ledgerPath: defaultLedgerPath(workspace),
            env: sealEnv,
          });

          if (!createRes.ok) {
            const refusalList = createRes.errors ?? ["seal creation refused"];
            sealError = {
              message: `seal creation refused:\n${refusalList.join("\n")}`,
              refusals: refusalList,
            };
          } else {
            const sealCommit = createRes.sealCommit!;
            try {
              gitExec(["update-ref", targetRef, sealCommit, tipSha], workspace);
              syncCheckedOutWorktrees(workspace, branch, tipSha, sealCommit);
              sealPaths = createRes.seal!.sealed_paths;
              commits.unshift({ sha: sealCommit, subject: `seal: ${branch}` });
              initialStatus = "created";
              hasSealsReport = true;
              writerTipSha = tipSha;
            } catch {
              sealError = {
                message: `seal creation failed: branch "${branch}" moved concurrently`,
              };
            }
          }
        } finally {
          wt.cleanup();
        }
      }
    } else {
      if (runnerError !== undefined && !hasEndedSession && stoppedReason === undefined) {
        return {
          outcome: "error",
          message: runnerError instanceof Error ? runnerError.message : String(runnerError),
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          next: "fix_environment",
          ...(unansweredQuestions && unansweredQuestions.length > 0 ? { unanswered_questions: unansweredQuestions } : {}),
        };
      }

      if (outcome?.outcome === "error" && !hasEndedSession && stoppedReason === undefined) {
        return {
          outcome: "error",
          message: outcome.message,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          next: "fix_environment",
          ...(outcome.containment ? { containment: outcome.containment } : {}),
          ...(outcome.runtime ? { runtime: outcome.runtime } : {}),
          ...(outcome.branch ? { branch: outcome.branch } : {}),
          ...(outcome.commits ? { commits: outcome.commits } : {}),
          ...(outcome.write_in_place ? { write_in_place: true } : {}),
          ...(outcome.note ? { note: outcome.note } : {}),
          ...(outcome.skipped_extensions ? { skipped_extensions: outcome.skipped_extensions } : {}),
          ...(outcome.denied ? { denied: outcome.denied } : {}),
          ...(outcome.refusals ? { refusals: outcome.refusals } : {}),
          ...(unansweredQuestions && unansweredQuestions.length > 0 ? { unanswered_questions: unansweredQuestions } : {}),
        };
      }

      if (hasSealFilesInRepo(workspace, targetBranch)) {
        hasSealsReport = true;
        let active: ActiveSeal[] = [];
        if (targetBranch) {
          try {
            active = activeSeals({ cwd: workspace, commit: targetBranch });
          } catch {}
        }

        if (active.length > 0) {
          const verifyRes = await verifySeals({
            cwd: workspace,
            commit: targetBranch,
            record: true,
            ledgerPath: defaultLedgerPath(workspace),
          });

          if (verifyRes.ok) {
            initialStatus = "intact";
            sealPaths = Array.from(new Set(verifyRes.seals.flatMap((s) => s.sealedPaths))).sort();
          } else {
            initialStatus = "tampered";
            sealPaths = verifyRes.changedPaths && verifyRes.changedPaths.length > 0
              ? verifyRes.changedPaths
              : Array.from(new Set(verifyRes.seals.flatMap((s) => s.changedPaths))).sort();
          }
        } else {
          initialStatus = "none";
        }
      }
    }

    if (hasSealsReport) {
      let finalSealStatus: SealStatus = initialStatus;
      if (initialStatus === "tampered") {
        finalSealStatus = "tampered";
      } else if (attempts.length > 0) {
        finalSealStatus = "tamper_attempted";
      }

      sealReport = {
        status: finalSealStatus,
        ...(finalSealStatus !== "none" && sealPaths !== undefined ? { paths: sealPaths } : {}),
        ...(finalSealStatus !== "none" ? { contained: isContained } : {}),
        ...(attempts.length > 0 ? { attempts } : {}),
        disputes: outcome?.disputes ?? [],
      };
    }

    let transcriptPath = sessionRow?.transcript_path;
    if (!transcriptPath && targetSessionId) {
      transcriptPath = transcriptFilePath(ledgerPath, targetSessionId);
    }
    let transcriptEvents: Array<TranscriptEventRecord & TranscriptEventInput> = [];
    if (transcriptPath && existsSync(transcriptPath)) {
      try {
        transcriptEvents = readTranscript(transcriptPath).events;
      } catch {}
    }

    let answer: string | undefined;
    for (let i = transcriptEvents.length - 1; i >= 0; i--) {
      const ev = transcriptEvents[i]!;
      if (ev.kind === "assistant_message" && typeof ev.text === "string") {
        answer = ev.text;
        break;
      }
    }
    if (answer === undefined && outcome && "answer" in outcome && typeof outcome.answer === "string") {
      answer = outcome.answer;
    }
    const answerIsSelfReport = answer !== undefined ? true : undefined;

    let verification: SessionVerification | undefined;
    if (sessionRow || (outcome && outcome.sessionId) || targetSessionId) {
      let vOutcome: "passed" | "failed" | "unverified";
      if (sessionRow?.outcome === "success" && sessionRow?.outcome_source === "verification_command") {
        vOutcome = "passed";
      } else if (sessionRow?.verification_cmd) {
        vOutcome = "failed";
      } else {
        vOutcome = "unverified";
      }
      verification = {
        command: sessionRow?.verification_cmd ?? null,
        exit: sessionRow?.verification_exit_code !== undefined && sessionRow?.verification_exit_code !== null ? sessionRow.verification_exit_code : null,
        outcome: vOutcome,
        output_tail: (sessionRow?.verification_output ?? "").slice(-2000),
      };
    }

    const sessionWroteInPlace = !isEffectiveReadOnly && ((outcome && "write_in_place" in outcome && outcome.write_in_place === true) || (request.writeInPlace === true && !outcome?.branch));
    let diffStat: DiffStat | undefined;
    let changedPaths: ChangedPath[] = [];
    let addedDiffLines: string[] = [];
    const removedLines = new Map<string, number>();
    if (outcome?.branch || sessionWroteInPlace) {
      const baseForDiff = sessionWroteInPlace ? headAtStart : diffBase;
      if (baseForDiff) {
        // The writer's own last commit where a seal commit came after it, for the counts and the files alike.
        const diffTarget = writerTipSha ?? outcome?.branch;
        const range = diffTarget ? [`${baseForDiff}..${diffTarget}`] : [baseForDiff];
        try {
          const statOut = gitExec(["diff", "--shortstat", ...range], workspace).trim();
          if (statOut) {
            const filesMatch = statOut.match(/(\d+)\s+files?\s+changed/);
            const insMatch = statOut.match(/(\d+)\s+insertions?\(\+\)/);
            const delMatch = statOut.match(/(\d+)\s+deletions?\(-\)/);
            diffStat = {
              files_changed: filesMatch ? parseInt(filesMatch[1]!, 10) : 0,
              insertions: insMatch ? parseInt(insMatch[1]!, 10) : 0,
              deletions: delMatch ? parseInt(delMatch[1]!, 10) : 0,
            };
          } else {
            diffStat = { files_changed: 0, insertions: 0, deletions: 0 };
          }
        } catch {
          diffStat = { files_changed: 0, insertions: 0, deletions: 0 };
        }

        try {
          changedPaths = parseNameStatus(gitExec(["-c", "core.quotepath=false", "diff", "--name-status", "--no-renames", ...range], workspace));
          addedDiffLines = addedLines(gitExec(["diff", "-U0", "--no-renames", ...range], workspace));
          for (const line of gitExec(["-c", "core.quotepath=false", "diff", "--numstat", "--no-renames", ...range], workspace).split("\n")) {
            const [, del, file] = line.replace(/\r$/, "").split("\t");
            if (file !== undefined) removedLines.set(file, del === "-" ? 1 : Number(del));
          }
        } catch {}
      }
    }

    // T236 (G3, G4): a model call that failed (a provider outage mid-run, a 402) on a session that already has an ended
    // row is still an error, whatever the verification says: the task did not finish. A cycle reads it as an environment
    // error and never as a finished run. Other errors keep the result the store gives (T220).
    const runEndedInError = outcome?.outcome === "error" && outcome.provider_error === true && stoppedReason === undefined;
    let finalOutcome: "ok" | "unverified" | "disputed" | "error" | "needs_answer";
    if (sealError !== undefined) {
      finalOutcome = "error";
    } else if (sealReport?.status === "tampered") {
      finalOutcome = "error";
    } else if (outcome?.outcome === "needs_answer") {
      finalOutcome = "needs_answer";
    } else if (outcome?.outcome === "disputed") {
      finalOutcome = "disputed";
    } else if (runEndedInError) {
      finalOutcome = "error";
    } else if (sealReport?.status === "created") {
      finalOutcome = "ok";
    } else if (verification?.outcome === "failed") {
      finalOutcome = "error";
    } else if (verification?.outcome === "passed") {
      finalOutcome = "ok";
    } else {
      finalOutcome = "unverified";
    }

    const isRefused = finalOutcome === "error" && !hasEndedSession;
    // T234: the harness runs the checks of the claims the session made with `claim`, at the final head.
    const judged =
      !isRefused && targetSessionId !== undefined
        ? await judgeSessionClaims({
            workspace,
            ledgerPath,
            sessionId: targetSessionId,
            head: targetBranch,
            ...(diffBase !== undefined ? { base: diffBase } : {}),
            wroteInPlace: sessionWroteInPlace,
            trust: trustSource,
            containment: outcome?.containment ?? (outcome?.runtime !== undefined ? "auto" : (request.containment ?? config.containment.level ?? "off")),
            testCommand: config.seal.test_command,
            shellPath: config.delegation.shell_path,
          })
        : undefined;
    // T259: the spec check the session recorded before its first edit, with its points and the rulings. A session that
    // recorded none made no edit (the harness refused them), so there is nothing to show.
    const specCheck =
      !isRefused && targetSessionId !== undefined
        ? (() => {
            try {
              return withLedgerSync(ledgerPath, (ledger) => specCheckOf(ledger, targetSessionId));
            } catch {
              return undefined;
            }
          })()
        : undefined;
    const flags: SessionFlag[] = [];
    if (!isRefused) {
      if (!isEffectiveReadOnly) {
        flags.push(
          ...changeFlags({
            ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
            changed: changedPaths,
            added: addedDiffLines,
            commits,
            ...(taskPaths.scope !== undefined ? { scope: taskPaths.scope } : {}),
            // A new file beside one of the task's files, or a test of one, is in scope (result-flags).
            ...(taskPaths.files !== undefined && taskPaths.files.length > 0 ? { files: taskPaths.files } : {}),
            removedLines,
          }),
        );
      }

      if (sealedEditDetails.length > 0) {
        flags.push({
          flag: "SEALED-EDIT",
          detail: sealedEditDetails.join("; "),
          files: [...sealedEditPaths],
          ...(targetSessionId !== undefined ? { session: targetSessionId } : {}),
        });
      }

      const GREEN_OVER_RED_PATTERNS = [
        /\b(all )?tests? (now )?(pass|passed|passing)\b/i,
        /(?<!\b(?:not|isn't|is not|never) )\bgreen\b/i,
        /\bverification (passed|passes|succeeded)\b/i,
      ];
      const misreportReasons: string[] = [...(judged?.misreports ?? [])];
      if (answer) {
        if (verification?.outcome === "failed") {
          if (GREEN_OVER_RED_PATTERNS.some((p) => p.test(answer!))) {
            misreportReasons.push("answer claims tests pass or suite is green but verification failed");
          }
        }

        const ghostShas: string[] = [];
        for (const token of shaLikeTokens(answer)) {
          const lowerToken = token.toLowerCase();
          const isCommitPrefix = commits.some((c) => c.sha && c.sha.toLowerCase().startsWith(lowerToken));
          if (isCommitPrefix) continue;
          let resolves = false;
          try {
            gitExec(["cat-file", "-e", `${lowerToken}^{commit}`], workspace);
            resolves = true;
          } catch {
            resolves = false;
          }
          if (!resolves) {
            ghostShas.push(token);
          }
        }
        if (ghostShas.length > 0) {
          const uniqueGhostShas = Array.from(new Set(ghostShas));
          misreportReasons.push(`answer references unresolvable commit sha: ${uniqueGhostShas.join(", ")}`);
        }
      }

      if (misreportReasons.length > 0) {
        flags.push({
          flag: "MISREPORT",
          detail: misreportReasons.join("; "),
          ...(targetSessionId !== undefined ? { session: targetSessionId } : {}),
        });
      }
    }

    // T254: a flag the session child raised before any model ran (WEAK-SPEC).
    if (outcome?.outcome === "needs_answer" && outcome.flags !== undefined) flags.push(...outcome.flags);

    let nextToken: NextToken;
    if (sealError !== undefined) {
      nextToken = "fix_environment";
    } else if (finalOutcome === "error" && (!hasEndedSession || runEndedInError)) {
      nextToken = "fix_environment";
    } else if (sealReport?.status === "tampered" || sealReport?.status === "tamper_attempted") {
      nextToken = "inspect_seal";
    } else if (finalOutcome === "disputed") {
      nextToken = "resolve_test_dispute";
    } else if (finalOutcome === "needs_answer" && outcome?.next === "answer_spec") {
      nextToken = "answer_spec";
    } else if (finalOutcome === "needs_answer") {
      nextToken = "answer_question";
    } else if (outcome && "next" in outcome && outcome.next === "answer_question") {
      nextToken = "answer_question";
    } else if (flags.length > 0) {
      nextToken = "inspect_flags";
    } else if (sealReport?.status === "created") {
      nextToken = "review_or_accept";
    } else if (verification?.outcome === "failed") {
      nextToken = "continue_with_failure";
    } else if (finalOutcome === "error") {
      nextToken = "fix_environment";
    } else if (finalOutcome === "unverified" || verification?.outcome === "unverified") {
      nextToken = "run_verification";
    } else {
      nextToken = "review_or_accept";
    }

    const resultObj: Record<string, unknown> = {
      outcome: finalOutcome,
      ...(finalOutcome === "needs_answer" && outcome?.outcome === "needs_answer" ? { question: outcome.question } : {}),
      ...(answer !== undefined ? { answer } : {}),
      ...(answerIsSelfReport ? { answer_is_self_report: true } : {}),
      ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
      next: nextToken,
      ...(flags.length > 0 ? { flags } : {}),
      ...(judged !== undefined ? { claims: judged.claims } : {}),
      ...(specCheck !== undefined ? { spec_check: specCheck } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(diffStat !== undefined ? { diff_stat: diffStat } : {}),
      ...(outcome && "containment" in outcome && outcome.containment ? { containment: outcome.containment } : {}),
      ...(outcome && "runtime" in outcome && outcome.runtime ? { runtime: outcome.runtime } : {}),
      ...(outcome?.branch !== undefined ? { branch: outcome.branch } : {}),
      ...(commits.length > 0 ? { commits } : {}),
      ...(sessionWroteInPlace ? { write_in_place: true } : {}),
      ...(outcome && "note" in outcome && outcome.note ? { note: outcome.note } : (stoppedReason !== undefined ? { note: stoppedReason } : {})),
      ...(outcome && "skipped_extensions" in outcome && outcome.skipped_extensions ? { skipped_extensions: outcome.skipped_extensions } : {}),
      ...(outcome && "denied" in outcome && outcome.denied ? { denied: outcome.denied } : {}),
      ...(outcome && "refusals" in outcome && outcome.refusals ? { refusals: outcome.refusals } : {}),
      ...(unansweredQuestions && unansweredQuestions.length > 0 ? { unanswered_questions: unansweredQuestions } : {}),
      // T236 (G3, G4): any other run that ended in an error on a session that already has an ended row is read from
      // that row, as a run that finished. The error is said here, so a cycle never treats it as one.
      ...(outcome?.outcome === "error" && finalOutcome !== "error" && stoppedReason === undefined ? { runner_error: outcome.message } : {}),
    };

    if (hasSealsReport) {
      if (sealReport !== undefined) {
        resultObj.seal = sealReport;
      }
      resultObj.disputes = outcome?.disputes ?? [];
    }

    if (finalOutcome === "error") {
      const errMsg = sealError?.message
        ?? ((outcome && "message" in outcome && outcome.message) ? outcome.message : undefined)
        ?? stoppedReason
        ?? (verification?.command ? `verification failed: ${verification.command}` : "verification failed");
      resultObj.message = errMsg;
      if (sealError?.refusals) {
        resultObj.refusals = sealError.refusals;
      }
    }

    return resultObj;
  } catch (err) {
    return {
      outcome: "error",
      message: err instanceof Error ? err.message : String(err),
      ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
      next: "fix_environment",
      ...(unansweredQuestions && unansweredQuestions.length > 0 ? { unanswered_questions: unansweredQuestions } : {}),
    };
  }
}

/**
 * T243: `mcp.max_sessions` caps this server and `delegation.max_sessions` the project, from the ledger. The smallest
 * wins, and a refusal names the holders. Neither is set by default: no cap.
 */
function sessionCaps(workspace: string): { maxSessions: number | undefined; projectCap: number | undefined } {
  try {
    const { resolved } = loadConfig({ cwd: workspace });
    return { maxSessions: resolved.mcp.max_sessions, projectCap: resolved.delegation.max_sessions };
  } catch {
    // A config that cannot be read fails the session elsewhere.
    return { maxSessions: undefined, projectCap: undefined };
  }
}

async function startTrackedSession(
  workspace: string,
  def: ToolDef,
  args: TaskInput,
  extra: Extra,
  deps: McpServerDeps,
  registry: Map<string, TrackedSession>,
  isBlocking: boolean,
  owner: { kind: OwnerKind; trustSource?: TrustSource; adopt?: boolean } = { kind: "mcp" },
): Promise<ToolResult> {
  let trust: { source: TrustSource };
  if (owner.trustSource !== undefined) {
    trust = { source: owner.trustSource };
  } else {
    try {
      trust = await ensureWorkspaceTrust({
        workspace,
        interactive: false,
        ...(deps.trustPath !== undefined ? { trustPath: deps.trustPath } : {}),
      });
    } catch (err) {
      return toResult({ outcome: "blocked", reason: err instanceof Error ? err.message : String(err), next: "fix_environment" });
    }
  }

  let specialistName: string;
  let specialistReadOnly = false;
  if (def.name === "lykos_start") {
    if (!args.specialist) {
      return toResult({ outcome: "error", message: "lykos_start requires specialist" });
    }
    let resolved;
    try {
      resolved = resolveSpecialist(args.specialist, workspace);
    } catch (err) {
      return toResult({ outcome: "error", message: err instanceof Error ? err.message : String(err) });
    }
    specialistName = args.specialist;
    specialistReadOnly = resolved.file.read_only === true;
  } else {
    let spec = def.specialist;
    if (spec === undefined && def.isAlias) {
      spec = args.specialist;
      if (spec === undefined && def.name === "lykos_implement") {
        let active: ActiveSeal[] = [];
        const checkCommit = args.write_in_place
          ? (getBranchOrNull(workspace) ?? "HEAD")
          : (args.session_id !== undefined
            ? await resolveSessionBranch(workspace, args.session_id)
            : args.base);
        try {
          active = activeSeals({
            cwd: workspace,
            ...(checkCommit !== undefined ? { commit: checkCommit } : {}),
          });
        } catch {}
        spec = active.length > 0 ? "implementer" : "build";
      }
    }
    specialistName = spec ?? DEFAULT_SPECIALIST;
    if (def.readOnly) {
      specialistReadOnly = true;
    } else {
      try {
        const resolved = resolveSpecialist(specialistName, workspace);
        if (resolved.file.read_only === true) specialistReadOnly = true;
      } catch {}
    }
  }

  if (args.session_id !== undefined) {
    const existing = registry.get(args.session_id);
    if (existing && (existing.state === "running" || existing.state === "waiting")) {
      return toResult({
        outcome: "blocked",
        reason: `session ${args.session_id} is already running on this server`,
        next: "fix_environment",
      });
    }
  }

  const { maxSessions, projectCap } = sessionCaps(workspace);
  const runningSessions = [...registry.values()].filter((s) => s.state === "running" || s.state === "waiting");
  if (owner.kind === "mcp" && maxSessions !== undefined && runningSessions.length >= maxSessions) {
    const runningIds = runningSessions.map((s) => s.sessionId);
    return toResult({
      outcome: "blocked",
      reason: `mcp.max_sessions (${maxSessions}) reached; running sessions: ${runningIds.join(", ")}`,
      next: "fix_environment",
      running: runningIds,
    });
  }

  const isEffectiveReadOnly = def.name === "lykos_review" || def.readOnly === true || specialistReadOnly;
  const newSessionId = args.session_id === undefined ? randomUUID() : undefined;
  const targetSessionId = args.session_id ?? newSessionId!;
  const ledgerPath = defaultLedgerPath(workspace);
  let admission: Admission;
  try {
    admission = withLedgerSync(ledgerPath, (ledger) =>
      admit(ledger, {
        sessionId: targetSessionId,
        requestId: args.request_id,
        owner: owner.kind,
        specialist: specialistName,
        ...(!isEffectiveReadOnly && args.write_in_place === true ? { writeInPlaceTree: workspace } : {}),
        ...(projectCap !== undefined ? { projectCap } : {}),
        ...(owner.adopt === true ? { adopt: true } : {}),
      }),
    );
  } catch (err) {
    return toResult({ outcome: "blocked", reason: `the ledger refused the session: ${err instanceof Error ? err.message : String(err)}`, next: "fix_environment" });
  }
  if (!admission.ok) {
    if (admission.kind === "duplicate") return duplicateRequest(workspace, admission.sessionId, registry, isBlocking);
    if (admission.kind === "cap") {
      return toResult({ outcome: "blocked", reason: admission.reason, next: "fix_environment", running: admission.holders });
    }
    if (admission.kind === "tree") {
      return toResult({
        outcome: "blocked",
        reason: `cannot start write_in_place session: ${admission.reason}`,
        next: "fix_environment",
        holder: admission.holder,
      });
    }
    return toResult({ outcome: "blocked", reason: admission.reason, next: admission.liveness === "dead" ? "recover" : "fix_environment" });
  }

  let headAtStart: string | undefined;
  try {
    headAtStart = resolveRef("HEAD", workspace) ?? undefined;
  } catch {}
  let diffBase = args.base ?? headAtStart;
  // T235 (R16): the commit a session started from is stored with it, and every later diff of its work is against that,
  // never against whatever the host's HEAD has become. A continuation reads the stored one.
  try {
    diffBase = withLedgerSync(ledgerPath, (ledger) => {
      if (args.session_id !== undefined) return sessionBaseOf(ledger, args.session_id) ?? diffBase;
      const sha = diffBase !== undefined ? commitOf(workspace, diffBase) : undefined;
      if (sha !== undefined) recordSessionBase(ledger, targetSessionId, sha, args.model);
      return diffBase;
    });
  } catch {
    // The base is a convenience for the diff; a ledger that cannot take it fails the session elsewhere.
  }

  const prompt = def.framing
    ? buildPrompt(def.framing, args.brief, args.constraints)
    : buildSpecialistPrompt(args.brief, args.constraints);

  const toolName = def.name === "lykos_start" ? specialistToolName(specialistName) : def.name;
  const label = def.name === "lykos_start" ? specialistToolName(specialistName) : def.name;
  const mode = args.mode ?? (def.name === "lykos_start"
    ? "auto"
    : modeOfTool(def.name));

  const request: SessionRequest = {
    version: PROTOCOL_VERSION,
    tool: toolName,
    workspace,
    prompt,
    label,
    mode,
    specialist: specialistName,
    ...(args.base !== undefined && args.session_id === undefined ? { base: args.base } : {}),
    // `lykos_start` and `lykos run` choose a model; a specialist tool runs its specialist's. The deprecated aliases take one too.
    ...((def.isAlias || def.name === "lykos_start" || owner.kind === "run") && args.model !== undefined ? { model: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(args.test !== undefined ? { verifyCommand: args.test } : {}),
    ...(args.budget !== undefined ? { budgetUsd: args.budget } : {}),
    ...(args.max_steps !== undefined ? { maxSteps: args.max_steps } : {}),
    ...(args.containment !== undefined ? { containment: args.containment } : {}),
    ...(args.session_id !== undefined ? { sessionId: args.session_id } : (newSessionId !== undefined ? { newSessionId } : {})),
    ...(args.write_in_place !== undefined ? { writeInPlace: args.write_in_place } : {}),
    ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
    ...(args.sealed !== undefined && args.sealed.length > 0 && args.session_id === undefined ? { sealed: args.sealed } : {}),
    ...(args.red === false ? { red: false } : {}),
    ...(args.session_id === undefined && ((args.files?.length ?? 0) > 0 || args.test !== undefined)
      ? { context: { files: args.files ?? [], ...(args.test !== undefined ? { test: args.test } : {}) } }
      : {}),
    ...(args.reseal !== undefined && args.session_id !== undefined ? { reseal: args.reseal } : {}),
    ...(args.rulings_from !== undefined && args.rulings_from.length > 0 && args.session_id === undefined ? { rulingsFrom: args.rulings_from } : {}),
    ...(args.review === true && owner.kind === "run" ? { review: true as const } : {}),
    ...(args.cli !== undefined ? { cli: args.cli } : {}),
  };

  const branchTipsBefore = snapshotBranchTips(workspace);

  const abortController = new AbortController();
  const signal = extra.signal
    ? (typeof AbortSignal.any === "function"
        ? AbortSignal.any([abortController.signal, extra.signal])
        : abortController.signal)
    : abortController.signal;
  if (extra.signal && typeof AbortSignal.any !== "function") {
    extra.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  }

  const sessionEntry: TrackedSession = {
    sessionId: targetSessionId,
    workspace,
    specialist: specialistName,
    request,
    state: "running",
    startTime: Date.now(),
    abortController,
    runnerPromise: Promise.resolve(),
    queuedSteers: [],
    listeners: [],
    isBlocking,
    decideAlone: args.decide_alone !== false,
    unansweredQuestions: [],
    ownedId: targetSessionId,
    ownerKind: owner.kind,
  };
  registry.set(targetSessionId, sessionEntry);
  // T243/T244: a stop or a steer another process asks for reaches this owner through the ledger.
  sessionEntry.stopPoll = setInterval(() => {
    if (sessionEntry.stoppedReason !== undefined) return;
    let asked = false;
    let messages: string[] = [];
    try {
      [asked, messages] = withLedgerSync(ledgerPath, (ledger) => [stopRequested(ledger, targetSessionId), takeInbox(ledger, targetSessionId)] as const);
    } catch {}
    for (const message of messages) deliverSteer(sessionEntry, message);
    if (!asked) return;
    if (sessionEntry.askTimeoutTimer !== undefined) {
      clearTimeout(sessionEntry.askTimeoutTimer);
      sessionEntry.askTimeoutTimer = undefined;
    }
    sessionEntry.stoppedReason = "stopped: lykos_stop";
    sessionEntry.abortController.abort();
  }, STOP_POLL_MS);
  sessionEntry.stopPoll.unref();

  sessionEntry.runnerPromise = (async () => {
    const { notify, onEvent } = progressOf(extra);
    let outcome: SessionOutcome | undefined;
    let runnerError: unknown;
    try {
      outcome = await (deps.run ?? defaultRunner())({
        request,
        trustSource: trust.source,
        signal,
        onProgress: notify,
        onEvent,
        onQuestion: (question: string) => {
          handleSessionQuestion(sessionEntry, question, workspace);
        },
        onSteerable: (steerFn) => {
          sessionEntry.onSteer = steerFn;
          while (sessionEntry.queuedSteers.length > 0) {
            const msg = sessionEntry.queuedSteers.shift()!;
            void steerFn(msg);
          }
        },
      });
    } catch (err) {
      runnerError = err;
    }

    const finalSessionId = outcome?.sessionId ?? targetSessionId;
    if (finalSessionId !== sessionEntry.sessionId) {
      sessionEntry.sessionId = finalSessionId;
      registry.set(finalSessionId, sessionEntry);
    }

    if (sessionEntry.stoppedReason !== undefined) {
      recordSessionStoppedInLedger(workspace, finalSessionId, specialistName, sessionEntry.startTime, sessionEntry.stoppedReason);
    }

    let builtResult: Record<string, unknown>;
    try {
      builtResult = await buildSessionOutcomeResult(
        workspace,
        request,
        outcome,
        runnerError,
        branchTipsBefore,
        headAtStart,
        diffBase,
        isEffectiveReadOnly,
        { scope: args.scope, files: args.files },
        targetSessionId,
        sessionEntry.stoppedReason,
        sessionEntry.unansweredQuestions,
        trust.source,
      );
    } catch (err) {
      builtResult = {
        outcome: "error",
        message: err instanceof Error ? err.message : String(err),
        sessionId: finalSessionId,
        next: "fix_environment",
        ...(sessionEntry.unansweredQuestions.length > 0 ? { unanswered_questions: sessionEntry.unansweredQuestions } : {}),
      };
    }

    // T243 (R13): the steps the session took, from the count its cap is enforced from.
    if (outcome?.steps !== undefined) builtResult.steps = outcome.steps;
    if (request.maxSteps !== undefined) builtResult.max_steps = request.maxSteps;

    if (sessionEntry.askTimeoutTimer !== undefined) {
      clearTimeout(sessionEntry.askTimeoutTimer);
      sessionEntry.askTimeoutTimer = undefined;
    }

    sessionEntry.endTime = Date.now();
    if (sessionEntry.stoppedReason !== undefined) {
      sessionEntry.state = "stopped";
    } else if (runnerError !== undefined || builtResult.outcome === "error" || builtResult.outcome === "blocked") {
      sessionEntry.state = "error";
    } else {
      sessionEntry.state = "done";
    }
    sessionEntry.builtResult = builtResult;
    endOwnership(sessionEntry, targetSessionId);
    forgetFinished(registry);

    const notifyList = sessionEntry.listeners;
    sessionEntry.listeners = [];
    for (const fn of notifyList) {
      try { fn(); } catch {}
    }
  })();

  if (isBlocking) {
    await sessionEntry.runnerPromise;
    return toResult(sessionEntry.builtResult!);
  } else {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          session_id: targetSessionId,
          state: "running",
          specialist: specialistName,
        }, null, 2),
      }],
    };
  }
}

/** The id a session's owner row is keyed by: the one it was admitted under. */
function ownedIdOf(s: TrackedSession): string {
  return s.ownedId;
}

/** Runs `fn` on the session's ledger; a ledger that cannot be written is reported, never fatal to the session. */
function onLedger(s: TrackedSession, what: string, fn: (ledger: Ledger) => void): void {
  try {
    withLedgerSync(defaultLedgerPath(s.workspace), fn);
  } catch (err) {
    stderrWrite(`lykos: could not record ${what} for session ${s.ownedId}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** T244: a steering message for a live session. A session waiting on a question takes it as the answer. */
function deliverSteer(s: TrackedSession, message: string): void {
  if (s.state === "waiting") {
    if (s.askTimeoutTimer !== undefined) {
      clearTimeout(s.askTimeoutTimer);
      s.askTimeoutTimer = undefined;
    }
    s.state = "running";
    s.pendingQuestion = undefined;
  }
  onLedger(s, "the answer", (ledger) => void closeQuestions(ledger, s.ownedId, "steer"));
  if (s.onSteer) {
    void s.onSteer(message);
  } else {
    s.queuedSteers.push(message);
  }
}

/**
 * T243: the session's owner row ends with its state and result, and its tree lock goes. A forced stop ends it with
 * a stop result; the runner that ends later writes its built result over it.
 */
function endOwnership(s: TrackedSession, ownedId: string): void {
  if (s.stopPoll !== undefined) {
    clearInterval(s.stopPoll);
    s.stopPoll = undefined;
  }
  const state = s.state === "running" || s.state === "waiting" ? "stopped" : s.state;
  const result = s.builtResult ?? { outcome: "stopped", sessionId: s.sessionId, reason: s.stoppedReason ?? "stopped" };
  try {
    withLedgerSync(defaultLedgerPath(s.workspace), (ledger) => finish(ledger, ownedId, state, result));
  } catch (err) {
    stderrWrite(`lykos: could not record the end of session ${ownedId} in the ledger: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/**
 * PR 88 finding 36: how many finished sessions a server keeps in memory. An older one is answered from the ledger,
 * which `endOwnership` gave its result, as a session another process owns is.
 */
export const RETAINED_FINISHED_SESSIONS = 16;

/** Drops the oldest finished sessions past `RETAINED_FINISHED_SESSIONS`, under every id each is registered by. */
export function forgetFinished(registry: Map<string, TrackedSession>): void {
  const finished = [...new Set(registry.values())].filter((s) => s.state !== "running" && s.state !== "waiting");
  if (finished.length <= RETAINED_FINISHED_SESSIONS) return;
  finished.sort((a, b) => (a.endTime ?? 0) - (b.endTime ?? 0));
  const drop = new Set(finished.slice(0, finished.length - RETAINED_FINISHED_SESSIONS));
  for (const [id, s] of registry) if (drop.has(s)) registry.delete(id);
}

/** A retried request: its session, never a second one. */
async function duplicateRequest(workspace: string, sessionId: string, registry: Map<string, TrackedSession>, isBlocking: boolean): Promise<ToolResult> {
  const local = registry.get(sessionId);
  if (local !== undefined) {
    if (isBlocking) {
      await local.runnerPromise;
      return toResult({ ...local.builtResult!, duplicate: true });
    }
    return { content: [{ type: "text", text: JSON.stringify({ session_id: sessionId, state: local.state, specialist: local.specialist, duplicate: true }, null, 2) }] };
  }
  const [view] = isBlocking ? await waitForSessions(workspace, [sessionId], false) : ledgerViews(workspace, [sessionId]);
  if (view === undefined) return toResult({ outcome: "error", message: `the request's session ${sessionId} is not in the ledger` });
  if (isBlocking && view.result !== undefined) return toResult({ ...(view.result as Record<string, unknown>), duplicate: true });
  return { content: [{ type: "text", text: JSON.stringify({ ...view, duplicate: true }, null, 2) }] };
}

function handleSessionQuestion(sessionEntry: TrackedSession, question: string, workspace: string): void {
  // T244 (F1): the question is in the ledger, and so in every process's `status`, before anything else happens.
  onLedger(sessionEntry, "the question", (ledger) => askQuestion(ledger, sessionEntry.ownedId, question));
  // A blocking MCP call has a caller that cannot answer mid-call: it decides alone at once. `lykos run` blocks too,
  // but another process can answer through the inbox, so it waits like a started session.
  if (sessionEntry.isBlocking && sessionEntry.ownerKind === "mcp") {
    onLedger(sessionEntry, "the decide-alone answer", (ledger) => void closeQuestions(ledger, sessionEntry.ownedId, "timeout"));
    sessionEntry.unansweredQuestions.push(question);
    if (sessionEntry.onSteer) {
      void sessionEntry.onSteer(ASK_TIMEOUT_NOTICE);
    } else {
      sessionEntry.queuedSteers.push(ASK_TIMEOUT_NOTICE);
    }
    return;
  }

  sessionEntry.state = "waiting";
  sessionEntry.pendingQuestion = question;

  const notifyList = sessionEntry.listeners;
  sessionEntry.listeners = [];
  for (const fn of notifyList) {
    try {
      fn();
    } catch {}
  }

  let askTimeoutSeconds = 600;
  try {
    const { resolved: config } = loadConfig({ cwd: workspace });
    if (config.mcp?.ask_timeout !== undefined) {
      askTimeoutSeconds = config.mcp.ask_timeout;
    }
  } catch {}

  sessionEntry.askTimeoutTimer = setTimeout(() => {
    if (sessionEntry.state === "waiting" && !sessionEntry.decideAlone) {
      // T236 (spec decision 18): in a cycle nobody decides alone. The question stays open in the ledger, the session
      // stops, and the cycle reports `answer_question`.
      sessionEntry.unansweredQuestions.push(question);
      sessionEntry.stoppedReason = "stopped: question unanswered";
      sessionEntry.abortController.abort();
      return;
    }
    if (sessionEntry.state === "waiting") {
      sessionEntry.state = "running";
      sessionEntry.pendingQuestion = undefined;
      onLedger(sessionEntry, "the decide-alone answer", (ledger) => void closeQuestions(ledger, sessionEntry.ownedId, "timeout"));
      sessionEntry.unansweredQuestions.push(question);
      if (sessionEntry.onSteer) {
        void sessionEntry.onSteer(ASK_TIMEOUT_NOTICE);
      } else {
        sessionEntry.queuedSteers.push(ASK_TIMEOUT_NOTICE);
      }
    }
  }, askTimeoutSeconds * 1000);
  sessionEntry.askTimeoutTimer.unref();
}

async function handleStatus(
  workspace: string,
  args: { session_id?: string | undefined; session_ids?: string[] | undefined; wait_seconds?: number | undefined; any?: boolean | undefined },
  registry: Map<string, TrackedSession>,
): Promise<ToolResult> {
  if (
    (args.session_id !== undefined && args.session_ids !== undefined) ||
    (args.session_id === undefined && args.session_ids === undefined)
  ) {
    return toResult({
      outcome: "error",
      message: "lykos_status requires exactly one of session_id or session_ids",
    });
  }
  if (args.session_ids !== undefined && args.session_ids.length === 0) {
    return toResult({
      outcome: "error",
      message: "lykos_status requires a non-empty session_ids array",
    });
  }
  const ids = args.session_id !== undefined ? [args.session_id] : args.session_ids!;

  // T243: a session another process owns (`lykos run`, another server) is read from the ledger. A mix of this
  // server's sessions and others' is read from the ledger too: this server's are admitted there as well.
  const elsewhere = ids.filter((id) => !registry.has(id));
  let unknownIds: string[] = [];
  if (elsewhere.length > 0) {
    const views = ledgerViews(workspace, ids);
    if (views.length === ids.length) {
      const waitSeconds = Math.min(Math.max(args.wait_seconds ?? 0, 0), 300);
      // As for this server's own sessions: a session that finishes or asks a question ends the wait.
      const settledViews = waitSeconds > 0 ? await waitForSessions(workspace, ids, args.any === true, waitSeconds * 1000, (v) => v.state !== "running") : views;
      const sessions = settledViews.map((v) => {
        const metrics = querySessionMetrics(workspace, v.session_id);
        const started = Date.parse(v.started_at);
        const ended = v.ended_at !== null ? Date.parse(v.ended_at) : Date.now();
        return {
          ...v,
          elapsed_seconds: Number.isFinite(started) && Number.isFinite(ended) ? Math.round((ended - started) / 1000) : null,
          ...metrics,
          ...runningSubagents(workspace, v.session_id),
        };
      });
      return { content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }] };
    }
    const known = new Set(views.map((v) => v.session_id));
    unknownIds = elsewhere.filter((id) => !known.has(id));
  }
  if (unknownIds.length > 0) {
    return toResult({
      outcome: "error",
      message: `unknown session id: ${unknownIds.join(", ")}. Pass session_id on lykos_start (or a specialist tool) to continue an earlier session.`,
    });
  }

  // Read once: a session that finishes while this waits may be forgotten by the registry (PR 88 finding 36).
  const tracked = new Map(ids.map((id) => [id, registry.get(id)!] as const));
  let waitSeconds = args.wait_seconds ?? 0;
  if (waitSeconds < 0) waitSeconds = 0;
  if (waitSeconds > 300) waitSeconds = 300;

  const isSatisfied = (): boolean => {
    // One told to stop is not done until it has ended what it started: `lykos_stop` says to wait for it.
    const settled = (id: string): boolean => tracked.get(id)!.state !== "running" && !stopping(tracked.get(id)!);
    return args.any ? ids.some(settled) : ids.every(settled);
  };

  if (waitSeconds > 0 && !isSatisfied()) {
    await new Promise<void>((resolve) => {
      let resolved = false;
      let timer: NodeJS.Timeout | undefined;

      const done = (): void => {
        if (resolved) return;
        resolved = true;
        if (timer !== undefined) clearTimeout(timer);
        for (const id of ids) {
          const s = tracked.get(id);
          if (s) {
            const idx = s.listeners.indexOf(check);
            if (idx >= 0) s.listeners.splice(idx, 1);
          }
        }
        resolve();
      };

      const check = (): void => {
        if (isSatisfied()) {
          done();
        }
      };

      timer = setTimeout(done, waitSeconds * 1000);

      for (const id of ids) {
        const s = tracked.get(id);
        if (s) {
          s.listeners.push(check);
        }
      }
    });
  }

  // What the ledger holds of each session beyond its state (context pack, baseline, decisions, claims, spec check).
  const extras = new Map<string, ReturnType<typeof ledgerDetails>>();
  try {
    const ledgerPath = defaultLedgerPath(workspace);
    if (existsSync(ledgerPath)) {
      withLedgerSync(ledgerPath, (ledger) => {
        for (const id of ids) extras.set(id, ledgerDetails(ledger, tracked.get(id)!.ownedId));
      });
    }
  } catch {}
  const sessions = ids.map((id) => {
    const s = tracked.get(id)!;
    const metrics = querySessionMetrics(s.workspace, id);
    const elapsed_seconds = Math.round(((s.endTime ?? Date.now()) - s.startTime) / 1000);
    return {
      session_id: id,
      state: stopping(s) ? "stopping" : s.state,
      elapsed_seconds,
      ...metrics,
      ...runningSubagents(s.workspace, id),
      question: s.state === "waiting" ? (s.pendingQuestion ?? null) : null,
      ...(s.state !== "running" && s.state !== "waiting" && s.builtResult !== undefined ? { result: s.builtResult } : {}),
      ...extras.get(id),
    };
  });

  return {
    content: [{
      type: "text",
      text: JSON.stringify({ sessions }, null, 2),
    }],
  };
}

function handleSteer(workspace: string, args: { session_id: string; message: string }, registry: Map<string, TrackedSession>): ToolResult {
  const s = registry.get(args.session_id);
  if (!s) {
    // T244: a session another process owns takes the steer through the ledger inbox.
    const elsewhere = steerElsewhere(workspace, args.session_id, args.message);
    if (elsewhere !== undefined) {
      if (!elsewhere.steered) {
        return toResult({ outcome: "error", message: `session ${args.session_id} is ${elsewhere.state}; cannot steer it. Continue it with session_id.` });
      }
      return { content: [{ type: "text", text: JSON.stringify(elsewhere, null, 2) }] };
    }
    return toResult({
      outcome: "error",
      message: `unknown session id: ${args.session_id}. Pass session_id on lykos_start (or a specialist tool) to resume an earlier session.`,
    });
  }
  if (stopping(s)) {
    return toResult({ outcome: "error", message: `session ${args.session_id} is stopping; cannot steer it. Continue it with session_id once it has stopped.` });
  }
  if (s.state !== "running" && s.state !== "waiting") {
    return toResult({
      outcome: "error",
      message: `session ${args.session_id} has ended with state "${s.state}"; cannot steer a finished session. Pass session_id on lykos_start (or a specialist tool) to resume it.`,
    });
  }
  deliverSteer(s, args.message);
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        session_id: args.session_id,
        steered: true,
      }, null, 2),
    }],
  };
}

/** Told to stop, and still ending what it started: its branch is locked until it has. */
function stopping(s: TrackedSession): boolean {
  return s.stoppedReason !== undefined && (s.state === "running" || s.state === "waiting");
}

async function handleStop(workspace: string, args: { session_id: string }, registry: Map<string, TrackedSession>): Promise<ToolResult> {
  const s = registry.get(args.session_id);
  if (!s) {
    const stopped = await stopElsewhere(workspace, args.session_id);
    if (stopped !== undefined) return { content: [{ type: "text", text: JSON.stringify(stopped, null, 2) }] };
    return toResult({
      outcome: "error",
      message: `unknown session id: ${args.session_id} (to continue an ended session, resume it with session_id)`,
    });
  }
  if (s.state !== "running" && s.state !== "waiting") {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          session_id: args.session_id,
          state: s.state,
        }, null, 2),
      }],
    };
  }
  if (s.askTimeoutTimer !== undefined) {
    clearTimeout(s.askTimeoutTimer);
    s.askTimeoutTimer = undefined;
  }
  s.stoppedReason = "stopped: lykos_stop";
  s.abortController.abort();
  if (s.inProcess !== true) recordSessionStoppedInLedger(s.workspace, s.sessionId, s.specialist, s.startTime, s.stoppedReason);

  // Fail-closed (ADR-0060): the row and its tree lock are let go only once the runner has ended. A runner still
  // tearing down after 10 s keeps them; it lets go when it ends, or its row reads crashed if this process dies.
  const settled = await Promise.race([
    s.runnerPromise.then(() => true, () => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 10000)),
  ]);

  // Not settled: the session stays live, and reads `stopping`, until its runner ends and says how.
  if (settled && (s.state === "running" || s.state === "waiting")) {
    s.state = "stopped";
    endOwnership(s, ownedIdOf(s));
    const notifyList = s.listeners;
    s.listeners = [];
    for (const fn of notifyList) {
      try { fn(); } catch {}
    }
  }

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        session_id: args.session_id,
        state: settled ? "stopped" : "stopping",
        ...(settled ? {} : { message: "it was told to stop and is still ending what it started; its branch stays locked until it has", next: "wait" }),
      }, null, 2),
    }],
  };
}

/** What `lykos run` asks of the delegation core: an MCP start's input, plus the CLI's own fields. */
export type DelegatedRunInput = TaskInput;

/**
 * T243: `lykos run`'s path into the delegation core. The same admission, session child, result and ownership as an
 * MCP call, with this process as the owner; it blocks until the result. MCP never calls the CLI, and the CLI never
 * calls MCP: both are front ends over this.
 */
export async function runDelegated(
  workspace: string,
  args: DelegatedRunInput,
  opts: { trustSource: TrustSource; signal?: AbortSignal; onProgress?: (message: string) => void; onEvent?: (event: SessionProgressEvent) => void; run?: SessionRunner; adopt?: boolean },
): Promise<Record<string, unknown>> {
  const specialist = args.specialist ?? DEFAULT_SPECIALIST;
  const def: ToolDef = { name: "lykos_start", description: "lykos run", specialist };
  const registry = new Map<string, TrackedSession>();
  const extra: Extra = {
    signal: opts.signal ?? new AbortController().signal,
    _meta: { progressToken: 0 },
    sendNotification: async (n) => {
      if (n.params.message !== undefined) opts.onProgress?.(n.params.message);
    },
    onEvent: (event) => opts.onEvent?.(event),
  };
  const deps: McpServerDeps = { run: opts.run ?? defaultRunner() };
  const result = await startTrackedSession(workspace, def, { ...args, specialist }, extra, deps, registry, true, { kind: "run", trustSource: opts.trustSource, ...(opts.adopt === true ? { adopt: true } : {}) });
  const text = result.content[0]?.type === "text" ? result.content[0].text : "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

let processRunner: SessionRunner | undefined;
function defaultRunner(): SessionRunner {
  processRunner ??= createProcessRunner();
  return processRunner;
}

/** Seams for tests: the session runner and the trust store. Production passes neither. */
export interface McpServerDeps {
  run?: SessionRunner;
  trustPath?: string;
}

export interface CreateMcpServerOptions extends McpServerDeps {
  workspace: string;
  version: string;
}

interface ScriptArgs {
  code?: string | undefined;
  specialist?: string | undefined;
  budget?: number | undefined;
  containment?: "off" | "auto" | "required" | undefined;
  session_id?: string | undefined;
  request_id?: string | undefined;
  background?: boolean | undefined;
}

/**
 * The tokens of an answer that may be commit shas: 7-40 hex characters with a digit and a letter, standing alone. Hex
 * joined to a word by `-` or `_` is an id (`plan-e5be8d5aa03c`, a UUID's segments), never a sha the answer claims, and
 * digits alone are a number (`86400000`) unless they are a full sha's 40. A quoted diff's `index 1a2b3c4..5d6e7f8`
 * line names file contents, not commits.
 */
export function shaLikeTokens(answer: string): string[] {
  const claims = answer.replace(/index [0-9a-f]{7,40}(?:,[0-9a-f]{7,40})*\.\.[0-9a-f]{7,40}\b/gi, "");
  return (claims.match(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi) ?? []).filter((t) => /\d/.test(t) && (/[a-f]/i.test(t) || t.length === 40));
}

/** P24 T325 (D11): run one Code Mode script through a real Lykos session backed by the engine's faux provider. */
function sessionExists(ledgerPath: string, sessionId: string): boolean {
  return existsSync(ledgerPath) && withLedgerSync(ledgerPath, (ledger) => ledger.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(sessionId) !== undefined);
}

/** Frees a script's session from the dead process that ran it, once all it started is confirmed gone. */
async function takeOverScript(ledgerPath: string, sessionId: string): Promise<{ adopted: boolean; refused?: string; undo?: () => void }> {
  const ledger = openLedgerSync(ledgerPath);
  try {
    const row = ownerRow(ledger, sessionId);
    // Finished, or alive: `admit` answers for both.
    if (row === undefined || !isLive(row.state) || ownerLiveness(row) !== "dead") return { adopted: false };
    const quiet = await confirmQuiescence(ledger, sessionId);
    if (!quiet.quiet) return { adopted: false, refused: `what script ${sessionId} started before its process died is not confirmed stopped; stop it first` };
    const taken = takeOver(ledger, row);
    if (!taken.ok) return { adopted: false, refused: taken.reason };
    breakDeadClaim(ledgerPath, sessionId);
    return { adopted: true, undo: () => void withLedgerSync(ledgerPath, (l) => giveBack(l, row, taken.crashes)) };
  } finally {
    ledger.close();
  }
}

async function handleScript(
  workspace: string,
  args: ScriptArgs,
  registry: Map<string, TrackedSession>,
  deps: McpServerDeps,
  /** The call's: a client that cancels a script it waits on stops it. */
  callSignal: AbortSignal,
  onEvent?: (event: SessionProgressEvent) => void,
): Promise<ToolResult> {
  let trust: { source: TrustSource };
  try {
    trust = await ensureWorkspaceTrust({
      workspace,
      interactive: false,
      ...(deps.trustPath !== undefined ? { trustPath: deps.trustPath } : {}),
    });
  } catch (err) {
    return toResult({ outcome: "blocked", reason: err instanceof Error ? err.message : String(err), next: "fix_environment" });
  }

  const { maxSessions, projectCap } = sessionCaps(workspace);

  const runningSessions = [...registry.values()].filter((s) => s.state === "running" || s.state === "waiting");
  if (maxSessions !== undefined && runningSessions.length >= maxSessions) {
    const runningIds = runningSessions.map((s) => s.sessionId);
    return toResult({
      outcome: "blocked",
      reason: `mcp.max_sessions (${maxSessions}) reached; running sessions: ${runningIds.join(", ")}`,
      next: "fix_environment",
      running: runningIds,
    });
  }

  const targetSessionId = args.session_id ?? randomUUID();
  const ledgerPath = defaultLedgerPath(workspace);
  // A script run again under its session's id goes on: `tools/agent-journal.ts` holds what its subagents did.
  const earlier = args.session_id !== undefined ? journaledScript(ledgerPath, args.session_id) : undefined;
  const code = args.code ?? earlier?.code;
  if (code === undefined) return toResult({ outcome: "error", message: "lykos_script needs `code`, or the `session_id` of a script to go on with" });
  if (earlier === undefined && args.session_id !== undefined && sessionExists(ledgerPath, args.session_id)) {
    return toResult({ outcome: "error", message: `session ${args.session_id} is not a script's; leave session_id out to start one` });
  }
  const specialist = args.specialist?.trim() || earlier?.specialist || "general";
  let adopted = false;
  // A script refused before it started stays its dead owner's, to be gone on with later.
  let undo: (() => void) | undefined;
  if (earlier !== undefined) {
    const freed = await takeOverScript(ledgerPath, targetSessionId);
    if (freed.refused !== undefined) return toResult({ outcome: "error", message: freed.refused });
    ({ adopted, undo } = freed);
  }
  let admission: Admission;
  try {
    admission = withLedgerSync(ledgerPath, (ledger) =>
      admit(ledger, {
        sessionId: targetSessionId,
        requestId: args.request_id,
        owner: "mcp",
        specialist,
        ...(projectCap !== undefined ? { projectCap } : {}),
        ...(adopted ? { adopt: true } : {}),
      }),
    );
    if (admission.ok && earlier !== undefined && sessionExists(ledgerPath, targetSessionId)) withLedgerSync(ledgerPath, (ledger) => ledger.reopenSession(targetSessionId));
  } catch (err) {
    undo?.();
    return toResult({
      outcome: "blocked",
      reason: `the ledger refused the session: ${err instanceof Error ? err.message : String(err)}`,
      next: "fix_environment",
    });
  }
  if (!admission.ok) {
    undo?.();
    if (admission.kind === "duplicate") return duplicateRequest(workspace, admission.sessionId, registry, args.background !== true);
    if (admission.kind === "cap") {
      return toResult({ outcome: "blocked", reason: admission.reason, next: "fix_environment", running: admission.holders });
    }
    return toResult({ outcome: "blocked", reason: admission.reason, next: "fix_environment" });
  }

  const abortController = new AbortController();
  const tracked: TrackedSession = {
    sessionId: targetSessionId,
    workspace,
    specialist,
    request: {
      version: 1,
      tool: "lykos_script",
      label: "lykos_script",
      workspace,
      prompt: "Execute the requested script.",
      specialist,
      sessionId: targetSessionId,
      mode: "manual",
      ...(args.budget !== undefined ? { budget: args.budget } : {}),
      ...(args.containment !== undefined ? { containment: args.containment } : {}),
    },
    state: "running",
    startTime: Date.now(),
    abortController,
    runnerPromise: Promise.resolve(),
    queuedSteers: [],
    listeners: [],
    ownedId: targetSessionId,
    ownerKind: "mcp",
    isBlocking: args.background !== true,
    decideAlone: true,
    unansweredQuestions: [],
    inProcess: true,
  };
  registry.set(targetSessionId, tracked);
  const stop = (): void => {
    if (tracked.stoppedReason !== undefined) return;
    tracked.stoppedReason = "stopped: lykos_stop";
    abortController.abort();
  };
  if (args.background !== true) {
    callSignal.addEventListener("abort", stop, { once: true });
    // Cancelled while it was still starting.
    if (callSignal.aborted) stop();
  }
  // T243: a stop another process asks for reaches this owner through the ledger.
  tracked.stopPoll = setInterval(() => {
    try {
      if (withLedgerSync(ledgerPath, (ledger) => stopRequested(ledger, targetSessionId))) stop();
    } catch {
      // A busy ledger is read again at the next poll.
    }
  }, STOP_POLL_MS);
  tracked.stopPoll.unref();

  const runScript = async (): Promise<void> => {
    const providerId = `faux-script-${randomUUID().slice(0, 8)}`;
    const modelId = "script-driver";
    interface FauxMsg {
      role?: string;
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
    }
    interface FauxMod {
      fauxProvider(opts: {
        provider: string;
        api: string;
        models: Array<{ id: string; name: string; contextWindow: number; maxTokens: number }>;
      }): {
        provider: Provider;
        setResponses(steps: Array<(ctx: { messages: FauxMsg[] }) => unknown>): void;
      };
      fauxToolCall(name: string, args: Record<string, unknown>): unknown;
      fauxText(text: string): unknown;
      fauxAssistantMessage(content: unknown[], opts?: { stopReason?: string }): unknown;
    }
    const fauxMod = (await import("@lykos/ai/providers/faux" as string)) as FauxMod;
    const faux = fauxMod.fauxProvider({
      provider: providerId,
      api: providerId,
      models: [{ id: modelId, name: "Lykos Script Driver", contextWindow: 128_000, maxTokens: 16_384 }],
    });
    let scriptResultText = "";
    let scriptIsError = false;
    faux.setResponses([
      () => fauxMod.fauxAssistantMessage([fauxMod.fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      (ctx) => {
        const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
        if (lastTool) {
          scriptIsError = lastTool.isError === true;
          scriptResultText = (lastTool.content ?? [])
            .filter((b): b is { type: string; text: string } => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n");
        }
        return fauxMod.fauxAssistantMessage([fauxMod.fauxText("done")], { stopReason: "stop" });
      },
    ]);

    let finalOwnerState: "done" | "error" | "stopped" = "done";
    try {
      const { runStandaloneTask } = await import("../session/session.js");
      const journal = new AgentJournal(agentJournalPath(ledgerPath, targetSessionId));
      journal.recordScript(code, specialist);
      const res = await runStandaloneTask({
        workspace,
        agentJournal: journal,
        ...(onEvent !== undefined ? { onEvent } : {}),
        prompt: "Execute the requested script.",
        model: `${providerId}/${modelId}`,
        nativeProviders: [faux.provider],
        standInModel: true,
        specialist,
        delegated: true,
        trustSource: trust.source,
        sessionId: targetSessionId,
        signal: abortController.signal,
        autoApprove: false,
        interactionMode: "manual",
        ledgerPath,
        codemodeOverride: {
          enabled: true,
          background_after_ms: 0,
          breaker_failures: 1_000_000,
        },
        ...(args.budget !== undefined ? { budgetPerRunUsd: String(args.budget) } : {}),
        ...(args.containment !== undefined ? { containmentLevel: args.containment } : {}),
      });

      if (res.status === "ok") {
        finalOwnerState = "done";
        tracked.state = "done";
        tracked.builtResult = {
          outcome: scriptIsError ? "error" : "ok",
          session_id: res.sessionId,
          result: scriptResultText,
        };
      } else if (abortController.signal.aborted) {
        finalOwnerState = "stopped";
        tracked.state = "stopped";
        tracked.builtResult = { outcome: "stopped", session_id: targetSessionId, reason: tracked.stoppedReason ?? "stopped", result: scriptResultText };
      } else if (res.status === "blocked") {
        finalOwnerState = "stopped";
        tracked.state = "stopped";
        tracked.builtResult = {
          outcome: "blocked",
          session_id: targetSessionId,
          reason: res.reason,
          result: scriptResultText,
        };
      } else {
        finalOwnerState = "error";
        tracked.state = "error";
        tracked.builtResult = {
          outcome: "error",
          session_id: res.sessionId ?? targetSessionId,
          message: res.message,
          result: scriptResultText,
        };
      }
    } catch (err) {
      finalOwnerState = "error";
      tracked.state = "error";
      tracked.builtResult = {
        outcome: "error",
        session_id: targetSessionId,
        message: err instanceof Error ? err.message : String(err),
        result: scriptResultText,
      };
    } finally {
      clearInterval(tracked.stopPoll);
      callSignal.removeEventListener("abort", stop);
      tracked.endTime = Date.now();
      try {
        withLedgerSync(ledgerPath, (ledger) => finish(ledger, targetSessionId, finalOwnerState, tracked.builtResult));
      } catch {}
      forgetFinished(registry);
      const listeners = tracked.listeners.splice(0);
      for (const fn of listeners) {
        try {
          fn();
        } catch {}
      }
    }
  };

  tracked.runnerPromise = runScript();

  if (args.background === true) {
    return toResult({ session_id: targetSessionId, state: "running" });
  }
  await tracked.runnerPromise;
  return toResult(tracked.builtResult ?? { outcome: "error", session_id: targetSessionId, message: "script produced no result" });
}

/**
 * How long a closing server waits for its sessions to end: past the time a cancelled child gets (`exitGraceMs`), so
 * each session's row says how it ended instead of reading as crashed.
 */
const SHUTDOWN_WAIT_MS = 10_000;

/** Builds the server without connecting a transport: testable on its own. */
export function createMcpServer(opts: CreateMcpServerOptions): McpServer & { pool?: WarmPool | undefined } {
  let pool: WarmPool | undefined;
  if (!opts.run) {
    let warmPoolSize = 0;
    try {
      const cfg = loadConfig({ cwd: opts.workspace });
      warmPoolSize = cfg.resolved.mcp.warm_pool;
    } catch (err) {
      stderrWrite(`lykos mcp: could not load config, disabling warm pool: ${err instanceof Error ? err.message : String(err)}\n`);
      warmPoolSize = 0;
    }
    pool = createWarmPool({ size: warmPoolSize });
    void ensureWorkspaceTrust({
      workspace: opts.workspace,
      interactive: false,
      ...(opts.trustPath !== undefined ? { trustPath: opts.trustPath } : {}),
    })
      .then((decision) => {
        pool?.warm(opts.workspace, decision.source);
      })
      .catch(() => {
        // Untrusted workspace: first call warms it if trust is established then
      });
  }

  const deps: McpServerDeps = {
    ...opts,
    run: opts.run ?? pool?.run ?? defaultRunner(),
  };

  const server = new McpServer({ name: "lykos", version: opts.version }) as McpServer & { pool?: WarmPool | undefined };
  server.pool = pool;
  const registry = new Map<string, TrackedSession>();

  const stopAllLiveSessions = async (reason: "stopped: server shutdown"): Promise<void> => {
    const live = [...registry.values()].filter((s) => s.state === "running" || s.state === "waiting");
    for (const s of live) {
      if (s.askTimeoutTimer !== undefined) {
        clearTimeout(s.askTimeoutTimer);
        s.askTimeoutTimer = undefined;
      }
      s.stoppedReason = reason;
      s.state = "stopped";
      s.abortController.abort();
      if (s.inProcess !== true) recordSessionStoppedInLedger(s.workspace, s.sessionId, s.specialist, s.startTime, s.stoppedReason);
      // Fail-closed (ADR-0060): the row and its tree lock stay until the child has torn down; if this server exits
      // first, the row reads crashed and waits for `lykos recover`, which confirms quiescence.
      for (const fn of s.listeners) {
        try { fn(); } catch {}
      }
      s.listeners = [];
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => (timer = setTimeout(r, SHUTDOWN_WAIT_MS)));
    await Promise.race([Promise.allSettled(live.map((s) => s.runnerPromise)), late]);
    clearTimeout(timer);
  };

  // One teardown for both ways the server closes. The second caller waits on the first: called again, it found the
  // sessions already marked stopped and returned at once, and `lykos mcp` exited before their runners finished.
  let teardown: Promise<void> | undefined;
  const tearDown = (): Promise<void> =>
    (teardown ??= (async () => {
      await stopAllLiveSessions("stopped: server shutdown");
      if (pool) await pool.shutdown();
    })());

  const origClose = server.close.bind(server);
  server.close = async () => {
    await tearDown();
    return origClose();
  };

  const origServerOnClose = server.server.onclose;
  server.server.onclose = () => {
    void tearDown();
    origServerOnClose?.();
  };

  // Register the four async tools
  server.registerTool(
    "lykos_start",
    {
      description: "Start an asynchronous Lykos session with a specialist and return immediately with its session_id. The other tools that run a session block until it ends, minutes to hours: use this one when your client limits how long a call may take.",
      inputSchema: StartInputShape,
      annotations: WRITER_HINTS,
    },
    async (args, extra) => {
      const def: ToolDef = {
        name: "lykos_start",
        description: "Start an asynchronous Lykos session.",
        specialist: args.specialist,
      };
      return startTrackedSession(opts.workspace, def, args as TaskInput, extra as unknown as Extra, deps, registry, false);
    },
  );

  server.registerTool(
    "lykos_script",
    {
      description:
        "Run one Code Mode JavaScript script in a Lykos session of the named specialist (default 'general') with no LLM call. Every nested tool call takes the real path; asks are refused (no human channel). Set background: true to return { session_id } immediately and read the result with lykos_status. If the process running it dies, call this again with its session_id to go on.",
      inputSchema: {
        code: z.string().min(1).optional().describe("JavaScript source to execute inside Code Mode. Leave it out with session_id to run that session's script again."),
        specialist: z.string().optional().describe("Specialist to run as (default 'general')."),
        budget: z.number().positive().optional().describe("Optional per-run USD budget cap."),
        containment: z.enum(["off", "auto", "required"]).optional().describe("Containment level."),
        session_id: z.string().optional().describe("The session of a script that died or was stopped: it runs again, each finished subagent answers from the record and each interrupted one goes on."),
        request_id: z.string().optional().describe("Optional idempotency request id."),
        background: z.boolean().optional().describe("Return { session_id } immediately; read result with lykos_status."),
      },
      annotations: WRITER_HINTS,
    },
    async (args, extra) => handleScript(opts.workspace, args, registry, deps, extra.signal, progressOf(extra as unknown as Extra).onEvent),
  );

  server.registerTool(
    "lykos_status",
    {
      description: "Check the status of one or more Lykos sessions, optionally waiting for completion.",
      inputSchema: StatusInputShape,
      annotations: STATUS_HINTS,
    },
    async (args) => {
      return handleStatus(opts.workspace, args, registry);
    },
  );

  server.registerTool(
    "lykos_steer",
    {
      description: "Steer a running Lykos session by delivering a message into its agent loop.",
      inputSchema: SteerInputShape,
      annotations: STEER_HINTS,
    },
    async (args) => {
      return handleSteer(opts.workspace, args, registry);
    },
  );

  server.registerTool(
    "lykos_stop",
    {
      description: "Stop a running Lykos session and leave it in a resumable state.",
      inputSchema: StopInputShape,
      annotations: STOP_HINTS,
    },
    async (args) => {
      return handleStop(opts.workspace, args, registry);
    },
  );

  server.registerTool(
    "lykos_decide",
    {
      description: "Record your decision on a session: accept, reject, merged or discard, with a reason and a cause. Same rules as lykos accept|reject|merged|discard.",
      inputSchema: DecideInputShape,
      annotations: DECIDE_HINTS,
    },
    async (args) => {
      const decided = await decideAt(defaultLedgerPath(opts.workspace), args.decision, args.session_id, args, "reason");
      return toResult(decided.kind === "invalid" ? { outcome: "error", message: decided.message } : decided.body);
    },
  );

  server.registerTool(
    "lykos_review_session",
    {
      description:
        "Review a session's change (or a branch) with one reviewer of another model family and block until done. Each finding it makes is a claim with a check the harness runs on the branch; the result lists every finding as blocks, triage or dropped, with `next`. Same as lykos review.",
      inputSchema: ReviewInputShape,
      annotations: REVIEW_HINTS,
    },
    async (args, extra) => {
      let trust: { source: TrustSource };
      try {
        trust = await ensureWorkspaceTrust({ workspace: opts.workspace, interactive: false, ...(deps.trustPath !== undefined ? { trustPath: deps.trustPath } : {}) });
      } catch (err) {
        return toResult({ outcome: "blocked", reason: err instanceof Error ? err.message : String(err), next: "fix_environment" });
      }
      const { runReview } = await import("./review.js");
      return toResult(
        await runReview(opts.workspace, args.target, {
          trustSource: trust.source,
          ...(args.task !== undefined ? { taskFile: resolve(opts.workspace, args.task) } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.base !== undefined ? { base: args.base } : {}),
          ...(args.max_steps !== undefined ? { maxSteps: args.max_steps } : {}),
          ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
          signal: (extra as unknown as Extra).signal,
          ...(deps.run !== undefined ? { run: deps.run } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "lykos_cycle",
    {
      description:
        "Review a session's change, have the session fix what the review proves, and have the same reviewer recheck, until nothing is open or something needs you, and block until then. A session id starts a cycle; a cycle id resumes one that stopped. The result's `next` is the stop: approve, answer_spec, triage, answer_question, decide or fix_environment. Same as lykos cycle.",
      inputSchema: CycleInputShape,
      annotations: CYCLE_HINTS,
    },
    async (args, extra) => {
      let trust: { source: TrustSource };
      try {
        trust = await ensureWorkspaceTrust({ workspace: opts.workspace, interactive: false, ...(deps.trustPath !== undefined ? { trustPath: deps.trustPath } : {}) });
      } catch (err) {
        return toResult({ outcome: "blocked", reason: err instanceof Error ? err.message : String(err), next: "fix_environment" });
      }
      const { runCycle } = await import("./cycle.js");
      return toResult(
        await runCycle(opts.workspace, args.target, {
          trustSource: trust.source,
          ...(args.task !== undefined ? { taskFile: resolve(opts.workspace, args.task) } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.base !== undefined ? { base: args.base } : {}),
          ...(args.max_steps !== undefined ? { maxSteps: args.max_steps } : {}),
          ...(args.add !== undefined ? { add: args.add } : {}),
          ...(args.forward !== undefined ? { forward: args.forward } : {}),
          ...(args.drop !== undefined ? { drop: args.drop } : {}),
          signal: (extra as unknown as Extra).signal,
          ...(deps.run !== undefined ? { run: deps.run } : {}),
        }),
      );
    },
  );

  const globalDir = lykosHomeDir();
  const discovered = discoverSpecialists(opts.workspace, globalDir);
  const winningSpecialists = resolveSpecialistToolWinners(discovered);

  const registeredToolNames = new Set<string>();

  // Framed aliases (lykos_implement, lykos_refactor, lykos_debug, lykos_review)
  for (const framedDef of TOOL_DEFS) {
    const aliasName = framedDef.name;
    const clashingSpec = winningSpecialists.get(aliasName);
    if (clashingSpec) {
      const toolDef: ToolDef = {
        name: aliasName,
        description: buildSpecialistDescription(clashingSpec, aliasName),
        framing: framedDef.framing,
        specialist: clashingSpec.name,
        isAlias: true,
        readOnly: clashingSpec.read_only === true || aliasName === "lykos_review",
      };
      registeredToolNames.add(aliasName);
      server.registerTool(
        aliasName,
        { description: toolDef.description, inputSchema: TaskInputShape, annotations: taskHints(toolDef.readOnly) },
        async (args: TaskInput, extra) => startTrackedSession(opts.workspace, toolDef, args, extra as unknown as Extra, deps, registry, true),
      );
    } else {
      const toolDef: ToolDef = {
        ...framedDef,
        isAlias: true,
        readOnly: aliasName === "lykos_review",
      };
      registeredToolNames.add(aliasName);
      server.registerTool(
        aliasName,
        { description: toolDef.description, inputSchema: TaskInputShape, annotations: taskHints(toolDef.readOnly) },
        async (args: TaskInput, extra) => startTrackedSession(opts.workspace, toolDef, args, extra as unknown as Extra, deps, registry, true),
      );
    }
  }

  // Specialist tools
  for (const [toolName, spec] of winningSpecialists) {
    if (isReservedAsyncTool(toolName)) {
      stderrWrite(`lykos mcp: specialist ${spec.name} clashes with async tool ${toolName}, skipping\n`);
      continue;
    }
    if (registeredToolNames.has(toolName)) continue;
    const toolDef: ToolDef = {
      name: toolName,
      description: buildSpecialistDescription(spec, toolName),
      specialist: spec.name,
      isAlias: false,
      readOnly: spec.read_only === true,
    };
    registeredToolNames.add(toolName);
    server.registerTool(
      toolName,
      { description: toolDef.description, inputSchema: SpecialistInputShape, annotations: taskHints(toolDef.readOnly) },
      async (args: TaskInput, extra) => startTrackedSession(opts.workspace, toolDef, args, extra as unknown as Extra, deps, registry, true),
    );
  }

  return server;
}

export { TOOL_DEFS };
