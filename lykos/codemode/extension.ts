// P24 (T310, T313): the engine's `codemode` tool, loaded by Lykos when `engine.codemode.enabled` is true.
//
// The engine's own `createCodemodeExtension` registers renderers for its TUI and exposes the model catalog to
// scripts. Lykos renders in its Rust TUI and owns model policy (rule 3), so it builds the tool from
// `createCodemodeToolDefinition` (exported by patch 0034) with `models: false`, and keeps `execute` and
// `prepareLoadout` in its own hands: T313 wraps `execute` with the breaker and evidence footer, and T318 adds
// the background limit.
//
// Fixed at boot (rule 9): `mode` and `inline_budget` are read from the settings resolved before the session started,
// never from settings that can change mid-session, so the `codemode` declaration is the same on every request.

import { CODEMODE_TOOL_NAME, createCodemodeToolDefinition } from "@lykos/coding-agent";
import type { CodemodeToolDetails, ExtensionAPI, InlineExtension, ToolDefinition, ToolLoadout, ToolLoadoutChanges } from "@lykos/coding-agent";
import type { ApprovalGate, ApprovalRequest } from "../gate/approval.js";
import type { JobRegistry } from "../tools/job-runner.js";
import { adoptBackgroundScript, checkBackgroundCapacity, type BackgroundScriptCompletionRecord } from "./background.js";
import type { CodemodeBreaker } from "./breaker.js";
import { formatEvidenceFooter } from "./footer.js";
import { classifyScript, type NestedRefusalTracker } from "./refusals.js";
import type { CodemodeSettings } from "./settings.js";
import { CODEMODE_SHELL_PRELUDE, createShellExtraGlobals } from "./shell-tag.js";

export const CODEMODE_EXTENSION_NAME = "lykos-codemode";

/** D4 + T311: the codemode half of the pair; `EVAL_CODEMODE_NOTE` (`tools/eval.ts`) is the other. */
export const CODEMODE_EVAL_NOTE =
  "Mounted tools in the catalog are callable as `tools.<name>(args)`. Use `codemode` to call tools from a script; use `eval` to compute with Node APIs in a runtime that keeps its state.";

type CodemodeDefinition = ToolDefinition<ReturnType<typeof createCodemodeToolDefinition>["parameters"], CodemodeToolDetails | undefined>;
export type CodemodeExecute = CodemodeDefinition["execute"];

export interface LykosCodemodeOptions {
  settings: CodemodeSettings;
  /** P24 T313: per-session consecutive-failure breaker (D3, D9). */
  breaker?: CodemodeBreaker;
  /** P24 T313: per-session tracker of refused nested calls and raw call args. */
  refusals?: NestedRefusalTracker;
  /** Session id for the D12 evidence footer's `Trace: lykos show <session> --call <id>` line. */
  getSessionId?: () => string;
  /** Called when the breaker trips in `only` mode so the session aborts the turn (D9). */
  onOnlyBreakerTrip?: (message: string) => void;
  /** P24 T318: session job registry for background scripts (D7, D14). */
  jobs?: JobRegistry;
  /** P24 T318: called when a moved background script finishes or is cancelled, so the transcript records it. */
  onBackgroundComplete?: (record: BackgroundScriptCompletionRecord) => void;
  /** P24 T320 (S8): session approval gate for `engine.codemode.ask: true` whole-script approval. */
  gate?: ApprovalGate;
  /** Wraps the engine's `execute`. Later tickets compose theirs here; absent, the engine's runs as is. */
  wrapExecute?: (inner: CodemodeExecute) => CodemodeExecute;
}

