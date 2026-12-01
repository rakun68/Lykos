/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`; the MCP extension activates it when MCP tools are only reachable from scripts.
 */

import type { ExtensionAPI, ExtensionFactory, ToolRenderers } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { withFallbackRenderers } from "../../core/tools/renderers/fallback.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { CODEMODE_TOOL_NAME, createCodemodeToolDefinition } from "./tool.ts";

export interface CodemodeExtensionOptions {
	/** Overrides the `codemode.mode` setting. */
	mode?: CodemodeMode;
	/** Overrides the `codemode.inlineBudget` setting. */
	inlineBudget?: number;
	/** Expose the model catalog and classifiers to scripts as `models`. Default: `true`. */
	models?: boolean;
}

function readMode(lykos: ExtensionAPI): CodemodeMode {
	return lykos.getSettings().codemode?.mode === "only" ? "only" : SETTINGS_DEFAULTS.codemode.mode;
}

function readInlineBudget(lykos: ExtensionAPI): number | undefined {
	const budget = lykos.getSettings().codemode?.inlineBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (lykos) => {
		let codemodeToolRenderers: ToolRenderers | undefined;
		lykos.on("session_start", async (_event, ctx) => {
			if (ctx.mode === "tui" && !codemodeToolRenderers) {
				const { codemodeRenderers } = await import("./renderer.ts");
				codemodeToolRenderers = codemodeRenderers;
			}
		});
		lykos.registerToolRenderer((toolName, next) => {
			if (toolName !== CODEMODE_TOOL_NAME) return next();
			return withFallbackRenderers(next(), codemodeToolRenderers);
		});
		lykos.registerTool({
			...createCodemodeToolDefinition({
				appendEntry: (customType, data) => lykos.appendEntry(customType, data),
				models: options.models ?? true,
				getToolNamespace: (name) => lykos.getAllTools().find((tool) => tool.name === name)?.namespace,
				getToolGuidelines: () =>
					new Map(lykos.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
				getMode: () => options.mode ?? readMode(lykos),
				getInlineBudget: () => options.inlineBudget ?? readInlineBudget(lykos),
			}),
			defaultActive: false,
		});
	};
}

export default createCodemodeExtension();
