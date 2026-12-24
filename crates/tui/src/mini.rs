//! `lykos-tui --mini` (P5 #44), as OpenCode's `opencode mini` (`mini/runtime.lifecycle.ts`, `mini/scrollback.writer.tsx`):
//! no alternate screen. The transcript goes into the terminal's own scrollback a row at a time, once the row is done
//! changing, and a footer under it holds what still changes and the prompt.
use lykos_client::Item;

use crate::app::App;
use crate::transcript::{self, Row};

/// What is already in the scrollback: the items printed whole, and the rows printed of the next one.
#[derive(Debug, Default)]
pub struct Mini {
    session: Option<String>,
    items: usize,
    partial: usize,
    /// The session's `transcript.reset` count when last seen.
    resets: u64,
    /// A fork or a rewind replaced the transcript: what it replays (until `transcript.replayed`) is the conversation
    /// the scrollback already holds, up to where it was cut, so none of it is printed again.
    replaying: bool,
    /// How many items of the conversation the scrollback shows, an undo's included: the scrollback keeps what an undo
    /// took back, so a `/redo` that brings it back prints nothing, and one that brings back more prints the rest.
    /// Anything printed after an undo replaces what it took back.
    shown: usize,
}

impl Mini {
    /// The rows to print now, and the rows still changing, for the footer.
    pub fn take(&mut self, app: &App, width: usize) -> (Vec<Row>, Vec<Row>) {
        let Some(s) = app.current() else { return (Vec::new(), Vec::new()) };
        // Another session, or one rebuilt shorter (an undo): print from where it now stands.
        if self.session.as_deref() != Some(s.summary.id.as_str()) {
            self.session = Some(s.summary.id.clone());
            (self.items, self.partial, self.shown) = (0, 0, 0);
            (self.resets, self.replaying) = (s.resets, false);
        }
        if s.resets != self.resets {
            if !self.replaying {
                self.shown = self.shown.max(self.items);
            }
            (self.resets, self.replaying) = (s.resets, true);
        }
        if self.replaying {
            (self.items, self.partial) = (if s.replaying { s.items.len() } else { s.replay_end.min(self.shown) }, 0);
            self.replaying = s.replaying;
        }
        if s.items.len() < self.items {
            (self.items, self.partial) = (s.items.len(), 0);
        }
        let before = self.items;
        let lay = transcript::layout(&app.layout_cache, s, app.look(), width, app.tick, None);
        let (mut print, mut live) = (Vec::new(), Vec::new());
        let mut printing = true;
        for (_, b) in lay.blocks() {
            if b.last < self.items {
                continue;
            }
            let from = self.partial.min(b.rows.len());
            // A prompt is done once sent.
            let done = b.done || (b.leaf && matches!(s.items.get(b.first), Some(Item::User(_) | Item::Followup(_) | Item::System(_))));
            if printing && done {
                print.extend_from_slice(&b.rows[from..]);
                (self.items, self.partial) = (b.last + 1, 0);
                continue;
            }
            // An answer streaming in: every row before its last line of text is done, except rows that may still
            // become or grow a markdown table (TUI-23).
            if printing && b.leaf {
                let default_hold = b.rows.iter().rposition(|r| !r.text.trim().is_empty()).unwrap_or(0);
                // The layout found it from the tail it rendered: no frame parses the whole reply again.
                let hold = b.table_hold.map_or(default_hold, |h| h.min(default_hold)).max(from);
                print.extend_from_slice(&b.rows[from..hold]);
                self.partial = hold;
                live.extend_from_slice(&b.rows[hold..]);
            } else {
                live.extend_from_slice(&b.rows[if printing { from } else { 0 }..]);
            }
            printing = false;
        }
        if self.items > before {
            self.shown = self.items;
        }
        (print, live)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lykos_client::{Event, EventData, SessionStatus, SessionSummary};

    fn status(status: SessionStatus) -> EventData {
        let session = SessionSummary {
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
        EventData::SessionStatus { session }
    }

    fn texts(rows: &[Row]) -> Vec<String> {
        rows.iter().map(|r| r.text.clone()).filter(|t| !t.trim().is_empty()).collect()
    }

    #[test]
    fn rows_print_once_when_done_and_the_streaming_one_waits_in_the_footer() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Running));
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        ev(&mut app, EventData::MessageDelta { text: "line one\n\nline".into(), output_tokens: None });
        let (print, live) = m.take(&app, 40);
        assert_eq!(texts(&print), ["go", "line one"]);
        assert_eq!(texts(&live), ["line"]);
        ev(&mut app, EventData::MessageDelta { text: " two".into(), output_tokens: None });
        let (print, live) = m.take(&app, 40);
        assert_eq!(texts(&print), Vec::<String>::new(), "nothing twice");
        assert_eq!(texts(&live), ["line two"]);
        ev(&mut app, EventData::ToolStart { tool_id: "t".into(), name: "bash".into(), summary: "ls".into(), args: serde_json::Value::Null, parent_id: None });
        let (print, live) = m.take(&app, 40);
        assert_eq!(texts(&print), ["line two"], "an item after it: the answer is done");
        assert_eq!(texts(&live), ["⠋ Running command…"], "the running group stays in the footer");
        ev(&mut app, EventData::ToolEnd { note: None, tool_id: "t".into(), name: "bash".into(), ok: true, preview: None, diff: None, parent_id: None, duration_ms: None });
        ev(&mut app, status(SessionStatus::Idle));
        let (print, live) = m.take(&app, 40);
        assert_eq!((texts(&print), texts(&live), app.current().unwrap().summary.status), (vec!["+ 1 command".to_string()], vec![], SessionStatus::Idle), "the turn ended: everything is printed");
        assert_eq!(m.take(&app, 40).0.len(), 0);
    }

    #[test]
    fn a_fork_replays_its_history_without_printing_it_twice() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Running));
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        ev(&mut app, EventData::MessageDelta { text: "went".into(), output_tokens: None });
        ev(&mut app, EventData::TurnEnd);
        ev(&mut app, status(SessionStatus::Idle));
        assert_eq!(texts(&m.take(&app, 40).0), ["go", "went"]);
        // /fork: the parent ends, and the fork's history replaces the transcript while it starts.
        ev(&mut app, status(SessionStatus::Starting));
        ev(&mut app, EventData::TranscriptReset);
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        assert_eq!(texts(&m.take(&app, 40).0), Vec::<String>::new());
        ev(&mut app, EventData::MessageDelta { text: "went".into(), output_tokens: None });
        ev(&mut app, EventData::TurnEnd);
        ev(&mut app, EventData::TranscriptReplayed);
        ev(&mut app, status(SessionStatus::Idle));
        assert_eq!(texts(&m.take(&app, 40).0), Vec::<String>::new(), "the history is in the scrollback already");
        ev(&mut app, EventData::MessageUser { text: "in the fork".into(), prompt_id: None });
        assert_eq!(texts(&m.take(&app, 40).0), ["in the fork"]);
    }

    #[test]
    fn an_undo_in_place_replays_without_printing_and_what_follows_prints_once() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Idle));
        for (q, a) in [("one", "first"), ("two", "second")] {
            ev(&mut app, EventData::MessageUser { text: q.into(), prompt_id: None });
            ev(&mut app, EventData::MessageDelta { text: a.into(), output_tokens: None });
            ev(&mut app, EventData::TurnEnd);
        }
        assert_eq!(texts(&m.take(&app, 40).0), ["one", "first", "two", "second"]);
        // /undo in place: the session stays idle, and its history arrives over more than one frame.
        ev(&mut app, EventData::TranscriptReset);
        ev(&mut app, EventData::MessageUser { text: "one".into(), prompt_id: None });
        assert_eq!(texts(&m.take(&app, 40).0), Vec::<String>::new());
        ev(&mut app, EventData::MessageDelta { text: "first".into(), output_tokens: None });
        ev(&mut app, EventData::TurnEnd);
        ev(&mut app, EventData::TranscriptReplayed);
        ev(&mut app, EventData::MessageUser { text: "three".into(), prompt_id: None });
        assert_eq!(texts(&m.take(&app, 40).0), ["three"], "the replay is not printed again, and what follows it is printed");
    }

    #[test]
    fn a_replay_prints_only_the_turns_the_scrollback_has_never_shown() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let replay = |ev: &mut dyn FnMut(&mut App, EventData), app: &mut App, turns: &[(&str, &str)]| {
            ev(app, EventData::TranscriptReset);
            for (q, a) in turns {
                ev(app, EventData::MessageUser { text: (*q).into(), prompt_id: None });
                ev(app, EventData::MessageDelta { text: (*a).into(), output_tokens: None });
                ev(app, EventData::TurnEnd);
            }
            ev(app, EventData::TranscriptReplayed);
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Idle));
        replay(&mut ev, &mut app, &[("one", "first")]);
        assert_eq!(texts(&m.take(&app, 40).0), ["one", "first"], "a session opened from the list prints its history once");
        // A replay that brings back a turn the scrollback has never shown prints it.
        replay(&mut ev, &mut app, &[("one", "first"), ("two", "second")]);
        assert_eq!(texts(&m.take(&app, 40).0), ["two", "second"]);
        // /undo, drawn, then /redo: the scrollback still shows the turn the undo took, so it is not printed again.
        replay(&mut ev, &mut app, &[("one", "first")]);
        assert!(texts(&m.take(&app, 40).0).is_empty());
        replay(&mut ev, &mut app, &[("one", "first"), ("two", "second")]);
        assert!(texts(&m.take(&app, 40).0).is_empty(), "printed once already");
        // /undo, then a new prompt: it replaces the turn taken back, and an undo of it then a redo prints nothing.
        replay(&mut ev, &mut app, &[("one", "first")]);
        m.take(&app, 40);
        ev(&mut app, EventData::MessageUser { text: "three".into(), prompt_id: None });
        ev(&mut app, EventData::MessageDelta { text: "third".into(), output_tokens: None });
        ev(&mut app, EventData::TurnEnd);
        assert_eq!(texts(&m.take(&app, 40).0), ["three", "third"]);
        replay(&mut ev, &mut app, &[("one", "first")]);
        m.take(&app, 40);
        replay(&mut ev, &mut app, &[("one", "first"), ("three", "third")]);
        assert!(texts(&m.take(&app, 40).0).is_empty());
    }

    #[test]
    fn a_follow_up_typed_mid_reply_leaves_the_reply_printing_whole() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Running));
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        ev(&mut app, EventData::MessageDelta { text: "half".into(), output_tokens: None });
        ev(&mut app, EventData::MessageFollowup { text: "and this".into() });
        let (print, live) = m.take(&app, 40);
        assert_eq!(texts(&print), ["go"]);
        assert_eq!(texts(&live), ["half", "and this"], "the reply still streams above the follow-up");
        ev(&mut app, EventData::MessageDelta { text: " and the rest".into(), output_tokens: None });
        let (_, live) = m.take(&app, 40);
        assert_eq!(texts(&live)[0], "half and the rest", "laid out again as it grows");
        ev(&mut app, EventData::TurnEnd);
        ev(&mut app, status(SessionStatus::Idle));
        let (print, _) = m.take(&app, 40);
        assert_eq!(texts(&print), ["half and the rest", "and this"], "printed whole, once it ended");
    }

    #[test]
    fn a_streaming_table_is_held_until_settled_and_printed_whole() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        let mut printed = Vec::new();
        ev(&mut app, status(SessionStatus::Running));
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        // Header + partial rule: "Intro" may print, but "| a | b |" must not print as a paragraph.
        ev(&mut app, EventData::MessageDelta { text: "Intro\n\n| a | b |\n|".into(), output_tokens: None });
        let (p, _) = m.take(&app, 50);
        let t = texts(&p);
        assert_eq!(t, ["go", "Intro"], "only prompt and settled intro should print: {t:?}");
        printed.extend(t);
        // Rule + first data row: table is still open and may widen.
        ev(&mut app, EventData::MessageDelta { text: "---|---|\n| 1 | 2 |".into(), output_tokens: None });
        let (p, live) = m.take(&app, 50);
        assert!(texts(&p).is_empty(), "open table must stay held back: {:?}", texts(&p));
        assert!(texts(&live).iter().any(|r| r.contains('┌')), "table shows in footer while streaming");
        // Wider row arrives: still open.
        ev(&mut app, EventData::MessageDelta { text: "\n| 10000 | 20000 |".into(), output_tokens: None });
        let (p, _) = m.take(&app, 50);
        assert!(texts(&p).is_empty(), "growing table must stay held back: {:?}", texts(&p));
        // Blank line + following paragraph settles the table: the entire wide table prints once.
        ev(&mut app, EventData::MessageDelta { text: "\n\nAfter".into(), output_tokens: None });
        let (p, live) = m.take(&app, 50);
        let t = texts(&p);
        assert!(t.iter().any(|r| r.starts_with('┌')), "settled table prints top border: {t:?}");
        assert!(t.iter().any(|r| r.contains("10000") && r.contains("20000")), "settled table has wide row: {t:?}");
        assert!(t.iter().any(|r| r.starts_with('└')), "settled table prints bottom border: {t:?}");
        let table_widths: Vec<usize> = t.iter().filter(|r| r.starts_with('┌') || r.starts_with('│') || r.starts_with('├') || r.starts_with('└')).map(|r| lykos_term::display_width(r)).collect();
        assert!(table_widths.len() >= 5 && table_widths.iter().all(|&w| w == table_widths[0]), "all table rows share final width: {t:?}");
        assert_eq!(texts(&live), ["After"]);
        printed.extend(t);
        ev(&mut app, EventData::TurnEnd);
        ev(&mut app, status(SessionStatus::Idle));
        let (p, live) = m.take(&app, 50);
        assert_eq!(texts(&p), ["After"]);
        assert!(texts(&live).is_empty());
        assert!(!printed.iter().any(|r| r == "| a | b |"), "raw table header never leaked into scrollback: {printed:?}");
    }

    #[test]
    fn the_table_hold_comes_from_the_rendered_tail_and_matches_the_whole_reply() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 1;
        let mut ev = |app: &mut App, data| {
            app.on_event(&Event { event: String::new(), session: "s1".into(), seq, from: None, data });
            seq += 1;
        };
        let mut m = Mini::default();
        ev(&mut app, status(SessionStatus::Running));
        ev(&mut app, EventData::MessageUser { text: "go".into(), prompt_id: None });
        let reply = "Intro line\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 10 | 20 |\n\nAfter it\nx | y\n\n```\ncode | here\n```\nlast | row\n|--|\n";
        let mut sent = String::new();
        for ch in reply.chars() {
            sent.push(ch);
            ev(&mut app, EventData::MessageDelta { text: ch.to_string(), output_tokens: None });
            m.take(&app, 50);
            let s = app.current().unwrap();
            let lay = transcript::layout(&app.layout_cache, s, app.look(), 50, app.tick, None);
            let (_, b) = lay.blocks().find(|(_, b)| b.leaf && matches!(s.items.get(b.first), Some(Item::Assistant(_)))).unwrap();
            assert_eq!(b.table_hold, crate::markdown::streaming_table_hold(&sent, 47), "after {sent:?}");
        }
        // Frames with no new text parse nothing: the spinner ticks while a table streams.
        crate::markdown::reset_parsed_bytes();
        for _ in 0..20 {
            app.tick += 1;
            m.take(&app, 50);
        }
        assert_eq!(crate::markdown::parsed_bytes(), 0);
    }
}
