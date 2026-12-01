// Model runtime factory.
//
// The single place in Lykos that constructs Engine's ModelRuntime. Both the
// one-shot standalone path (session.ts) and the interactive loop
// (interactive.ts) boot through this factory, providing one seam to inject
// Lykos's credential store (ticket 02), the providers Lykos implements
// (ticket 04), and credential rotation around `streamSimple` (ticket 05).

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { azureProvider } from "@lykos/ai/providers/azure";
import { deepseekProvider } from "@lykos/ai/providers/deepseek";
import type { ModelsStore } from "@lykos/ai";
import { type CreateModelRuntimeOptions, FileModelsStore, ModelRuntime } from "@lykos/coding-agent";
import { lykosHomeDir } from "../config/home.js";
import type { ProvidersConfig } from "../config/types.js";
import { defaultCredentialDbPath } from "../credentials/db.js";
import { LykosCredentialStore } from "../credentials/engine-store.js";
import { type RotationEvent, wrapStreamWithRotation } from "../credentials/rotate.js";
import { type BuiltinLoginOptions, registerBuiltinLogins } from "../providers/builtin-logins/register.js";
import { googleCcaProviders } from "../providers/google-cca/register.js";
import { loginProviders } from "../providers/logins.js";
import type { LykosEventSink } from "../extensions/api.js";

export type CredentialStore = NonNullable<CreateModelRuntimeOptions["credentials"]>;
export type Provider = Parameters<ModelRuntime["registerNativeProvider"]>[0];
/** Engine's `ProviderConfigInput`, derived because it is not exported by name. */
export type ProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];

export interface LykosModelRuntimeOptions {
  /** Generated models.json path; omitted when no provider config was written. */
  modelsPath?: string;
  /**
   * Credential store to hand Engine. Omitted = Lykos's own store (ticket 02,
   * ADR-0025). Engine never falls back to `auth.json` once a store is passed.
   * Rotation wraps the runtime only when the store is a `LykosCredentialStore`.
   */
  credentials?: CredentialStore;
  /** Native providers to register once, after creation. */
  nativeProviders?: readonly Provider[];
  /**
   * Providers Lykos implements itself, registered through `registerProvider`
   * after creation (ticket 04). Omitted = `googleCcaProviders()`, the Cloud
   * Code Assist stream and Google logins. Pass `{}` to register none.
   */
  providers?: Record<string, ProviderConfigInput>;
  /**
   * Lykos's own login and refresh for Engine's builtins: `anthropic`, `openai-codex`,
   * `github-copilot`, `openrouter`, `kimi-coding` and `xai` (tickets 15 & 16):
   * the injectable deps (fetch, URLs, ports). Always registered; Engine's stream
   * and `toAuth` stay in charge.
   */
  builtinLogins?: BuiltinLoginOptions;
  /**
   * Session id for selection outside a stream call. Inside `streamSimple`
   * the session id Engine passes in `options.sessionId` wins (ticket 05).
   */
  sessionId?: string;
  /** Credential db path. Omitted = `defaultCredentialDbPath()` (`LYKOS_CREDENTIALS_DB` or `~/.lykos/credentials.db`). */
  credentialDbPath?: string;
  /**
   * `config.providers`, read for `providers.<id>.fallbackToApiKey` (ADR-0026).
   * Omitted = no provider falls back from OAuth to an API key.
   */
  providerConfig?: ProvidersConfig;
  /** Called on each credential rotation (ticket 06 renders it). Labels only, never a secret. */
  onRotation?: (event: RotationEvent) => void;
}

/**
 * The late-bound receiver for a runtime's rotation callback (ticket 06).
 *
 * The runtime is built before `boot()` creates the session's extension event
 * sink, and before a TUI surface exists, so the callback handed to
 * `createLykosModelRuntime` is this relay's `emit`; the sink and the surface
 * subscribe once they exist. A listener that throws never disturbs rotation.
 */
export class RotationRelay {
  private readonly listeners = new Set<(event: RotationEvent) => void>();

