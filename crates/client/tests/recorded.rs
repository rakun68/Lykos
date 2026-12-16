//! The store against a recorded event stream, with no server: a real session's events, recorded by
//! `lykos/server/session-child.test.ts` (`LYKOS_RECORD_EVENTS`).
use lykos_client::{Event, Item, SessionStatus, Store, ToolState};

fn recorded() -> Vec<Event> {
    include_str!("fixtures/session.ndjson")
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("every recorded line parses"))
        .collect()
}

fn fed(events: &[Event]) -> Store {
    let mut store = Store::default();
    for e in events {
        store.apply(e);
    }
    store
}

#[test]
fn a_recorded_session_builds_its_conversation() {
    let events = recorded();
    let store = fed(&events);
    assert_eq!(store.sessions.len(), 1);
    let s = store.sessions.values().next().unwrap();
    assert_eq!(s.summary.status, SessionStatus::Closed);
    assert_eq!(s.summary.title.as_deref(), Some("Reply with the word pong."));
    assert!(s.summary.ledger_session_id.is_some());
    assert_eq!(s.last_seq, events.len() as u64);
    assert_eq!(s.items[0], Item::User("Reply with the word pong.".into()));
    assert_eq!(s.items[1], Item::Assistant("pong".into()));
    assert_eq!(s.items[2], Item::User("Write note.txt.".into()));
    match &s.items[3] {
        Item::Tool { name, summary, state, .. } => {
            assert_eq!(name, "write");
            assert_eq!(summary, "note.txt");
            assert_eq!(*state, ToolState::Ok);
        }
        other => panic!("expected the write, got {other:?}"),
    }
    assert!(s.requests.is_empty(), "the approval was answered");
    let usage = s.usage.as_ref().expect("usage arrived");
    assert_eq!(usage.model.as_deref(), Some("m1"));
}

#[test]
fn a_replay_after_any_point_gives_the_same_store() {
    let events = recorded();
    let whole = fed(&events);
    for cut in 1..events.len() {
        // A client that saw the first `cut` events, dropped, and resubscribed after its last seq: the server
        // replays from there. An overlapping replay (the server sending some it already had) changes nothing.
        let mut store = fed(&events[..cut]);
        let overlap = cut.saturating_sub(3);
        for e in &events[overlap..] {
            store.apply(e);
        }
        assert_eq!(store, whole, "after a drop at {cut}");
    }
}

#[test]
fn a_gap_is_not_applied() {
    let events = recorded();
    let mut store = Store::default();
    store.apply(&events[0]);
    assert!(!store.apply(&events[2]), "seq 3 after seq 1 waits for seq 2");
    assert!(store.apply(&events[1]));
    assert!(store.apply(&events[2]));
}

/// What the server replays after `cut` (PR 88 finding 50): each run of one delta type folded into one event that
/// stands for the seqs `from` to `seq`, a run cut by `cut` starting one past it.
fn folded_after(events: &[Event], cut: usize) -> Vec<Event> {
    let mut out: Vec<Event> = Vec::new();
    for e in &events[cut..] {
        let delta = e.event == "message.delta" || e.event == "thinking.delta";
        if let Some(prev) = out.last_mut() {
            if delta && prev.event == e.event {
                let text = |ev: &Event| serde_json::to_value(&ev.data).unwrap()["text"].as_str().unwrap().to_owned();
                let joined = text(prev) + &text(e);
                let mut data = serde_json::to_value(&e.data).unwrap();
                data["text"] = joined.into();
                prev.from = Some(prev.from.unwrap_or(prev.seq));
                prev.seq = e.seq;
                prev.data = serde_json::from_value(data).unwrap();
                continue;
            }
        }
        out.push(e.clone());
    }
    out
}

