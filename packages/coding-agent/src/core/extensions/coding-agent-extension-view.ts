import { createRequire } from "node:module";
import * as core from "../../index.ts";
import type * as Interactive from "../../interactive.ts";

const require = createRequire(import.meta.url);
let interactive: typeof Interactive | undefined;

// A property access to a UI export loads the UI. Named imports of SDK values
// and checks for module metadata never reach the interactive entry point.
const interactiveExports: Record<keyof typeof Interactive, true> = {
	ArminComponent: true,
	AssistantMessageComponent: true,
	BashExecutionComponent: true,
	BorderedLoader: true,
	BranchSummaryMessageComponent: true,
	CompactionSummaryMessageComponent: true,
	CustomEditor: true,
	CustomMessageComponent: true,
	DynamicBorder: true,
	ExtensionEditorComponent: true,
	ExtensionInputComponent: true,
	ExtensionSelectorComponent: true,
	FooterComponent: true,
	InteractiveMode: true,
	LoginDialogComponent: true,
	ModelSelectorComponent: true,
	OAuthSelectorComponent: true,
	SessionSelectorComponent: true,
	SettingsSelectorComponent: true,
	ShowImagesSelectorComponent: true,
	SkillInvocationMessageComponent: true,
	Theme: true,
	ThemeSelectorComponent: true,
	ThinkingSelectorComponent: true,
	ToolExecutionComponent: true,
	TreeSelectorComponent: true,
	UserMessageComponent: true,
	UserMessageSelectorComponent: true,
	editRenderers: true,
	getLanguageFromPath: true,
	getMarkdownTheme: true,
	getSelectListTheme: true,
	getSettingsListTheme: true,
	highlightCode: true,
	initTheme: true,
	keyHint: true,
	keyText: true,
	rawKeyHint: true,
	renderDiff: true,
	truncateToVisualLines: true,
};

export const codingAgentExtensionView = { ...core };
for (const name of Object.keys(interactiveExports) as Array<keyof typeof Interactive>) {
	Object.defineProperty(codingAgentExtensionView, name, {
		enumerable: true,
		get() {
			interactive ??= require("../../interactive.js") as typeof Interactive;
			return interactive[name];
		},
	});
}
