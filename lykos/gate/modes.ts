// T131 / T208 (ADR-0041) — the permission modes (manual, accept-edits, auto, full-access),
// and the one function that decides what each of them permits.
//
// Read-only-ness is no longer a permission mode (ADR-0041): it is a specialist's
// posture (e.g. Plan or Explore). The modes control when and what the gate prompts for.
//
// **Why the policy lives here and not in the modal.** The gate used to hold
// the mode and branch on it inline, which meant the only way to find out
// what a mode permitted was to read a UI file, and the only way to test it
// was to drive a renderer. This module is pure: modes in, verdict out. The
// modal renders the prompt; this decides whether there is one.

import { classifyCommandRisk, isAllowlisted, isPlainFileCommand, patternsFor, type CommandRisk } from "./command-safety.js";
import { hasUnreadShellForm, splitShellSegments } from "../loop/exploration.js";
import { RISK_TIER_LABEL, tierForCommandRisk, tierForTool, type RiskTier } from "../tools/tool-risk.js";

export type InteractionMode = "manual" | "accept-edits" | "auto" | "full-access";

/**
 * The permission modes, least to most permissive. `lykos.mode.cycle` (default `Shift+Tab` in the TUI) cycles
 * manual -> accept-edits -> auto; full-access is set only through `/permissions`.
 */
export const INTERACTION_MODES = ["manual", "accept-edits", "auto", "full-access"] as const;

export const DEFAULT_INTERACTION_MODE: InteractionMode = "manual";

export interface ModeInfo {
  /** What the header and the mode-switch notice call it. */
  label: string;
  /** One line, shown by `/help` and in the switch notice sent to the model. */
  description: string;
}

export const MODE_INFO: Record<InteractionMode, ModeInfo> = {
  manual: {
    label: "Manual",
    description: "asks before anything but a read, and before the agent opens a new site",
  },
  "accept-edits": {
    label: "Accept Edits",
    description: "approves reads, file edits and common file commands; asks before deleting or running other commands",
  },
  auto: {
    label: "Auto",
    description: "approves safe work on its own; asks once before anything risky, and remembers the answer",
  },
  // Claude Code's bypassPermissions, Codex's full access: nothing is asked. A deny rule and a read-only specialist
  // still stop it: the one is the person's own "never", the other a posture, not a permission.
  "full-access": {
    label: "Full Access",
    description: "approves everything without asking, outside the project and protected paths included; only deny rules (yours, and the shipped ones on secret files) still stop it",
  },
};

export function isInteractionMode(value: string): value is InteractionMode {
  return (INTERACTION_MODES as readonly string[]).includes(value);
}

export type ParseInteractionModeResult =
  | { ok: true; mode: InteractionMode }
  | { ok: false; error: string };

export function parseInteractionMode(value: string): ParseInteractionModeResult {
  if (value === "plan" || value === "ask") {
    return {
      ok: false,
      error: `"${value}" is no longer a permission mode; use a read_only specialist instead (e.g. Plan or Explore)`,
    };
  }
  if (isInteractionMode(value)) {
    return { ok: true, mode: value };
  }
  return {
    ok: false,
    error: `unknown interaction mode "${value}" — valid modes are ${INTERACTION_MODES.join(", ")}`,
  };
}

/**
 * Does a session in this mode write? Read-only-ness is no longer a mode (ADR-0041);
 * all four modes write (they differ in what they approve without asking).
 * Kept for callers until fully retired.
 */
export function modeWrites(_mode: InteractionMode): boolean {
  return true;
}

export function nextMode(mode: InteractionMode): InteractionMode {
  const i = INTERACTION_MODES.indexOf(mode);
  return INTERACTION_MODES[(i + 1) % INTERACTION_MODES.length]!;
}

/**
 * What the model is trying to do. `bash` carries its command because the
 * verdict depends on what the command *is*.
 *
 * P10.4 (ticket 13): `powershell` carries no command, and that is the whole
 * point of it being its own arm. See `tierForAction`.
 */
