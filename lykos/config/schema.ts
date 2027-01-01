/**
 * What each key of a `config.yaml` may hold. A misspelt key or a value of the wrong type is refused with the key and
 * the file named: ignored, `per_day_usd: $5` would be no cap at all and `containment: {netwrk: none}` an open network.
 *
 * `seal`, `mcp`, `tui`, `delegation`, `jobs`, `engine.codemode` and `path_rules` have checks of their own in
 * `load.ts`, and `self_compact` in `loop/self-compact.ts`: here they are known names and no more.
 */
import { CONTAINMENT_LEVELS } from "../containment/request.js";
import { ON_EXCEED_VALUES, type ConfigFile, type ConfigLayer, type ThinkingLevel } from "./types.js";

interface Rule {
  /** What the key takes, as the error says it. */
  takes: string;
  ok: (value: unknown) => boolean;
}
type Section = { readonly [key: string]: Rule | Section };

const isText = (v: unknown): v is string => typeof v === "string";
const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const bool: Rule = { takes: "true or false", ok: (v) => typeof v === "boolean" };
const text: Rule = { takes: "text", ok: isText };
const texts: Rule = { takes: "a list of texts", ok: (v) => Array.isArray(v) && v.every(isText) };
const textOrNumber: Rule = { takes: "text or a number", ok: (v) => isText(v) || Number.isFinite(v) };
const amount: Rule = { takes: "a number >= 0", ok: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 };
const whole = (min: number): Rule => ({ takes: `a whole number >= ${min}`, ok: (v) => typeof v === "number" && Number.isInteger(v) && v >= min });
const share: Rule = { takes: "a share between 0 and 1", ok: (v) => typeof v === "number" && v > 0 && v <= 1 };
const oneOf = (...values: readonly (string | boolean)[]): Rule => ({ takes: `one of ${values.join(", ")}`, ok: (v) => values.some((x) => x === v) });
const listOf = (...values: readonly string[]): Rule => ({ takes: `a list of ${values.join(", ")}`, ok: (v) => Array.isArray(v) && v.every((x) => values.some((y) => y === x)) });
const mapOf = (rule: Rule): Rule => ({ takes: `a map, each entry ${rule.takes}`, ok: (v) => isMap(v) && Object.values(v).every(rule.ok) });
const list: Rule = { takes: "a list", ok: Array.isArray };
const map: Rule = { takes: "a map", ok: isMap };
/** Checked elsewhere. */
const any: Rule = { takes: "anything", ok: () => true };
/** A key an older Lykos had. It does nothing, and a config that still carries it loads. */
const retired = any;

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

