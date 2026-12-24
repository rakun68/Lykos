//! Find the user's engine server or start one, send requests, and follow events on a second connection that
//! reconnects and resubscribes after the last seq it saw. Two connections because a synchronous Windows pipe
//! handle serializes reads and writes: one blocked reading events would hold every request behind it.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::address::{engine_dir, engine_path, read_key};
use crate::conn::{Conn, Error, Result};
use crate::protocol::{Event, EventData, SessionStatus, Welcome, PROTOCOL_VERSION};

#[derive(Clone, Debug)]
pub struct Options {
    pub dir: PathBuf,
    /// The command that starts a server: `LYKOS_SERVE_CMD` (a JSON array), else `lykos serve`.
    pub serve: Vec<String>,
    pub name: String,
    pub protocol: u32,
    /// How long a started server has to begin listening.
    pub start_timeout: Duration,
    /// How long a single RPC request waits for its answer before timing out.
    pub request_timeout: Duration,
}

impl Options {
    pub fn from_env(name: &str) -> std::io::Result<Options> {
        let serve = std::env::var("LYKOS_SERVE_CMD")
            .ok()
            .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    // `lykos` is an npm shim, a .cmd file `CreateProcess` does not run on its own.
                    vec!["cmd".into(), "/d".into(), "/c".into(), "lykos".into(), "serve".into()]
                } else {
                    vec!["lykos".into(), "serve".into()]
                }
            });
        Ok(Options {
            dir: engine_dir()?,
            serve,
            name: name.into(),
            protocol: PROTOCOL_VERSION,
            start_timeout: Duration::from_secs(20),
            request_timeout: Duration::from_secs(30),
        })
    }
}

