//! The client against the real TypeScript engine server, with a scripted session child
//! (`lykos/server/scripted-child.fixture.ts`). Runs when `LYKOS_SERVE_CMD` names the server, as
//! `scripts/tui/client-test.mjs` sets it; skipped otherwise, since a plain `cargo test` has no Node.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use lykos_client::{Client, Error, Events, Item, Options, SessionStatus, Store, Update, PROTOCOL_VERSION};
use serde_json::json;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("lykos-client-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Feeds the store until `done` holds, saying what arrived when it does not.
fn pump(events: &Events, store: &mut Store, mut seen: impl FnMut(&Update), done: impl Fn(&Store) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !done(store) {
        let left = deadline.saturating_duration_since(Instant::now());
        match events.rx.recv_timeout(left) {
            Ok(u) => {
                seen(&u);
                if let Update::Event(e) = &u {
                    store.apply(e);
                }
            }
            Err(RecvTimeoutError::Timeout) => panic!("timed out; store: {store:#?}"),
            Err(RecvTimeoutError::Disconnected) => panic!("the events thread ended"),
        }
    }
}

fn turns(store: &Store) -> usize {
    store.sessions.values().map(|s| s.items.iter().filter(|i| matches!(i, Item::User(_))).count()).sum()
}

fn idle_after(store: &Store, n: usize) -> bool {
    turns(store) >= n && store.sessions.values().all(|s| s.summary.status == SessionStatus::Idle)
}

/// Against the real server: `node scripts/tui/client-test.mjs` sets LYKOS_SERVE_CMD and runs it. Plain `cargo test`
/// reports it ignored, never passed (PR 88 audit finding 55).
#[test]
#[ignore = "needs the engine server: node scripts/tui/client-test.mjs"]
fn starts_reuses_resyncs_and_refuses_an_old_protocol() {
    let serve = std::env::var("LYKOS_SERVE_CMD").expect("LYKOS_SERVE_CMD: run it through node scripts/tui/client-test.mjs");
    let root = temp("server");
    let home = root.join("home");
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    // The server inherits these: a throwaway home, so its trust store and project registry are not the user's.
    std::env::set_var("HOME", &home);
    std::env::set_var("USERPROFILE", &home);
    let mut opts = Options::from_env("client-test").unwrap();
    opts.dir = root.join("run");
    opts.serve = serde_json::from_str(&serve).unwrap();

    // Starts one when none runs; the next client reuses it.
    let mut a = Client::connect(opts.clone()).expect("connect, starting a server");
    assert!(a.started, "the first client started the server");
    let b = Client::connect(opts.clone()).expect("connect again");
    assert!(!b.started, "the second found it running");
    assert_eq!(a.welcome.pid, b.welcome.pid, "one server");

    let events = a.subscribe(BTreeMap::new());
    let mut store = Store::default();
    let started = a.request("session.start", json!({ "cwd": workspace, "trust": true })).expect("start a session");
    let id = started["id"].as_str().unwrap().to_string();
    pump(&events, &mut store, |_| {}, |s| s.sessions.get(&id).is_some_and(|s| s.summary.status == SessionStatus::Idle));
    a.request("session.prompt", json!({ "session": id, "text": "hello there" })).unwrap();
    pump(&events, &mut store, |_| {}, |s| idle_after(s, 1));

    // The server drops the events connection; what happens while it is down is replayed after it reconnects.
    let dropped = a.request("server.disconnect", json!({})).unwrap();
    assert!(dropped["closed"].as_u64().unwrap() >= 1);
    a.request("session.prompt", json!({ "session": id, "text": "while away" })).unwrap();
    let (mut down, mut up) = (false, false);
    pump(
        &events,
        &mut store,
        |u| match u {
            Update::Disconnected(_) => down = true,
            Update::Reconnected { new_server, .. } => {
                assert!(!new_server, "same server dropped the connection, not a restart");
                up = true;
            }
            Update::Event(_) | Update::Malformed(_) | Update::Refused(_) => {}
        },
        |s| idle_after(s, 2),
    );
    assert!(down && up, "the drop was seen and recovered from");

    // The store matches the server: the same as a fresh client fed the whole stream, and the same summary.
    let fresh = a.subscribe(BTreeMap::new());
    let mut whole = Store::default();
    let last = store.sessions[&id].last_seq;
    pump(&fresh, &mut whole, |_| {}, |s| s.sessions.get(&id).is_some_and(|s| s.last_seq >= last));
    assert_eq!(store, whole);
    let list = a.request("sessions.list", json!({})).unwrap();
    let summary: lykos_client::SessionSummary = serde_json::from_value(list[0].clone()).unwrap();
    assert_eq!(store.sessions[&id].summary, summary);
    let text: String = store.sessions[&id].items.iter().filter_map(|i| if let Item::Assistant(t) = i { Some(t.as_str()) } else { None }).collect();
    assert_eq!(text, "hello therewhile away");
    events.stop();
    fresh.stop();

    // TC-15: a refused reconnect (here a key that no longer matches the server's) is retried, not given up for
    // good, so the events thread picks the server up again once the key matches, without restarting the client.
    let refused = a.subscribe(BTreeMap::new());
    let mut seen_store = Store::default();
    pump(&refused, &mut seen_store, |_| {}, |s| s.sessions.contains_key(&id));
    let key_path = opts.dir.join("engine.key");
    let key = std::fs::read_to_string(&key_path).unwrap();
    std::fs::write(&key_path, "00".repeat(32)).unwrap();
    a.request("server.disconnect", json!({})).unwrap();
    let mut reasons = Vec::new();
    let until = Instant::now() + Duration::from_secs(4);
    while Instant::now() < until {
        match refused.rx.recv_timeout(Duration::from_millis(100)) {
            Ok(Update::Refused(m)) => reasons.push(m),
            Ok(Update::Event(e)) => {
                seen_store.apply(&e);
            }
            Ok(Update::Reconnected { .. }) => panic!("reconnected with a key the server does not hold"),
            Ok(_) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => panic!("the events thread ended on a refusal; reasons: {reasons:?}"),
        }
    }
    // Four seconds of retries at a backoff capped at 2 s: each refused attempt is reported, so a consumer that is gone
    // ends the thread, and the backoff keeps them apart.
    assert!((2..=8).contains(&reasons.len()), "a Refused per retry, backed off: {reasons:?}");
    assert!(reasons.iter().all(|r| r.contains("key")), "{reasons:?}");
    std::fs::write(&key_path, key).unwrap();
    let back = Instant::now() + Duration::from_secs(10);
    loop {
        match refused.rx.recv_timeout(back.saturating_duration_since(Instant::now())) {
            Ok(Update::Reconnected { new_server, .. }) => {
                assert!(!new_server, "the same server, reached again once the key matched");
                break;
            }
            Ok(Update::Event(e)) => {
                seen_store.apply(&e);
            }
            Ok(_) => {}
            Err(e) => panic!("never reconnected once the key matched: {e:?}"),
        }
    }
    // And the stream works again: a new turn's events arrive.
    a.request("session.prompt", json!({ "session": id, "text": "after the refusal" })).unwrap();
    pump(&refused, &mut seen_store, |_| {}, |s| idle_after(s, 3));
    refused.stop();

    // A client of an older protocol is refused, with both versions named.
    let mut old = opts.clone();
    old.protocol = 0;
    match Client::connect(old) {
        Err(Error::Protocol(m)) => assert!(m.contains(&format!("protocol {PROTOCOL_VERSION}")) && m.contains("speaks 0"), "{m}"),
        Err(e) => panic!("refused for the wrong reason: {e}"),
        Ok(_) => panic!("an old protocol was let in"),
    }

    // The server goes away; the next request starts a new one on a new connection instead of failing for good.
    let before = a.welcome.pid;
    a.request("server.shutdown", json!({})).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while lykos_client::try_connect_only(&opts).is_some() {
        assert!(Instant::now() < deadline, "the server never stopped");
        std::thread::sleep(Duration::from_millis(20));
    }
    // The first request may go out on the old connection before the old server lets go of it, and come back
    // Closed: it is not resent, since it may have run. The one after it reaches a new server.
    let list = match a.request("sessions.list", json!({})) {
        Err(Error::Closed | Error::Io(_)) => a.request("sessions.list", json!({})),
        other => other,
    }
    .expect("a request after the server restarted");
    assert_eq!(list, json!([]), "a new server, with no sessions");
    assert_ne!(a.welcome.pid, before, "the request connection moved to the new server");

    // An active event subscriber notices when the server restarts and reports new_server=true with empty live_sessions.
    let sub = a.subscribe(BTreeMap::new());
    let s2 = a.request("session.start", json!({ "cwd": workspace, "trust": true })).expect("start session on new server");
    let id2 = s2["id"].as_str().unwrap().to_string();
    let mut store2 = Store::default();
    pump(&sub, &mut store2, |_| {}, |s| s.sessions.get(&id2).is_some_and(|s| s.summary.status == SessionStatus::Idle));
    a.request("server.shutdown", json!({})).unwrap();
    let mut saw_restart = None;
    let deadline = Instant::now() + Duration::from_secs(30);
    while saw_restart.is_none() {
        let left = deadline.saturating_duration_since(Instant::now());
        match sub.rx.recv_timeout(left) {
            Ok(Update::Reconnected { new_server, live_sessions }) => {
                saw_restart = Some((new_server, live_sessions));
            }
            Ok(_) => {}
            Err(e) => panic!("timed out waiting for Reconnected after server.shutdown: {e}"),
        }
    }
    assert_eq!(saw_restart, Some((true, Vec::new())), "subscriber must report new_server=true and empty live_sessions");
    sub.stop();
    let _ = match a.request("server.shutdown", json!({})) {
        Err(Error::Closed | Error::Io(_)) => a.request("server.shutdown", json!({})),
        other => other,
    };
}
