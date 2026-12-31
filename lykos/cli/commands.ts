import { firstPositional, positionals, RUN_BOOLEAN_FLAGS, RUN_VALUED_FLAGS, unknownFlag, unknownRunFlag } from "./args.js";
import { parseInteractionMode, type InteractionMode } from "../gate/modes.js";
import { claimProtocolStream, stderrWrite, stdoutWrite } from "../io-mode.js";
import type { ColorFlag } from "../surface/theme/resolve.js";
import type { ImageAttachment } from "../session/session.js";

export interface CommandContext {
  cwd: string;
  setExitByDraining?: () => void;
}

export type CommandHandler = (args: string[], context: CommandContext) => Promise<number> | number;

export interface Command {
  name: string;
  aliases?: readonly string[];
  help: readonly string[];
  run: CommandHandler;
}

function parseColorFlag(value: string | undefined): ColorFlag | undefined {
  const allowed: ColorFlag[] = ["auto", "always", "never", "16", "256", "truecolor"];
  return allowed.includes(value as ColorFlag) ? (value as ColorFlag) : undefined;
}

/** T256: how long a session child whose parent is gone waits for its teardown before it exits anyway. */
const PARENT_GONE_TEARDOWN_MS = 30_000;

const VALUE_FLAGS_SEARCH = [
  "task",
  "outcome",
  "outcome-source",
  "model",
  "shape",
  "capture",
  "since",
  "until",
  "min-cost",
  "limit",
];

function flagValue(all: string[], name: string): string | undefined {
  const args = all.includes("--") ? all.slice(0, all.indexOf("--")) : all;
  const prefix = `--${name}=`;
  const inline = args.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : undefined;
}

/** A flag that takes a number >= 0. Null, with the reason on stderr, when what was typed is none. */
function numberFlag(command: string, args: string[], name: string): number | null | undefined {
  const raw = flagValue(args, name);
  if (raw === undefined && !args.includes(`--${name}`)) return undefined;
  const value = Number(raw);
  if (raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value >= 0) return value;
  stderrWrite(`lykos ${command}: --${name} expects a non-negative number, got "${raw ?? ""}"\n`);
  return null;
}

async function resolveLedgerPath(cwd: string): Promise<string> {
  const { loadConfig } = await import("../config/load.js");
  const { writeResolvedConfigCache } = await import("../config/cache.js");
  const { defaultLedgerPath } = await import("../ledger/ledger.js");
  const { resolved } = loadConfig({ cwd });
  writeResolvedConfigCache(cwd, resolved);
  return resolved.telemetry.ledger === ".lykos/ledger.db"
    ? defaultLedgerPath(cwd)
    : resolved.telemetry.ledger;
}

async function readPackageJson(): Promise<{ version: string; dependencies?: Record<string, string> }> {
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  return JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
}

async function readPackageVersion(): Promise<string> {
  return (await readPackageJson()).version;
}

