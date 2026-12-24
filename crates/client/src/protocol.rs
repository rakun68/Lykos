//! The engine server's protocol, mirrored from `lykos/server/protocol.ts` (its source of truth) and
//! `docs/reference/engine-server.md`.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Bumped with the server's: a client of another version is refused.
pub const PROTOCOL_VERSION: u32 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Starting,
    Idle,
    Running,
    Waiting,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub cwd: String,
    pub status: SessionStatus,
    pub model: String,
    pub title: Option<String>,
    pub started_at: String,
    pub origin: String,
    pub ledger_session_id: Option<String>,
    /// A session opened from its archive: the specialist and effort its resume goes on with, until it answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specialist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageData {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub context_tokens: Option<f64>,
    pub context_window: Option<f64>,
    pub context_percent: Option<f64>,
    /// True when `context_tokens`/`context_percent` is Engine's post-compaction estimate rather than provider-measured (CMP-6).
    #[serde(default)]
    pub context_estimated: bool,
    /// The system prompt and tool schemas, estimated: what the context holds before a message.
    #[serde(default)]
    pub head_tokens: Option<f64>,
    pub run_usd: Option<f64>,
    /// LIVE-7: true when `run_usd` mixes priced and unpriced calls (`+?`).
    #[serde(default)]
    pub run_cost_partial: bool,
    pub today_usd: Option<f64>,
    pub cache_hit_ratio: Option<f64>,
    pub calls: u64,
    /// P5 #53: the old footer's counters.
    #[serde(default)]
    pub tokens: TokenCounters,
    /// P5 #53: the cache reading of the model in use.
    #[serde(default)]
    pub cache: Option<CacheGauge>,
    #[serde(default)]
    pub alerts: Vec<Alert>,
    #[serde(default)]
    pub outcome: Option<Outcome>,
    /// P24 T317: Code Mode breaker status text for the status line.
    #[serde(default)]
    pub codemode_status: Option<String>,
}

