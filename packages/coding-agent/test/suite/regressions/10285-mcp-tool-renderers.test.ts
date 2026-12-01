import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { Container } from "@lykos/tui";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createMcpExtension } from "../../../src/extensions/mcp/index.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createHarness } from "../harness.ts";

const mcpExtension = createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) });

// A connected server's tool: registered, with no renderers of its own, as createMcpToolDefinition builds it.
const registeredMcpTool: ExtensionFactory = (lykos) => {
	lykos.registerTool({
		name: "mcp__my_docs__search",
		label: "my_docs/search",
		description: "Search the docs.",
		parameters: Type.Object({ query: Type.String() }),
		execute: async () => ({ content: [], details: undefined }),
	});
};

describe("MCP tool renderers", () => {
	function appendMcpCall(sessionManager: SessionManager): void {
		sessionManager.appendMessage({ role: "user", content: "search", timestamp: 1 });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "mcp__my_docs__search", arguments: { query: "lykos" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		});
	}

	it("renders unregistered MCP calls when resume renders before session_start", async () => {
		initTheme("dark");
		const sessionManager = SessionManager.inMemory();
		appendMcpCall(sessionManager);
		const harness = await createHarness({ extensionFactories: [mcpExtension], sessionManager });
		try {
			const host: Pick<AgentSessionRuntime, "session" | "setBeforeSessionInvalidate" | "setRebindSession"> = {
				session: harness.session,
				setBeforeSessionInvalidate() {},
				setRebindSession() {},
			};
			const mode = new InteractiveMode(host as AgentSessionRuntime, { terminal: new VirtualTerminal() });
			// The TUI calls this from renderCurrentSessionState before binding replacement extensions.
			mode.renderInitialMessages();
			const { chatContainer } = mode as unknown as { chatContainer: Container };
			expect(stripAnsi(chatContainer.render(100).join("\n"))).toContain('my_docs/search query="lykos"');
		} finally {
			harness.cleanup();
		}
	});

	it("renders them in HTML exports too", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "lykos-10285-"));
		const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
		const harness = await createHarness({ extensionFactories: [mcpExtension], sessionManager });
		try {
			appendMcpCall(sessionManager);

			const html = readFileSync(await harness.session.exportToHtml(join(dir, "export.html")), "utf8");
			const data = /<script id="session-data" type="application\/json">([^<]*)<\/script>/.exec(html)?.[1] ?? "";
			const session = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
			expect(stripAnsi(session.renderedTools?.["call-1"]?.callHtml ?? "")).toContain("my_docs/search");
		} finally {
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("renders registered MCP tools that carry no renderers of their own", async () => {
		initTheme("dark");
		const sessionManager = SessionManager.inMemory();
		appendMcpCall(sessionManager);
		const harness = await createHarness({ extensionFactories: [mcpExtension, registeredMcpTool], sessionManager });
		try {
			expect(harness.session.getToolDefinition("mcp__my_docs__search")?.renderCall).toBeUndefined();
			const host: Pick<AgentSessionRuntime, "session" | "setBeforeSessionInvalidate" | "setRebindSession"> = {
				session: harness.session,
				setBeforeSessionInvalidate() {},
				setRebindSession() {},
			};
			const mode = new InteractiveMode(host as AgentSessionRuntime, { terminal: new VirtualTerminal() });
			mode.renderInitialMessages();
			const { chatContainer } = mode as unknown as { chatContainer: Container };
			expect(stripAnsi(chatContainer.render(100).join("\n"))).toContain('my_docs/search query="lykos"');
		} finally {
			harness.cleanup();
		}
	});

	it("renders registered MCP tools in HTML exports too", async () => {
		initTheme("dark");
		const dir = mkdtempSync(join(tmpdir(), "lykos-10285-"));
		const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
		const harness = await createHarness({ extensionFactories: [mcpExtension, registeredMcpTool], sessionManager });
		try {
			appendMcpCall(sessionManager);

			const html = readFileSync(await harness.session.exportToHtml(join(dir, "export.html")), "utf8");
			const data = /<script id="session-data" type="application\/json">([^<]*)<\/script>/.exec(html)?.[1] ?? "";
			const session = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
			expect(stripAnsi(session.renderedTools?.["call-1"]?.callHtml ?? "")).toContain("my_docs/search");
		} finally {
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