export type GatedAction =
  | { kind: "write" }
  | { kind: "edit" }
  | { kind: "powershell" }
  // P10.6 (ticket 19, D3/D5): three more arms that carry no command, for the
  // same reason `powershell` carries none — see `tierForAction`, and the
  // comment on `GatedToolKind` in `approval.ts` for why each one is its own
  // arm rather than being folded into `write` or `bash`.
  // `site` is the host a `web_fetch` opens: Manual asks once for each. Absent on every other network read.
  | { kind: "read"; site?: string | undefined }
  | { kind: "github" }
  | { kind: "eval" }
  // P10.9 (ticket 21, D4): every tool a Lykos extension registered, under one
  // arm. It names NO registry row on purpose — `tierForTool` finds no
  // declaration for it and returns T107.3's fail-closed `hard-write`, which is
  // how an extension-declared tier stays a declaration a human can read rather
  // than a promise the policy acts on.
  | { kind: "extension" }
  // A tool of an external MCP server, by its full name (`mcp__docs__search`). No registry row either, so `hard-write`:
  // the server's own read-only hint is its word about itself.
  | { kind: "mcp"; tool: string }
  | { kind: "bash"; command: string };

export type ModeVerdict = "allow" | "deny" | "ask";

/**
 * What answering `a` ("always") will actually remember, if anything.
 * Computed once by `decideForMode` / `ModeGate`, acted on by `ModeGate`, and formatted by `alwaysOption`
 * so the prompt label, note, and gate action can never disagree.
 */
export type AlwaysRemember =
  | { scope: "project"; patterns: readonly string[]; site?: string | undefined }
  | { scope: "session"; kind: "edits" };

/** How an approved site is kept beside the approved commands, and named to `/permissions revoke`. */
export function sitePattern(site: string): string {
  return `web_fetch:${site.toLowerCase()}`;
}

/** What `y` does when it is not "allow once": a site is asked about once, so one yes covers it for the session. */
export function onceLabel(always: AlwaysRemember | undefined): string {
  return always?.scope === "project" && always.site !== undefined ? `Allow ${always.site} for this session` : "Allow once";
}

export interface AlwaysOption {
  label: string;
  note: string;
}

/** The prompt button label and explanatory note for what `a` will remember, or `undefined` when nothing can be stored. */
export function alwaysOption(always: AlwaysRemember | undefined): AlwaysOption | undefined {
  if (always === undefined) return undefined;
  if (always.scope === "project") {
    if (always.patterns.length === 0) return undefined;
    if (always.site !== undefined) {
      return {
        label: `Yes, and don't ask again for ${always.site}`,
        note: `Remembered for this project as ${always.patterns.join(", ")}.`,
      };
    }
    return {
      label: `Yes, and don't ask again for: ${always.patterns.join(", ")}`,
      // The label can be cut on a narrow screen; the note, shown wrapped under the chosen answer, names every pattern.
      note: `Remembered for this project: ${always.patterns.join(", ")}.`,
    };
  }
  return {
    label: "Yes, allow all edits this session",
    note: "Allows every write and edit for the rest of this session.",
  };
}

export interface ModeDecision {
  verdict: ModeVerdict;
  /** Present on every `deny`, and written into the tool result so the model learns the rule instead of retrying it. Always names the mode responsible, and the CLASS of action rather than the tool. */
  reason?: string;
  /** Whether the approval prompt should offer "always allow". True only when `always` is defined (something real will be remembered). */
  offerAlways?: boolean;
  /** The patterns "always" would store. Empty unless `always?.scope === "project"`. */
  patterns?: string[];
  /** What answering "always" will remember, if anything. Present iff `offerAlways` is true. */
  always?: AlwaysRemember | undefined;
  /**
   * The command's three-value risk, absent for write/edit.
   */
  risk?: CommandRisk;
  /**
   * T107: the risk tier this decision was made from. Always present — it is
   * now the thing the policy below actually branches on, and it is what
   * `calls.risk_tier` records so approvals can be counted by class rather
   * than estimated.
   */
  tier: RiskTier;
}

