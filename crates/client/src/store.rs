//! The client's copy of the server's state, fed only by events. Applying the same events in the same order gives
//! the same store; an event already applied (a replay overlapping what was seen) is skipped by its `seq`.
use std::collections::BTreeMap;

use crate::protocol::{CommandInfo, DiffData, Event, EventData, ForegroundInfo, JobInfo, RequestData, SessionStatus, SessionSummary, UsageData};

#[derive(Clone, Debug, PartialEq)]
pub enum ToolState {
    Running,
    Ok,
    Error,
}

/// P24 T317: a nested tool call executed inside a `codemode` script.
#[derive(Clone, Debug, PartialEq)]
pub struct NestedTool {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub state: ToolState,
    pub duration_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Item {
    User(String),
    Followup(String),
    Assistant(String),
    /// A thought, and how long it took once its block closed.
    Thinking(String, Option<u64>),
    Tool {
        id: String,
        name: String,
        summary: String,
        state: ToolState,
        /// How it went in a few words (`exit 101`), once it ended.
        note: Option<String>,
        preview: Option<String>,
        diff: Option<DiffData>,
        duration_ms: Option<u64>,
        children: Vec<NestedTool>,
        /// LIVE-6: tool calls started by a running subagent (`agent` tool).
        tool_count: u32,
    },
    System(String),
    /// A note that says something went wrong: a failed turn, a blocked prompt.
    Error(String),
    /// A run of provider retries: why the first failed, how many there were, and the most there may be.
    Retry { reason: String, attempt: u64, max_attempts: u64 },
    /// A compaction: running until it ends, then the summary the model is sent in place of what it cut, or
    /// `failed` (cancelled, or the engine's error).
    Compaction { running: bool, summary: Option<String>, failed: Option<String> },
    /// Under a reply: the model that wrote it and how long its turn took.
    ReplyEnd { model: Option<String>, duration_ms: Option<u64> },
    /// A recap for a user coming back (Claude Code's away summary). The client adds it: no event carries it, so
    /// a replay of the session's events leaves it out.
    Recap(String),
}

/// Active provider retry backoff state (LIVE-3 / GAP-15).
#[derive(Clone, Debug, PartialEq)]
pub struct RetryInfo {
    pub attempt: u64,
    pub max_attempts: u64,
    pub delay_ms: u64,
    pub reason: String,
}

/// How many in-place changes a session remembers for its views, at least.
const CHANGED_KEPT: usize = 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct Session {
    pub summary: SessionSummary,
    pub items: Vec<Item>,
    /// BFR-15: stable prompt ids for human `Item::User` entries, keyed by index in `items`.
    /// Absent for steers and automatic job-wake turns.
    pub prompt_ids: BTreeMap<usize, String>,
    pub usage: Option<UsageData>,
    /// Requests still waiting on an answer, oldest first.
    pub requests: Vec<RequestData>,
    /// The slash commands the session runs, once it has said.
    pub commands: Vec<CommandInfo>,
    pub last_seq: u64,
    /// Tool calls finished, and nested ones started: what a view kept from the items reads again when it changes.
    pub tool_ends: u64,
    /// Which item each of those changed, in order, the oldest dropped: a view lays out again only
    /// from the earliest item changed since it last looked, not the whole transcript (PR 88 audit finding 47).
    pub changed: Vec<usize>,
    /// The session's background jobs, and its shell calls holding the turn (P5 #48).
    pub jobs: Vec<JobInfo>,
    pub foreground: Vec<ForegroundInfo>,
    /// How many times the transcript was replaced (`transcript.reset`): a view keeps nothing it laid out before.
    pub resets: u64,
    /// The history the last `transcript.reset` announced is still arriving (until `transcript.replayed`).
    pub replaying: bool,
    /// How many items the transcript held when its last replay ended: what came after is new.
    pub replay_end: usize,
    /// True while a `/compact` sent mid-turn is queued to run when the turn ends.
    pub compaction_queued: bool,
    /// Active retry backoff, if the session is waiting to retry a failed provider call (LIVE-3).
    pub retry: Option<RetryInfo>,
    /// The running compaction's item, so asking whether one runs costs nothing on a long transcript.
    open_compaction: Option<usize>,
    /// True while an assistant message is streaming into the last item.
    open_assistant: bool,
    open_thinking: bool,
}

impl Session {
    pub fn new(summary: SessionSummary) -> Self {
        Session { summary, items: Vec::new(), prompt_ids: BTreeMap::new(), usage: None, requests: Vec::new(), commands: Vec::new(), last_seq: 0, tool_ends: 0, changed: Vec::new(), jobs: Vec::new(), foreground: Vec::new(), resets: 0, replaying: false, replay_end: 0, compaction_queued: false, retry: None, open_compaction: None, open_assistant: false, open_thinking: false }
    }

