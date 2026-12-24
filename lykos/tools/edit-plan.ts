// P24 T323 (#82, S9, S10): preview edits in memory (`edit_plan`), then apply atomically (`apply_plan`).
//
// `edit_plan` writes nothing to disk. It reads each file, applies edits in memory with `edit-match.ts`,
// hashes each file's raw bytes, and stores the plan in the session's `EditPlanStore`. Because the tool result
// carries the plan summary, even an unapplied plan is archived in the transcript (S10).
//
// `apply_plan` verifies ownership (this session), single-use, unchanged SHA-256 hashes, and workspace scope,
// asks the gate ONCE via `authorizeEditBody` (showing one diff per group plus the parent script when built
// from `codemode`), writes temp files beside each target and renames them atomically (rolling back on error),
// and records every changed path in `details.paths` for `ToolResultEvent.paths`.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Type } from "typebox";
import { defineTool, generateDiffString, type ToolDefinition } from "@lykos/coding-agent";
import { authorizeEditBody, type ApprovalGate, type DenialLog } from "../gate/approval.js";
import { isWithinRoot } from "../gate/within-root.js";
import {
  applyEditsToNormalizedContent,
  decodeUtf8,
  normalizeToLF,
  notUtf8Message,
  splitBom,
  type AppliedEdits,
  type TextEdit,
} from "./edit-match.js";

export const EDIT_PLAN_TOOL_NAME = "edit_plan";
export const APPLY_PLAN_TOOL_NAME = "apply_plan";
export const EDIT_PLAN_TOOL_NAMES = [EDIT_PLAN_TOOL_NAME, APPLY_PLAN_TOOL_NAME] as const;

export interface EditPlanItem {
  path: string;
  old_text: string;
  new_text: string;
  all?: boolean;
  group?: string;
}

export type PlanGroupSummary = {
  group: string;
  files: string[];
  diff: string;
};

export interface PlannedFileRecord {
  /** Workspace-relative POSIX-style path. */
  path: string;
  absPath: string;
  originalSha256: string;
  originalBytes: Buffer;
  newContent: string;
  diff: string;
}

export interface StoredEditPlan {
  planId: string;
  used: boolean;
  groups: PlanGroupSummary[];
  files: PlannedFileRecord[];
  parentScriptCode?: string;
}

/** Active per-session stores indexed by planId so `lykos-seal.ts` `extractTouchedPaths` can inspect `apply_plan`. */
const planPathsByPlanId = new Map<string, readonly string[]>();

/**
 * Called by `lykos/extensions/defaults/lykos-seal.ts` `extractTouchedPaths` for `apply_plan({ plan_id })`
 * so the seal guard checks every path in the plan before `apply_plan` runs.
 */
export function touchedPathsForApplyPlan(input: Record<string, unknown>): string[] {
  const planId = typeof input.plan_id === "string" ? input.plan_id : undefined;
  if (!planId) return [];
  const paths = planPathsByPlanId.get(planId);
  return paths ? [...paths] : [];
}

/** Per-session in-memory plan store. Plans never cross sessions. */
export class EditPlanStore {
  private readonly plans = new Map<string, StoredEditPlan>();

  add(plan: StoredEditPlan): void {
    this.plans.set(plan.planId, plan);
    planPathsByPlanId.set(
      plan.planId,
      plan.files.map((f) => f.path),
    );
  }

  get(planId: string): StoredEditPlan | undefined {
    return this.plans.get(planId);
  }

  clear(): void {
    for (const id of this.plans.keys()) planPathsByPlanId.delete(id);
    this.plans.clear();
  }
}

export interface EditPlanToolsOpts {
  cwd: string;
  gate: ApprovalGate;
  denials?: DenialLog;
  store?: EditPlanStore;
  /** Returns the enclosing `codemode` script source for a nested tool call id, if any. */
  getParentScriptCode?: (toolCallId: string) => string | undefined;
}

export const EDIT_PLAN_PARAMETERS = Type.Object({
  edits: Type.Array(
    Type.Object({
      path: Type.String({ description: "Workspace-relative or absolute path inside the project root." }),
      old_text: Type.String({ description: "Exact text to replace." }),
      new_text: Type.String({ description: "Replacement text." }),
      all: Type.Optional(Type.Boolean({ description: "Replace every exact occurrence instead of one unique match." })),
      group: Type.Optional(Type.String({ description: "Optional group label for the approval preview." })),
    }),
    { description: "Edits to preview in memory without writing to disk." },
  ),
});

export const EDIT_PLAN_OUTPUT_SCHEMA = Type.Object({
  plan_id: Type.String(),
  groups: Type.Array(
    Type.Object({
      group: Type.String(),
      files: Type.Array(Type.String()),
      diff: Type.String(),
    }),
  ),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      sha256: Type.String(),
    }),
  ),
});

export const APPLY_PLAN_PARAMETERS = Type.Object({
  plan_id: Type.String({ description: "Plan id returned by edit_plan in this session." }),
});

