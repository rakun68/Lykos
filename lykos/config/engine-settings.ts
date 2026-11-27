// P23 (#66, T298, ADR-0065 decision 8): `config.yaml` is the only settings file.
//
// `ConfigYamlSettingsStorage` implements the engine's `SettingsStorage` over
// `~/.lykos/config.yaml` (global scope) and `<cwd>/.lykos/config.yaml` (project
// scope), feeding `SettingsManager.fromStorage()` so the engine never reads or
// writes `settings.json`, `mcp.json`, or `keybindings.json`.
//
// Where Lykos already owns a key (`models.default`, `compaction.*`, `retry.*`),
// Lykos's key is the only one and maps bidirectionally to the engine setting.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { SettingsManager } from "@lykos/coding-agent";
import { readYamlObjectFile } from "./yaml-file.js";

type Settings = ReturnType<SettingsManager["getGlobalSettings"]>;
type SettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];
type SettingsScope = Parameters<SettingsStorage["withLock"]>[0];

const require = createRequire(import.meta.url);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function splitModelSpec(spec: string): { provider?: string; model?: string } {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return { model: spec };
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

/**
 * Translate one `config.yaml` layer object into the engine's `Settings` shape.
 * Overlapping Lykos keys (`models.default`, `compaction.*`, `retry.*`) win and
 * map directly to the engine fields.
 */
export function configYamlToEngineSettings(raw: Record<string, unknown>): Settings {
  const out: Record<string, unknown> = {};

  // 1. Model selection (Lykos `models.default` wins)
  const models = isRecord(raw.models) ? raw.models : undefined;
  const defaultSpec = asString(models?.default);
  if (defaultSpec) {
    const { provider, model } = splitModelSpec(defaultSpec);
    if (provider) out.defaultProvider = provider;
    if (model) out.defaultModel = model;
  }

  // 2. Compaction (Lykos `compaction.*` wins)
  const compaction = isRecord(raw.compaction) ? raw.compaction : undefined;
  if (compaction) {
    const c: Record<string, unknown> = {};
    if (asBoolean(compaction.enabled) !== undefined) c.enabled = compaction.enabled;
    if (asNumber(compaction.reserve_tokens) !== undefined) c.reserveTokens = compaction.reserve_tokens;
    if (asNumber(compaction.keep_recent_tokens) !== undefined) c.keepRecentTokens = compaction.keep_recent_tokens;
    if (isRecord(compaction.model_overrides)) {
      const overrides: Record<string, Record<string, number>> = {};
      for (const [k, v] of Object.entries(compaction.model_overrides)) {
        if (!isRecord(v)) continue;
        const entry: Record<string, number> = {};
        if (asNumber(v.reserve_tokens) !== undefined) entry.reserveTokens = v.reserve_tokens as number;
        if (asNumber(v.keep_recent_tokens) !== undefined) entry.keepRecentTokens = v.keep_recent_tokens as number;
        if (Object.keys(entry).length > 0) overrides[k] = entry;
      }
      if (Object.keys(overrides).length > 0) c.modelOverrides = overrides;
    }
    if (Object.keys(c).length > 0) out.compaction = c;
  }

  // 3. Retry (Lykos `retry.*` wins)
  const retry = isRecord(raw.retry) ? raw.retry : undefined;
  if (retry) {
    const r: Record<string, unknown> = {};
    if (asBoolean(retry.enabled) !== undefined) r.enabled = retry.enabled;
    if (asNumber(retry.max_retries) !== undefined) r.maxRetries = retry.max_retries;
    if (asNumber(retry.base_delay_ms) !== undefined) r.baseDelayMs = retry.base_delay_ms;
    if (asNumber(retry.max_agent_delay_ms) !== undefined) r.maxAgentDelayMs = retry.max_agent_delay_ms;
    if (isRecord(retry.provider)) {
      const p: Record<string, unknown> = {};
      if (asNumber(retry.provider.timeout_ms) !== undefined) p.timeoutMs = retry.provider.timeout_ms;
      if (asNumber(retry.provider.max_retries) !== undefined) p.maxRetries = retry.provider.max_retries;
      if (asNumber(retry.provider.max_retry_delay_ms) !== undefined) p.maxRetryDelayMs = retry.provider.max_retry_delay_ms;
      if (Object.keys(p).length > 0) r.provider = p;
    }
    if (Object.keys(r).length > 0) out.retry = r;
  }

  // 4. Engine-specific groups (`engine.*`)
  const engine = isRecord(raw.engine) ? raw.engine : undefined;
  if (engine) {
    if (asString(engine.thinking_level)) out.defaultThinkingLevel = engine.thinking_level;
    if (isRecord(engine.model_thinking_levels)) out.modelThinkingLevels = { ...engine.model_thinking_levels };
    if (isRecord(engine.thinking_budgets)) out.thinkingBudgets = { ...engine.thinking_budgets };
    if (asString(engine.transport)) out.transport = engine.transport;
    if (Array.isArray(engine.enabled_models)) out.enabledModels = [...engine.enabled_models];
    if (asString(engine.shell_path)) out.shellPath = engine.shell_path;
    if (typeof engine.shell_command_prefix === "string") out.shellCommandPrefix = engine.shell_command_prefix;
    if (asString(engine.steering_mode)) out.steeringMode = engine.steering_mode;
    if (asString(engine.follow_up_mode)) out.followUpMode = engine.follow_up_mode;
    if (asString(engine.cache_warming)) out.cacheWarming = engine.cache_warming;
    if (asString(engine.device_id)) out.deviceId = engine.device_id;
    if (
      (typeof engine.http_idle_timeout_ms === "number" && Number.isFinite(engine.http_idle_timeout_ms)) ||
      engine.http_idle_timeout_ms === "disabled"
    ) {
      out.httpIdleTimeoutMs = engine.http_idle_timeout_ms;
    }

    if (isRecord(engine.branch_summary)) {
      const bs: Record<string, unknown> = {};
      if (asNumber(engine.branch_summary.reserve_tokens) !== undefined) bs.reserveTokens = engine.branch_summary.reserve_tokens;
      if (asBoolean(engine.branch_summary.skip_prompt) !== undefined) bs.skipPrompt = engine.branch_summary.skip_prompt;
      if (Object.keys(bs).length > 0) out.branchSummary = bs;
    }

    if (isRecord(engine.images)) {
      const im: Record<string, unknown> = {};
      if (asBoolean(engine.images.auto_resize) !== undefined) im.autoResize = engine.images.auto_resize;
      if (asBoolean(engine.images.block_images) !== undefined) im.blockImages = engine.images.block_images;
      if (Object.keys(im).length > 0) out.images = im;
    }

    if (isRecord(engine.terminal)) {
      const t: Record<string, unknown> = {};
      if (asBoolean(engine.terminal.show_images) !== undefined) t.showImages = engine.terminal.show_images;
      if (asNumber(engine.terminal.image_width_cells) !== undefined) t.imageWidthCells = engine.terminal.image_width_cells;
      if (asBoolean(engine.terminal.clear_on_shrink) !== undefined) t.clearOnShrink = engine.terminal.clear_on_shrink;
      if (asBoolean(engine.terminal.show_terminal_progress) !== undefined) t.showTerminalProgress = engine.terminal.show_terminal_progress;
      if (engine.terminal.hyperlinks != null) t.hyperlinks = engine.terminal.hyperlinks;
      if (engine.terminal.images != null) t.images = engine.terminal.images;
      if (engine.terminal.true_color != null) t.trueColor = engine.terminal.true_color;
      if (Object.keys(t).length > 0) out.terminal = t;
    }

    if (isRecord(engine.markdown)) {
      const md: Record<string, unknown> = {};
      if (typeof engine.markdown.code_block_indent === "string") md.codeBlockIndent = engine.markdown.code_block_indent;
      if (asString(engine.markdown.mermaid)) md.mermaid = engine.markdown.mermaid;
      if (Object.keys(md).length > 0) out.markdown = md;
    }

    if (isRecord(engine.notices)) {
      const n: Record<string, unknown> = {};
      if (asBoolean(engine.notices.cache_misses) !== undefined) n.cacheMisses = engine.notices.cache_misses;
      if (asBoolean(engine.notices.cache_warming) !== undefined) n.cacheWarming = engine.notices.cache_warming;
      if (asBoolean(engine.notices.compaction_costs) !== undefined) n.compactionCosts = engine.notices.compaction_costs;
      if (asBoolean(engine.notices.reasoning_drops) !== undefined) n.reasoningDrops = engine.notices.reasoning_drops;
      if (Object.keys(n).length > 0) out.notices = n;
    }

    if (isRecord(engine.codemode)) {
      const cm: Record<string, unknown> = {};
      if (asString(engine.codemode.mode)) cm.mode = engine.codemode.mode;
      if (asNumber(engine.codemode.inline_budget) !== undefined) cm.inlineBudget = engine.codemode.inline_budget;
      if (Object.keys(cm).length > 0) out.codemode = cm;
    }
  }

  return out as Settings;
}

function ensureSection(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!isRecord(obj[key])) obj[key] = {};
  return obj[key] as Record<string, unknown>;
}

