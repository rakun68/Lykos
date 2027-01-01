// `mcp_servers:` in config.yaml: the external MCP servers a session may use (ADR-0070).
//
// An entry has the `mcpServers` shape MCP clients share, so it can be pasted from another one. Layers merge by server
// name. An entry with no `command`, `url` or `type` overrides `enabled`, `description` or `timeout` of the server a
// lower layer declares; any other entry replaces it whole.

import { createRequire } from "node:module";
import type { McpServerConfig } from "@lykos/mcp";
import type { ConfigLayer } from "../config/types.js";

/** What an entry may set of a server another layer declares. */
export type McpServerOverride = Pick<McpServerConfig, "enabled" | "description" | "timeout">;

/** A declared server, and the file (or the layer, when it has none) that declares it. */
export interface DeclaredMcpServer {
  config: McpServerConfig;
  source: string;
}

const SHARED_KEYS = ["enabled", "description", "timeout"] as const;
const STDIO_KEYS: readonly string[] = ["type", "command", "args", "env", "cwd", ...SHARED_KEYS];
const HTTP_KEYS: readonly string[] = ["type", "url", "headers", "oauth", ...SHARED_KEYS];
const OAUTH_KEYS: readonly string[] = ["clientId", "clientSecret", "callbackPort", "callbackUrl", "scope", "clientName", "clientRegistration", "authServerMetadataUrl"];

type McpPackage = typeof import("@lykos/mcp");
let cached: McpPackage | undefined;
/** Loaded only for a config that declares a server: the import costs about 50 ms, and `loadConfig` runs at every start. */
export function mcpPackage(): McpPackage {
  cached ??= createRequire(import.meta.url)("@lykos/mcp") as McpPackage;
  return cached;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function unknownKey(entry: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(entry).find((key) => !allowed.includes(key));
}

/** The entry as a server or an override, or a throw that names the key and the file. */
function readEntry(name: string, raw: unknown, where: string): { server: McpServerConfig } | { override: McpServerOverride } {
  const refuse = (problem: string): never => {
    throw new Error(`lykos config: mcp_servers.${name}: ${problem}${where}`);
  };
  const mcp = mcpPackage();
  const overrides = isRecord(raw) && mcp.isMcpServerOverride(raw) && Object.keys(raw).length > 0;
  const misspelled = overrides ? unknownKey(raw, SHARED_KEYS) : undefined;
  if (misspelled !== undefined) refuse(`unknown key "${misspelled}" (without a command or url an entry may set: ${SHARED_KEYS.join(", ")})`);
  // The shared validator checks a whole entry, so an override is checked with a command it does not have.
  const checked = mcp.validateMcpServerConfig(name, overrides ? { ...raw, command: "-" } : raw);
  if (checked.kind === "invalid") throw new Error(`lykos config: mcp_servers: ${checked.error}${where}`);
  if (overrides) return { override: raw as McpServerOverride };
  const allowed = checked.kind === "stdio" ? STDIO_KEYS : HTTP_KEYS;
  const extra = unknownKey(checked.config, allowed);
  if (extra !== undefined) refuse(`unknown key "${extra}" (allowed: ${allowed.join(", ")})`);
  const oauth = isRecord(checked.config.oauth) ? unknownKey(checked.config.oauth, OAUTH_KEYS) : undefined;
  if (oauth !== undefined) refuse(`unknown key "${oauth}" in oauth (allowed: ${OAUTH_KEYS.join(", ")})`);
  return { server: checked.config };
}

/** Keeps `value` as it is where the engine would fill in `$NAME` or run a leading `!command`. */
const literal = (value: string): string => value.replaceAll("$", "$$$$").replace(/^!/, "$!");

/** ACP's `[{name, value}]` as the map a config entry has, each value literal. */
function literalPairs(list: unknown, what: string): Record<string, string> {
  if (list === undefined) return {};
  if (!Array.isArray(list)) throw new Error(`${what} must be a list of {name, value}`);
  const pairs = list.map((item: unknown): [string, string] => {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.value !== "string") throw new Error(`${what} must be a list of {name, value}`);
    return [item.name, literal(item.value)];
  });
  return Object.fromEntries(pairs);
}