export const APPLY_PLAN_OUTPUT_SCHEMA = Type.Object({
  plan_id: Type.String(),
  applied: Type.Boolean(),
  paths: Type.Array(Type.String()),
});

export const EDIT_PLAN_DESCRIPTION =
  "Preview a multi-file edit plan in memory without writing to disk. Returns a plan_id, grouped diffs, and per-file SHA-256 hashes for apply_plan.";

export const APPLY_PLAN_DESCRIPTION =
  "Apply an unused edit_plan from this session atomically after verifying every file hash is unchanged and obtaining one approval.";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function compactLabel(s: string): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > 40 ? `${oneLine.slice(0, 37)}...` : oneLine;
}

function defaultGroupName(edit: EditPlanItem): string {
  return `${compactLabel(edit.old_text)} → ${compactLabel(edit.new_text)}`;
}

function relPosix(cwd: string, absPath: string): string {
  return relative(cwd, absPath).replace(/\\/g, "/");
}

function textContent(text: string): [{ type: "text"; text: string }] {
  return [{ type: "text", text }];
}

/** The refusal for a plan with a file that no longer holds what it was planned on, or undefined when all still do. */
function refuseStalePlan(plan: StoredEditPlan): { content: ReturnType<typeof textContent>; isError: true; details: undefined } | undefined {
  const changedFiles = plan.files.flatMap((f) => {
    if (!existsSync(f.absPath)) return [`${f.path} (missing)`];
    return sha256Hex(readFileSync(f.absPath)) === f.originalSha256 ? [] : [f.path];
  });
  if (changedFiles.length === 0) return undefined;
  return {
    content: textContent(
      `apply_plan: refused — ${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"} changed since plan "${plan.planId}" was created: ${changedFiles.join(", ")}. Nothing was written.`,
    ),
    isError: true,
    details: undefined,
  };
}

