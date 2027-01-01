// T131's interaction modes, applied in front of whatever gate asks the human. The policy is `decideForMode`
// (gate/modes.ts); this class holds the session's live mode and remembered approvals, refuses or allows what
// the mode settles, and hands the rest to the asking gate. It renders nothing: the asker owns the prompt.
//
// P5 #55: this was the policy half of the old full-screen surface's `RawApprovalGate`. The engine server's
// session child wraps its `TerminalApprovalGate` in it, so `/mode` works in lykos-tui.

import type { ApprovalMetrics } from "./approval-metrics.js";
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from "./approval.js";
import { DEFAULT_INTERACTION_MODE, decideForMode, sitePattern, type GatedAction, type InteractionMode, type ModeDecision } from "./modes.js";

export interface ModeGateOptions {
  /** Counted by tier and by mode. Omitted, the session records NULL: no gate counted anything. */
  metrics?: ApprovalMetrics;
  /** A request the mode refused outright, with the reason, so the refusal is never silent. */
  onDenied?: (req: ApprovalRequest, reason: string) => void;
  /** The human answered "always" on bash or a site: remember these patterns per project. Never called for destructive commands. */
  onRemember?: (patterns: readonly string[]) => void;
  /** The human answered "always" on write/edit: edits are now allowed for this session only (never persisted). */
  onRememberSessionEdits?: () => void;
}

/** The mode's request as `decideForMode` reads it. A `powershell` request is `kind: "bash"` with `shell` set. */
function actionOf(req: ApprovalRequest): GatedAction {
  if (req.kind === "read") return { kind: "read", site: req.site };
  if (req.kind === "mcp") return { kind: "mcp", tool: req.detail };
  if (req.kind !== "bash") return { kind: req.kind };
  return req.shell === "powershell" ? { kind: "powershell" } : { kind: "bash", command: req.detail };
}

export class ModeGate implements ApprovalGate {
  private current: InteractionMode = DEFAULT_INTERACTION_MODE;
  private allowlist: ReadonlySet<string> = new Set();
  private approved: ReadonlySet<string> = new Set();
  /** Session-only in-memory grant for writes and edits; never persisted and dies with this gate instance. */
  private allowEdits = false;
  /** Sites a person said yes to, for this session only. */
  private readonly sites = new Set<string>();
  /** The question open on each site: a parallel fetch from the same one waits for its answer, and is not asked again. */
  private readonly askingSite = new Map<string, Promise<ApprovalDecision>>();
  verifyCommand?: string | undefined;

  /** `asker` is deliberately not `inner`: `unwrapGate` must stop here, where the mode is. */
  constructor(
    private readonly asker: ApprovalGate,
    private readonly opts: ModeGateOptions = {},
  ) {}

  get asksHuman(): boolean {
    return this.asker.asksHuman === true;
  }

  get mode(): InteractionMode {
    return this.current;
  }

  setMode(mode: InteractionMode): void {
    this.current = mode;
  }

  /** Replace the remembered approvals, e.g. after one is added by answering "always". */
  setAllowlist(allow: ReadonlySet<string>, approved: ReadonlySet<string> = new Set()): void {
    this.allowlist = allow;
    this.approved = approved;
  }

  /** The single mode decision used both to gate the request and to tell the prompt what `a` will remember. */
  decide(req: ApprovalRequest): ModeDecision {
    let decision: ModeDecision = decideForMode(this.current, actionOf(req), this.allowlist, {
      verifyCommand: this.verifyCommand,
      allowEdits: this.allowEdits,
      approved: this.approved,
      sites: this.sites,
    });
    // T210/T211: a path rule's ask reaches the person in every mode but Full Access, which asks nothing.
    // No mode allow (Auto's, a remembered command approval, or session edits) silences it, and it never offers "always".
    // A path deny rule never gets here: `requestApproval` refused it already.
    if (this.current !== "full-access" && req.pathAsk !== undefined && decision.verdict !== "deny") {
      decision = { ...decision, verdict: "ask", offerAlways: false, patterns: [], always: undefined };
    }
    return decision;
  }

  allowsUnasked(req: ApprovalRequest): boolean {
    return this.decide(req).verdict === "allow";
  }

  async request(req: ApprovalRequest): Promise<ApprovalDecision> {
    const site = req.site;
    if (site === undefined || this.decide(req).verdict !== "ask") return this.requestOne(req);
    const open = this.askingSite.get(site);
    if (open !== undefined) return (await open) === "deny" ? "deny" : this.request(req);
    const asking = this.requestOne(req);
    this.askingSite.set(site, asking);
    try {
      return await asking;
    } finally {
      this.askingSite.delete(site);
    }
  }

  private async requestOne(req: ApprovalRequest): Promise<ApprovalDecision> {
    const decision = this.decide(req);
    this.opts.metrics?.record(this.current, decision.tier, decision.verdict);
    if (decision.verdict === "allow") return "allow";
    if (decision.verdict === "deny") {
      this.opts.onDenied?.(req, decision.reason ?? "denied by the current interaction mode");
      return "deny";
    }
    const sent: ApprovalRequest =
      decision.always !== undefined
        ? { ...req, always: decision.always }
        : req.always !== undefined
          ? { ...req, always: undefined }
          : req;
    const answer = await this.asker.request(sent);
    if (answer === "deny") this.opts.metrics?.recordHumanDenial(this.current, decision.tier);
    if (answer === "allow" && req.site !== undefined) this.sites.add(sitePattern(req.site));
    if (answer !== "allow-always") return answer;
    // "Always" on a request with nothing rememberable (destructive or opaque command, path ask, other kinds)
    // runs it once and stores nothing: downgrading beats both refusing the answer and remembering `rm -rf`.
    if (decision.always === undefined) return "allow";
    if (decision.always.scope === "project") {
      this.opts.onRemember?.(decision.always.patterns);
    } else {
      this.allowEdits = true;
      this.opts.onRememberSessionEdits?.();
    }
    return "allow-always";
  }

  denialReason(req: ApprovalRequest): string | undefined {
    const decision = this.decide(req);
    if (decision.verdict === "deny") {
      return (
        decision.reason ??
        `lykos: this ${req.kind} (${req.summary}) on ${req.detail} is refused by the current interaction mode.`
      );
    }
    return this.asker.denialReason?.(req);
  }
}
