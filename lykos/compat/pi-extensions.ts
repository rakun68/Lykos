// Compatibility layer for Pi community extensions (ADR-0065 decision 6).
//
// This is the ONE module in Lykos allowed to name Pi:
//   1. Registers the `"pi"` package.json manifest key alongside `"lykos"`, so
//      community extensions that declare `"pi": { "extensions": [...] }` load
//      unchanged.
//   2. Registers loader import aliases for `@earendil-works/pi-*` and
//      `@mariozechner/pi-*` pointing at Lykos's own `@lykos/*` entrypoints.

import type { ExtensionAliasTargets } from "@lykos/coding-agent";

export const PI_MANIFEST_KEY = "pi";
export const PI_PACKAGE_KEYWORD = "pi-package";
/** Upstream npm package names that remain published under their original Pi names. */
export const UPSTREAM_CACHE_OPTIMIZER_PACKAGE = "pi-cache-optimizer";
export const UPSTREAM_HASHLINE_EDIT_PACKAGE = "pi-hashline-edit";
export const UPSTREAM_SUBAGENTS_PACKAGE = "pi-subagents";
/** Original Pi wire tokens embedded in third-party `pi-subagents@0.19.0` tool descriptions. */
export const UPSTREAM_PI_NAME = "pi";
export const UPSTREAM_PI_DIR = ".pi";
export const UPSTREAM_PI_USER_AGENT_DIR = "~/.pi/agent";
/** Retired Lykos-owned host directory, named only to migrate existing installations. */
export const LEGACY_HOST_DIRECTORY = "pi-host";
/** OpenAI Codex OAuth allowlisted client originator. */
export const UPSTREAM_CODEX_ORIGINATOR = "pi";
/** Existing configuration can still request the engine compaction strategy by its old name. */
export const LEGACY_CONTEXT_STRATEGY = "pi";
/** Stored ledger values kept under their original Pi spellings so existing ledgers stay comparable (no backfill). */
export const LEGACY_COMPACTION_TRIGGER_THRESHOLD = "pi-threshold" as const;
export const LEGACY_COMPACTION_TRIGGER_OVERFLOW = "pi-overflow" as const;
export const LEGACY_PREFIX_FINGERPRINT_SOURCE = "pi_delegate_mcp_worker_host_state" as const;

let installation: Promise<void> | undefined;

export function piExtensionImportAliases(targets: ExtensionAliasTargets): Record<string, string> {
  return {
    "@earendil-works/pi-coding-agent/interactive": targets.codingAgentInteractive,
    "@earendil-works/pi-coding-agent": targets.codingAgent,
    "@earendil-works/pi-agent-core": targets.agentCore,
    "@earendil-works/pi-tui": targets.tui,
    "@earendil-works/pi-ai/providers/all": targets.aiProviders,
    "@earendil-works/pi-ai/compat": targets.aiCompat,
    "@earendil-works/pi-ai/models": targets.aiModels,
    "@earendil-works/pi-ai/oauth": targets.aiOauth,
    "@earendil-works/pi-ai": targets.aiCompat,
    "@mariozechner/pi-coding-agent/interactive": targets.codingAgentInteractive,
    "@mariozechner/pi-coding-agent": targets.codingAgent,
    "@mariozechner/pi-agent-core": targets.agentCore,
    "@mariozechner/pi-tui": targets.tui,
    "@mariozechner/pi-ai/providers/all": targets.aiProviders,
    "@mariozechner/pi-ai/compat": targets.aiCompat,
    "@mariozechner/pi-ai/models": targets.aiModels,
    "@mariozechner/pi-ai/oauth": targets.aiOauth,
    "@mariozechner/pi-ai": targets.aiCompat,
  };
}

/**
 * Install Pi community extension compatibility into the forked engine loader
 * and manifest reader. Safe to call more than once (idempotent).
 */
export function installPiExtensionCompat(): Promise<void> {
  // Config and ledger code also import the constants above without starting a session.
  installation ??= import("@lykos/coding-agent").then(({ registerExtraManifestKeys, registerExtensionImportAliasProvider }) => {
    registerExtraManifestKeys([PI_MANIFEST_KEY]);
    registerExtensionImportAliasProvider(piExtensionImportAliases);
  });
  return installation;
}