    /// BFR-15: stable prompt id for `items[item]`, if it is a human prompt that can be reverted or forked.
    pub fn prompt_id(&self, item: usize) -> Option<&str> {
        self.prompt_ids.get(&item).map(String::as_str)
    }

    /// Item `i` changed in place.
    fn touched(&mut self, i: usize) {
        self.tool_ends += 1;
        self.changed.push(i);
        // A view reads what changed since its last frame; one further behind than this lays out everything.
        if self.changed.len() >= 2 * CHANGED_KEPT {
            self.changed.drain(..CHANGED_KEPT);
        }
    }

    /// The earliest item changed since a view had seen `ends` changes; None when that is no longer known.
    pub fn changed_since(&self, ends: u64) -> Option<usize> {
        let dropped = self.tool_ends.checked_sub(self.changed.len() as u64)?;
        self.changed.get(ends.checked_sub(dropped)? as usize..)?.iter().min().copied()
    }

    fn close_stream(&mut self) {
        self.open_assistant = false;
        self.open_thinking = false;
    }

    /// True while an assistant reply is still streaming (before `message.end` or `turn.end`).
    pub fn is_writing(&self) -> bool {
        self.open_assistant
    }

    /// True while a thinking block is still streaming (before `thinking.end` or the next item).
    pub fn is_thinking(&self) -> bool {
        self.open_thinking
    }

    /// True while a compaction has started and not yet ended on a live session.
    pub fn is_compacting(&self) -> bool {
        self.summary.status != SessionStatus::Closed && !self.replaying && self.open_compaction.is_some()
    }

    /// Adds a recap at the transcript's end.
    pub fn push_recap(&mut self, text: String) {
        self.close_stream();
        self.items.push(Item::Recap(text));
    }

    /// Whether a recap was added since the user last wrote (`hasSummarySinceLastUserTurn`).
    pub fn recapped_since_user(&self) -> bool {
        for it in self.items.iter().rev() {
            match it {
                Item::Recap(_) => return true,
                Item::User(_) | Item::Followup(_) => return false,
                _ => {}
            }
        }
        false
    }

    /// Marks a session dead after the engine server restarted without it: closes any open stream, clears
    /// pending requests and jobs, ends any running compaction marker, marks the session `Closed`, and appends
    /// `notice` to the transcript.
    pub fn mark_lost(&mut self, notice: String) {
        self.summary.status = SessionStatus::Closed;
        self.close_stream();
        self.requests.clear();
        self.jobs.clear();
        self.foreground.clear();
        self.compaction_queued = false;
        self.open_compaction = None;
        self.replaying = false;
        for i in 0..self.items.len() {
            if let Item::Compaction { running: running @ true, failed, .. } = &mut self.items[i] {
                *running = false;
                if failed.is_none() {
                    *failed = Some("Engine server restarted".to_string());
                }
                self.touched(i);
            }
        }
        self.items.push(Item::System(notice));
    }