/**
 * The servers an ACP client names in `mcpServers`, as config entries. ACP lets a server have any name; a tool name
 * does not, so other characters become `_`. Throws on an entry that is wrong, and on two that end up with one name.
 */
export function mcpServersFromAcp(list: unknown): Record<string, McpServerConfig> {
  if (list === undefined || list === null) return {};
  if (!Array.isArray(list)) throw new Error("mcpServers must be a list");
  const servers: Record<string, McpServerConfig> = {};
  const prefixes = new Set<string>();
  for (const raw of list as unknown[]) {
    if (!isRecord(raw) || typeof raw.name !== "string" || raw.name === "") throw new Error("mcpServers: every server needs a name");
    const name = raw.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const entry =
      "url" in raw
        ? { type: raw.type, url: raw.url, headers: literalPairs(raw.headers, `mcpServers: ${raw.name}: headers`) }
        : { ...(raw.type !== undefined ? { type: raw.type } : {}), command: raw.command, args: raw.args ?? [], env: literalPairs(raw.env, `mcpServers: ${raw.name}: env`) };
    const checked = mcpPackage().validateMcpServerConfig(name, entry);
    if (checked.kind === "invalid") throw new Error(`mcpServers: ${checked.error}`);
    const prefix = mcpPackage().mcpNamespace(name);
    if (prefixes.has(prefix)) throw new Error(`mcpServers: two servers would both name their tools ${prefix}__*; rename one`);
    prefixes.add(prefix);
    servers[name] = checked.config;
  }
  return servers;
}

/** The servers of a `session.start`, each checked like a config entry. Throws on one that is wrong. */
export function checkedMcpServers(servers: unknown): Record<string, McpServerConfig> {
  if (!isRecord(servers)) throw new Error("mcpServers must be a map of servers by name");
  return Object.fromEntries(
    Object.entries(servers).map(([name, raw]): [string, McpServerConfig] => {
      const entry = readEntry(name, raw, "");
      if ("override" in entry) throw new Error(`mcpServers.${name}: needs a command or a url`);
      return [name, entry.server];
    }),
  );
}

/** `declared` with the client's servers over it: a declared server whose tools would have the same names gives way. */
export function withClientMcpServers(
  declared: Readonly<Record<string, DeclaredMcpServer>>,
  client: Readonly<Record<string, McpServerConfig>>,
): Record<string, DeclaredMcpServer> {
  const names = Object.keys(client);
  if (names.length === 0) return { ...declared };
  const taken = new Set(names.map((name) => mcpPackage().mcpNamespace(name)));
  return {
    ...Object.fromEntries(Object.entries(declared).filter(([name]) => !taken.has(mcpPackage().mcpNamespace(name)))),
    ...Object.fromEntries(names.map((name) => [name, { config: client[name]!, source: "the ACP client" }])),
  };
}

/** The servers `layers` declare, lowest layer first. Throws on an entry that is wrong, naming its file. */
export function resolveMcpServers(layers: readonly ConfigLayer[]): Record<string, DeclaredMcpServer> {
  const servers: Record<string, DeclaredMcpServer> = {};
  for (const layer of layers) {
    const where = layer.path !== undefined ? ` in ${layer.path}` : ` in the ${layer.name} layer`;
    for (const [name, raw] of Object.entries(layer.value.mcp_servers ?? {})) {
      const entry = readEntry(name, raw, where);
      if ("server" in entry) {
        servers[name] = { config: entry.server, source: layer.path ?? layer.name };
        continue;
      }
      // A project may switch off a server only some of its users have.
      const lower = servers[name];
      if (lower !== undefined) servers[name] = { ...lower, config: { ...lower.config, ...entry.override } };
    }
  }
  const byPrefix = new Map<string, string>();
  for (const name of Object.keys(servers)) {
    const prefix = mcpPackage().mcpNamespace(name);
    const other = byPrefix.get(prefix);
    if (other !== undefined) throw new Error(`lykos config: mcp_servers: "${other}" (${servers[other]!.source}) and "${name}" (${servers[name]!.source}) both name their tools ${prefix}__*; rename one`);
    byPrefix.set(prefix, name);
  }
  return servers;
}