export function buildEditPlanTools(opts: EditPlanToolsOpts): ToolDefinition[] {
  const store = opts.store ?? new EditPlanStore();

  const editPlanTool = defineTool({
    name: EDIT_PLAN_TOOL_NAME,
    label: EDIT_PLAN_TOOL_NAME,
    description: EDIT_PLAN_DESCRIPTION,
    parameters: EDIT_PLAN_PARAMETERS,
    outputSchema: EDIT_PLAN_OUTPUT_SCHEMA,
    async execute(toolCallId, params) {
      const edits = params.edits;
      if (!Array.isArray(edits) || edits.length === 0) {
        return {
          content: textContent("edit_plan: `edits` must be a non-empty array."),
          isError: true,
          details: undefined,
        };
      }

      // Group edits by resolved absolute path while preserving input order.
      const byFile = new Map<string, { relPath: string; items: EditPlanItem[] }>();
      for (const item of edits) {
        const absPath = resolve(opts.cwd, item.path);
        if (!isWithinRoot(opts.cwd, absPath)) {
          return {
            content: textContent(`edit_plan: refused — path "${item.path}" is outside the project root.`),
            isError: true,
            details: undefined,
          };
        }
        const relPath = relPosix(opts.cwd, absPath);
        let bucket = byFile.get(absPath);
        if (!bucket) {
          bucket = { relPath, items: [] };
          byFile.set(absPath, bucket);
        }
        bucket.items.push(item);
      }

      const plannedFiles: PlannedFileRecord[] = [];
      const groupBuckets = new Map<string, { files: Set<string>; diffs: string[] }>();

      for (const [absPath, bucket] of byFile) {
        if (!existsSync(absPath)) {
          return {
            content: textContent(`edit_plan: file not found: ${bucket.relPath}`),
            isError: true,
            details: undefined,
          };
        }
        const originalBytes = readFileSync(absPath);
        const originalSha256 = sha256Hex(originalBytes);
        const rawText = decodeUtf8(originalBytes);
        if (rawText === undefined) {
          return { content: textContent(`edit_plan: ${notUtf8Message(bucket.relPath)}`), isError: true, details: undefined };
        }
        const { bom, text } = splitBom(rawText);
        const normalized = normalizeToLF(text);

        const textEdits: TextEdit[] = bucket.items.map((e) => ({
          oldText: e.old_text,
          newText: e.new_text,
          ...(e.all === true ? { replaceAll: true } : {}),
        }));

        let applied: AppliedEdits;
        try {
          applied = applyEditsToNormalizedContent(normalized, textEdits, bucket.relPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: textContent(`edit_plan: ${msg}`),
            isError: true,
            details: undefined,
          };
        }

        const newContent = bom + applied.applyTo(text);
        const diffResult = generateDiffString(applied.baseContent, applied.newContent);
        const fileDiff = `--- ${bucket.relPath}\n+++ ${bucket.relPath}\n${diffResult.diff}`;

        plannedFiles.push({
          path: bucket.relPath,
          absPath,
          originalSha256,
          originalBytes,
          newContent,
          diff: fileDiff,
        });

        // Associate this file with each distinct group present in its edits.
        const fileGroups = new Set<string>();
        for (const item of bucket.items) {
          fileGroups.add(item.group?.trim() || defaultGroupName(item));
        }
        for (const g of fileGroups) {
          let gb = groupBuckets.get(g);
          if (!gb) {
            gb = { files: new Set<string>(), diffs: [] };
            groupBuckets.set(g, gb);
          }
          if (!gb.files.has(bucket.relPath)) {
            gb.files.add(bucket.relPath);
            gb.diffs.push(fileDiff);
          }
        }
      }

      const planId = `plan-${randomBytes(6).toString("hex")}`;
      const groups: PlanGroupSummary[] = [...groupBuckets.entries()].map(([group, gb]) => ({
        group,
        files: [...gb.files],
        diff: gb.diffs.join("\n"),
      }));

      const parentScriptCode = opts.getParentScriptCode?.(toolCallId);
      store.add({
        planId,
        used: false,
        groups,
        files: plannedFiles,
        ...(parentScriptCode !== undefined ? { parentScriptCode } : {}),
      });

      const payload = {
        plan_id: planId,
        groups,
        files: plannedFiles.map((f) => ({ path: f.path, sha256: f.originalSha256 })),
      };
      return {
        content: textContent(JSON.stringify(payload, null, 2)),
        structuredContent: payload,
        details: payload,
      };
    },
  }) as ToolDefinition;

  const applyPlanTool = defineTool({
    name: APPLY_PLAN_TOOL_NAME,
    label: APPLY_PLAN_TOOL_NAME,
    description: APPLY_PLAN_DESCRIPTION,
    parameters: APPLY_PLAN_PARAMETERS,
    outputSchema: APPLY_PLAN_OUTPUT_SCHEMA,
    async execute(_toolCallId, params) {
      const plan = store.get(params.plan_id);
      if (!plan) {
        return {
          content: textContent(`apply_plan: refused — plan "${params.plan_id}" does not exist in this session.`),
          isError: true,
          details: undefined,
        };
      }
      if (plan.used) {
        return {
          content: textContent(`apply_plan: refused — plan "${params.plan_id}" has already been applied.`),
          isError: true,
          details: undefined,
        };
      }

      // 1. Verify every file still matches its planned SHA-256 hash before asking or writing anything.
      const stale = refuseStalePlan(plan);
      if (stale !== undefined) return stale;

      // 2. One gate approval showing one diff per group and the script that built the plan (if any).
      const groupSections = plan.groups.map(
        (g) => `=== Group: ${g.group} (${g.files.join(", ")}) ===\n${g.diff}`,
      );
      if (plan.parentScriptCode !== undefined) {
        groupSections.push(`=== Script ===\n${plan.parentScriptCode}`);
      }
      const approvalBody = groupSections.join("\n\n");
      const firstFile = plan.files[0]!;
      const summary = `apply_plan ${plan.planId} (${plan.files.length} file${plan.files.length === 1 ? "" : "s"}, ${plan.groups.length} group${plan.groups.length === 1 ? "" : "s"})`;
      try {
        await authorizeEditBody(opts.cwd, opts.gate, firstFile.absPath, summary, approvalBody, opts.denials);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: textContent(msg),
          isError: true,
          details: undefined,
        };
      }

      // The approval can wait for minutes, and a file changed meanwhile would be overwritten.
      const staleNow = refuseStalePlan(plan);
      if (staleNow !== undefined) return staleNow;

      // 3. Atomic all-or-nothing write: write all temp files beside targets, then rename; roll back on any failure.
      plan.used = true;
      const tempFiles: Array<{ file: PlannedFileRecord; target: string; tmpPath: string }> = [];
      const renamed: PlannedFileRecord[] = [];
      try {
        for (const file of plan.files) {
          // Beside the file itself, a link followed, with the mode the file has.
          const target = realpathSync(file.absPath);
          const tmpPath = `${target}.lykos-plan-${plan.planId}.tmp`;
          tempFiles.push({ file, target, tmpPath });
          writeFileSync(tmpPath, file.newContent, "utf8");
          chmodSync(tmpPath, statSync(target).mode & 0o777);
        }
        for (const { file, target, tmpPath } of tempFiles) {
          renameSync(tmpPath, target);
          renamed.push(file);
        }
      } catch (err) {
        for (const { tmpPath } of tempFiles) {
          try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath);
          } catch {
            // best-effort temp cleanup
          }
        }
        for (const file of renamed) {
          try {
            writeFileSync(file.absPath, file.originalBytes);
          } catch {
            // best-effort rollback
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: textContent(`apply_plan: write failed (${msg}); rolled back ${renamed.length} file(s).`),
          isError: true,
          details: undefined,
        };
      }

      const paths = plan.files.map((f) => f.path);
      const payload = { plan_id: plan.planId, applied: true, paths };
      return {
        content: textContent(JSON.stringify(payload, null, 2)),
        structuredContent: payload,
        details: { paths },
      };
    },
  }) as ToolDefinition;

  return [editPlanTool, applyPlanTool];
}