  readonly emit = (event: RotationEvent): void => {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A notice or an extension failing must not fail the request that rotated.
      }
    }
  };

  /** Subscribe; returns the unsubscribe. */
  on(listener: (event: RotationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** Fire `credential_rotated` on the session's Lykos event sink for every rotation the relay carries. */
export function forwardRotationsToSink(relay: RotationRelay, sink: LykosEventSink): () => void {
  return relay.on((event) =>
    sink.emit("credential_rotated", {
      provider: event.provider,
      from: event.fromLabel,
      to: event.toLabel,
      reason: event.reason,
    }),
  );
}

/** Keep existing provider and model selections usable without changing their stored IDs. */
function registerLegacyCatalogNames(runtime: ModelRuntime): void {
  const azure = azureProvider();
  const legacyAzure = "azure-openai-responses";
  const azureModels = azure.getModels().map((model) => ({ ...model, provider: legacyAzure }));
  runtime.registerNativeProvider({
    ...azure,
    id: legacyAzure,
    getModels: () => azureModels,
    getAllModels: () => azureModels,
  });

  const deepseek = deepseekProvider();
  const models = deepseek.getModels();
  const flash = models.find((model) => model.id === "deepseek-flash");
  const legacyFlash = "deepseek-v4-flash";
  if (flash && !models.some((model) => model.id === legacyFlash)) {
    // DeepSeek still accepts this wire ID and routes it to Flash.
    // https://api-docs.deepseek.com/quick_start/pricing/
    const alias = { ...flash, id: legacyFlash };
    runtime.registerNativeProvider({
      ...deepseek,
      getModels: () => [...deepseek.getModels(), alias],
      getAllModels: () => [...(deepseek.getAllModels?.() ?? deepseek.getModels()), alias],
    });
  }
}

function projectModelsStore(projectPath: string, homePath: string): ModelsStore {
  const project = new FileModelsStore(projectPath);
  const home = new FileModelsStore(homePath);
  // A refresh that discards a provider's cache should not bring back an older entry during this session.
  const deleted = new Set<string>();
  return {
    async read(provider, options) {
      const entry = await project.read(provider, options);
      return entry ?? (deleted.has(provider) ? undefined : home.read(provider, options));
    },
    write: (provider, entry, options) => project.write(provider, entry, options),
    async delete(provider, options) {
      await project.delete(provider, options);
      deleted.add(provider);
    },
  };
}

/** The only place in Lykos that builds Engine's model runtime. */
export async function createLykosModelRuntime(opts: LykosModelRuntimeOptions = {}): Promise<ModelRuntime> {
  const providerConfig = opts.providerConfig;
  const credentials =
    opts.credentials ??
    new LykosCredentialStore({
      dbPath: opts.credentialDbPath ?? defaultCredentialDbPath(),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      fallbackToApiKey: (provider) => providerConfig?.[provider]?.fallbackToApiKey === true,
    });
  // The YAML translator supplies per-project provider settings. Keep an existing
  // project catalog usable, and otherwise use the catalog in the user home.
  const storeFile = "models-store.json";
  const projectStore = opts.modelsPath === undefined ? undefined : join(dirname(opts.modelsPath), storeFile);
  const homeStore = join(lykosHomeDir(), storeFile);
  const runtime = await ModelRuntime.create({
    modelsPath: opts.modelsPath ?? null,
    modelsStorePath: homeStore,
    ...(projectStore && existsSync(projectStore) ? { modelsStore: projectModelsStore(projectStore, homeStore) } : {}),
    credentials,
  });

  if (opts.providers === undefined) registerLegacyCatalogNames(runtime);

  const defaultProviders = () => ({
    ...googleCcaProviders(),
    ...loginProviders({ runtime: () => runtime }),
  });

  for (const [id, config] of Object.entries(opts.providers ?? defaultProviders())) {
    runtime.registerProvider(id, config);
  }

  // Ticket 15, plan D1: replace only login and refresh on these three builtins.
  registerBuiltinLogins(runtime, opts.builtinLogins);

  if (opts.nativeProviders !== undefined) {
    for (const provider of opts.nativeProviders) {
      runtime.registerNativeProvider(provider);
    }
  }

  if (credentials instanceof LykosCredentialStore) {
    wrapStreamWithRotation(runtime, credentials, opts.onRotation !== undefined ? { onRotation: opts.onRotation } : {});
  }

  return runtime;
}
