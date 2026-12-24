// P24 T324 (#83, D10): `delegate` mounted tool for Code Mode scripts and `tool_call`.
//
// Runs one specialist child through the shared `runChildSession` path (bounded by the per-project
// FIFO semaphore, cross-process ledger `admit`, and the run cap), asks for a final
// JSON array of one decision per case, parses it, and validates every decision against `schema` via
// TypeBox `Compile`. Any count mismatch or schema failure rejects with all errors and applies nothing.

import { Type, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { defineTool, type ToolDefinition } from "@lykos/coding-agent";
import { runChildSession, type SpawnContext } from "./spawn.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const DELEGATE_TOOL_NAME = "delegate";

export const DELEGATE_DESCRIPTION =
  "Delegate a batch of ambiguous cases to a specialist child session and validate each returned decision against a JSON Schema.";

export const DELEGATE_PARAMETERS = Type.Object({
  specialist: Type.String({ description: "Specialist name to run the child session as (e.g. 'review', 'explore', 'general')." }),
  question: Type.String({ description: "Question or decision rule the specialist must apply to every case." }),
  cases: Type.Array(Type.Unknown(), { description: "Ordered list of cases to decide." }),
  schema: Type.Record(Type.String(), Type.Unknown(), { description: "JSON Schema that every decision element must satisfy." }),
});

export const DELEGATE_OUTPUT_SCHEMA = Type.Array(Type.Unknown());

export interface DelegateCasesToolOpts {
  spawn?: SpawnContext;
}

function textContent(text: string): [{ type: "text"; text: string }] {
  return [{ type: "text", text }];
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  return trimmed;
}

function formatDelegateBrief(question: string, cases: readonly unknown[], schema: Record<string, unknown>): string {
  const numbered = cases.map((c, i) => `${i + 1}. ${JSON.stringify(c)}`).join("\n");
  return [
    question,
    "",
    `Cases (${cases.length} total, keep exact order):`,
    numbered,
    "",
    "Required JSON Schema for EACH decision element:",
    JSON.stringify(schema, null, 2),
    "",
    `Respond with ONLY a valid JSON array of exactly ${cases.length} decision${cases.length === 1 ? "" : "s"} (one per case, in order), with no surrounding prose.`,
  ].join("\n");
}

export function buildDelegateCasesTool(opts: DelegateCasesToolOpts): ToolDefinition {
  return defineTool({
    name: DELEGATE_TOOL_NAME,
    label: DELEGATE_TOOL_NAME,
    description: DELEGATE_DESCRIPTION,
    parameters: DELEGATE_PARAMETERS,
    outputSchema: DELEGATE_OUTPUT_SCHEMA,
    async execute(_toolCallId, params, signal) {
      if (!opts.spawn || !opts.spawn.allowSpawn) {
        return {
          content: textContent("delegate: refused — this session cannot spawn child sessions."),
          isError: true,
          details: undefined,
        };
      }
      if (!Array.isArray(params.cases) || params.cases.length === 0) {
        return {
          content: textContent("delegate: `cases` must be a non-empty array."),
          isError: true,
          details: undefined,
        };
      }

      let validator: ReturnType<typeof Compile>;
      try {
        validator = Compile(params.schema as TSchema);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: textContent(`delegate: invalid JSON Schema — ${msg}`),
          isError: true,
          details: undefined,
        };
      }

      const brief = formatDelegateBrief(params.question, params.cases, params.schema);
      const outcome = await runChildSession(opts.spawn, {
        prompt: brief,
        description: `delegate:${params.specialist}`,
        role: params.specialist,
        ...(signal !== undefined ? { signal } : {}),
      });

      if (outcome.status !== "finished") {
        return {
          content: textContent(outcome.message),
          isError: true,
          details: outcome.details,
        };
      }

      const rawText = outcome.text ?? "";
      let parsed: unknown;
      try {
        parsed = JSON.parse(extractJsonText(rawText));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: textContent(`delegate: child output was not valid JSON (${msg}). Raw output:\n${rawText}`),
          isError: true,
          details: { sessionId: outcome.sessionId },
        };
      }

      if (!Array.isArray(parsed)) {
        return {
          content: textContent(`delegate: expected a JSON array of ${params.cases.length} decisions, got ${typeof parsed}.`),
          isError: true,
          details: { sessionId: outcome.sessionId },
        };
      }

      if (parsed.length !== params.cases.length) {
        return {
          content: textContent(
            `delegate: count mismatch — expected ${params.cases.length} decision${params.cases.length === 1 ? "" : "s"}, got ${parsed.length}. Nothing was applied.`,
          ),
          isError: true,
          details: { sessionId: outcome.sessionId, expected: params.cases.length, actual: parsed.length },
        };
      }

      const errors: string[] = [];
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        if (!validator.Check(item)) {
          const itemErrors = Array.from(validator.Errors(item)).map(
            (e) => `case[${i}]${e.instancePath ? ` ${e.instancePath}` : ""}: ${e.message}`,
          );
          errors.push(...(itemErrors.length > 0 ? itemErrors : [`case[${i}]: does not match schema`]));
        }
      }

      if (errors.length > 0) {
        return {
          content: textContent(`delegate: schema validation failed — nothing was applied:\n${errors.join("\n")}`),
          isError: true,
          details: { sessionId: outcome.sessionId, errors },
        };
      }

      return {
        content: textContent(JSON.stringify(parsed, null, 2)),
        structuredContent: parsed as JsonValue,
        details: { sessionId: outcome.sessionId, count: parsed.length },
      };
    },
  }) as ToolDefinition;
}
