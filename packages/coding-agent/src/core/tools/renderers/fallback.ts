import type { ToolRenderers } from "../../extensions/types.ts";

/**
 * Give a tool that draws nothing itself the `fallback` renderers. A registered definition without
 * `renderCall` or `renderResult` would otherwise hide the fallback, as MCP and codemode tools do now
 * that their renderers load apart from the tool.
 */
export function withFallbackRenderers<TDefinition extends ToolRenderers>(
	definition: TDefinition | undefined,
	fallback: ToolRenderers | undefined,
): TDefinition | ToolRenderers | undefined {
	if (!fallback) return definition;
	if (!definition) return fallback;
	if (definition.renderCall || definition.renderResult) return definition;
	return {
		...definition,
		renderCall: fallback.renderCall,
		renderResult: fallback.renderResult,
		renderShell: definition.renderShell ?? fallback.renderShell,
	};
}