/**
 * Apply engine `Settings` runtime changes back onto a `config.yaml` layer object,
 * preserving all unrelated Lykos keys in that layer.
 */
export function applyEngineSettingsToConfigYaml(
  existing: Record<string, unknown>,
  prev: Settings,
  next: Settings,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing };

  // Model changes -> `models.default`
  if (next.defaultProvider !== prev.defaultProvider || next.defaultModel !== prev.defaultModel) {
    const models = ensureSection(out, "models");
    if (next.defaultProvider && next.defaultModel) {
      models.default = `${next.defaultProvider}/${next.defaultModel}`;
    } else if (next.defaultModel) {
      models.default = next.defaultModel;
    }
  }

  // Compaction changes -> `compaction.*`
  if (JSON.stringify(next.compaction) !== JSON.stringify(prev.compaction)) {
    if (!next.compaction) {
      if (isRecord(out.compaction)) {
        delete out.compaction.enabled;
        delete out.compaction.reserve_tokens;
        delete out.compaction.keep_recent_tokens;
        delete out.compaction.model_overrides;
      }
    } else {
      const c = ensureSection(out, "compaction");
      if (next.compaction.enabled !== undefined) c.enabled = next.compaction.enabled;
      else delete c.enabled;
      if (next.compaction.reserveTokens !== undefined) c.reserve_tokens = next.compaction.reserveTokens;
      else delete c.reserve_tokens;
      if (next.compaction.keepRecentTokens !== undefined) c.keep_recent_tokens = next.compaction.keepRecentTokens;
      else delete c.keep_recent_tokens;
      if (next.compaction.modelOverrides !== undefined) {
        const overrides: Record<string, Record<string, number>> = {};
        for (const [k, v] of Object.entries(next.compaction.modelOverrides)) {
          const entry: Record<string, number> = {};
          if (v.reserveTokens !== undefined) entry.reserve_tokens = v.reserveTokens;
          if (v.keepRecentTokens !== undefined) entry.keep_recent_tokens = v.keepRecentTokens;
          if (Object.keys(entry).length > 0) overrides[k] = entry;
        }
        if (Object.keys(overrides).length > 0) c.model_overrides = overrides;
        else delete c.model_overrides;
      } else {
        delete c.model_overrides;
      }
    }
  }

  // Retry changes -> `retry.*`
  if (JSON.stringify(next.retry) !== JSON.stringify(prev.retry)) {
    if (!next.retry) {
      delete out.retry;
    } else {
      const r = ensureSection(out, "retry");
      if (next.retry.enabled !== undefined) r.enabled = next.retry.enabled;
      else delete r.enabled;
      if (next.retry.maxRetries !== undefined) r.max_retries = next.retry.maxRetries;
      else delete r.max_retries;
      if (next.retry.baseDelayMs !== undefined) r.base_delay_ms = next.retry.baseDelayMs;
      else delete r.base_delay_ms;
      if (next.retry.maxAgentDelayMs !== undefined) r.max_agent_delay_ms = next.retry.maxAgentDelayMs;
      else delete r.max_agent_delay_ms;
      if (next.retry.provider) {
        const p = ensureSection(r, "provider");
        if (next.retry.provider.timeoutMs !== undefined) p.timeout_ms = next.retry.provider.timeoutMs;
        else delete p.timeout_ms;
        if (next.retry.provider.maxRetries !== undefined) p.max_retries = next.retry.provider.maxRetries;
        else delete p.max_retries;
        if (next.retry.provider.maxRetryDelayMs !== undefined) p.max_retry_delay_ms = next.retry.provider.maxRetryDelayMs;
        else delete p.max_retry_delay_ms;
      } else {
        delete r.provider;
      }
    }
  }

  // Engine-specific scalar fields -> `engine.*`
  const scalarMap: Array<[keyof Settings, string]> = [
    ["defaultThinkingLevel", "thinking_level"],
    ["modelThinkingLevels", "model_thinking_levels"],
    ["thinkingBudgets", "thinking_budgets"],
    ["transport", "transport"],
    ["enabledModels", "enabled_models"],
    ["shellPath", "shell_path"],
    ["shellCommandPrefix", "shell_command_prefix"],
    ["steeringMode", "steering_mode"],
    ["followUpMode", "follow_up_mode"],
    ["cacheWarming", "cache_warming"],
    ["deviceId", "device_id"],
    ["httpIdleTimeoutMs", "http_idle_timeout_ms"],
  ];
  for (const [engineKey, yamlKey] of scalarMap) {
    if (JSON.stringify(next[engineKey]) !== JSON.stringify(prev[engineKey])) {
      const engine = ensureSection(out, "engine");
      if (next[engineKey] === undefined) delete engine[yamlKey];
      else engine[yamlKey] = next[engineKey];
    }
  }

  // Nested engine groups
  if (JSON.stringify(next.branchSummary) !== JSON.stringify(prev.branchSummary)) {
    const engine = ensureSection(out, "engine");
    if (!next.branchSummary) {
      delete engine.branch_summary;
    } else {
      const bs = ensureSection(engine, "branch_summary");
      if (next.branchSummary.reserveTokens !== undefined) bs.reserve_tokens = next.branchSummary.reserveTokens;
      else delete bs.reserve_tokens;
      if (next.branchSummary.skipPrompt !== undefined) bs.skip_prompt = next.branchSummary.skipPrompt;
      else delete bs.skip_prompt;
    }
  }
  if (JSON.stringify(next.images) !== JSON.stringify(prev.images)) {
    const engine = ensureSection(out, "engine");
    if (!next.images) {
      delete engine.images;
    } else {
      const im = ensureSection(engine, "images");
      if (next.images.autoResize !== undefined) im.auto_resize = next.images.autoResize;
      else delete im.auto_resize;
      if (next.images.blockImages !== undefined) im.block_images = next.images.blockImages;
      else delete im.block_images;
    }
  }
  if (JSON.stringify(next.terminal) !== JSON.stringify(prev.terminal)) {
    const engine = ensureSection(out, "engine");
    if (!next.terminal) {
      delete engine.terminal;
    } else {
      const t = ensureSection(engine, "terminal");
      if (next.terminal.showImages !== undefined) t.show_images = next.terminal.showImages;
      else delete t.show_images;
      if (next.terminal.imageWidthCells !== undefined) t.image_width_cells = next.terminal.imageWidthCells;
      else delete t.image_width_cells;
      if (next.terminal.clearOnShrink !== undefined) t.clear_on_shrink = next.terminal.clearOnShrink;
      else delete t.clear_on_shrink;
      if (next.terminal.showTerminalProgress !== undefined) t.show_terminal_progress = next.terminal.showTerminalProgress;
      else delete t.show_terminal_progress;
      if (next.terminal.hyperlinks !== undefined) t.hyperlinks = next.terminal.hyperlinks;
      else delete t.hyperlinks;
      if (next.terminal.images !== undefined) t.images = next.terminal.images;
      else delete t.images;
      if (next.terminal.trueColor !== undefined) t.true_color = next.terminal.trueColor;
      else delete t.true_color;
    }
  }
  if (JSON.stringify(next.markdown) !== JSON.stringify(prev.markdown)) {
    const engine = ensureSection(out, "engine");
    if (!next.markdown) {
      delete engine.markdown;
    } else {
      const md = ensureSection(engine, "markdown");
      if (next.markdown.codeBlockIndent !== undefined) md.code_block_indent = next.markdown.codeBlockIndent;
      else delete md.code_block_indent;
      if (next.markdown.mermaid !== undefined) md.mermaid = next.markdown.mermaid;
      else delete md.mermaid;
    }
  }
  if (JSON.stringify(next.notices) !== JSON.stringify(prev.notices)) {
    const engine = ensureSection(out, "engine");
    if (!next.notices) {
      delete engine.notices;
    } else {
      const n = ensureSection(engine, "notices");
      if (next.notices.cacheMisses !== undefined) n.cache_misses = next.notices.cacheMisses;
      else delete n.cache_misses;
      if (next.notices.cacheWarming !== undefined) n.cache_warming = next.notices.cacheWarming;
      else delete n.cache_warming;
      if (next.notices.compactionCosts !== undefined) n.compaction_costs = next.notices.compactionCosts;
      else delete n.compaction_costs;
      if (next.notices.reasoningDrops !== undefined) n.reasoning_drops = next.notices.reasoningDrops;
      else delete n.reasoning_drops;
    }
  }
  if (JSON.stringify(next.codemode) !== JSON.stringify(prev.codemode)) {
    const engine = ensureSection(out, "engine");
    if (!next.codemode) {
      delete engine.codemode;
    } else {
      const cm = ensureSection(engine, "codemode");
      if (next.codemode.mode !== undefined) cm.mode = next.codemode.mode;
      else delete cm.mode;
      if (next.codemode.inlineBudget !== undefined) cm.inline_budget = next.codemode.inlineBudget;
      else delete cm.inline_budget;
    }
  }

  return out;
}