#[test]
fn a_folded_replay_after_any_point_gives_the_same_store() {
    let events = recorded();
    let whole = fed(&events);
    assert_eq!(fed(&folded_after(&events, 0)), whole, "a whole replay with its deltas folded");
    for cut in 1..events.len() {
        let mut store = fed(&events[..cut]);
        for e in folded_after(&events, cut) {
            assert!(store.apply(&e), "after a drop at {cut}, seq {} applies", e.seq);
        }
        assert_eq!(store, whole, "after a drop at {cut}");
    }
}

#[test]
fn a_folded_event_that_does_not_start_right_after_the_last_is_not_applied() {
    let events = recorded();
    let mut store = fed(&events[..1]);
    let mut late = events[2].clone();
    late.from = Some(3);
    assert!(!store.apply(&late), "seqs 3 to 3 after seq 1 wait for seq 2");
}

#[test]
fn a_run_of_deltas_folded_mid_run_completes_the_reply() {
    let status = recorded()[0].clone();
    let at = |seq: u64, data: lykos_client::EventData| Event { event: String::new(), session: status.session.clone(), seq, from: None, data };
    let delta = |seq: u64, text: &str| Event { event: "message.delta".into(), ..at(seq, lykos_client::EventData::MessageDelta { text: text.into(), output_tokens: None }) };
    let live = vec![status.clone(), delta(2, "Hel"), delta(3, "lo "), delta(4, "there"), at(5, lykos_client::EventData::MessageEnd { model: None, duration_ms: None })];
    let whole = fed(&live);
    let mut store = fed(&live[..2]);
    // The server's replay after seq 2: the rest of the run as one event, standing for seqs 3 to 4.
    let rest = Event { from: Some(3), ..delta(4, "lo there") };
    assert!(store.apply(&rest));
    assert!(store.apply(&live[4]));
    assert_eq!(store, whole);
}

/// PR 88 audit findings 38, 39: a reply keeps its model and time, a thought its duration.
#[test]
fn a_reply_keeps_its_model_and_time_and_a_thought_its_duration() {
    use lykos_client::EventData;
    let status = recorded()[0].clone();
    let at = |seq: u64, data: EventData| Event { event: String::new(), session: status.session.clone(), seq, from: None, data };
    let mut store = fed(std::slice::from_ref(&status));
    for e in [
        at(2, EventData::ThinkingDelta { text: "hm".into(), output_tokens: None }),
        at(3, EventData::ThinkingEnd { duration_ms: Some(1_500) }),
        at(4, EventData::MessageDelta { text: "a".into(), output_tokens: None }),
        at(5, EventData::MessageEnd { model: Some("p/m".into()), duration_ms: Some(4_200) }),
        at(6, EventData::MessageEnd { model: Some("p/m".into()), duration_ms: Some(1) }),
    ] {
        assert!(store.apply(&e));
    }
    let s = store.sessions.values().next().unwrap();
    assert_eq!(
        s.items,
        [Item::Thinking("hm".into(), Some(1_500)), Item::Assistant("a".into()), Item::ReplyEnd { model: Some("p/m".into()), duration_ms: Some(4_200) }],
        "a second end with no reply open adds nothing"
    );
    let wire: Event = serde_json::from_str(r#"{"event":"x","session":"s","seq":1,"data":{"type":"message.end"}}"#).unwrap();
    assert_eq!(wire.data, EventData::MessageEnd { model: None, duration_ms: None }, "a bare end still parses");
    let with_tokens: Event = serde_json::from_str(r#"{"event":"x","session":"s","seq":2,"data":{"type":"message.delta","text":"hi","outputTokens":42}}"#).unwrap();
    assert_eq!(with_tokens.data, EventData::MessageDelta { text: "hi".into(), output_tokens: Some(42) });
    let bare_delta: Event = serde_json::from_str(r#"{"event":"x","session":"s","seq":3,"data":{"type":"thinking.delta","text":"hm"}}"#).unwrap();
    assert_eq!(bare_delta.data, EventData::ThinkingDelta { text: "hm".into(), output_tokens: None });
}