    fn apply(&mut self, data: &EventData) {
        match data {
            EventData::SessionStatus { session } => {
                self.summary = session.clone();
                if session.status == SessionStatus::Closed {
                    self.compaction_queued = false;
                    self.retry = None;
                }
            }
            EventData::MessageUser { text, prompt_id } => {
                self.close_stream();
                let idx = self.items.len();
                self.items.push(Item::User(text.clone()));
                if let Some(id) = prompt_id {
                    self.prompt_ids.insert(idx, id.clone());
                }
            }
            // A follow-up typed while a reply or a thought streams waits below it: the block goes on growing above it.
            EventData::MessageFollowup { text } => self.items.push(Item::Followup(text.clone())),
            EventData::MessageDelta { text, .. } => {
                self.retry = None;
                self.open_thinking = false;
                match streaming(&mut self.items) {
                    Some(Item::Assistant(s)) if self.open_assistant => s.push_str(text),
                    _ => {
                        self.items.push(Item::Assistant(text.clone()));
                        self.open_assistant = true;
                    }
                }
            }
            EventData::ThinkingDelta { text, .. } => {
                self.retry = None;
                self.open_assistant = false;
                match streaming(&mut self.items) {
                    Some(Item::Thinking(s, _)) if self.open_thinking => s.push_str(text),
                    _ => {
                        self.items.push(Item::Thinking(text.clone(), None));
                        self.open_thinking = true;
                    }
                }
            }
            EventData::MessageEnd { model, duration_ms } => {
                if self.open_assistant && (model.is_some() || duration_ms.is_some()) {
                    self.items.push(Item::ReplyEnd { model: model.clone(), duration_ms: *duration_ms });
                }
                self.close_stream();
            }
            EventData::ThinkingEnd { duration_ms } => {
                if let Some(Item::Thinking(_, ms)) = streaming(&mut self.items).filter(|_| self.open_thinking) {
                    *ms = *duration_ms;
                }
                self.open_thinking = false;
            }
            EventData::TurnEnd => {
                self.retry = None;
                self.close_stream();
            }
            EventData::TranscriptReset => {
                self.items.clear();
                self.prompt_ids.clear();
                self.requests.clear();
                self.changed.clear();
                self.tool_ends = 0;
                self.resets += 1;
                self.replaying = true;
                self.compaction_queued = false;
                self.retry = None;
                self.open_compaction = None;
                self.close_stream();
                // A fork or a rebuild ended the session the footer and the jobs list were about: its successor, starting,
                // says its own. An undo in place is the same session, whose usage and jobs go on.
                if self.summary.status == SessionStatus::Starting {
                    self.usage = None;
                    self.jobs.clear();
                    self.foreground.clear();
                }
            }
            EventData::TranscriptReplayed => {
                self.replaying = false;
                self.replay_end = self.items.len();
                // A compaction the history began and never ended is not running now.
                if let Some(i) = self.open_compaction.take() {
                    if let Some(Item::Compaction { running, failed, .. }) = self.items.get_mut(i) {
                        *running = false;
                        if failed.is_none() {
                            *failed = Some("Compaction did not finish".to_string());
                        }
                        self.touched(i);
                    }
                }
            }
            EventData::ToolStart { tool_id, name, summary, parent_id, .. } => {
                self.retry = None;
                if let Some(pid) = parent_id {
                    if let Some((i, children)) = self.items.iter_mut().enumerate().rev().find_map(|(i, it)| match it {
                        Item::Tool { id, children, .. } if id == pid => Some((i, children)),
                        _ => None,
                    }) {
                        children.push(NestedTool {
                            id: tool_id.clone(),
                            name: name.clone(),
                            summary: summary.clone(),
                            state: ToolState::Running,
                            duration_ms: None,
                        });
                        self.touched(i);
                        return;
                    }
                }
                self.close_stream();
                self.items.push(Item::Tool {
                    id: tool_id.clone(),
                    name: name.clone(),
                    summary: summary.clone(),
                    state: ToolState::Running,
                    note: None,
                    preview: None,
                    diff: None,
                    duration_ms: None,
                    children: Vec::new(),
                    tool_count: 0,
                });
            }
            EventData::ToolUpdate { tool_id, tool_count } => {
                if let Some(count) = tool_count {
                    if let Some((i, tc)) = self.items.iter_mut().enumerate().rev().find_map(|(i, it)| match it {
                        Item::Tool { id, tool_count, .. } if id == tool_id => Some((i, tool_count)),
                        _ => None,
                    }) {
                        *tc = *count;
                        self.touched(i);
                    }
                }
            }
            EventData::ToolEnd { tool_id, ok, note: n, preview: p, diff: d, parent_id, duration_ms: dur, .. } => {
                if let Some(pid) = parent_id {
                    let child = self.items.iter_mut().enumerate().rev().find_map(|(i, it)| match it {
                        Item::Tool { id, children, .. } if id == pid => {
                            children.iter_mut().rev().find(|c| c.id == *tool_id).map(|c| (i, c))
                        }
                        _ => None,
                    });
                    if let Some((i, c)) = child {
                        c.state = if *ok { ToolState::Ok } else { ToolState::Error };
                        c.duration_ms = *dur;
                        self.touched(i);
                        return;
                    }
                }
                let found = self.items.iter_mut().enumerate().rev().find_map(|(i, it)| match it {
                    Item::Tool { id, state, note, preview, diff, duration_ms, .. } if id == tool_id => Some((i, state, note, preview, diff, duration_ms)),
                    _ => None,
                });
                if let Some((i, state, note, preview, diff, duration_ms)) = found {
                    *note = n.clone();
                    *state = if *ok { ToolState::Ok } else { ToolState::Error };
                    *duration_ms = *dur;
                    *preview = p.clone();
                    if d.is_some() {
                        *diff = d.clone();
                    }
                    self.touched(i);
                }
            }
            EventData::System { text, level } => {
                self.close_stream();
                self.items.push(if level.as_deref() == Some("error") { Item::Error(text.clone()) } else { Item::System(text.clone()) });
            }
            EventData::Compaction { phase, aborted, error, summary: s } => {
                if phase == "queued" {
                    self.compaction_queued = true;
                    return;
                }
                if phase == "dequeued" {
                    self.compaction_queued = false;
                    return;
                }
                // A compaction that starts or ends is not the one `/compact` queued: an automatic one can run first, and
                // the queued one stays queued until the server says it left the queue.
                let failed = if *aborted { Some("cancelled".to_string()) } else { error.clone() };
                if phase == "start" {
                    self.close_stream();
                    self.open_compaction = Some(self.items.len());
                    self.items.push(Item::Compaction { running: true, summary: None, failed: None });
                    return;
                }
                let open = self.open_compaction.take().and_then(|i| match self.items.get_mut(i) {
                    Some(Item::Compaction { running: running @ true, summary, failed: f }) => Some((i, running, summary, f)),
                    _ => None,
                });
                match open {
                    Some((i, running, summary, f)) => {
                        *running = false;
                        *summary = s.clone();
                        *f = failed;
                        self.touched(i);
                    }
                    None => {
                        self.close_stream();
                        self.items.push(Item::Compaction { running: false, summary: s.clone(), failed });
                    }
                }
            }
            EventData::Retry { phase, attempt, max_attempts, delay_ms, reason, detail, .. } => {
                if phase == "start" {
                    // Kept in the transcript, so a turn that took long says why: one row a run of retries.
                    let at = self.items.len().checked_sub(1);
                    match (at, self.items.last_mut()) {
                        (Some(i), Some(Item::Retry { attempt: a, .. })) if *attempt > *a => {
                            *a = *attempt;
                            self.touched(i);
                        }
                        _ => {
                            self.close_stream();
                            let reason = detail.clone().or_else(|| reason.clone()).unwrap_or_default();
                            self.items.push(Item::Retry { reason, attempt: *attempt, max_attempts: *max_attempts });
                        }
                    }
                    self.retry = Some(RetryInfo {
                        attempt: *attempt,
                        max_attempts: *max_attempts,
                        delay_ms: *delay_ms,
                        reason: reason.clone().unwrap_or_default(),
                    });
                } else {
                    self.retry = None;
                }
            }
            EventData::Usage { usage } => self.usage = Some(usage.clone()),
            EventData::Request { request } => self.requests.push(request.clone()),
            EventData::RequestResolved { request_id, .. } => self.requests.retain(|r| &r.request_id != request_id),
            EventData::Commands { commands } => self.commands = commands.clone(),
            EventData::Jobs { jobs, foreground } => {
                self.jobs = jobs.clone();
                self.foreground = foreground.clone();
            }
            EventData::PromptSet { .. } | EventData::Report { .. } | EventData::Unknown => {}
        }
    }
}

/// The block a delta goes on: the last item, above the follow-ups typed while it streamed.
fn streaming(items: &mut [Item]) -> Option<&mut Item> {
    items.iter_mut().rev().find(|i| !matches!(i, Item::Followup(_)))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Store {
    pub sessions: BTreeMap<String, Session>,
}

impl Store {
    /// Applies one event. Returns false for one already applied, or one that arrived out of order.
    pub fn apply(&mut self, event: &Event) -> bool {
        let session = match self.sessions.get_mut(&event.session) {
            Some(s) => s,
            None => {
                // A session's first event is always its status; anything else for an unknown session is ignored, and
                // so is a later status of one this store forgot.
                let EventData::SessionStatus { session } = &event.data else { return false };
                if event.from.unwrap_or(event.seq) != 1 {
                    return false;
                }
                self.sessions.entry(event.session.clone()).or_insert_with(|| Session::new(session.clone()))
            }
        };
        // A folded run of deltas stands for the seqs `from` to `seq`: it applies when it starts right after the last.
        if event.from.unwrap_or(event.seq) != session.last_seq + 1 || event.seq < session.last_seq + 1 {
            return false;
        }
        session.apply(&event.data);
        session.last_seq = event.seq;
        true
    }

    /// The last seq applied per session: what a resubscribe asks to continue after.
    pub fn after(&self) -> BTreeMap<String, u64> {
        self.sessions.iter().map(|(id, s)| (id.clone(), s.last_seq)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(store: &mut Store, lines: &[serde_json::Value]) {
        for (i, data) in lines.iter().enumerate() {
            let seq = i as u64 + 1;
            let event: Event = serde_json::from_value(serde_json::json!({ "event": "", "session": "s1", "seq": seq, "data": data })).unwrap();
            assert!(store.apply(&event), "event {seq} applies");
        }
    }

    fn status() -> serde_json::Value {
        status_of("idle")
    }

    fn status_of(status: &str) -> serde_json::Value {
        serde_json::json!({ "type": "session.status", "session": {
            "id": "s1", "cwd": "/w", "status": status, "model": "m1", "title": null,
            "startedAt": "2026-12-01T00:00:00Z", "origin": "tui", "ledgerSessionId": null
        } })
    }

    fn usage_and_jobs() -> [serde_json::Value; 2] {
        [
            serde_json::json!({ "type": "usage", "usage": { "model": "m1", "contextTokens": 13946, "runUsd": 0.5, "calls": 3 } }),
            serde_json::json!({ "type": "jobs", "jobs": [{ "id": "j1", "command": "sleep 99", "status": "running", "startedAt": "2026-12-01T00:00:00Z" }],
                                "foreground": [{ "id": "f1", "command": "npm test" }] }),
        ]
    }

    #[test]
    fn a_reset_forgets_the_ended_sessions_usage_and_jobs() {
        let mut store = Store::default();
        let [usage, jobs] = usage_and_jobs();
        feed(&mut store, &[status(), usage, jobs, status_of("starting"), serde_json::json!({ "type": "transcript.reset" })]);
        let s = &store.sessions["s1"];
        assert_eq!(s.usage, None);
        assert!(s.jobs.is_empty());
        assert!(s.foreground.is_empty());
    }

    #[test]
    fn an_undo_in_place_keeps_the_sessions_usage_and_running_jobs() {
        let mut store = Store::default();
        let [usage, jobs] = usage_and_jobs();
        feed(&mut store, &[
            status(),
            usage,
            jobs,
            serde_json::json!({ "type": "message.user", "text": "kept" }),
            serde_json::json!({ "type": "transcript.reset" }),
            serde_json::json!({ "type": "message.user", "text": "kept" }),
        ]);
        let s = &store.sessions["s1"];
        assert!(s.replaying, "the history is still arriving");
        assert!(s.usage.is_some(), "the same session: its usage goes on");
        assert_eq!(s.jobs.len(), 1, "and its job still runs");
        assert_eq!(s.foreground.len(), 1);
        let mut store2 = store.clone();
        let next = store2.sessions["s1"].last_seq + 1;
        let event: Event = serde_json::from_value(serde_json::json!({ "event": "", "session": "s1", "seq": next, "data": { "type": "transcript.replayed" } })).unwrap();
        assert!(store2.apply(&event));
        let s = &store2.sessions["s1"];
        assert!(!s.replaying);
        assert_eq!(s.replay_end, 1, "what the replay held");
    }

    #[test]
    fn a_follow_up_typed_mid_thought_leaves_the_thought_whole_and_timed() {
        let mut store = Store::default();
        feed(&mut store, &[
            status(),
            serde_json::json!({ "type": "thinking.delta", "text": "hmm" }),
            serde_json::json!({ "type": "message.followup", "text": "and also this" }),
            serde_json::json!({ "type": "thinking.delta", "text": " more" }),
            serde_json::json!({ "type": "thinking.end", "durationMs": 1200 }),
            serde_json::json!({ "type": "message.delta", "text": "answer" }),
            serde_json::json!({ "type": "message.followup", "text": "one more" }),
            serde_json::json!({ "type": "message.delta", "text": " goes on" }),
        ]);
        let s = &store.sessions["s1"];
        assert_eq!(
            s.items,
            vec![
                Item::Thinking("hmm more".into(), Some(1200)),
                Item::Followup("and also this".into()),
                Item::Assistant("answer goes on".into()),
                Item::Followup("one more".into()),
            ]
        );
    }

    #[test]
    fn compaction_tracks_running_queued_and_interrupted_replay() {
        let mut store = Store::default();
        feed(&mut store, &[
            status(),
            serde_json::json!({ "type": "compaction", "phase": "queued" }),
        ]);
        assert!(store.sessions["s1"].compaction_queued);
        assert!(!store.sessions["s1"].is_compacting());

        let mut seq = store.sessions["s1"].last_seq;
        let mut push = |store: &mut Store, data: serde_json::Value| {
            seq += 1;
            let event: Event = serde_json::from_value(serde_json::json!({ "event": "", "session": "s1", "seq": seq, "data": data })).unwrap();
            assert!(store.apply(&event));
        };
        // An automatic compaction that runs while the /compact waits leaves it queued.
        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "start" }));
        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "end", "summary": "auto" }));
        assert!(store.sessions["s1"].compaction_queued, "the queued /compact has not run");
        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "dequeued" }));
        assert!(!store.sessions["s1"].compaction_queued);

        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "start" }));
        assert!(store.sessions["s1"].is_compacting());

        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "end", "aborted": true }));
        assert!(!store.sessions["s1"].is_compacting());
        assert_eq!(
            store.sessions["s1"].items[1..],
            [Item::Compaction { running: false, summary: None, failed: Some("cancelled".into()) }]
        );

        push(&mut store, serde_json::json!({ "type": "transcript.reset" }));
        push(&mut store, serde_json::json!({ "type": "compaction", "phase": "start" }));
        assert!(!store.sessions["s1"].is_compacting(), "replaying is not live compacting");
        push(&mut store, serde_json::json!({ "type": "transcript.replayed" }));
        assert!(!store.sessions["s1"].is_compacting());
        assert_eq!(
            store.sessions["s1"].items,
            vec![Item::Compaction { running: false, summary: None, failed: Some("Compaction did not finish".into()) }]
        );
    }
}

#[cfg(test)]
mod changed {
    use super::*;

    #[test]
    fn a_view_asks_what_changed_since_it_looked_and_the_list_stays_small() {
        let mut s = Session::new(serde_json::from_value(serde_json::json!({ "id": "s", "title": null, "status": "idle", "cwd": "/", "model": "m", "startedAt": "", "origin": "tui", "ledgerSessionId": null })).unwrap());
        for i in 0..5000 {
            s.touched(i);
        }
        assert!(s.changed.len() < 2 * CHANGED_KEPT);
        assert_eq!((s.changed_since(4998), s.changed_since(5000), s.changed_since(3)), (Some(4998), None, None));
    }
}