/// A connection that works now, or why not: `Absent` means start one.
fn try_connect(opts: &Options) -> Result<Option<(Conn, Welcome)>> {
    let key = match read_key(&opts.dir) {
        Ok(k) => k,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    match Conn::open(&engine_path(&opts.dir), &key, &opts.name, opts.protocol) {
        Ok(c) => Ok(Some(c)),
        Err(Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Whether a server answers now, without starting one: tests that wait for one to stop.
pub fn try_connect_only(opts: &Options) -> Option<Welcome> {
    try_connect(opts).ok().flatten().map(|(_, w)| w)
}

/// Starts `lykos serve` outside this process's console and process group, so it outlives the client.
fn start_server(opts: &Options) -> Result<()> {
    let mut cmd = Command::new(&opts.serve[0]);
    cmd.args(&opts.serve[1..]).env("LYKOS_ENGINE_DIR", &opts.dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW: not on the client's (pseudo)console, so closing it spares the server.
        cmd.creation_flags(0x0000_0200 | 0x0800_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

/// Connects, starting a server when none answers. Returns whether this call started it.
pub fn connect_or_start(opts: &Options) -> Result<(Conn, Welcome, bool)> {
    if let Some((c, w)) = try_connect(opts)? {
        return Ok((c, w, false));
    }
    start_server(opts)?;
    let deadline = Instant::now() + opts.start_timeout;
    loop {
        if let Some((c, w)) = try_connect(opts)? {
            return Ok((c, w, true));
        }
        if Instant::now() > deadline {
            return Err(Error::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, format!("no engine server answered within {:?} of starting one", opts.start_timeout))));
        }
        thread::sleep(Duration::from_millis(20));
    }
}

pub struct Client {
    opts: Options,
    conn: Option<Conn>,
    pub welcome: Welcome,
    pub started: bool,
    next_id: u64,
}

impl Client {
    pub fn connect(opts: Options) -> Result<Client> {
        let (conn, welcome, started) = connect_or_start(&opts)?;
        Ok(Client { opts, conn: Some(conn), welcome, started, next_id: 1 })
    }

    /// One request and its response, bounded by `opts.request_timeout`. The request connection never subscribes, so
    /// nothing else arrives on it.
    ///
    /// A connection that broke (the server restarted, or exited idle and a new one started) is replaced: a request
    /// whose write failed never reached the server and is sent again on the new connection. One whose write went
    /// through and whose answer was lost, timed out or cancelled is not resent, since it may have run: the caller
    /// sees the error, the old connection is dropped, and the next request opens a fresh one.
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.request_with(method, params, self.opts.request_timeout, None)
    }

    /// One request with an explicit timeout and optional cancellation flag.
    pub fn request_with(&mut self, method: &str, params: Value, timeout: Duration, cancel: Option<&AtomicBool>) -> Result<Value> {
        if self.conn.is_none() {
            self.reconnect()?;
        }
        let id = self.next_id;
        self.next_id += 1;
        let timeout = (!unbounded(method, &params)).then_some(timeout);
        let msg = json!({ "id": id, "method": method, "params": params });
        if let Err(e) = self.conn.as_mut().expect("connected above").send(&msg) {
            if !broken(&e) {
                return Err(e);
            }
            self.reconnect()?;
            self.conn.as_mut().expect("reconnected above").send(&msg)?;
        }
        match self.answer(id, method, timeout, cancel) {
            Err(e) if broken(&e) => {
                // Drop the connection so a late answer on it cannot desynchronise the next request, without
                // blocking the caller on a reconnect attempt right now.
                self.conn = None;
                Err(e)
            }
            other => other,
        }
    }

    fn reconnect(&mut self) -> Result<()> {
        let (conn, welcome, started) = connect_or_start(&self.opts)?;
        self.conn = Some(conn);
        self.welcome = welcome;
        self.started |= started;
        Ok(())
    }

    /// Waits for answer `id`; `timeout` `None` waits as long as the server takes (see `unbounded`).
    fn answer(&mut self, id: u64, method: &str, timeout: Option<Duration>, cancel: Option<&AtomicBool>) -> Result<Value> {
        let deadline = timeout.map(|t| Instant::now() + t);
        loop {
            let remaining = deadline.map(|d| d.saturating_duration_since(Instant::now()));
            if remaining.is_some_and(|r| r.is_zero()) {
                return Err(Error::Timeout(timeout_message(method, timeout.unwrap_or_default())));
            }
            let conn = self.conn.as_mut().ok_or(Error::Closed)?;
            let v = match conn.recv_with(remaining, cancel) {
                Ok(Some(v)) => v,
                Ok(None) => return Err(Error::Closed),
                Err(Error::Timeout(_)) => return Err(Error::Timeout(timeout_message(method, timeout.unwrap_or_default()))),
                Err(e) => return Err(e),
            };
            // Said of the connection, not of one request (a request too large): the server closes it next.
            if v["id"].as_i64() == Some(-1) {
                self.conn = None;
                return Err(Error::Server(v["error"]["message"].as_str().unwrap_or("the engine server refused the request").to_string()));
            }
            if v["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(m) = v["error"]["message"].as_str() {
                return Err(Error::Server(m.to_string()));
            }
            return Ok(v["result"].clone());
        }
    }

    /// Follows every session's events from `after` on, on a thread of its own.
    pub fn subscribe(&self, after: BTreeMap<String, u64>) -> Events {
        let (tx, rx) = mpsc::channel();
        let stop = follow_in_thread(self.opts.clone(), after, move |u| tx.send(u).is_ok());
        Events { rx, stop }
    }

    /// Follows the events as `subscribe` does, handing each to `sink` on the events thread itself; `sink` returns
    /// false once nobody takes them, which ends the thread. No channel and no thread of the caller's in between.
    pub fn subscribe_with(&self, after: BTreeMap<String, u64>, sink: impl FnMut(Update) -> bool + Send + 'static) {
        follow_in_thread(self.opts.clone(), after, sink);
    }
}

/// Requests whose answer waits on work that may rightly take minutes: a model call (`session.aside`), booting or
/// resuming a session (`session.start`, `session.move`, `session.options` with `wake: true`), waiting for a session
/// child to exit (`session.move`, `session.archive`), git worktree operations, transcript export, or sign-in.
/// They get no timeout; cutting one off would report a failure for work the server still finishes.
pub fn unbounded(method: &str, params: &Value) -> bool {
    match method {
        "session.aside"
        | "session.recap"
        | "session.shell"
        | "session.start"
        | "session.move"
        | "session.archive"
        | "worktree.create"
        | "worktree.remove"
        | "session.export"
        | "provider.login" => true,
        "session.options" => params.get("wake").and_then(Value::as_bool) == Some(true),
        _ => false,
    }
}

fn timeout_message(method: &str, timeout: Duration) -> String {
    if timeout.as_secs() >= 1 {
        format!("request '{method}' timed out after {}s", timeout.as_secs())
    } else {
        format!("request '{method}' timed out after {}ms", timeout.as_millis())
    }
}

/// Whether an error means the connection is gone or out of sync, as opposed to the server refusing the request.
fn broken(e: &Error) -> bool {
    matches!(e, Error::Io(_) | Error::Closed | Error::Timeout(_) | Error::Cancelled)
}

/// What the event thread hands the UI.
#[derive(Debug)]
pub enum Update {
    Event(Event),
    /// A known event whose payload failed to deserialise was skipped so the stream does not loop.
    Malformed(String),
    /// The events connection dropped; the thread is reconnecting.
    Disconnected(String),
    /// The server refused this client (its key or protocol); the thread keeps trying, as a key rotated by a restart
    /// or a server of this protocol may come back. Sent on each refused attempt (at most every 2 s), so a consumer
    /// that is gone ends the thread.
    Refused(String),
    /// Resubscribed; the replay of what was missed follows as ordinary events.
    /// `new_server` is true when the server process changed (crash/restart or idle exit);
    /// `live_sessions` are the session IDs the server currently holds.
    Reconnected { new_server: bool, live_sessions: Vec<String> },
}

pub struct Events {
    pub rx: Receiver<Update>,
    stop: Arc<AtomicBool>,
}

/// Starts the events thread; the flag it returns stops it reconnecting.
fn follow_in_thread(opts: Options, after: BTreeMap<String, u64>, sink: impl FnMut(Update) -> bool + Send + 'static) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(after));
    let flag = stop.clone();
    thread::Builder::new()
        .name("lykos-events".into())
        .spawn(move || follow(opts, seen, sink, flag))
        .expect("spawn the events thread");
    stop
}

impl Events {
    /// Stops reconnecting. The thread ends at its next event or failed connect.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn follow(opts: Options, seen: Arc<Mutex<BTreeMap<String, u64>>>, mut sink: impl FnMut(Update) -> bool, stop: Arc<AtomicBool>) {
    let mut first = true;
    // A loss or refusal was reported: the next subscription says Reconnected, the first one too (TC-15).
    let mut lost = false;
    let mut last_pid: Option<u32> = None;
    let mut backoff = Duration::from_millis(50);
    while !stop.load(Ordering::Relaxed) {
        let result = (|| -> Result<()> {
            let (mut conn, welcome, started) = connect_or_start(&opts)?;
            let new_server = !first && (started || last_pid.is_some_and(|p| p != welcome.pid));
            if new_server {
                seen.lock().unwrap().clear();
            }
            let after = seen.lock().unwrap().clone();
            conn.send(&json!({ "id": 1, "method": "subscribe", "params": { "after": after } }))?;
            let live_sessions = read_subscribe_sessions(&mut conn, opts.request_timeout, &stop)?;
            if lost && !sink(Update::Reconnected { new_server, live_sessions }) {
                return Ok(());
            }
            first = false;
            lost = false;
            last_pid = Some(welcome.pid);
            backoff = Duration::from_millis(50);
            follow_stream(|| conn.recv(), &seen, &mut sink, &stop)
        })();
        match result {
            Ok(()) => return,
            Err(e @ (Error::Protocol(_) | Error::Auth(_))) => {
                if !sink(Update::Refused(e.to_string())) {
                    return;
                }
                lost = true;
                thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(2));
            }
            Err(e) => {
                lost = true;
                if !sink(Update::Disconnected(e.to_string())) {
                    return;
                }
                thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(2));
            }
        }
    }
}

fn read_subscribe_sessions(conn: &mut Conn, timeout: Duration, stop: &AtomicBool) -> Result<Vec<String>> {
    let v = conn.recv_with(Some(timeout), Some(stop))?.ok_or(Error::Closed)?;
    if let Some(m) = v["error"]["message"].as_str() {
        return Err(Error::Server(m.to_string()));
    }
    Ok(v["result"]["sessions"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|s| s["id"].as_str().map(str::to_string)).collect())
        .unwrap_or_default())
}

fn follow_stream(
    mut recv: impl FnMut() -> Result<Option<Value>>,
    seen: &Mutex<BTreeMap<String, u64>>,
    sink: &mut impl FnMut(Update) -> bool,
    stop: &AtomicBool,
) -> Result<()> {
    loop {
        let v = match recv() {
            Ok(Some(v)) => v,
            Ok(None) => return Err(Error::Closed),
            // A line that is not JSON even after repair (too deep, cut short) was read whole: report and skip it.
            // Failing would reconnect, replay the same line and fail again, holding up every event after it.
            Err(Error::Malformed(m)) => {
                if !sink(Update::Malformed(format!("skipped an unreadable line from the engine server: {m}"))) || stop.load(Ordering::Relaxed) {
                    return Ok(());
                }
                continue;
            }
            Err(e) => return Err(e),
        };
        if v.get("event").is_none() {
            continue;
        }
        // A session with a gap in its seqs (an unreadable line was skipped, or the server lost some) goes on after it:
        // the store drops an event that does not follow the last one, so the session would freeze without a word.
        let filler = gap_filler(&v, &seen.lock().unwrap());
        if let Some(filler) = filler {
            record_seen(&mut seen.lock().unwrap(), &filler);
            if !sink(Update::Event(filler)) {
                return Ok(());
            }
        }
        match Event::deserialize(&v) {
            Ok(event) => {
                if !record_seen(&mut seen.lock().unwrap(), &event) {
                    continue;
                }
                if !sink(Update::Event(event)) || stop.load(Ordering::Relaxed) {
                    return Ok(());
                }
            }
            Err(err) => {
                // A known event whose payload does not match this client's schema must not trigger an endless
                // reconnect-and-replay loop: advance its seq with an `Unknown` placeholder so later events still
                // apply cleanly, and surface a notice once.
                if let Some(placeholder) = malformed_placeholder(&v) {
                    if !record_seen(&mut seen.lock().unwrap(), &placeholder) {
                        continue;
                    }
                    let notice = format!("skipped malformed {} event #{}: {err}", placeholder.event, placeholder.seq);
                    if !sink(Update::Event(placeholder)) || !sink(Update::Malformed(notice)) || stop.load(Ordering::Relaxed) {
                        return Ok(());
                    }
                } else {
                    let name = v.get("event").and_then(Value::as_str).unwrap_or("unknown");
                    let notice = format!("skipped malformed {name} event: {err}");
                    if !sink(Update::Malformed(notice)) || stop.load(Ordering::Relaxed) {
                        return Ok(());
                    }
                }
            }
        }
    }
}

/// An `Unknown` event standing for the seqs lost between the last event of `v`'s session and `v`. The store applies an
/// event only when it follows the last one, so without it a session with a skipped line would take no event again.
fn gap_filler(v: &Value, seen: &BTreeMap<String, u64>) -> Option<Event> {
    let session = v.get("session")?.as_str()?;
    let start = v.get("from").and_then(Value::as_u64).or_else(|| v.get("seq")?.as_u64())?;
    let last = *seen.get(session)?;
    (start > last + 1).then(|| Event { event: String::new(), session: session.to_string(), seq: start - 1, from: Some(last + 1), data: EventData::Unknown })
}

fn malformed_placeholder(v: &Value) -> Option<Event> {
    let event = v.get("event")?.as_str()?.to_string();
    let session = v.get("session")?.as_str()?.to_string();
    let seq = v.get("seq")?.as_u64()?;
    let from = v.get("from").and_then(Value::as_u64);
    Some(Event { event, session, seq, from, data: EventData::Unknown })
}

/// Advances the last seen seq for `event.session`, returning false for an older duplicate. Drops the entry once
/// the session closes so a long-lived client's sequence map does not retain closed session IDs (PR 88 finding 51).
fn record_seen(seen: &mut BTreeMap<String, u64>, event: &Event) -> bool {
    let last = seen.get(&event.session).copied().unwrap_or(0);
    if event.seq <= last {
        return false;
    }
    if matches!(&event.data, EventData::SessionStatus { session } if session.status == SessionStatus::Closed) {
        seen.remove(&event.session);
    } else {
        seen.insert(event.session.clone(), event.seq);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SessionSummary;

    #[test]
    fn record_seen_skips_duplicates_and_forgets_closed_sessions() {
        let mut seen = BTreeMap::new();
        let summary = |status| SessionSummary {
            id: "s1".into(),
            cwd: "/w".into(),
            status,
            model: "m".into(),
            title: None,
            started_at: String::new(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        let ev = |seq, data| Event { event: String::new(), session: "s1".into(), seq, from: None, data };
        assert!(record_seen(&mut seen, &ev(1, EventData::SessionStatus { session: summary(SessionStatus::Running) })));
        assert_eq!(seen.get("s1"), Some(&1));
        assert!(!record_seen(&mut seen, &ev(1, EventData::MessageDelta { text: "dup".into(), output_tokens: None })));
        assert!(record_seen(&mut seen, &ev(2, EventData::SessionStatus { session: summary(SessionStatus::Closed) })));
        assert!(!seen.contains_key("s1"), "closed session leaves the sequence map");
    }

    #[test]
    fn model_calls_and_session_boots_have_no_request_timeout() {
        let empty = json!({});
        assert!(unbounded("session.aside", &empty));
        assert!(unbounded("session.recap", &empty));
        assert!(unbounded("session.start", &empty));
        assert!(unbounded("session.move", &empty));
        assert!(unbounded("session.archive", &empty));
        assert!(unbounded("session.options", &json!({ "session": "s1", "wake": true })));
        assert!(unbounded("worktree.create", &empty));
        assert!(unbounded("worktree.remove", &empty));
        assert!(unbounded("session.export", &empty));
        assert!(unbounded("provider.login", &empty));
        assert!(!unbounded("session.prompt", &empty));
        assert!(!unbounded("session.options", &empty));
        assert!(!unbounded("session.options", &json!({ "session": "s1", "wake": false })));
        assert!(!unbounded("session.close", &empty));
        assert!(!unbounded("sessions.list", &empty));
        assert!(!unbounded("provider.models", &empty));
    }

    #[test]
    fn malformed_known_event_is_skipped_without_reconnecting() {
        use crate::store::{Item, Store};
        let mut incoming = vec![
            // seq 1: valid session.status
            json!({
                "event": "session.status",
                "session": "s1",
                "seq": 1,
                "data": {
                    "type": "session.status",
                    "session": {
                        "id": "s1",
                        "cwd": "/w",
                        "status": "running",
                        "model": "m",
                        "title": null,
                        "startedAt": "2026-12-14T00:00:00Z",
                        "origin": "tui",
                        "ledgerSessionId": null
                    }
                }
            }),
            // seq 2: known event type `session.status` with missing required field `startedAt`
            json!({
                "event": "session.status",
                "session": "s1",
                "seq": 2,
                "data": {
                    "type": "session.status",
                    "session": {
                        "id": "s1",
                        "cwd": "/w",
                        "status": "running",
                        "model": "m",
                        "title": null,
                        "origin": "tui",
                        "ledgerSessionId": null
                    }
                }
            }),
            // seq 3: valid message.delta after the malformed event
            json!({
                "event": "message.delta",
                "session": "s1",
                "seq": 3,
                "data": { "type": "message.delta", "text": "hello after malformed" }
            }),
        ]
        .into_iter();
        let seen = Mutex::new(BTreeMap::new());
        let stop = AtomicBool::new(false);
        let mut updates = Vec::new();
        let res = follow_stream(|| Ok(incoming.next()), &seen, &mut |u| {
            updates.push(u);
            true
        }, &stop);
        // Must reach EOF (Error::Closed), never Error::Malformed (which would trigger an infinite reconnect loop).
        assert!(matches!(res, Err(Error::Closed)), "expected clean EOF, got {res:?}");
        assert_eq!(seen.lock().unwrap().get("s1"), Some(&3), "seq must advance past malformed event to 3");
        let mut store = Store::default();
        for u in &updates {
            if let Update::Event(e) = u {
                assert!(store.apply(e), "event seq {} should apply cleanly", e.seq);
            }
        }
        assert_eq!(store.sessions["s1"].items, vec![Item::Assistant("hello after malformed".into())]);
        let malformed_notices: Vec<_> = updates.iter().filter(|u| matches!(u, Update::Malformed(_))).collect();
        assert_eq!(malformed_notices.len(), 1, "should surface one malformed-event notice");
    }

    #[test]
    fn an_unreadable_line_is_skipped_without_reconnecting() {
        let mut incoming = vec![
            Err(Error::Malformed("recursion limit exceeded".into())),
            Ok(Some(json!({ "event": "message.delta", "session": "s1", "seq": 1, "data": { "type": "message.delta", "text": "after" } }))),
            Ok(None),
        ]
        .into_iter();
        let seen = Mutex::new(BTreeMap::new());
        let stop = AtomicBool::new(false);
        let mut updates = Vec::new();
        let res = follow_stream(|| incoming.next().unwrap(), &seen, &mut |u| {
            updates.push(u);
            true
        }, &stop);
        assert!(matches!(res, Err(Error::Closed)), "read on to the end, got {res:?}");
        assert!(matches!(&updates[0], Update::Malformed(m) if m.contains("recursion limit")), "{updates:?}");
        assert!(matches!(&updates[1], Update::Event(e) if e.seq == 1), "{updates:?}");
    }

    /// The store applies an event only when it follows the last one, so the seq of a skipped line must be filled, or
    /// the session takes no event again.
    #[test]
    fn a_session_goes_on_after_an_unreadable_line() {
        use crate::store::Store;
        let status = |session: &str, seq: u64, status: &str| {
            json!({ "event": "session.status", "session": session, "seq": seq, "data": { "type": "session.status", "session": {
                "id": session, "cwd": "/w", "status": status, "model": "m", "title": null,
                "startedAt": "2026-12-22T00:00:00Z", "origin": "tui", "ledgerSessionId": null
            } } })
        };
        let mut incoming = vec![
            Ok(Some(status("s1", 1, "running"))),
            Ok(Some(status("s2", 1, "running"))),
            // s1's seq 2 and s2's seq 2 and 3 are lost; s2's next event is a folded run that starts at 4.
            Err(Error::Malformed("recursion limit exceeded".into())),
            Err(Error::Malformed("recursion limit exceeded".into())),
            Err(Error::Malformed("recursion limit exceeded".into())),
            Ok(Some(status("s1", 3, "idle"))),
            Ok(Some(json!({ "event": "message.delta", "session": "s2", "seq": 6, "from": 4, "data": { "type": "message.delta", "text": "abc" } }))),
            Ok(Some(status("s2", 7, "idle"))),
            Ok(None),
        ]
        .into_iter();
        let seen = Mutex::new(BTreeMap::new());
        let stop = AtomicBool::new(false);
        let mut store = Store::default();
        let _ = follow_stream(|| incoming.next().unwrap(), &seen, &mut |u| {
            if let Update::Event(e) = u {
                assert!(store.apply(&e), "applies: {e:?}");
            }
            true
        }, &stop);
        assert_eq!(store.sessions["s1"].summary.status, SessionStatus::Idle);
        assert_eq!(store.sessions["s2"].summary.status, SessionStatus::Idle);
        assert_eq!(*seen.lock().unwrap(), BTreeMap::from([("s1".to_string(), 3), ("s2".to_string(), 7)]));
    }
}