const SECTIONS: { readonly [K in keyof Required<ConfigFile>]: Rule | Section } = {
  version: textOrNumber,
  extensions: list,
  lykos_extensions: list,
  providers: map,
  models: {
    default: text,
    roles: mapOf(text),
    fallback: { chain: texts, max_switches: whole(0) },
    delegate: text,
  },
  budget: {
    per_run_usd: amount,
    per_day_usd: amount,
    on_exceed: oneOf(...ON_EXCEED_VALUES),
    max_concurrent_delegates: whole(1),
  },
  telemetry: { hud: bool, ledger: text, prices: text },
  flags: {
    delegation: bool,
    retrieval: bool,
    proactive_compaction: bool,
    routing: bool,
    draft_verify: bool,
    cache_stable_head: bool,
    output_diet: bool,
    trimmed_tool_surface: retired,
    prompt_diet: retired,
  },
  compaction: {
    enabled: bool,
    reserve_tokens: amount,
    keep_recent_tokens: amount,
    model_overrides: { takes: "a map, each entry {reserve_tokens, keep_recent_tokens}", ok: (v) => isMap(v) && Object.values(v).every((e) => isMap(e) && Object.entries(e).every(([k, n]) => (k === "reserve_tokens" || k === "keep_recent_tokens") && amount.ok(n))) },
    threshold: share,
    supersede_reads: bool,
    drop_useless: bool,
    method_order: texts,
    snip_after_turns: retired,
    snip_max_bytes: retired,
  },
  memory: { enabled: bool, scope: listOf("project", "global"), max_inject_tokens: whole(0) },
  retrieval: { repo_map: { max_tokens: whole(0), max_files_per_dir: whole(0) } },
  feedback: { enabled: bool, command: text, timeout_seconds: amount, max_output_bytes: whole(0), slow_disable_seconds: amount },
  gate: {
    enabled: bool,
    command: text,
    timeout_seconds: amount,
    gate_read_only_sessions: bool,
    rerun_failures: bool,
    rerun_command: text,
  },
  skills: { enabled: bool, max: whole(0), roster: texts },
  edit: { require_read: bool },
  seal: any,
  lsp: { servers: map },
  // Each entry is checked in `mcp-client/config.ts`.
  mcp_servers: map,
  eval: { python: text },
  web: { search: { provider: text, endpoint: text, key_env: text } },
  // An unknown strategy falls back to `engine` and says so (`loop/context-strategy.ts`).
  context_strategy: text,
  self_compact: any,
  continuation: { max: whole(0), enabled: retired },
  reviewer: { enabled: bool, model: text },
  containment: {
    level: oneOf(...CONTAINMENT_LEVELS),
    minimum: oneOf(...CONTAINMENT_LEVELS),
    runtime: oneOf("auto", "docker", "podman", "sandbox"),
    network: oneOf("open", "none"),
    memory: text,
    cpus: textOrNumber,
    env_allowlist: texts,
    secret_paths: texts,
    image: text,
  },
  retry: {
    enabled: bool,
    max_retries: whole(0),
    base_delay_ms: amount,
    max_agent_delay_ms: amount,
    provider: { timeout_ms: amount, max_retries: whole(0), max_retry_delay_ms: amount },
  },
  engine: {
    thinking_level: oneOf(...THINKING),
    model_thinking_levels: mapOf(oneOf(...THINKING)),
    thinking_budgets: { minimal: amount, low: amount, medium: amount, high: amount },
    transport: oneOf("sse", "websocket", "auto"),
    enabled_models: texts,
    packages: list,
    npm_command: texts,
    device_id: text,
    shell_path: text,
    shell_command_prefix: text,
    steering_mode: oneOf("all", "one-at-a-time"),
    follow_up_mode: oneOf("all", "one-at-a-time"),
    cache_warming: oneOf("off", "streaming", "idle"),
    http_idle_timeout_ms: { takes: "a number >= 0 or disabled", ok: (v) => v === "disabled" || amount.ok(v) },
    branch_summary: { reserve_tokens: amount, skip_prompt: bool },
    images: { auto_resize: bool, block_images: bool },
    terminal: {
      show_images: bool,
      image_width_cells: amount,
      clear_on_shrink: bool,
      show_terminal_progress: bool,
      hyperlinks: oneOf(true, false, "auto"),
      images: oneOf("kitty", "iterm2", "auto", false),
      true_color: oneOf(true, false, "auto"),
    },
    markdown: { code_block_indent: text, mermaid: oneOf("off", "final", "streaming") },
    notices: { cache_misses: bool, cache_warming: bool, compaction_costs: bool, reasoning_drops: bool },
    codemode: any,
  },
  mcp: any,
  tui: any,
  delegation: any,
  path_rules: any,
  hooks: list,
  ui: {
    theme: text,
    color: oneOf("auto", "always", "never", "16", "256", "truecolor"),
    glyphs: oneOf("unicode", "ascii", "nerdfont"),
    show_avoided: retired,
    statusline_refresh_hint: retired,
    hud: { enabled: retired, format: text, delegate_line: retired, max_lines: retired, show_avoided: retired },
    statusline: { enabled: retired, format: text, delegate_line: bool, refresh_hint: retired },
    watch: { panels: texts, refresh_hz: amount },
    footer: retired,
    completion_position: retired,
    tool_result_preview: retired,
    tool_wait_limit_seconds: retired,
  },
  output_style: text,
  jobs: any,
  instructions: text,
  provider: text,
  model: text,
  thinkingLevel: oneOf(...THINKING),
  tools: texts,
  tools_add: texts,
  tools_remove: texts,
  mode: any,
  readOnly: bool,
  description: text,
  prompt_mode: oneOf("append", "override"),
  tools_mode: oneOf("append", "override"),
};

const isRule = (entry: Rule | Section): entry is Rule => typeof entry.ok === "function";

function check(value: Record<string, unknown>, section: Section, path: string, where: string): void {
  for (const [key, set] of Object.entries(value)) {
    const entry = Object.hasOwn(section, key) ? section[key] : undefined;
    const name = path === "" ? key : `${path}.${key}`;
    if (entry === undefined) {
      const allowed = Object.entries(section).filter(([, e]) => e !== retired || path === "").map(([k]) => k);
      throw new Error(`lykos config: unknown key "${key}"${path === "" ? "" : ` in ${path}`} (allowed: ${allowed.join(", ")})${where}`);
    }
    // `key:` with nothing after it is the same as the key left out.
    if (set === undefined || set === null) {
      delete value[key];
      continue;
    }
    if (isRule(entry)) {
      if (!entry.ok(set)) throw new Error(`lykos config: ${name} must be ${entry.takes}; got ${JSON.stringify(set)}${where}`);
    } else if (isMap(set)) {
      check(set, entry, name, where);
    } else {
      throw new Error(`lykos config: ${name} must be a map of settings; got ${JSON.stringify(set)}${where}`);
    }
  }
}

/** Refuses a key this Lykos does not know and a value the key does not take. Keys set to nothing are dropped. */
export function checkConfigLayer(layer: ConfigLayer): void {
  const where = layer.path !== undefined ? ` in ${layer.path}` : ` in the ${layer.name} layer`;
  check(layer.value as Record<string, unknown>, SECTIONS, "", where);
}
