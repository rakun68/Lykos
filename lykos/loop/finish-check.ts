// The finish check (ADR-0069): before a headless session that changed something ends, it is asked once to test each
// requirement of its task.
//
// A model that ends its turn judges its work from the reasoning that produced it.
// The verification gate runs one command after the session is closed and tells the model nothing, and a task often has no
// such command. So the session gets one more message, after its background jobs are done and before it ends.
//
// It asks for tests, never for an opinion, and what the model answers is still its own report: the check writes no
// outcome and the gate is unchanged. A session in a terminal is not asked, since a person reads its answer, and neither
// is a subagent, whose caller checks its work.

import { classifyCommandRisk } from "../gate/command-safety.js";
import { isRecord } from "../is-record.js";
import { COORDINATOR_GIVE_UP_TOOL_NAME } from "../tools/coordinator.js";
import { isFileChangingCall, resolveActualToolArgs, resolveActualToolName } from "../tools/tool-call-name.js";
import { tierForCommandRisk } from "../tools/tool-risk.js";

/** The part of a recorded tool call this module reads. */
export interface FinishedCall {
  name: string;
  args?: unknown;
  state?: string;
  result?: unknown;
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "hub"]);

/** Whether a call may have changed something: an edit that landed, or a command that does more than read. */
function mayHaveChanged(call: FinishedCall): boolean {
  if (call.state !== "error" && isFileChangingCall(call.name, call.args, call.result)) return true;
  const tool = resolveActualToolName(call.name, call.args);
  if (tool === "eval") return true;
  if (tool === undefined || !SHELL_TOOLS.has(tool)) return false;
  // A command that failed may have changed files before it did.
  const args = resolveActualToolArgs(call.name, call.args);
  const command = isRecord(args) ? args.command : undefined;
  return typeof command === "string" && tierForCommandRisk(classifyCommandRisk(command)) !== "read";
}

export interface FinishCheckInput {
  /** `gate.finish_check`. */
  enabled: boolean;
  toolCalls: readonly FinishedCall[];
  /** Git says the tree is not as it was when the session began: a subagent's edits are in no call of this session. */
  treeChanged: boolean;
}

/** Whether the session is asked. It is not when it changed nothing, or gave up on a question only its caller can answer. */
export function wantsFinishCheck(input: FinishCheckInput): boolean {
  if (!input.enabled) return false;
  if (input.toolCalls.some((c) => resolveActualToolName(c.name, c.args) === COORDINATOR_GIVE_UP_TOOL_NAME && c.state !== "error")) return false;
  return input.treeChanged || input.toolCalls.some(mayHaveChanged);
}

/** What the session is sent. The task is quoted, since a compaction may have replaced it with a summary. */
export function finishCheckMessage(task: string): string {
  return [
    "[lykos] Before you finish, test your work against the task once. The task was:",
    "",
    "<task>",
    task.trim(),
    "</task>",
    "",
    "1. List every requirement it states: paths, names, formats, values, limits, and what must stay as it was.",
    "2. For each one, run something that would fail if it were not met: the program itself, its tests, or a read of the file it wrote. Reading your own code again is not a test. Test from a new process, the way the person who asked will use it.",
    "3. Fix what fails and test it again. If your work is committed, commit the fix too. Change nothing the task did not ask for, and remove temporary files you made.",
    "",
    "Skip a test you already ran after your last change. Then give your complete final answer again, since only the last one is read, and name anything you could not test.",
  ].join("\n");
}
