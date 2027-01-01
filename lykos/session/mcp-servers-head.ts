// The head block that tells the model which external MCP servers it has (ADR-0070). Built from config alone: a server
// connects later, or not at all, and nothing it says may move the head. No server, no block.

import { mcpNamespace } from "@lykos/mcp";
import type { DeclaredMcpServer } from "../mcp-client/config.js";

export const MCP_SERVERS_HEADING = "## lykos-mcp-servers";
const MAX_DESCRIPTION_CHARS = 250;

export function assembleMcpServersHead(servers: Readonly<Record<string, DeclaredMcpServer>>): string {
  const lines = Object.entries(servers)
    .filter(([, { config }]) => config.enabled !== false)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, { config }]) => {
      const first = (config.description ?? "").trim().split("\n", 1)[0]!.trim();
      return `- ${mcpNamespace(name)}__*${first.length > 0 ? `: ${first.slice(0, MAX_DESCRIPTION_CHARS)}` : ""}`;
    });
  if (lines.length === 0) return "";
  return [
    MCP_SERVERS_HEADING,
    "External MCP servers. Their tools are mounted, not in the request tool list: find one with tool_search and run it with tool_call, or call it by name from a codemode script.",
    ...lines,
  ].join("\n");
}