export interface ConfigYamlSettingsStorageOptions {
  cwd: string;
  globalDir: string;
  projectTrusted?: boolean;
}

/**
 * `SettingsStorage` backed strictly by `~/.lykos/config.yaml` (global) and
 * `<cwd>/.lykos/config.yaml` (project). Never reads or writes `settings.json`.
 */
export class ConfigYamlSettingsStorage implements SettingsStorage {
  private readonly globalConfigPath: string;
  private readonly projectConfigPath: string;
  private readonly projectTrusted: boolean;

  constructor(opts: ConfigYamlSettingsStorageOptions) {
    this.globalConfigPath = join(resolve(opts.globalDir), "config.yaml");
    this.projectConfigPath = join(resolve(opts.cwd), ".lykos", "config.yaml");
    this.projectTrusted = opts.projectTrusted ?? true;
  }

  withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
    if (scope === "project" && !this.projectTrusted) {
      fn(undefined);
      return;
    }
    const filePath = scope === "global" ? this.globalConfigPath : this.projectConfigPath;
    const dir = dirname(filePath);
    let release: (() => void) | undefined;
    try {
      if (existsSync(dir)) {
        const lockfile = require("proper-lockfile") as typeof import("proper-lockfile");
        release = lockfile.lockSync(dir, { realpath: false });
      }
    } catch {
      // Directory does not exist yet or lock cannot be acquired; proceed best-effort.
    }
    try {
      const raw = existsSync(filePath) ? readYamlObjectFile(filePath) : {};
      const prevSettings = configYamlToEngineSettings(raw);
      const current = Object.keys(prevSettings).length > 0 ? JSON.stringify(prevSettings) : undefined;
      const next = fn(current);
      if (next !== undefined && next !== current) {
        const nextSettings = JSON.parse(next) as Settings;
        const updatedYaml = applyEngineSettingsToConfigYaml(raw, prevSettings, nextSettings);
        const { stringify } = require("yaml") as typeof import("yaml");
        mkdirSync(dir, { recursive: true });
        writeFileSync(filePath, stringify(updatedYaml), "utf8");
      }
    } finally {
      release?.();
    }
  }
}

/** Build a `SettingsManager` backed solely by Lykos's `config.yaml` layers. */
export function createEngineSettingsManager(opts: ConfigYamlSettingsStorageOptions): SettingsManager {
  const storage = new ConfigYamlSettingsStorage(opts);
  return SettingsManager.fromStorage(storage);
}