/** Recognizes gate/guard refusal messages emitted by ApprovalGate, ReadOnlyGate, and specialist-guard-extension. */
function isGateOrGuardRefusalText(text: string): boolean {
  return (
    /lykos:\s*refused\b/i.test(text) ||
    /lykos:\s*the human declined\b/i.test(text) ||
    /read-only/i.test(text) ||
    /outside the project root/i.test(text)
  );
}

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "object" && item !== null) {
      const rec = item as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function withBreakerAndFooter(inner: CodemodeExecute, opts: LykosCodemodeOptions): CodemodeExecute {
  const { breaker, refusals, getSessionId, onOnlyBreakerTrip, settings, jobs } = opts;
  return async (toolCallId, params, signal, onUpdate, ctx) => {
    if (breaker?.isTripped) {
      return {
        content: [{ type: "text", text: breaker.message() }],
        details: { calls: [], outcome: "aborted" },
        isError: true,
      };
    }
    if (jobs !== undefined) {
      const fullMsg = checkBackgroundCapacity(jobs, settings.maxBackground);
      if (fullMsg !== undefined) {
        return {
          content: [{ type: "text", text: fullMsg }],
          details: { calls: [], outcome: "aborted" },
          isError: true,
        };
      }
    }
    // P24 T320 (S8): optional whole-script approval before running anything. Denying does not count toward the breaker.
    if (settings.ask && opts.gate !== undefined) {
      const req: ApprovalRequest = {
        kind: "eval",
        detail: "codemode script",
        summary: "run Code Mode script",
        body: params.code,
        pathAsk: { rule: "engine.codemode.ask" },
      };
      const decision = await opts.gate.request(req);
      if (decision === "deny") {
        const reason =
          opts.gate.denialReason?.(req) ??
          "lykos: the human declined running this Code Mode script. Stop what you are doing and wait for the user's instructions.";
        return {
          content: [{ type: "text", text: reason }],
          details: { calls: [], outcome: "aborted" },
          isError: true,
        };
      }
    }

    refusals?.recordParentCode(toolCallId, params.code);
    const res = await inner(toolCallId, params, signal, onUpdate, ctx);
    const details = res.details;
    // P24 T318: a script that moved to the background will be classified and get its footer when it completes.
    if (details?.backgroundJobId !== undefined) return res;

    const refusedTexts = refusals?.refusedErrorTexts(toolCallId) ?? [];

    if (breaker !== undefined) {
      // In Lykos there is no default script deadline, so any timeout is the agent's own `timeout_ms`.
      const cls = classifyScript(details, refusedTexts, true);
      const { justTripped } = breaker.record(cls.outcome, cls.counts);
      if (justTripped && settings.mode === "only") {
        onOnlyBreakerTrip?.(breaker.message());
      }
    }

    const footer = formatEvidenceFooter({
      calls: details?.calls ?? [],
      refusedCallIds: refusals?.refusedCallIds(toolCallId) ?? new Set<string>(),
      argsByCallId: refusals?.argsSnapshot() ?? new Map<string, unknown>(),
      sessionId: getSessionId?.() || "(session)",
      toolCallId,
    });
    if (footer !== undefined) {
      const content = [...res.content, { type: "text" as const, text: `\n\n${footer}` }];
      return { ...res, content };
    }
    return res;
  };
}

/** The `codemode` tool definition Lykos registers, built against the extension API it is registered through. */
export function lykosCodemodeTool(engine: Pick<ExtensionAPI, "appendEntry" | "getAllTools">, opts: LykosCodemodeOptions): CodemodeDefinition {
  const { settings } = opts;
  const base = createCodemodeToolDefinition({
    models: false,
    appendEntry: (customType, data) => engine.appendEntry(customType, data),
    getToolNamespace: (name) => engine.getAllTools().find((tool) => tool.name === name)?.namespace,
    getToolGuidelines: () => new Map(engine.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
    getMode: () => settings.mode,
    getInlineBudget: () => settings.inlineBudget,
    getBackgroundAfterMs: () => settings.backgroundAfterMs,
    extraGlobals: createShellExtraGlobals,
    prelude: CODEMODE_SHELL_PRELUDE,
    ...(opts.jobs !== undefined
      ? {
          onBackground: (job) =>
            adoptBackgroundScript({
              jobs: opts.jobs!,
              job,
              settings,
              ...(opts.breaker !== undefined ? { breaker: opts.breaker } : {}),
              ...(opts.refusals !== undefined ? { refusals: opts.refusals } : {}),
              ...(opts.getSessionId !== undefined ? { getSessionId: opts.getSessionId } : {}),
              ...(opts.onOnlyBreakerTrip !== undefined ? { onOnlyBreakerTrip: opts.onOnlyBreakerTrip } : {}),
              ...(opts.onBackgroundComplete !== undefined ? { onComplete: opts.onBackgroundComplete } : {}),
            }),
        }
      : {}),
  });
  const prepare = base.prepareLoadout;
  const wrappedBase =
    opts.breaker !== undefined || opts.refusals !== undefined || opts.jobs !== undefined || settings.ask
      ? withBreakerAndFooter(base.execute, opts)
      : base.execute;
  return {
    ...base,
    prepareLoadout: (loadout: ToolLoadout): ToolLoadoutChanges => {
      const changes = prepare?.(loadout) ?? {};
      const own = changes.descriptions?.[CODEMODE_TOOL_NAME];
      if (own === undefined) return changes;
      return { ...changes, descriptions: { ...changes.descriptions, [CODEMODE_TOOL_NAME]: `${own}\n\n${CODEMODE_EVAL_NOTE}` } };
    },
    execute: opts.wrapExecute !== undefined ? opts.wrapExecute(wrappedBase) : wrappedBase,
  };
}

export function createLykosCodemodeExtension(opts: LykosCodemodeOptions): InlineExtension {
  return {
    name: CODEMODE_EXTENSION_NAME,
    factory: (engine) => {
      engine.registerTool({ ...lykosCodemodeTool(engine, opts), defaultActive: false });
      if (opts.refusals !== undefined) {
        const refusals = opts.refusals;
        engine.on("tool_result", (event) => {
          const e = event as {
            parentToolCallId?: string;
            toolCallId?: string;
            input?: unknown;
            isError?: boolean;
            content?: unknown;
            details?: unknown;
          };
          if (e.parentToolCallId === undefined || e.toolCallId === undefined) return undefined;
          refusals.recordArgs(e.toolCallId, e.input);
          if (e.isError === true) {
            const text = textOfContent(e.content);
            const detailsRefused =
              typeof e.details === "object" && e.details !== null && (e.details as { refused?: unknown }).refused === true;
            if (detailsRefused || isGateOrGuardRefusalText(text)) {
              refusals.recordRefusal(e.parentToolCallId, e.toolCallId, text || "refused");
            }
          }
          return undefined;
        });
      }
    },
  };
}
