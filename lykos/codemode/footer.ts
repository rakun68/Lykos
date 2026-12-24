// P24 T313 (#77, D12): evidence footer appended to a `codemode` result whenever any nested call
// failed, was refused, or was cancelled. A clean script gets no footer.

import type { CodemodeToolDetails } from "@lykos/coding-agent";
import { resolveActualToolArgs, resolveActualToolName } from "../tools/tool-call-name.js";

type CodemodeNestedCall = CodemodeToolDetails["calls"][number];

const MAX_ARGS_CHARS = 80;
const MAX_ERROR_CHARS = 160;

function truncateOneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function targetLabel(call: CodemodeNestedCall, rawArgs: unknown): string {
  const actualName = resolveActualToolName(call.name, rawArgs) ?? call.name;
  const actualArgs = resolveActualToolArgs(call.name, rawArgs);
  if (actualArgs !== null && typeof actualArgs === "object" && !Array.isArray(actualArgs)) {
    const rec = actualArgs as Record<string, unknown>;
    const path = rec.path ?? rec.file_path ?? rec.file;
    if (typeof path === "string" && path.trim().length > 0) {
      return `${actualName} ${path.trim()}`;
    }
  }
  const argPreview = call.args.trim();
  return argPreview.length > 0 ? `${actualName} ${truncateOneLine(argPreview, MAX_ARGS_CHARS)}` : actualName;
}

export interface EvidenceFooterInput {
  calls: readonly CodemodeNestedCall[];
  refusedCallIds: ReadonlySet<string>;
  argsByCallId: ReadonlyMap<string, unknown>;
  sessionId: string;
  toolCallId: string;
}

/**
 * Formats the D12 evidence footer, or returns `undefined` when every nested call succeeded.
 */
export function formatEvidenceFooter(input: EvidenceFooterInput): string | undefined {
  let okCount = 0;
  let cancelledCount = 0;
  const failed: CodemodeNestedCall[] = [];
  const refused: CodemodeNestedCall[] = [];

  for (const call of input.calls) {
    if (call.status === "ok") {
      okCount += 1;
    } else if (call.status === "cancelled") {
      cancelledCount += 1;
    } else if (call.status === "error") {
      if (input.refusedCallIds.has(call.id)) refused.push(call);
      else failed.push(call);
    }
  }

  if (failed.length === 0 && refused.length === 0 && cancelledCount === 0) {
    return undefined;
  }

  const lines: string[] = [
    `Nested calls: ${okCount} ok, ${failed.length} failed, ${refused.length} refused, ${cancelledCount} cancelled`,
  ];

  if (failed.length > 0) {
    const items = failed.map((c) => {
      const label = targetLabel(c, input.argsByCallId.get(c.id));
      const err = truncateOneLine(c.error ?? "error", MAX_ERROR_CHARS);
      return `${label}: ${err}`;
    });
    lines.push(`failed: ${items.join("; ")}`);
  }

  if (refused.length > 0) {
    const items = refused.map((c) => {
      const label = targetLabel(c, input.argsByCallId.get(c.id));
      const err = truncateOneLine(c.error ?? "refused", MAX_ERROR_CHARS);
      return `${label}: ${err}`;
    });
    lines.push(`refused: ${items.join("; ")}`);
  }

  lines.push(`Trace: lykos show ${input.sessionId} --call ${input.toolCallId}`);
  return lines.join("\n");
}