/**
 * T107.2: the tier of one gated action, and the only place the two
 * vocabularies meet.
 *
 * `bash` is a function of its command, through the single classifier and
 * the single mapping. Everything else is the tool's declaration — so adding
 * a tool means declaring what it does, not editing this function.
 *
 * `write` and `edit` are looked up like any other tool, and their
 * declaration says `soft-write` for a reason worth stating here:
 * `approval.ts`'s scope clamp has already refused any path outside the
 * project root *before* the gate is reached, so every write and edit that
 * gets this far is by construction inside the working directory, which is
 * exactly what `soft-write` means.
 *
 * **P10.4 (ticket 13): `powershell` is a shell and is still not `bash`.** It
 * takes its DECLARED tier, the same as `write` and `edit`, and never reaches
 * `classifyCommandRisk`. The classifier parses POSIX shell — it is
 * `loop/exploration.ts`'s tokenizer, built for bash — and a PowerShell line
 * put through it does not fail loudly; it comes back "ordinary", because an
 * unrecognised head is the classifier's honest answer for a command it has
 * no rule for. `Remove-Item -Recurse -Force build` is exactly that line, and
 * "ordinary" in Auto means prompt once and offer to remember it, which would
 * turn a recursive delete into an always-allow entry on a single yes.
 * `tool-surface.ts`'s registry row already says the tier is the fail-closed
 * `hard-write` for precisely this reason; this is where that declaration is
 * honoured instead of overridden.
 *
 * **P10.6 (ticket 19): `read`, `github` and `eval` land on the same line as
 * `powershell`.** Every one of them names a registry row and takes the tier
 * declared there — `read` for a network read, `hard-write` for a pull request
 * and for an evaluated cell. None of them carries a command, so none of them
 * can reach the classifier, which is the point: a `gh` argument array and a
 * JavaScript cell are not shell lines and a shell parser has nothing true to
 * say about either.
 *
 * **P10.9 (ticket 21): `extension` is the one arm that names no row at all**,
 * and it takes the undeclared-tool answer for exactly the reason T107.3 chose
 * it — an unreviewed tool is not a read-only one. An extension may declare
 * whatever tier it likes; that declaration is shown to the human beside the
 * extension's name and is never consulted here.
 */
export function tierForAction(action: GatedAction): RiskTier {
  if (action.kind === "bash") return tierForCommandRisk(classifyCommandRisk(action.command));
  return tierForTool(action.kind);
}

/** Commands permitted by Accept Edits alongside read-tier actions and edits. */
const ACCEPT_EDITS_COMMANDS: ReadonlySet<string> = new Set(["mkdir", "touch", "mv", "cp"]);

/**
 * The whole policy, in one pure function.
 *
 * `allowed` is the project's persisted allowlist of bash patterns and MCP tool names (see `permissions.ts`): Auto consults all of it.
 * `opts.approved` is the part approved under a dialog that named the pattern and the project. That
 * is the user's answer, not the mode's, so Manual and Accept Edits consult it too; an older answer
 * given under "this session" is not. `isAllowlisted` still refuses destructive commands and opaque
 * segments. `opts.allowEdits` is the session-only in-memory grant for writes and edits, and `opts.sites`
 * the one for the sites a person said yes to.
 */