/// What fills the context window. `measured` is Pi's total; every part is an estimate.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdown {
    pub model: Option<String>,
    pub window: Option<f64>,
    pub measured: Option<f64>,
    pub parts: Vec<ContextPart>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPart {
    pub name: String,
    pub tokens: f64,
    #[serde(default)]
    pub count: Option<u64>,
    #[serde(default)]
    pub items: Vec<ContextItem>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextItem {
    pub name: String,
    pub tokens: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenCounters {
    pub fresh: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
    pub reasoning: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheGauge {
    pub model: String,
    pub pct: Option<f64>,
    /// `fresh`, `stale` or `unknown`.
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Alert {
    pub id: String,
    /// `info`, `warn` or `danger`.
    pub severity: String,
    pub message: String,
    pub remedy: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    pub value: String,
    pub source: Option<String>,
    /// Only from a verification command or a human.
    pub verified: bool,
}

/// What `session.options` answers: the lists a client's pickers show for one live session.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOptions {
    /// `provider/id`.
    pub model: String,
    pub models: Vec<ModelOption>,
    /// None: the model has no effort control.
    pub effort: Option<String>,
    pub efforts: Vec<String>,
    pub specialist: String,
    pub specialists: Vec<SpecialistOption>,
    pub providers: Vec<ProviderOption>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub context_window: Option<f64>,
    pub reasoning: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SpecialistOption {
    pub name: String,
    pub description: String,
}

/// `providers.list`'s rows: every provider `/connect` offers, with or without a session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderEntry {
    pub name: String,
    /// "oauth" (a browser sign-in) or "api_key": how it signs in first.
    pub login: String,
    /// It has a browser sign-in. An older server sends neither this nor `api_key`: `login` says which.
    #[serde(default)]
    pub oauth: Option<bool>,
    /// It takes an API key.
    #[serde(default, rename = "apiKey")]
    pub api_key: Option<bool>,
    /// It has a credential, its environment variable or a declared source already.
    pub configured: bool,
    pub reason: String,
}

impl ProviderEntry {
    pub fn signs_in_with_browser(&self) -> bool {
        self.oauth.unwrap_or(self.login == "oauth")
    }

    pub fn takes_api_key(&self) -> bool {
        self.api_key.unwrap_or(self.login != "oauth")
    }
}

/// `provider.models`' rows: every model a provider offers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderModel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default, rename = "contextWindow")]
    pub context_window: Option<f64>,
    /// The effort levels it takes, lowest first; `["off"]` when it does not reason.
    #[serde(default)]
    pub efforts: Vec<String>,
    /// A session can switch to it already; one the endpoint lists that its declaration lacks is added when shown.
    #[serde(default = "yes")]
    pub listed: bool,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderModelsResult {
    pub models: Vec<ProviderModel>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProvidersResult {
    pub providers: Vec<ProviderEntry>,
}

/// `credentials.list`'s rows: a provider's enabled credentials, never their secrets.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CredentialEntry {
    pub id: i64,
    /// "api_key" or "oauth".
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    /// Milliseconds since the epoch.
    #[serde(rename = "createdAt")]
    pub created_at: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CredentialsResult {
    pub credentials: Vec<CredentialEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SkillsResult {
    pub skills: Vec<NamedSkill>,
}

/// `skills.list`'s rows: what `/skill:name` runs, and what it is for.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NamedSkill {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderOption {
    pub name: String,
    pub auth: String,
    /// "reachable", "unreachable" or "unknown".
    pub reach: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CommandInfo {
    /// As typed, with its slash.
    pub name: String,
    pub description: String,
    /// "builtin", "skill", "extension" or "engine-extension".
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RequestOption {
    pub value: String,
    pub label: String,
    /// What the decision keeps allowing, shown while it is picked.
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestData {
    pub request_id: String,
    /// "approval" or "question".
    pub kind: String,
    pub title: String,
    pub detail: String,
    #[serde(default)]
    pub body: Option<String>,
    /// P5 #46: a write's or an edit's change as a unified diff.
    #[serde(default)]
    pub patch: Option<String>,
    pub options: Vec<RequestOption>,
    #[serde(default)]
    pub assumption: Option<String>,
    /// A typed answer that is a secret (an API key): shown masked.
    #[serde(default)]
    pub secret: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DiffLine {
    /// "add", "del", "ctx" or "hunk".
    pub kind: String,
    pub text: String,
}

/// One background job (`lykos/server/protocol.ts` `JobInfo`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub id: String,
    pub command: String,
    /// "running", "exited", "stopped", "capped" or "failed".
    pub status: String,
    pub started_at: String,
    #[serde(default)]
    pub exit_code: Option<i64>,
    /// P24 T317: "shell" or "script" (adopted background Code Mode scripts).
    #[serde(default)]
    pub kind: Option<String>,
}

/// A shell call holding the turn, which `session.background` would move.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ForegroundInfo {
    pub id: String,
    pub command: String,
}

/// What `session.job.logs` answers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobLog {
    pub text: String,
    pub next_offset: u64,
    pub size: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffData {
    pub path: String,
    pub lines: Vec<DiffLine>,
    /// How many changed lines `lines` leaves out, added and removed: the server cuts a long one.
    #[serde(default)]
    pub more_added: usize,
    #[serde(default)]
    pub more_removed: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum EventData {
    #[serde(rename = "session.status")]
    SessionStatus { session: SessionSummary },
    #[serde(rename = "message.user", rename_all = "camelCase")]
    MessageUser {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
    },
    #[serde(rename = "message.followup")]
    MessageFollowup { text: String },
    #[serde(rename = "message.delta", rename_all = "camelCase")]
    MessageDelta {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_tokens: Option<u64>,
    },
    /// A reply closed: the model that wrote it and how long its turn took, where the server knew.
    #[serde(rename = "message.end", rename_all = "camelCase")]
    MessageEnd {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    #[serde(rename = "thinking.delta", rename_all = "camelCase")]
    ThinkingDelta {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_tokens: Option<u64>,
    },
    /// A thinking block closed, with how long it took where the server saw it start.
    #[serde(rename = "thinking.end", rename_all = "camelCase")]
    ThinkingEnd {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    #[serde(rename = "tool.start", rename_all = "camelCase")]
    ToolStart {
        tool_id: String,
        name: String,
        summary: String,
        #[serde(default)]
        args: Value,
        #[serde(default)]
        parent_id: Option<String>,
    },
    #[serde(rename = "tool.update", rename_all = "camelCase")]
    ToolUpdate {
        tool_id: String,
        #[serde(default)]
        tool_count: Option<u32>,
    },
    #[serde(rename = "tool.end", rename_all = "camelCase")]
    ToolEnd {
        tool_id: String,
        name: String,
        ok: bool,
        /// How it went in a few words, shown after the call: `exit 101`, `14 matches`.
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        preview: Option<String>,
        #[serde(default)]
        diff: Option<DiffData>,
        #[serde(default)]
        parent_id: Option<String>,
        #[serde(default)]
        duration_ms: Option<u64>,
    },
    #[serde(rename = "turn.end")]
    TurnEnd,
    /// A fork or a rewind continued in a successor: what the tab shows is dropped, and its history follows.
    #[serde(rename = "transcript.reset")]
    TranscriptReset,
    /// The history a `transcript.reset` announced has all been sent: what follows is new.
    #[serde(rename = "transcript.replayed")]
    TranscriptReplayed,
    #[serde(rename = "system")]
    System {
        text: String,
        /// `error` when it says something went wrong; none for a plain note.
        #[serde(default)]
        level: Option<String>,
    },
    /// A compaction was queued for turn end (`phase` "queued"), dropped from that queue ("dequeued"), began
    /// ("start") or ended ("end"); an end carries the summary the model is sent in place of what it cut, or why it
    /// has none.
    #[serde(rename = "compaction")]
    Compaction {
        phase: String,
        #[serde(default)]
        aborted: bool,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        summary: Option<String>,
    },
    /// A transient provider failure entered (`phase` "start") or left ("end") retry backoff (LIVE-3 / GAP-15).
    #[serde(rename = "retry", rename_all = "camelCase")]
    Retry {
        phase: String,
        #[serde(default)]
        attempt: u64,
        #[serde(default)]
        max_attempts: u64,
        #[serde(default)]
        delay_ms: u64,
        #[serde(default)]
        reason: Option<String>,
        /// The provider's error in full, where `reason` is cut for the footer.
        #[serde(default)]
        detail: Option<String>,
        #[serde(default)]
        success: Option<bool>,
        #[serde(default)]
        error: Option<String>,
    },
    /// A slash command's answer, shown out of the conversation (#58 follow-up).
    #[serde(rename = "report")]
    Report {
        command: String,
        text: String,
        /// `/context`'s parts, for its window.
        #[serde(default)]
        context: Option<ContextBreakdown>,
    },
    #[serde(rename = "usage")]
    Usage { usage: UsageData },
    #[serde(rename = "request")]
    Request { request: RequestData },
    #[serde(rename = "request.resolved", rename_all = "camelCase")]
    RequestResolved { request_id: String, answer: String },
    /// The slash commands the session runs, sent once it has booted.
    #[serde(rename = "commands")]
    Commands { commands: Vec<CommandInfo> },
    /// The session put text back in the prompt: an undone prompt (P5 #42).
    #[serde(rename = "prompt.set")]
    PromptSet { text: String },
    /// The session's background jobs and running shell calls, whole, on every change (P5 #48).
    #[serde(rename = "jobs")]
    Jobs { jobs: Vec<JobInfo>, #[serde(default)] foreground: Vec<ForegroundInfo> },
    /// An event a newer server sends that this client does not know: kept in order, shown as nothing.
    #[serde(other)]
    Unknown,
}

/// One row of `sessions.history` (`lykos/server/history.ts`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRow {
    pub id: String,
    pub title: Option<String>,
    pub started_utc: String,
    pub ended_utc: Option<String>,
    pub model: Option<String>,
    pub parent_session_id: Option<String>,
    pub archived: bool,
    pub resumable: bool,
    pub project_path: Option<String>,
    pub project_name: Option<String>,
}

/// An MCP or `lykos run` session that runs now (P5 #51): its owner keeps it, `session.watch` shows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedInfo {
    /// `mcp` or `run`.
    pub owner: String,
    /// `running` or `waiting`.
    pub state: String,
    pub started_at: String,
    pub specialist: Option<String>,
}

/// `sessions.history`' answer: the rows, the live sessions by ledger id, and the delegated ones that run now.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct History {
    pub rows: Vec<HistoryRow>,
    pub live: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub delegated: std::collections::BTreeMap<String, DelegatedInfo>,
}

/// One row of `worktree.list`: a worktree of the project, the main checkout first.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Worktree {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub main: bool,
    /// A session runs there.
    #[serde(default)]
    pub sessions: bool,
}

/// One file of `vcs.diff` (P5 #46).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FileDiff {
    pub file: String,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
    #[serde(default)]
    pub patch: String,
    /// Why there is no patch: an empty file, a new mode, a binary file or one too large.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// `vcs.diff`: the workspace's changes against `base`, the merge base with `branch` or `HEAD`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WorkspaceDiff {
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    pub files: Vec<FileDiff>,
}

/// One event; `seq` counts from 1 per session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub event: String,
    pub session: String,
    pub seq: u64,
    /// A replayed run of deltas folded into one event stands for the seqs `from` to `seq` (PR 88 finding 50).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<u64>,
    pub data: EventData,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Welcome {
    pub protocol: u32,
    pub server: String,
    pub pid: u32,
    /// The server's code changed on disk since it started: it still runs the older build.
    #[serde(default)]
    pub stale: bool,
}