export const COMMANDS: readonly Command[] = [
  {
    name: "seal",
    help: [
      "  seal      sealed TDD [key init | create [<commit>] [--path <file>]... [--no-red] | status [--json] | verify [--branch <name>] [--commit <sha>] | hook install]",
    ],
    run: async (rest, { cwd }) => {
      const { runSeal } = await import("./seal.js");
      return runSeal(cwd, rest);
    },
  },
  {
    name: "init",
    help: [
      "  init      scaffold .lykos/ in the current project",
    ],
    run: async (_rest, { cwd }) => {
      const { runInit } = await import("./init.js");
      return runInit(cwd);
    },
  },
  {
    name: "doctor",
    help: [
      "  doctor    verify the environment [--bench-ui]",
    ],
    run: async (rest, { cwd }) => {
      const { runDoctor } = await import("./doctor.js");
      const { loadConfig } = await import("../config/load.js");
      const { defaultImageTag } = await import("../containment/containment.js");
      const { probeConfiguredRuntimes } = await import("./doctor.js");
      const containment = await probeConfiguredRuntimes(loadConfig({ cwd }).resolved.containment, defaultImageTag());
      return runDoctor(cwd, { benchUi: rest.includes("--bench-ui"), containment });
    },
  },
  {
    name: "cost",
    help: [
      "  cost      read the ledger [--since <Nd>] [--compare <flag>] [--by task]",
    ],
    run: async (rest, { cwd }) => {
      const { runCost } = await import("./cost.js");
      const ledgerPath = await resolveLedgerPath(cwd);
      const since = flagValue(rest, "since");
      const compare = flagValue(rest, "compare");
      const by = flagValue(rest, "by");
      return runCost(ledgerPath, {
        ...(since !== undefined ? { since } : {}),
        ...(compare !== undefined ? { compare } : {}),
        ...(by !== undefined ? { by } : {}),
      });
    },
  },
  {
    name: "tools",
    help: [
      "  tools     the tool registry, what its schemas cost, and what was dispatched [--since <Nd>]",
      "            reports only: it demotes nothing, and a window with no data says \"unmeasured\"",
    ],
    run: async (rest, { cwd }) => {
      const { runTools } = await import("./tools.js");
      const ledgerPath = await resolveLedgerPath(cwd);
      const since = flagValue(rest, "since");
      return runTools(ledgerPath, { ...(since !== undefined ? { since } : {}) });
    },
  },
  {
    name: "hud",
    help: [
      "  hud       the embedded HUD (S2 stderr by default; --statusline for S1)",
      "            [--session <id>] [--json] [--color=auto|always|never|16|256|truecolor]",
    ],
    run: async (rest, { cwd }) => {
      const { readResolvedConfigCache } = await import("../config/cache.js");
      let resolved = readResolvedConfigCache(cwd);
      if (!resolved) {
        const { loadConfig } = await import("../config/load.js");
        resolved = loadConfig({ cwd }).resolved;
      }
      if (!resolved.ui.hud || !resolved.ui.statusline || !resolved.ui.watch) {
        const { loadConfig } = await import("../config/load.js");
        const { writeResolvedConfigCache } = await import("../config/cache.js");
        resolved = loadConfig({ cwd }).resolved;
        writeResolvedConfigCache(cwd, resolved);
      }
      const { readStdinSync, runHud } = await import("./hud.js");
      const statusline = rest.includes("--statusline");
      const colorFlag = parseColorFlag(flagValue(rest, "color"));
      return runHud({
        cwd,
        resolved,
        statusline,
        json: rest.includes("--json"),
        sessionId: flagValue(rest, "session") ?? null,
        env: process.env,
        isTTY: Boolean(process.stdout.isTTY),
        ...(colorFlag !== undefined ? { colorFlag } : {}),
        ...(statusline ? { stdin: readStdinSync() } : {}),
      });
    },
  },
  {
    name: "watch",
    help: [
      "  watch     S3 depth-on-demand for one session [--session <id>] [--once] [--json]",
    ],
    run: async (rest, { cwd }) => {
      const { loadConfig } = await import("../config/load.js");
      const { writeResolvedConfigCache } = await import("../config/cache.js");
      const { resolved } = loadConfig({ cwd });
      writeResolvedConfigCache(cwd, resolved);
      const { runWatch } = await import("./watch.js");
      const colorFlag = parseColorFlag(flagValue(rest, "color"));
      return runWatch({
        cwd,
        resolved,
        sessionId: flagValue(rest, "session") ?? null,
        json: rest.includes("--json"),
        once: rest.includes("--once") || !process.stdout.isTTY,
        env: process.env,
        isTTY: Boolean(process.stdout.isTTY),
        ...(colorFlag !== undefined ? { colorFlag } : {}),
      });
    },
  },
  {
    name: "theme",
    help: [
      "  theme     list | preview <name> | eject [base] [name] — shipped and user palettes",
    ],
    run: async (rest, { cwd }) => {
      const { loadConfig } = await import("../config/load.js");
      const { resolved } = loadConfig({ cwd });
      const { runThemeList, runThemePreview, runThemeEject } = await import("./theme.js");
      const colorFlag = parseColorFlag(flagValue(rest, "color"));
      const themeOpts = {
        cwd,
        resolved,
        env: process.env,
        isTTY: Boolean(process.stdout.isTTY),
        ...(colorFlag !== undefined ? { colorFlag } : {}),
      };
      const [sub, name, outName] = rest.filter((a) => !a.startsWith("--"));
      if (sub === undefined || sub === "list") return runThemeList(themeOpts);
      if (sub === "preview") {
        if (!name) {
          stderrWrite("lykos theme preview: expected a theme name, e.g. `lykos theme preview rose-pine-moon`\n");
          return 1;
        }
        return runThemePreview(themeOpts, name);
      }
      if (sub === "eject") {
        return runThemeEject(themeOpts, name, outName);
      }
      stderrWrite(`lykos theme: unknown subcommand "${sub}". Use "list", "preview <name>", or "eject [base] [name]".\n`);
      return 1;
    },
  },
  {
    name: "export",
    help: [
      "  export    export agents for other harnesses: `lykos export claude [--global]`",
      "            or a session as Markdown: `lykos export <session> [file]` (stdout with no file)",
    ],
    run: async (rest, { cwd }) => {
      const [sub, file] = positionals(rest, []);
      if (sub === "claude") {
        const { runExportClaude } = await import("./export-claude.js");
        return runExportClaude(cwd, { global: rest.includes("--global") });
      }
      if (sub === undefined) {
        stderrWrite("lykos export: expected `claude` or a session id, e.g. `lykos export 1a2b3c4d [file]`\n");
        return 1;
      }
      // T267: anything else names a session.
      const { runExportSession } = await import("./export-session.js");
      return runExportSession(cwd, await resolveLedgerPath(cwd), sub, file);
    },
  },
  {
    name: "agents",
    help: [
      "  agents    inspect specialist roles [list|show <name>]",
    ],
    run: async (rest, { cwd }) => {
      const { runAgentsList, runAgentsShow } = await import("./agents.js");
      const { join } = await import("node:path");
      const agentsDir = join(cwd, ".lykos", "agents");
      const [sub, name] = rest;
      if (sub === undefined || sub === "list") return runAgentsList(agentsDir);
      if (sub === "show") {
        if (!name) {
          stderrWrite("lykos agents show: expected an agent name, e.g. `lykos agents show scout`\n");
          return 1;
        }
        return runAgentsShow(agentsDir, name);
      }
      stderrWrite(`lykos agents: unknown subcommand "${sub}". Use "list" or "show <name>".\n`);
      return 1;
    },
  },
  {
    name: "specialist",
    help: [
      "  specialist inspect specialists [list|show <name>]",
      "            [--context session-start|switch|subagent]",
    ],
    run: async (rest, { cwd }) => {
      const { defaultGlobalDir, runSpecialistList, runSpecialistShow } = await import("./specialist.js");
      const { SPECIALIST_VALUED_FLAGS } = await import("./args.js");
      const globalDir = defaultGlobalDir();
      const [sub, name] = positionals(rest, SPECIALIST_VALUED_FLAGS);
      const contextRaw = flagValue(rest, "context");
      if (contextRaw !== undefined) {
        if (sub !== "show") {
          stderrWrite(`lykos specialist ${sub ?? "list"}: --context applies only to "show <name>"\n`);
          return 1;
        }
        if (contextRaw !== "session-start" && contextRaw !== "switch" && contextRaw !== "subagent") {
          stderrWrite(`lykos specialist: --context must be "session-start", "switch", or "subagent", got "${contextRaw}"\n`);
          return 1;
        }
      }
      if (sub === undefined || sub === "list") return runSpecialistList(cwd, globalDir);
      if (sub === "show") {
        if (!name) {
          stderrWrite("lykos specialist show: expected a specialist name, e.g. `lykos specialist show plan`\n");
          return 1;
        }
        return runSpecialistShow(cwd, name, {
          globalDir,
          ...(contextRaw !== undefined ? { context: contextRaw } : {}),
        });
      }
      stderrWrite(`lykos specialist: unknown subcommand "${sub}". Use "list" or "show <name>".\n`);
      return 1;
    },
  },
  {
    name: "prompt",
    help: [
      "  prompt    print the head a session actually receives: `lykos prompt --show`",
      "            [--json] [--tools a,b,c] [--no-subagents] [--specialist name]",
      "            [--context session-start|switch|subagent]",
    ],
    run: async (rest, { cwd }) => {
      if (!rest.includes("--show")) {
        stderrWrite("lykos prompt: expected --show (the only mode today), e.g. `lykos prompt --show`\n");
        return 1;
      }
      const { runPrompt } = await import("./prompt.js");
      const toolsRaw = flagValue(rest, "tools");
      const specialist = flagValue(rest, "specialist");
      const outputStyle = flagValue(rest, "output-style");
      if (rest.some((a) => a === "--target" || a.startsWith("--target="))) {
        stderrWrite("lykos prompt: --target was removed: a delegated run boots the same head as a standalone one (ADR-0036)\n");
        return 1;
      }
      const contextRaw = flagValue(rest, "context");
      if (contextRaw !== undefined && contextRaw !== "session-start" && contextRaw !== "switch" && contextRaw !== "subagent") {
        stderrWrite(`lykos prompt: --context must be "session-start", "switch", or "subagent", got "${contextRaw}"\n`);
        return 1;
      }
      return runPrompt(cwd, {
        json: rest.includes("--json"),
        ...(rest.includes("--no-subagents") ? { subagents: false } : {}),
        ledgerPath: await resolveLedgerPath(cwd),
        ...(toolsRaw !== undefined ? { tools: toolsRaw.split(",").map((t) => t.trim()) } : {}),
        ...(specialist !== undefined ? { specialist } : {}),
        ...(outputStyle !== undefined ? { outputStyle } : {}),
        ...(contextRaw !== undefined ? { context: contextRaw } : {}),
      });
    },
  },
  {
    name: "show",
    help: [
      "  show      replay a captured transcript: `lykos show <session>` [--call <id>] [--json]",
    ],
    run: async (rest, { cwd }) => {
      const [sessionId] = positionals(rest, ["call"]);
      if (!sessionId) {
        stderrWrite("lykos show: expected a session id, e.g. `lykos show 1a2b3c4d`\n");
        return 1;
      }
      const callId = flagValue(rest, "call");
      const { runShow } = await import("./show.js");
      return runShow(await resolveLedgerPath(cwd), sessionId, {
        json: rest.includes("--json"),
        ...(callId !== undefined ? { call: callId } : {}),
      });
    },
  },
  {
    name: "stats",
    help: [
      "  stats     Code Mode script calls and failures per model: `lykos stats [--since 7d]`",
    ],
    run: async (rest, { cwd }) => {
      const since = flagValue(rest, "since");
      const { runStats } = await import("./cost.js");
      return runStats(await resolveLedgerPath(cwd), since !== undefined ? { since } : {});
    },
  },
  {
    name: "resume",
    help: [
      "  resume    continue an earlier conversation: `lykos resume <session>`",
      "            [--fork] [--yes] [--force] [--dry-run] [--model m] [--(no-)prompt-diet] [--(no-)output-diet]",
      "            shows what the replay costs before spending it; the original is never rewritten",
      "            --fork continues in a copy of it, a new session, and leaves it as it is",
      "            with no id it opens the session picker (`--all` for every project)",
      "            in a terminal it opens lykos-tui on the session, or on its session list with no id",
    ],
    run: async (rest, { cwd }) => {
      // P5 #55: in a terminal, lykos-tui resumes it; its server asks the preflight's question. --dry-run prints it here.
      if (process.stdin.isTTY && process.stdout.isTTY && !rest.includes("--dry-run")) {
        const tuiModel = flagValue(rest, "model");
        const id = rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--model");
        if (rest.includes("--fork")) {
          stderrWrite("lykos resume: --fork in a terminal: open the session, then Fork session (ctrl+p)\n");
          return 1;
        }
        const { runTui } = await import("./tui.js");
        return runTui(cwd, { args: [...(id !== undefined ? ["--session", id] : []), ...(tuiModel !== undefined ? ["--model", tuiModel] : [])] });
      }
      const { runResume } = await import("./resume.js");
      const { createReadlineLineSource } = await import("../session/interactive.js");
      const model = flagValue(rest, "model");
      const lineSource = createReadlineLineSource();
      const ledgerPath = await resolveLedgerPath(cwd);
      let sessionId = positionals(rest, ["model"])[0];
      if (!sessionId) {
        const { allProjectSources, pickSession } = await import("./sessions.js");
        const sources = rest.includes("--all")
          ? allProjectSources()
          : [{ ledgerPath, workspace: cwd, projectName: null }];
        const picked = await pickSession({
          sources,
          read: () => lineSource.next(),
        });
        if (!picked) {
          lineSource.close();
          return 1;
        }
        sessionId = picked;
      }
      try {
        return await runResume(cwd, ledgerPath, sessionId, {
          lineSource,
          ...(rest.includes("--yes") ? { yes: true } : {}),
          ...(rest.includes("--force") ? { force: true } : {}),
          ...(rest.includes("--dry-run") ? { dryRun: true } : {}),
          ...(rest.includes("--fork") ? { fork: true } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(rest.includes("--no-prompt-diet")
            ? { promptDiet: false }
            : rest.includes("--prompt-diet")
              ? { promptDiet: true }
              : {}),
          ...(rest.includes("--no-output-diet")
            ? { outputDiet: false }
            : rest.includes("--output-diet")
              ? { outputDiet: true }
              : {}),
        });
      } finally {
        lineSource.close();
      }
    },
  },
  {
    name: "session",
    help: [
      "  session   list what has been run [--all] [--json] [--filter <text>]",
    ],
    run: async (rest, { cwd }) => {
      const { allProjectSources, runSessions } = await import("./sessions.js");
      const ledgerPath = await resolveLedgerPath(cwd);
      const filter = flagValue(rest, "filter");
      return runSessions({
        sources: rest.includes("--all") ? allProjectSources() : [{ ledgerPath, workspace: cwd, projectName: null }],
        json: rest.includes("--json"),
        ...(filter !== undefined ? { filter } : {}),
      });
    },
  },
  {
    name: "task",
    help: [
      '  task      the thing cost-per-success is divided by [list|name <id> "<name>"|abandon <id>]',
      "            join an existing one from a new run with `lykos run --task <id>`",
    ],
    run: async (rest, { cwd }) => {
      const { runTaskAbandon, runTaskList, runTaskName } = await import("./task.js");
      const ledgerPath = await resolveLedgerPath(cwd);
      const [sub, id, ...nameParts] = rest.filter((a) => !a.startsWith("--"));
      if (sub === undefined || sub === "list") {
        return runTaskList(ledgerPath, { json: rest.includes("--json") });
      }
      if (sub === "name") {
        if (!id) {
          stderrWrite('lykos task name: expected a task id, e.g. `lykos task name 1a2b3c4d "the parser rename"`\n');
          return 1;
        }
        return runTaskName(ledgerPath, id, nameParts.join(" "));
      }
      if (sub === "abandon") {
        if (!id) {
          stderrWrite("lykos task abandon: expected a task id, e.g. `lykos task abandon 1a2b3c4d`\n");
          return 1;
        }
        return runTaskAbandon(ledgerPath, id);
      }
      stderrWrite(
        `lykos task: unknown subcommand "${sub}". Use "list", "name <id> <name>", or "abandon <id>".\n`,
      );
      return 1;
    },
  },
  {
    name: "search",
    help: [
      '  search    plain substring across briefs and transcripts: `lykos search "parser"`',
      "            [--all] [--json] [--limit N] [--task id] [--outcome o] [--outcome-source s]",
      "            [--model m] [--shape s] [--capture stream|snapshot] [--since Nd] [--until Nd] [--min-cost N]",
    ],
    run: async (rest, { cwd }) => {
      const { parseWhen, runSearch } = await import("./search.js");
      const { allProjectSources } = await import("./sessions.js");
      const ledgerPath = await resolveLedgerPath(cwd);
      const query = positionals(rest, VALUE_FLAGS_SEARCH)[0] ?? "";
      const minCost = numberFlag("search", rest, "min-cost");
      const limit = numberFlag("search", rest, "limit");
      if (minCost === null || limit === null) return 1;
      for (const name of ["since", "until"]) {
        const when = flagValue(rest, name);
        if (when !== undefined && parseWhen(when, new Date()) === null) {
          stderrWrite(`lykos search: --${name} expects "<N>d" or a date, got "${when}"\n`);
          return 1;
        }
      }
      const filters = {
        ...(flagValue(rest, "task") !== undefined ? { task: flagValue(rest, "task")! } : {}),
        ...(flagValue(rest, "outcome") !== undefined ? { outcome: flagValue(rest, "outcome")! } : {}),
        ...(flagValue(rest, "outcome-source") !== undefined
          ? { outcomeSource: flagValue(rest, "outcome-source")! }
          : {}),
        ...(flagValue(rest, "model") !== undefined ? { model: flagValue(rest, "model")! } : {}),
        ...(flagValue(rest, "shape") !== undefined ? { shape: flagValue(rest, "shape")! } : {}),
        ...(flagValue(rest, "capture") !== undefined ? { captureMode: flagValue(rest, "capture")! } : {}),
        ...(flagValue(rest, "since") !== undefined ? { since: flagValue(rest, "since")! } : {}),
        ...(flagValue(rest, "until") !== undefined ? { until: flagValue(rest, "until")! } : {}),
        ...(minCost !== undefined ? { minCostUsd: minCost } : {}),
      };
      return runSearch(query, {
        sources: rest.includes("--all") ? allProjectSources() : [{ ledgerPath, workspace: cwd, projectName: null }],
        filters,
        json: rest.includes("--json"),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  },
  {
    name: "archive",
    help: [
      "  archive   gzip finished transcripts past the retention hint [--days N] [--dry-run] [--json]",
      "            compression only — nothing is ever summarised, pruned or deleted",
    ],
    run: async (rest, { cwd }) => {
      const { runArchive } = await import("./archive.js");
      const parsed = numberFlag("archive", rest, "days");
      if (parsed === null) return 1;
      return runArchive(await resolveLedgerPath(cwd), {
        ...(parsed !== undefined ? { days: parsed } : {}),
        ...(rest.includes("--dry-run") ? { dryRun: true } : {}),
        ...(rest.includes("--json") ? { json: true } : {}),
      });
    },
  },
  {
    name: "verify",
    help: [
      '  verify    record whether a task worked: `lykos verify <session> --cmd "npm test"` [--yes|--no]',
      "            an exit code or a person decides; an agent's own claim never does",
    ],
    run: async (rest, { cwd }) => {
      const sessionId = positionals(rest, ["cmd"])[0];
      if (!sessionId) {
        stderrWrite(
          'lykos verify: expected a session id, e.g. `lykos verify 1a2b3c4d --cmd "npm test"`\n',
        );
        return 1;
      }
      const { runVerifyCli } = await import("./verify.js");
      const cmd = flagValue(rest, "cmd");
      return runVerifyCli(cwd, sessionId, {
        ...(cmd !== undefined ? { cmd } : {}),
        ...(rest.includes("--yes") ? { yes: true } : {}),
        ...(rest.includes("--no") ? { no: true } : {}),
      });
    },
  },
  {
    name: "extensions",
    help: [
      "  extensions declared extensions [list|install]: list shows each and whether it is installed;",
      "            install fetches every declared-but-missing one (defaults ship with Lykos, never installed)",
    ],
    run: async (rest, { cwd }) => {
      const { runExtensionsCli } = await import("./extensions.js");
      return runExtensionsCli(cwd, rest.find((a) => !a.startsWith("--")));
    },
  },
  {
    name: "rewind",
    help: [
      "  rewind    undo the working tree to a turn checkpoint [<hash>|<n>] [--now]",
      "            git commits on a scratch ref -- never your branch, never your index, never deletes",
    ],
    run: async (rest, { cwd }) => {
      const { runRewindCli } = await import("./rewind.js");
      const index = rest.find((a) => !a.startsWith("--"));
      return runRewindCli(cwd, {
        ...(index !== undefined ? { index } : {}),
        ...(rest.includes("--now") ? { now: true } : {}),
      });
    },
  },
  {
    name: "config",
    help: [
      "  config    show resolved settings: `lykos config roles [--json]` (each role, its model, and the layer that set it)",
      "            `lykos config codemode` (each engine.codemode value and the layer that set it)",
    ],
    run: async (rest, { cwd }) => {
      const { runConfigCodemode, runConfigRoles } = await import("./config-show.js");
      const [sub] = rest;
      if (sub === "roles") return runConfigRoles(cwd, rest.includes("--json"));
      if (sub === "codemode") return runConfigCodemode(cwd);
      stderrWrite(`lykos config: unknown subcommand "${sub ?? ""}". Use "roles [--json]" or "codemode".\n`);
      return 1;
    },
  },
  {
    name: "budget",
    help: [
      "  budget    caps [show|set <key> <value>]",
    ],
    run: async (rest, { cwd }) => {
      const { runBudgetShow, runBudgetSet } = await import("./budget.js");
      const [sub, key, value] = rest;
      if (sub === undefined || sub === "show") return runBudgetShow(cwd);
      if (sub === "set") return runBudgetSet(cwd, key ?? "", value);
      stderrWrite(`lykos budget: unknown subcommand "${sub}". Use "show" or "set <key> <value>".\n`);
      return 1;
    },
  },
  {
    name: "memory",
    help: [
      "  memory    project/global memory [list [--all]|add <text>|forget <id> [--purge]|stale|status]",
      "            [--scope project|global] [--file gotchas|failed-approaches] [--src <session>] [--paths a.ts,b.ts]",
      '            forget supersedes the entry and keeps the line (--reason "..."); --purge deletes it',
      '  memory propose "<lesson>" | proposals | accept <id>   a model may propose; only a human accepts',
      '  memory rediscovered "<lesson>" [--source <session>] [--helped|--no-help] [--calls N] [--list]',
      "            you re-derived something a memory could have held — human-authored, a lower bound",
    ],
    run: async (rest, { cwd }) => {
      const { isMemoryFile, isMemoryScope, runMemoryAdd, runMemoryForget, runMemoryList, runMemoryRediscovered, runMemoryStale, runMemoryStatus } =
        await import("./memory.js");
      const [sub, ...args] = rest;
      // The words without quotes are one text, and a flag's value is never one of them.
      const valued = ["scope", "file", "src", "paths", "reason", "by", "session", "source", "calls"];
      const unknown = unknownFlag(args, valued, ["all", "purge", "list", "helped", "no-help"]);
      if (unknown !== undefined) {
        // Dropped, it would leave a memory that says something else than what was typed.
        stderrWrite(`lykos memory: unknown flag ${unknown}. If it is part of the text, put \`--\` before the text.\n`);
        return 1;
      }
      const words = positionals(args, valued);
      const text = words.join(" ");
      const scopeRaw = flagValue(args, "scope");
      const fileRaw = flagValue(args, "file");
      if (scopeRaw !== undefined && !isMemoryScope(scopeRaw)) {
        stderrWrite(`lykos memory: --scope must be "project" or "global", got "${scopeRaw}"\n`);
        return 1;
      }
      if (fileRaw !== undefined && !isMemoryFile(fileRaw)) {
        stderrWrite(`lykos memory: --file must be "gotchas" or "failed-approaches", got "${fileRaw}"\n`);
        return 1;
      }
      const srcRaw = flagValue(args, "src");
      const pathsRaw = flagValue(args, "paths");
      const opts = {
        ...(scopeRaw !== undefined ? { scope: scopeRaw } : {}),
        ...(fileRaw !== undefined ? { file: fileRaw } : {}),
        ...(srcRaw !== undefined ? { src: srcRaw } : {}),
        ...(pathsRaw !== undefined
          ? { paths: pathsRaw.split(",").map((x) => x.trim()).filter((x) => x.length > 0) }
          : {}),
      };
      if (sub === undefined || sub === "list") {
        return runMemoryList(cwd, { ...opts, ...(args.includes("--all") ? { all: true } : {}) });
      }
      if (sub === "add") return runMemoryAdd(cwd, text, opts);
      if (sub === "forget" || sub === "invalidate") {
        return runMemoryForget(cwd, text, {
          ...opts,
          ...(args.includes("--purge") ? { purge: true } : {}),
          ...(flagValue(args, "reason") !== undefined ? { reason: flagValue(args, "reason")! } : {}),
          ...(flagValue(args, "by") !== undefined ? { by: flagValue(args, "by")! } : {}),
        });
      }
      if (sub === "status") return await runMemoryStatus(await resolveLedgerPath(cwd));
      if (sub === "stale") return await runMemoryStale(cwd, opts);
      if (sub === "propose" || sub === "proposals" || sub === "accept") {
        const { runMemoryAccept, runMemoryProposals, runMemoryPropose } = await import("./memory-propose.js");
        if (sub === "proposals") return runMemoryProposals(cwd);
        if (sub === "accept") return runMemoryAccept(cwd, words[0] ?? "");
        return runMemoryPropose(cwd, text, {
          ...(fileRaw !== undefined ? { file: fileRaw } : {}),
          ...(srcRaw !== undefined ? { src: srcRaw } : {}),
          ...(pathsRaw !== undefined
            ? { paths: pathsRaw.split(",").map((x) => x.trim()).filter((x) => x.length > 0) }
            : {}),
        });
      }
      if (sub === "rediscovered") {
        const calls = numberFlag("memory rediscovered", args, "calls");
        if (calls === null) return 1;
        return await runMemoryRediscovered(await resolveLedgerPath(cwd), text, {
          ...(args.includes("--list") ? { list: true } : {}),
          ...(flagValue(args, "session") !== undefined ? { session: flagValue(args, "session")! } : {}),
          ...(flagValue(args, "source") !== undefined ? { source: flagValue(args, "source")! } : {}),
          ...(args.includes("--helped") ? { helped: true } : args.includes("--no-help") ? { helped: false } : {}),
          ...(calls !== undefined ? { calls } : {}),
        });
      }
      stderrWrite(
        `lykos memory: unknown subcommand "${sub}". Use "list", "add <text>", "forget <id-or-match>", or "status".\n`,
      );
      return 1;
    },
  },
  {
    name: "run",
    help: [
      '  run       run one task through the delegate: `lykos run "<brief>"` [--model] [--tools a,b,c] [--budget <usd>]',
      "            [--effort off|minimal|low|medium|high|xhigh|max] [--yes] [--trust-workspace] [--no-subagents] [--interactive] [--task <id>]",
      "            [--events] prints each turn, tool call and message as one JSON line while it runs; the result is the last line",
      "            [--containment off|auto|required] [--network open|none] where commands run (off unless asked)",
      "            [--mode manual|accept-edits|auto|full-access] [--in-place] a delegated session writes on a worktree and branch of its own (mode auto, the default);",
      "            --in-place writes in this tree instead, and is needed outside a git repository",
      "            [--specialist name] selects a specialist; switch mid-session with /specialist",
      "            [--output-style name] how its answers read, from the output styles installed",
      "            [--ask-outcome] re-arms the end-of-session \"did that work?\" question (off by default)",
      "            the task can also come from files and stdin: `lykos run @task.md`, `... | lykos run -`",
      "            (stdin, then each @file, then the argument; `--` makes the next argument the task verbatim).",
      "            On Windows give a multi-line task as @task.md: a .cmd launcher (npm run, npx, lykos.cmd)",
      "            cuts an argument at its first newline, and PowerShell 5.1 reads a file without a BOM as ANSI",
      "            `lykos run --interactive` opens lykos-tui in a terminal, and reads lines from stdin without one",
      "            `lykos run task.md`: a task file (frontmatter files/sealed/test/scope/red/steps/issue, then the brief)",
      "            [--max-steps n] the step cap; [--request-id id] a retry with the same id finds its session; [--base ref]",
      "            [--rulings-from id[,id]] sessions whose spec-check rulings bind this one (a reviewer names the implementer it reviews)",
      "            A delegated run blocks until the result and prints it as JSON with `next` (T243)",
    ],
    run: async (rest, { cwd }) => {
      const { runRun } = await import("./run.js");
      // After `--` everything is the brief: a word of it that looks like a flag is never one.
      const flags = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
      // G12: no arguments and nothing piped prints the usage.
      if (rest.length === 0 && process.stdin.isTTY === true) {
        stderrWrite(`${(findCommand("run")?.help ?? []).join("\n")}\n`);
        return 2;
      }
      // R19: an unknown flag is an error, never part of the brief or silently ignored.
      const unknown = unknownRunFlag(rest);
      if (unknown !== undefined) {
        stderrWrite(
          `lykos run: unknown flag ${unknown.length > 40 ? `${unknown.slice(0, 40)}...` : unknown}. If it is part of the task, put \`--\` before the task. (known: ${[...RUN_VALUED_FLAGS.map((f) => `--${f} <value>`), ...RUN_BOOLEAN_FLAGS.map((f) => `--${f}`)].join(", ")})\n`,
        );
        return 1;
      }
      let prompt: string | undefined;
      let taskFile: string | undefined;
      let images: ImageAttachment[] = [];
      if (flags.includes("--interactive")) {
        prompt = firstPositional(rest, RUN_VALUED_FLAGS);
      } else {
        const { existsSync } = await import("node:fs");
        const { resolve } = await import("node:path");
        const { parseRunBriefArgs: parseBriefArgs } = await import("./brief.js");
        const briefArgs = parseBriefArgs(rest);
        // T243: `lykos run task.md` reads a task file; `@task.md` stays a brief read verbatim.
        if (briefArgs.message !== undefined && briefArgs.files.length === 0 && !briefArgs.stdin && /\.md$/i.test(briefArgs.message) && existsSync(resolve(cwd, briefArgs.message))) {
          taskFile = resolve(cwd, briefArgs.message);
        }
      }
      if (taskFile !== undefined) {
        prompt = "(task file)";
      } else if (!flags.includes("--interactive")) {
        const { parseRunBriefArgs, readProcessStdin, resolveRunBrief } = await import("./brief.js");
        const resolved = await resolveRunBrief(parseRunBriefArgs(rest), {
          cwd,
          stdinIsTTY: process.stdin.isTTY === true,
          readStdin: readProcessStdin,
        });
        if ("error" in resolved) {
          stderrWrite(`lykos run: ${resolved.error}\n`);
          return 1;
        }
        prompt = resolved.brief;
        images = resolved.images;
      }
      const model = flagValue(flags, "model");
      const toolsRaw = flagValue(flags, "tools");
      const budget = flagValue(flags, "budget");
      if (flags.some((a) => a === "--shape" || a.startsWith("--shape="))) {
        stderrWrite(
          "lykos run: --shape is retired; there is one engine now. Use --containment off|auto|required to choose where commands run (--containment off is what --shape standalone did).\n",
        );
        return 1;
      }
      const specialist = flagValue(flags, "specialist");
      const outputStyle = flagValue(flags, "output-style");
      const taskRaw = flagValue(flags, "task");
      let joined: { taskId: string; projectId: string | null } | undefined;
      if (taskRaw !== undefined) {
        const { resolveTaskForRun } = await import("./task.js");
        const resolved = resolveTaskForRun(await resolveLedgerPath(cwd), taskRaw);
        if ("error" in resolved) {
          stderrWrite(`lykos run --task: ${resolved.error}\n`);
          return 1;
        }
        joined = resolved;
      }
      const containmentRaw = flagValue(flags, "containment");
      if (containmentRaw !== undefined && containmentRaw !== "off" && containmentRaw !== "auto" && containmentRaw !== "required") {
        stderrWrite(`lykos run: --containment must be "off", "auto" or "required", got "${containmentRaw}"\n`);
        return 1;
      }
      const networkRaw = flagValue(flags, "network");
      if (networkRaw !== undefined && networkRaw !== "open" && networkRaw !== "none") {
        stderrWrite(`lykos run: --network must be "open" or "none", got "${networkRaw}"\n`);
        return 1;
      }
      const modeRaw = flagValue(flags, "mode");
      let mode: InteractionMode | undefined;
      if (modeRaw !== undefined) {
        const parsed = parseInteractionMode(modeRaw);
        if (!parsed.ok) {
          stderrWrite(`lykos run: ${parsed.error}\n`);
          return 1;
        }
        mode = parsed.mode;
      }
      const maxStepsRaw = flagValue(flags, "max-steps");
      let maxSteps: number | undefined;
      if (maxStepsRaw !== undefined) {
        maxSteps = Number(maxStepsRaw);
        if (!Number.isInteger(maxSteps) || maxSteps < 1) {
          stderrWrite(`lykos run: --max-steps must be a positive integer, got "${maxStepsRaw}"\n`);
          return 1;
        }
      }
      const { THINKING_LEVELS } = await import("../config/specialists.js");
      const effortRaw = flagValue(flags, "effort");
      const effort = THINKING_LEVELS.find((level) => level === effortRaw);
      if (effortRaw !== undefined && effort === undefined) {
        stderrWrite(`lykos run: --effort must be one of ${THINKING_LEVELS.join(", ")}, got "${effortRaw}"\n`);
        return 1;
      }
      const requestId = flagValue(flags, "request-id");
      const base = flagValue(flags, "base");
      const rulingsFrom = flagValue(flags, "rulings-from");
      return runRun(cwd, prompt, {
        ...(images.length > 0 ? { images } : {}),
        ...(rulingsFrom !== undefined ? { rulingsFrom: rulingsFrom.split(",").map((s) => s.trim()).filter((s) => s !== "") } : {}),
        ...(taskFile !== undefined ? { taskFile } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(base !== undefined ? { base } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(flags.includes("--in-place") ? { inPlace: true } : {}),
        ...(containmentRaw !== undefined ? { containment: containmentRaw } : {}),
        ...(networkRaw !== undefined ? { network: networkRaw } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(toolsRaw !== undefined ? { tools: toolsRaw.split(",").map((t) => t.trim()) } : {}),
        ...(budget !== undefined ? { budgetPerRunUsd: budget } : {}),
        ...(flags.includes("--yes") ? { autoApprove: true } : {}),
        ...(flags.includes("--trust-workspace") ? { trustWorkspace: true } : {}),
        ...(flags.includes("--interactive") ? { interactive: true } : {}),
        ...(flags.includes("--no-subagents") ? { subagents: false } : flags.includes("--subagents") ? { subagents: true } : {}),
        ...(flags.includes("--events") ? { events: true } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(flags.includes("--ask-outcome") ? { askOutcome: true } : {}),
        ...(joined !== undefined ? { taskId: joined.taskId } : {}),
        ...(joined?.projectId ? { projectId: joined.projectId } : {}),
        ...(specialist !== undefined ? { specialist } : {}),
        ...(outputStyle !== undefined ? { outputStyle } : {}),
      });
    },
  },
  {
    name: "status",
    help: ["  status    `lykos status <id>... | --all`: delegated sessions' state, owner and result, from the project ledger (JSON with `next`)"],
    run: async (rest, { cwd }) => {
      const { runStatus } = await import("./delegation.js");
      return runStatus(cwd, rest);
    },
  },
  {
    name: "wait",
    help: ["  wait      `lykos wait <id>... [--any] [--questions] [--timeout s]`: block until delegated sessions or review cycles end, from any process (JSON with `next`)"],
    run: async (rest, { cwd }) => {
      const { runWait } = await import("./delegation.js");
      return runWait(cwd, rest);
    },
  },
  {
    name: "stop",
    help: ["  stop      `lykos stop <id>`: ask the owner of a delegated session or review cycle to stop it (JSON with `next`)"],
    run: async (rest, { cwd }) => {
      const { runStop } = await import("./delegation.js");
      return runStop(cwd, rest);
    },
  },
  {
    name: "bench",
    help: [
      "  bench     `lykos bench import <instance> --out <dir>`: a SWE-bench-Live task as a repository at its base and a task file;",
      "            `lykos bench check <instance> [--repo <dir>] [--ref <ref>]`: run its hidden tests on a finished branch, recorded in the ledger (JSON);",
      "            `lykos bench report [<session>] --out <dir> [--ledger <path>]`: a finished run's trajectory.json (ATIF) and report.json (tokens, cost, network use)",
    ],
    run: async (rest, { cwd }) => {
      const { runBench } = await import("./bench.js");
      return runBench(cwd, rest);
    },
  },
  {
    name: "accept",
    help: ["  accept    `lykos accept <id> --why <reason> [--cause <cause>]`: record that you accept a delegated session's result (JSON; no arguments lists the causes)"],
    run: async (rest, { cwd }) => {
      const { runDecision } = await import("./delegation.js");
      return runDecision(cwd, "accept", rest);
    },
  },
  {
    name: "reject",
    help: ["  reject    `lykos reject <id> --why <reason> [--cause <cause>]`: record that you reject it, and why (JSON; no arguments lists the causes)"],
    run: async (rest, { cwd }) => {
      const { runDecision } = await import("./delegation.js");
      return runDecision(cwd, "reject", rest);
    },
  },
  {
    name: "merged",
    help: ["  merged    `lykos merged <id> --why <reason> [--cause <cause>]`: record that its work is merged (JSON; no arguments lists the causes)"],
    run: async (rest, { cwd }) => {
      const { runDecision } = await import("./delegation.js");
      return runDecision(cwd, "merged", rest);
    },
  },
  {
    name: "discard",
    help: ["  discard   `lykos discard <id> --why <reason> [--cause <cause>]`: give up on a session, ended or crashed (JSON; no arguments lists the causes)"],
    run: async (rest, { cwd }) => {
      const { runDecision } = await import("./delegation.js");
      return runDecision(cwd, "discard", rest);
    },
  },
  {
    name: "recover",
    help: ["  recover   `lykos recover <session-id|cycle-id> [-m <message|->]`: continue a crashed delegated session or review cycle once everything it started is stopped (JSON)"],
    run: async (rest, { cwd }) => {
      const { runRecover } = await import("./delegation.js");
      return runRecover(cwd, rest);
    },
  },
  {
    name: "review",
    help: ["  review    `lykos review <id|branch> [--task file] [-m note|-] [--base ref]`: one reviewer; its findings come back as claims the harness checked, with `next` (JSON)"],
    run: async (rest, { cwd }) => {
      const { runReview } = await import("./delegation.js");
      return runReview(cwd, rest);
    },
  },
  {
    name: "cycle",
    help: [
      "  cycle     `lykos cycle <session-id|cycle-id> [--task file] [-m note|-] [--add text] [--forward ids] [--drop ids]`: review, fix and recheck a session's change until it is approved or needs you (JSON, `next` is the stop)",
    ],
    run: async (rest, { cwd }) => {
      const { runCycleCommand } = await import("./delegation.js");
      return runCycleCommand(cwd, rest);
    },
  },
  {
    name: "steer",
    help: ["  steer     `lykos steer <id> -m <message|->`: message a live delegated session from any process; it answers its open question (JSON)"],
    run: async (rest, { cwd }) => {
      const { runSteer } = await import("./delegation.js");
      return runSteer(cwd, rest);
    },
  },
  {
    name: "continue",
    help: ["  continue  `lykos continue <id> -m <message|->`: resume an ended delegated session on its branch; blocks, prints the result (JSON)"],
    run: async (rest, { cwd }) => {
      const { runContinue } = await import("./delegation.js");
      return runContinue(cwd, rest);
    },
  },
  {
    name: "login",
    help: [
      "  login     store a credential: `lykos login <provider>` (OAuth) or `lykos login <provider> --api-key` (stdin)",
    ],
    run: async (rest) => {
      const { runLogin } = await import("./login.js");
      return runLogin(rest);
    },
  },
  {
    name: "logout",
    help: [
      "  logout    disable credentials: `lykos logout <provider> [label]`",
    ],
    run: async (rest) => {
      const { runLogout } = await import("./login.js");
      return runLogout(rest);
    },
  },
  {
    name: "usage",
    help: [
      "  usage     show credential pools, cooldowns and usage windows; `--refresh` fetches Claude/Codex usage first",
    ],
    run: async (rest, { setExitByDraining }) => {
      const { runUsage } = await import("./usage.js");
      if (rest.includes("--refresh")) setExitByDraining?.();
      return runUsage({ env: process.env, args: rest });
    },
  },
  {
    name: "mcp",
    help: [
      "  mcp       serve Lykos to another agent over MCP, on this directory: a lykos_<specialist> tool for each",
      "            specialist, and lykos_start/status/steer/stop to run them in the background. Takes no arguments;",
      "            each call runs a delegated session in a `lykos session-child` process of its own",
    ],
    run: async (rest, { cwd }) => {
      if (rest.length > 0) {
        stderrWrite(`lykos mcp: takes no arguments, got "${rest.join(" ")}". It serves the directory it starts in.\n`);
        return 1;
      }
      const version = await readPackageVersion();
      const { runMcp } = await import("./mcp.js");
      return runMcp(cwd, version);
    },
  },
  {
    name: "--version",
    aliases: ["version", "-v", "-V"],
    help: [
      "  --version print the lykos and pinned engine version",
    ],
    run: async () => {
      try {
        const pkg = await readPackageJson();
        const engine = pkg.dependencies?.["@lykos/coding-agent"];
        stdoutWrite(`lykos ${pkg.version} (engine ${engine ?? "unknown"} pinned)\n`);
      } catch {
        stdoutWrite("lykos (version unreadable)\n");
      }
      return 0;
    },
  },
  {
    name: "help",
    aliases: ["-h", "--help"],
    help: ["  help      this text, or one command's: `lykos help <command>`, `lykos <command> --help`"],
    run: async ([name]) => {
      const help = name !== undefined ? commandHelp(name) : usageText();
      if (help === undefined) {
        stderrWrite(`lykos help: unknown command "${name}". \`lykos help\` lists them.\n`);
        return 1;
      }
      stdoutWrite(help);
      return 0;
    },
  },
  {
    name: "serve",
    aliases: [],
    help: [
      "  serve     the engine server the new TUI connects to [--idle SECONDS]: a named pipe (Windows) or Unix",
      "            socket (Linux) open only to this user; exits after tui.server_idle_seconds with no client and",
      "            nothing running. A client starts it when none runs. See docs/reference/engine-server.md",
    ],
    run: async (args) => {
      const { runServe } = await import("./serve.js");
      return runServe(args);
    },
  },
  {
    name: "acp",
    aliases: [],
    help: [
      "  acp       the Agent Client Protocol on stdio, for an editor or an orchestrator that speaks it",
      "            [--model PROVIDER/ID] [--trust-workspace] [--yes]. See docs/reference/acp.md",
    ],
    run: async (args) => {
      const { runAcp } = await import("./acp.js");
      return runAcp(args, await readPackageVersion());
    },
  },
  {
    name: "server-session",
    aliases: [],
    help: [],
    run: async () => {
      const { runServerSession } = await import("./serve.js");
      return runServerSession();
    },
  },
  {
    name: "session-child",
    aliases: [],
    help: [],
    run: async () => {
      const { runSessionChild } = await import("./session-child.js");
      const stdout = claimProtocolStream();
      // T256: the parent's loss aborts the session and its teardown runs; the deadline only covers a teardown
      // that hangs. Writes to the closed pipe are dropped.
      const code = await runSessionChild({
        write: stdout.write,
        onParentGone: () => {
          process.stdout.on("error", () => {});
          setTimeout(() => process.exit(1), PARENT_GONE_TEARDOWN_MS).unref();
        },
      });
      await stdout.flush();
      return code;
    },
  },
];

export function usageText(): string {
  return [
    "lykos <command>",
    "",
    ...COMMANDS.flatMap((c) => c.help),
    "",
  ].join("\n");
}

/** One command's own help, or undefined when there is no such command. */
export function commandHelp(name: string): string | undefined {
  const cmd = findCommand(name);
  return cmd === undefined ? undefined : `${cmd.help.join("\n")}\n`;
}

/** Every command's flags that take the argument after them, whose value may read like a flag. */
const VALUED_FLAGS: ReadonlySet<string> = new Set([
  ...RUN_VALUED_FLAGS,
  ...VALUE_FLAGS_SEARCH,
  ...["actor", "add", "by", "call", "calls", "cause", "cmd", "color", "compare", "context", "dataset", "days", "drop", "file", "filter"],
  ...["forward", "from", "idle", "message", "out", "paths", "python", "reason", "ref", "repo", "reseal", "scope", "session", "source"],
  ...["src", "timeout", "why"],
]);

/** Whether a command's arguments ask for its help: `-h` or `--help` before any `--`, and not the value of a flag. */
export function asksForHelp(rest: readonly string[]): boolean {
  const end = rest.indexOf("--");
  return rest.slice(0, end === -1 ? undefined : end).some((a, i) => {
    const before = rest[i - 1];
    return (a === "--help" || a === "-h") && before !== "-m" && !(before?.startsWith("--") === true && VALUED_FLAGS.has(before.slice(2)));
  });
}

export function findCommand(nameOrAlias: string): Command | undefined {
  return COMMANDS.find((c) => c.name === nameOrAlias || c.aliases?.includes(nameOrAlias));
}