export function decideForMode(
  mode: InteractionMode,
  action: GatedAction,
  allowed: ReadonlySet<string>,
  opts?: {
    readOnly?: boolean | undefined;
    verifyCommand?: string | undefined;
    allowEdits?: boolean | undefined;
    approved?: ReadonlySet<string> | undefined;
    sites?: ReadonlySet<string> | undefined;
  },
): ModeDecision {
  // T107.2: the policy branches on the TIER from here down.
  const tier = tierForAction(action);

  const risk: Partial<Pick<ModeDecision, "risk">> =
    action.kind === "bash" ? { risk: classifyCommandRisk(action.command) } : {};
  const rawPatterns = action.kind === "bash" ? patternsFor(action.command) : [];
  const site = action.kind === "read" ? action.site : undefined;
  // Only offer "always" when something real can be stored: non-destructive bash with patterns, a site, or write/edit.
  let always: AlwaysRemember | undefined;
  if (tier !== "destructive") {
    if (action.kind === "bash" && rawPatterns.length > 0) {
      always = { scope: "project", patterns: rawPatterns };
    } else if (action.kind === "write" || action.kind === "edit") {
      always = { scope: "session", kind: "edits" };
    } else if (action.kind === "mcp") {
      always = { scope: "project", patterns: [action.tool] };
    } else if (site !== undefined) {
      always = { scope: "project", patterns: [sitePattern(site)], site };
    }
  }
  const offerAlways = always !== undefined;
  const patterns = always?.scope === "project" ? [...always.patterns] : [];
  const ask: ModeDecision = {
    verdict: "ask",
    offerAlways,
    patterns,
    ...(always !== undefined ? { always } : {}),
    tier,
    ...risk,
  };

  // An address can carry data out, so Manual asks before a site is opened for the first time, as Claude Code does.
  const newSite =
    mode === "manual" &&
    site !== undefined &&
    opts?.sites?.has(sitePattern(site)) !== true &&
    opts?.approved?.has(sitePattern(site)) !== true;

  /** An MCP tool is remembered by its exact name, whatever its arguments. */
  const mcpIn = (remembered: ReadonlySet<string> | undefined): boolean => action.kind === "mcp" && remembered?.has(action.tool) === true;

  // T214 (ADR-0043): read_only is a ceiling no mode lifts. Non-read actions are
  // denied outright with a reason naming read-only; reads and read-only bash run, and a new site still asks.
  if (opts?.readOnly) {
    if (newSite) return ask;
    if (tier === "read") return { verdict: "allow", tier, ...risk };
    return {
      verdict: "deny",
      reason: "read-only specialist: writes and modifying commands are not permitted",
      tier,
      ...risk,
    };
  }

  switch (mode) {
    case "manual":
      // Manual allows read-tier actions and asks for everything else (ADR-0041),
      // honouring explicit user-remembered approvals (session edits, sites or project bash patterns).
      if (newSite) return ask;
      if (tier === "read") return { verdict: "allow", tier, ...risk };
      if (opts?.allowEdits && (action.kind === "write" || action.kind === "edit")) {
        return { verdict: "allow", tier, ...risk };
      }
      if (action.kind === "bash" && opts?.approved !== undefined && isAllowlisted(action.command, opts.approved)) {
        return { verdict: "allow", tier, ...risk };
      }
      if (mcpIn(opts?.approved)) return { verdict: "allow", tier, ...risk };
      return ask;

    case "accept-edits":
      // Accept Edits allows read tier, file writes/edits, and common file commands (mkdir, touch, mv, cp),
      // plus remembered project bash patterns.
      if (tier === "read" || action.kind === "write" || action.kind === "edit") {
        return { verdict: "allow", tier, ...risk };
      }
      if (action.kind === "bash") {
        // T208 / Ruling 4 & 6:
        // Allow the four commands by command alone for now; inside-directory check arrives with
        // path rules in T210/T212.
        // A compound line is allowed under Accept Edits only when every parsed segment is a read-tier
        // command or one of the four; any rm or other segment asks.
        const segments = splitShellSegments(action.command);
        if (segments.length > 0 && !hasUnreadShellForm(action.command)) {
          const allAllowed = segments.every((seg) => isPlainFileCommand(seg, ACCEPT_EDITS_COMMANDS) || classifyCommandRisk(seg) === "read-only");
          if (allAllowed) return { verdict: "allow", tier, ...risk };
        }
        if (opts?.approved !== undefined && isAllowlisted(action.command, opts.approved)) {
          return { verdict: "allow", tier, ...risk };
        }
      }
      if (mcpIn(opts?.approved)) return { verdict: "allow", tier, ...risk };
      return ask;

    case "auto":
      // Reads and soft writes — the working directory, which the scope
      // clamp has already bounded — run on their own.
      if (tier === "read" || tier === "soft-write") return { verdict: "allow", tier, ...risk };
      // L4: the session's own verification command runs without asking in Auto.
      const verifyCommand = opts?.verifyCommand?.trim();
      if (
        action.kind === "bash" &&
        verifyCommand !== undefined &&
        verifyCommand.length > 0 &&
        action.command.trim() === verifyCommand &&
        classifyCommandRisk(verifyCommand) !== "destructive"
      ) {
        return { verdict: "allow", tier, ...risk };
      }
      // A remembered approval can raise a hard write to "allow" and can
      // never raise a destructive one: `isAllowlisted` refuses those
      // outright, so an entry for `rm` can never silence `rm -rf`.
      if (action.kind === "bash" && isAllowlisted(action.command, allowed)) {
        return { verdict: "allow", tier, ...risk };
      }
      if (mcpIn(allowed)) return { verdict: "allow", tier, ...risk };
      return ask;

    case "full-access":
      return { verdict: "allow", tier, ...risk };
  }
}

/** The line written into the conversation when the mode changes, so the model learns the new rule without a head rewrite (T17). */
export function modeSwitchNotice(mode: InteractionMode): string {
  const info = MODE_INFO[mode];
  return `Interaction mode is now ${info.label}: ${info.description}.`;
}
