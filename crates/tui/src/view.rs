//! The two screens, drawn into a cell buffer. Layout follows OpenCode's TUI at `4332e24`: the home screen
//! (`routes/home.tsx`), the session screen (`routes/session/index.tsx`), the prompt box (`component/prompt/index.tsx`)
//! and its metadata row (`component/prompt/metadata.tsx`). Differences are listed in #37's closing comment.
use std::rc::Rc;

use lykos_client::{Item, Session, SessionStatus};
use lykos_term::{Attr, Buffer, Cell, Color, Scroll, Style};

use crate::app::{App, Dialog, Frame, Info, InputArea, Link, List, Row as ListRow};
use crate::editor::{Chip, Editor};
use crate::keymap;
use crate::menu::Menu;
use crate::theme::{self, c};
use crate::transcript::{self, Block, Row, SPINNER};
use crate::wrap::wrap;
use unicode_width::UnicodeWidthStr;


/// One transcript row: where it starts, its text, its style, and an optional bar in the first column.
/// Draws the frame and returns where the cursor goes.
pub fn draw(app: &App, buf: &mut Buffer) -> Option<(u16, u16)> {
    let cursor = draw_screen(app, buf);
    toasts(app, buf);
    theme::paint_base(buf);
    cursor
}

thread_local! {
    /// The session's buffer while it draws beside the sidebar or the docked viewer, reused while the size holds.
    static SCRATCH: std::cell::RefCell<Buffer> = std::cell::RefCell::new(Buffer::new(0, 0));
}

/// The widest a toast grows; a longer message wraps.
const TOAST_WIDTH: u16 = 48;

/// #58 item 5: short messages at the top right, over dialogs too, newest last, each wrapped to `TOAST_WIDTH`; each
/// goes after `TOAST_TIME`.
fn toasts(app: &App, buf: &mut Buffer) {
    use crate::app::ToastKind;
    let p = pad(buf.width);
    let room = buf.width.saturating_sub(2 * p).min(TOAST_WIDTH);
    let mut y = 1;
    for t in &app.toasts {
        if y >= buf.height || room < 8 {
            break;
        }
        let (mark, icon) = match t.kind {
            ToastKind::Success => (c().pine, "✓ "),
            ToastKind::Warning => (c().gold, "! "),
            ToastKind::Error => (c().love, "✗ "),
            ToastKind::Info => (c().accent, ""),
        };
        let lines = wrap(&format!("{icon}{}", t.text.trim_end()), (room - 4) as usize);
        let tw = (lines.iter().map(|l| l.width()).max().unwrap_or(0) as u16 + 4).min(room);
        let x = buf.width - p - tw;
        let bg = Style::default().on(c().overlay);
        for l in &lines {
            if y >= buf.height {
                break;
            }
            buf.fill(x, y, tw, 1, bg);
            buf.set(x, y, Cell { ch: '┃', style: Style::fg(mark).on(c().overlay) });
            buf.text(x + 2, y, tw.saturating_sub(3), l, theme::text().on(c().overlay));
            y += 1;
        }
    }
}

/// From the start until the engine server's settings arrive, in place of the TUI: the logo, what it waits for, and
/// a bar of the steps done.
fn loading(app: &App, buf: &mut Buffer) {
    use crate::app::Link;
    let (w, h) = (buf.width, buf.height);
    let logo: [&str; 3] = ["█   █ █ █ █ ███ ███", "█    █  ██  █ █ █▄▄", "███  █  █ █ ███ ▄▄█"];
    let top = h.saturating_sub(8) / 2;
    for (i, l) in logo.iter().enumerate() {
        let lw = l.chars().count() as u16;
        buf.text(w.saturating_sub(lw) / 2, top + i as u16, lw, l, Style::fg(c().accent));
    }
    let (done, step, style) = match &app.link {
        Link::Connecting => (1, "Starting the engine server…".to_string(), theme::muted()),
        Link::Ready => (2, "Loading settings…".to_string(), theme::muted()),
        Link::Lost(m) | Link::Failed(m) => (1, m.clone(), Style::fg(c().love)),
    };
    let cells: String = (0..12).map(|i| if i < done * 4 { '▰' } else { '▱' }).collect();
    let centre = |s: &str| w.saturating_sub(s.width() as u16) / 2;
    buf.text(centre(&cells), top + 5, w, &cells, Style::fg(c().accent));
    let rows = wrap(&step, (w as usize).saturating_sub(4).max(1));
    for (i, row) in rows.iter().enumerate() {
        buf.text(centre(row), top + 7 + i as u16, w, row, style);
    }
    if matches!(app.link, Link::Failed(_)) {
        let hint = "Press r to try again. `lykos serve` in another terminal shows why it does not start.";
        for (i, row) in wrap(hint, (w as usize).saturating_sub(4).max(1)).iter().enumerate() {
            buf.text(centre(row), top + 8 + (rows.len() + i) as u16, w, row, theme::muted());
        }
    }
}

fn draw_screen(app: &App, buf: &mut Buffer) -> Option<(u16, u16)> {
    let (w, h) = (buf.width, buf.height);
    app.tab_hits.borrow_mut().clear();
    *app.hits.borrow_mut() = crate::mouse::Hits::default();
    if w < 10 || h < 6 {
        buf.text(0, 0, w, "lykos", theme::text());
        return None;
    }
    if app.loading {
        loading(app, buf);
        return None;
    }
    let pad = pad(w);
    app.side.width.set(w);
    let docked = crate::diffview::dock_width(app, w).is_some();
    let sw = crate::diffview::session_width(app, w);
    // A request waiting takes the keys, so a full-screen viewer steps aside for it. A terminal pane on a narrow
    // screen covers the session too (P5 #48).
    let full = (app.diff.is_some() && !docked && app.request().is_none()) || sw == 0;
    let cursor = if full {
        None
    } else if sw < w {
        // Beside the docked viewer or the sidebar, the session draws at the width it leaves, into a buffer kept from
        // frame to frame: a new one each frame was an allocation the size of the screen (Neon's TUI gaps, F2).
        let mut left = SCRATCH.with(|s| std::mem::replace(&mut *s.borrow_mut(), Buffer::new(0, 0)));
        if (left.width, left.height) == (sw, h) {
            left.clear();
        } else {
            left = Buffer::new(sw, h);
        }
        let cursor = match app.current() {
            None => home(app, &mut left, crate::view::pad(sw)),
            Some(session) => session_screen(app, session, &mut left, crate::view::pad(sw)),
        };
        buf.copy_left(&left);
        // The terminal scrolls whole rows: what then differs on the right is written again, so the hint holds.
        buf.scroll = left.scroll;
        SCRATCH.with(|s| *s.borrow_mut() = left);
        // The viewer has the keys; a request's typed answer keeps its cursor.
        cursor.filter(|_| !docked || app.request().is_some())
    } else {
        match app.current() {
            None => home(app, buf, pad),
            Some(session) => session_screen(app, session, buf, pad),
        }
    };
    if app.diff.is_some() && (docked || full) {
        crate::diffview::draw(app, buf);
    } else {
        crate::sidebar::draw(app, buf);
    }
    let pane = crate::terminal::draw(app, buf);
    crate::request::draw_expanded(app, buf);
    if app.dialog.is_some() {
        dialog(app, buf);
        return None;
    }
    if app.terms.focused && app.terminal_shown() {
        return pane;
    }
    cursor
}

/// The input's width at this screen width: what up and down move through.
pub fn input_cols(app: &App, w: u16) -> usize {
    let w = crate::diffview::session_width(app, w);
    let width = w.saturating_sub(2 * pad(w));
    input_width(if app.current().is_none() && !app.mini { width.min(75) } else { width })
}

/// `routes/home.tsx`: the logo and the prompt box centred, the prompt at most 75 columns wide.
fn home(app: &App, buf: &mut Buffer, pad: u16) -> Option<(u16, u16)> {
    let (w, h) = (buf.width, buf.height);
    app.frame.set(None);
    let width = (w - 2 * pad).min(75);
    let x = (w - width) / 2;
    let prompt = prompt_height(app, width, h);
    let logo: [&str; 3] = ["█   █ █ █ █ ███ ███", "█    █  ██  █ █ █▄▄", "███  █  █ █ ███ ▄▄█"];
    let block = logo.len() as u16 + 2 + prompt + 2;
    let top = h.saturating_sub(block + 1) / 2;
    for (i, line) in logo.iter().enumerate() {
        let lw = line.chars().count() as u16;
        buf.text((w.saturating_sub(lw)) / 2, top + i as u16, lw, line, Style::fg(c().accent));
    }
    let tip = "/ commands · @ files · ! shell";
    let vw = tip.width() as u16;
    if vw <= w {
        buf.text((w - vw) / 2, top + logo.len() as u16, vw, tip, theme::muted());
    }
    let y = top + logo.len() as u16 + 2;
    let cursor = prompt_box(app, buf, x, y, width, h);
    if let Some(n) = &app.notice {
        buf.text(x + 1, y + prompt + 1, width.saturating_sub(1), n, Style::fg(c().love));
    }
    footer_line(app, buf, 0, h - 1, w, pad);
    cursor
}

/// `routes/session/index.tsx`: the transcript fills the screen above the prompt box, following the newest row.
fn session_screen(app: &App, session: &Session, buf: &mut Buffer, pad: u16) -> Option<(u16, u16)> {
    let (w, h) = (buf.width, buf.height);
    let inner_w = w - 2 * pad;
    let prompt = prompt_height(app, inner_w, h);
    let prompt_y = h.saturating_sub(prompt);
    // The chat in one large box (P5 decision 5): a border round the transcript, the title on its top edge.
    let box_h = prompt_y.saturating_sub(1);
    if box_h >= 3 {
        buf.border(pad - 1, 0, inner_w + 2, box_h, Style::fg(c().overlay));
        tab_strip(app, session, buf, pad + 1, inner_w.saturating_sub(4));
        let bar = app.prefs.scrollbar;
        let text_w = inner_w.saturating_sub(2 + u16::from(bar));
        let opened = app.opened.get(&session.summary.id);
        let before = app.frame.get();
        // The last frame's layout lets go of the settled run, so the cache can grow it in place.
        app.laid.replace(None);
        let mut lay = transcript::layout(&app.layout_cache, session, app.look(), text_w as usize, app.tick, opened);
        // What is not the session's: its start, and the prompts waiting for the turn.
        let mut tail = Block { first: usize::MAX, ..Block::default() };
        // OpenCode: a new session's first prompt shows at once, as sent; the footer's spinner says it is starting.
        if session.summary.status == SessionStatus::Starting {
            if app.queue_here().is_empty() {
                let accent = Style::fg(c().accent);
                let mut spans = vec![transcript_span(format!("{} ", spinner(app)), accent)];
                spans.extend(transcript::shimmer("Starting the session...", app.tick, accent, c().text, app.prefs.animations));
                tail.rows.push(Row::rich(3, spans));
            }
            for q in app.queue_here() {
                transcript::prompt_rows(q, text_w as usize, true, &mut tail.rows);
            }
        } else {
            for q in app.queue_here() {
                tail.rows.push(Row::plain(3, format!("queued: {}", first_line(q)), theme::muted()));
            }
        }
        // Claude Code's task list under the spinner, here at the transcript's end: the `todo`
        // tool's latest list while any of it is open, unless the sidebar beside shows it or `session.todos.toggle`
        // hid it.
        if app.todo_panel_open() && crate::sidebar::place(app, w) != Some(crate::sidebar::Place::Beside) {
            let content = crate::sidebar::content(app, session);
            let open = content.todos.iter().any(|t| matches!(t.status, crate::sidebar::Status::Pending | crate::sidebar::Status::Doing));
            if open {
                let rows = crate::sidebar::panel_rows(&content.todos, h);
                if !rows.is_empty() {
                    tail.rows.push(Row::plain(3, String::new(), theme::muted()));
                }
                let room = (text_w as usize).saturating_sub(5);
                for (mark, status, text) in rows {
                    let (mark_style, style) = match status {
                        crate::sidebar::Status::Done => {
                            let m = theme::muted();
                            (Style::fg(c().pine), Style { attr: m.attr.with(Attr::STRIKE), ..m })
                        }
                        crate::sidebar::Status::Doing => (Style::fg(c().accent), Style::fg(c().text).bold()),
                        crate::sidebar::Status::Pending => (Style::fg(c().text), Style::fg(c().text)),
                        crate::sidebar::Status::Dropped => (theme::muted(), theme::muted()),
                    };
                    if mark == ' ' {
                        tail.rows.push(Row::rich(3, vec![transcript_span(text, style)]));
                        continue;
                    }
                    for (i, piece) in wrap(&text, room.max(1)).into_iter().enumerate() {
                        let lead = if i == 0 { transcript_span(format!("{mark} "), mark_style) } else { transcript_span("  ".into(), style) };
                        tail.rows.push(Row::rich(3, vec![lead, transcript_span(piece, style)]));
                    }
                }
            }
        }
        // `BackgroundToolHint` (P5 #48): a shell call has held the turn for 3 s.
        // It goes with the call: a tick may not come once nothing runs.
        if app.bg_hint && !session.foreground.is_empty() {
            let key = app.keymap.first("session.background");
            if !key.is_empty() {
                tail.rows.push(Row::plain(3, String::new(), theme::muted()));
                tail.rows.push(Row::plain(3, format!("Press {key} to move running work to the background"), theme::muted()));
            }
        }
        if !tail.rows.is_empty() {
            lay.push(tail);
        }
        let total = lay.total;
        let view_h = box_h.saturating_sub(2) as usize;
        let max_scroll = total.saturating_sub(view_h);
        app.max_scroll.set(Some(max_scroll));
        // A jump (the timeline, the message keys): the message's first row at the top, an answer's with the row
        // above it (`message-navigation.ts`).
        if let Some(i) = app.jump.take() {
            if let Some(at) = lay.item_row(i) {
                let at = if matches!(session.items.get(i), Some(Item::Assistant(_))) { at.saturating_sub(1) } else { at };
                app.jumped.set(Some(total.saturating_sub(view_h + at).min(max_scroll)));
            }
        }
        // Read further up while a reply streams, the rows in view stay where they are: the scroll counts from the end,
        // so it grows with it.
        let key = (session.summary.id.clone(), text_w);
        let last = app.last_total.replace(Some((key.clone(), total)));
        if let Some((_, was)) = last.filter(|(k, was)| *k == key && *was != total && app.scroll_now() > 0) {
            app.jumped.set(Some((app.scroll_now() + total).saturating_sub(was).clamp(1, max_scroll.max(1))));
        }
        let scroll = app.scroll_now().min(max_scroll);
        let start = total.saturating_sub(view_h + scroll);
        let x = pad + 1;
        let sel = app.selection.map(|s| s.ordered());
        for (i, r) in (start..total - scroll).enumerate() {
            let Some(row) = lay.row(r) else { continue };
            let y = 1 + i as u16;
            paint_link_row(buf, x, y, text_w, row, app.hover.as_deref());
            // A selection shows reversed.
            if let Some(((r0, c0), (r1, c1))) = sel.filter(|((r0, _), (r1, _))| (*r0..=*r1).contains(&r)) {
                let from = if r == r0 { c0 } else { 0 };
                let to = if r == r1 { c1 + 1 } else { text_w as usize };
                for col in from..to.min(text_w as usize) {
                    let mut cell = *buf.get(x + col as u16, y);
                    cell.style.attr = cell.style.attr.with(Attr::REVERSE);
                    buf.set(x + col as u16, y, cell);
                }
            }
        }
        // `session.toggle.scrollbar`: the thumb shows where the view is in the whole.
        if bar && total > view_h && view_h > 0 {
            let sx = x + text_w;
            let thumb = (view_h * view_h / total).max(1);
            let at = start * (view_h - thumb) / max_scroll.max(1);
            for i in 0..view_h {
                let on = (at..at + thumb).contains(&i);
                buf.set(sx, 1 + i as u16, Cell { ch: if on { '┃' } else { '│' }, style: Style::fg(if on { c().muted } else { c().overlay }) });
            }
        }
        let now = Frame { x, y: 1, width: text_w, height: view_h as u16, top: start };
        // Scrolled in the same box: the terminal moves the rows and writes only those that came in.
        if let Some(b) = before.filter(|b| Frame { top: start, ..*b } == now && b.top != start) {
            buf.scroll = Some(Scroll { top: now.y, rows: now.height, by: (start as i64 - b.top as i64).clamp(-(view_h as i64), view_h as i64) as i32 });
        }
        app.frame.set(Some(now));
        app.laid.replace(Some(Rc::new(lay)));
        if scroll > 0 {
            let label = format!(" Jump to latest ↓ ({}) ", app.keymap.first("session.last"));
            let lw = label.width() as u16;
            buf.text(pad + inner_w.saturating_sub(lw + 1), box_h - 1, lw, &label, Style::fg(c().pine));
        }
    }
    prompt_box(app, buf, pad, prompt_y, inner_w, h)
}

/// One transcript row: its background, its bar in the first column, its text from its indent.
pub fn paint_row(buf: &mut Buffer, x: u16, y: u16, width: u16, row: &Row) {
    paint_link_row(buf, x, y, width, row, None);
}

/// `paint_row`, with the link under the mouse shown reversed, every row of it.
fn paint_link_row(buf: &mut Buffer, x: u16, y: u16, width: u16, row: &Row, hover: Option<&str>) {
    if let Some(bg) = row.bg {
        let inset = row.bg_inset.min(width);
        buf.fill(x + inset, y, width - inset, 1, bg);
    }
    if let Some(bar) = row.bar {
        buf.set(x, y, Cell { ch: '┃', style: bar });
    }
    let style = match row.bg {
        Some(bg) => Style { bg: bg.bg, ..row.style },
        None => row.style,
    };
    if row.spans.is_empty() {
        buf.text(x + row.indent, y, width.saturating_sub(row.indent), &row.text, style);
        return;
    }
    let end = x + width;
    let mut col = x + row.indent;
    for span in &row.spans {
        let style = match (span.style.bg, row.bg) {
            (lykos_term::Color::Reset, Some(bg)) => Style { bg: bg.bg, ..span.style },
            _ => span.style,
        };
        let style = match (hover, span.link.as_deref()) {
            (Some(h), Some(l)) if h == l => Style { attr: style.attr.with(Attr::REVERSE), ..style },
            _ => style,
        };
        col = buf.text(col, y, end.saturating_sub(col), &span.text, style);
    }
}

/// The screen's side padding at width `w`.
pub fn pad(w: u16) -> u16 {
    if w < 44 {
        1
    } else {
        2
    }
}

/// Mini mode's footer holds at most this many of the rows still changing.
const LIVE_ROWS: usize = 4;

/// Mini mode's footer height (`mini/footer.ts` `applyHeight`): the rows still changing, the completion list and the
/// prompt box; with a dialog open, two thirds of the screen.
pub fn mini_height(app: &App, w: u16, screen_h: u16, live: usize) -> u16 {
    if app.dialog.is_some() {
        return (screen_h * 2 / 3).max(12);
    }
    let menu = app.menu.as_ref().map_or(0, Menu::height) as u16;
    live.min(LIVE_ROWS) as u16 + menu + prompt_height(app, w.saturating_sub(2 * pad(w)), screen_h)
}

/// Mini mode's footer: the rows still changing, then the prompt box and its footer line, on the terminal's own
/// background.
pub fn draw_mini(app: &App, buf: &mut Buffer, live: &[Row], screen_h: u16) -> Option<(u16, u16)> {
    app.frame.set(None);
    *app.hits.borrow_mut() = crate::mouse::Hits::default();
    if app.dialog.is_some() {
        dialog(app, buf);
        toasts(app, buf);
        return None;
    }
    let w = buf.width;
    let (pad, inner) = (pad(w), w.saturating_sub(2 * pad(w)));
    let live = &live[live.len().saturating_sub(LIVE_ROWS)..];
    for (i, row) in live.iter().enumerate() {
        paint_row(buf, pad, i as u16, inner, row);
    }
    let menu = app.menu.as_ref().map_or(0, Menu::height) as u16;
    let y = live.len() as u16 + menu;
    let cursor = prompt_box(app, buf, pad, y, inner, screen_h);
    if app.current().is_none() {
        footer_line(app, buf, pad, y + prompt_height(app, inner, screen_h) - 1, inner, 0);
    }
    toasts(app, buf);
    cursor
}

/// The box's top edge: the session's title, or with more than one tab open, every tab's (OpenCode
/// `component/session-tabs.tsx`): the one shown bold, an unread one marked.
/// A watched MCP or `lykos run` session's title carries its owner (P5 #51).
fn tab_strip(app: &App, session: &Session, buf: &mut Buffer, x: u16, width: u16) {
    let titled = |s: &Session| {
        let title = first_line(s.summary.title.as_deref().unwrap_or("New session")).to_string();
        match crate::app::owner_label(&s.summary.origin) {
            Some(owner) => format!("{owner} · {title}"),
            None => title,
        }
    };
    let title_of = |id: &str| app.store.sessions.get(id).map(titled).unwrap_or_else(|| "New session".into());
    if app.tabs.open.len() < 2 {
        buf.text(x, 0, width, &format!(" {} ", titled(session)), theme::subtle().bold());
        return;
    }
    let labels = app.tabs.open.iter().enumerate().map(|(i, id)| {
        let shown = app.session.as_deref() == Some(id.as_str());
        // Waiting on an answer, then working, then something new: the first that holds.
        let there = app.store.sessions.get(id);
        let (mark, hue) = match there {
            Some(s) if !s.requests.is_empty() => ("? ".to_string(), Some(c().gold)),
            Some(s) if !shown && matches!(s.summary.status, SessionStatus::Running | SessionStatus::Starting) => (format!("{} ", spinner(app)), None),
            Some(s) if !shown && app.tabs.unread.contains(id) && matches!(s.items.last(), Some(Item::Error(_))) => ("✗ ".to_string(), Some(c().love)),
            _ if app.tabs.unread.contains(id) || app.has_pending_aside(id) => ("• ".to_string(), Some(c().accent)),
            _ => (String::new(), None),
        };
        let title = ellipsis(first_line(&title_of(id)), 24);
        let label = format!(" {mark}{} {title} ", i + 1);
        let style = match hue {
            _ if shown => Style::fg(c().accent).bold(),
            Some(hue) => Style::fg(hue),
            None => theme::subtle(),
        };
        (id, label, style)
    });
    let labels: Vec<_> = labels.collect();
    let widths: Vec<usize> = labels.iter().map(|(_, l, _)| l.width()).collect();
    let on = app.session.as_ref().and_then(|s| app.tabs.open.iter().position(|t| t == s)).unwrap_or(0);
    let (from, to) = tabs_shown(&widths, on, width as usize);
    let end = x + width;
    let mut at = x;
    // What does not fit is counted at either side.
    if from > 0 {
        at = buf.text(at, 0, width, &format!("‹{from}"), theme::muted());
    }
    for (id, label, style) in &labels[from..to] {
        let next = buf.text(at, 0, end - at, label, *style);
        app.tab_hits.borrow_mut().push((at, next, (*id).clone()));
        at = next;
    }
    if to < labels.len() {
        buf.text(at, 0, end - at, &format!("{}›", labels.len() - to), theme::muted());
    }
}

/// The tabs that fit in `width` columns with the active one, `on`, among them: from the first when they can, and room
/// for the counts of those hidden at either side.
fn tabs_shown(widths: &[usize], on: usize, width: usize) -> (usize, usize) {
    const COUNT: usize = 3;
    if widths.iter().sum::<usize>() <= width {
        return (0, widths.len());
    }
    let mut from = 0;
    while from < on && widths[from..=on].iter().sum::<usize>() + COUNT + if from > 0 { COUNT } else { 0 } > width {
        from += 1;
    }
    let mut room = width.saturating_sub(COUNT + if from > 0 { COUNT } else { 0 });
    let mut to = from;
    while to < widths.len() && (widths[to] <= room || to <= on) {
        room = room.saturating_sub(widths[to]);
        to += 1;
    }
    (from, to)
}

fn transcript_span(text: String, style: Style) -> crate::markdown::Span {
    crate::markdown::Span { text, style, link: None }
}

/// A spinner frame, or `⋯` with animations off (`component/spinner.tsx`).
fn spinner(app: &App) -> char {
    if app.prefs.animations {
        SPINNER[(app.tick % 10) as usize]
    } else {
        '⋯'
    }
}

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

/// The prompt box's height: input rows, a row of padding above and below, the metadata row, the bottom edge
/// and the footer.
fn prompt_height(app: &App, width: u16, screen_h: u16) -> u16 {
    if app.request().is_some() {
        return crate::request::height(app, width, screen_h);
    }
    // The composer takes the prompt box's place, above the footer (P5 #48).
    if app.composer.is_some() {
        return crate::composer::height(app) + u16::from(app.current().is_some());
    }
    let max = max_input_rows(screen_h);
    let rows = app.editor.layout(input_width(width)).len().max(1) as u16;
    rows.min(max) + 5
}

/// The input grows to a third of the screen, then scrolls.
fn max_input_rows(screen_h: u16) -> u16 {
    (screen_h / 3).max(1)
}

fn input_width(width: u16) -> usize {
    width.saturating_sub(5).max(1) as usize
}

/// `component/prompt/index.tsx`: a left bar in the accent colour on a raised background, the input with a row of
/// padding above, the metadata row, a half-block bottom edge, and the footer under it.
fn prompt_box(app: &App, buf: &mut Buffer, x: u16, y: u16, width: u16, screen_h: u16) -> Option<(u16, u16)> {
    if app.request().is_some() {
        app.input_area.set(None);
        return crate::request::draw(app, buf, x, y, width, screen_h);
    }
    if app.composer.is_some() {
        app.input_area.set(None);
        crate::composer::draw(app, buf, x, y, width);
        if app.current().is_some() {
            footer_line(app, buf, x, y + crate::composer::height(app), width, 0);
        }
        return None;
    }
    let raised = Style::default().on(c().surface);
    // `!` shell mode draws the box in its own colour, as Claude Code's bash mode does.
    let bar = Style::fg(if app.running() { c().gold } else if app.shell_mode() { c().love } else { c().accent }).on(c().surface);
    let iw = input_width(width);
    let rows = app.editor.layout(iw);
    let (crow, ccol) = app.editor.locate(&rows, app.editor.cursor());
    let max = max_input_rows(screen_h) as usize;
    let shown = rows.len().min(max);
    // Keep the cursor's row in view when the input is taller than the box.
    let first = (crow + 1).saturating_sub(shown);
    let body = 1 + shown as u16 + 1;
    buf.fill(x, y, width, body, raised);
    for row in 0..body {
        buf.set(x, y + row, Cell { ch: '┃', style: bar });
    }
    let tx = x + 3;
    let ty = y + 1;
    let mut cursor = None;
    if app.editor.is_empty() {
        let hint = if app.resumable_lost().is_some() {
            "Press Enter to resume this session…"
        } else if app.current().is_some() {
            "Ask anything…"
        } else {
            "Ask anything… \"Fix a TODO in the codebase\""
        };
        buf.text(tx, ty, width.saturating_sub(4), hint, Style::fg(c().muted).on(c().surface));
        cursor = Some((tx, ty));
    }
    let selection = app.editor.selection();
    for (i, row) in rows[first..first + shown].iter().enumerate() {
        input_row(&app.editor, buf, tx, ty + i as u16, iw as u16, *row, selection, theme::text().on(c().surface));
    }
    app.input_area.set(Some(InputArea { x: tx, y: ty, width: iw as u16, height: shown as u16, first }));
    if !app.editor.is_empty() {
        cursor = Some((tx + ccol as u16, ty + (crow - first) as u16));
    }
    if let Some(m) = &app.menu {
        completion(app, m, buf, x, y, width);
    }
    let meta_y = y + body;
    buf.fill(x, meta_y, width, 1, raised);
    buf.set(x, meta_y, Cell { ch: '┃', style: bar });
    metadata(app, buf, tx, meta_y, width.saturating_sub(4));
    // The bottom edge: `▀` in the box colour, so the box ends on a half cell, its corner included.
    let edge_y = meta_y + 1;
    for col in x..x + width {
        buf.set(col, edge_y, Cell { ch: '▀', style: Style::fg(c().surface) });
    }
    if app.current().is_some() {
        footer_line(app, buf, x, edge_y + 1, width, 0);
    }
    cursor
}

/// One visual row of the input: a chip draws as its label, the selection on the overlay colour.
#[allow(clippy::too_many_arguments)]
pub(crate) fn input_row(editor: &Editor, buf: &mut Buffer, x: u16, y: u16, max: u16, row: crate::editor::Row, selection: Option<(usize, usize)>, base: Style) {
    let mut col = x;
    let end = x + max;
    for (at, cluster) in editor.clusters(row.start, row.end) {
        let mut style = base;
        if selection.is_some_and(|(s, e)| at >= s && at < e) {
            style = style.on(c().selection);
        }
        col = match cluster.chars().next().and_then(|c| editor.chip(c)) {
            Some(chip) => buf.text(col, y, end.saturating_sub(col), &chip.label(), Style { fg: c().accent, ..style }.bold()),
            None => buf.text(col, y, end.saturating_sub(col), cluster, style),
        };
    }
}

/// OpenCode `component/prompt/autocomplete.tsx`: the matches in a box over the prompt, the selected one raised; a
/// longer list scrolls in a window of `menu::LIMIT` with a count row under it.
fn completion(app: &App, m: &Menu, buf: &mut Buffer, x: u16, prompt_y: u16, width: u16) {
    let n = m.entries.len();
    // A short screen shows fewer entries, never none: the keys act on the menu whether it is seen or not.
    let room = prompt_y as usize;
    let fits = if n <= crate::menu::LIMIT.min(room) { n } else { crate::menu::LIMIT.min(room.saturating_sub(1)).max(1) };
    if n == 0 || room == 0 {
        return;
    }
    let first = m.first(fits);
    let shown = &m.entries[first..(first + fits).min(n)];
    let h = (shown.len() + usize::from(n > shown.len())).min(room) as u16;
    let top = prompt_y - h;
    {
        let mut hits = app.hits.borrow_mut();
        hits.menu = Some((x, top, width, h));
        hits.menu_rows = (0..shown.len()).map(|i| (top + i as u16, first + i)).collect();
    }
    let label_w = shown.iter().map(|e| e.label.width()).max().unwrap_or(0).min(width as usize / 2) as u16;
    for (i, e) in shown.iter().enumerate() {
        let y = top + i as u16;
        let on = first + i == m.selected;
        let bg = if on { c().accent } else { c().overlay };
        buf.fill(x, y, width, 1, Style::default().on(bg));
        buf.text(x + 1, y, label_w, &e.label, Style::fg(if on { c().surface } else { c().text }).on(bg));
        if !e.detail.is_empty() {
            buf.text(x + label_w + 3, y, width.saturating_sub(label_w + 4), first_line(&e.detail), Style::fg(if on { c().surface } else { c().muted }).on(bg));
        }
    }
    if n > shown.len() && h as usize > shown.len() {
        let y = top + shown.len() as u16;
        let below = n - first - shown.len();
        let count = format!("↑ {first}  ↓ {below}");
        buf.fill(x, y, width, 1, Style::default().on(c().overlay));
        buf.text(x + 1, y, width.saturating_sub(2), &count, theme::muted().on(c().overlay));
    }
}

/// One dialog row: text on the left and, against the right edge, a key or a detail in a colour of its own.
struct Line {
    left: String,
    right: String,
    style: Style,
    right_style: Style,
    /// A group's heading: never selected.
    heading: bool,
    /// Pieces in their own colours, drawn in place of `left` and `right`.
    runs: Vec<(String, Style)>,
    /// A setting's value, drawn right after `left` in its own colour.
    value: Option<(String, Style)>,
    /// The second row of an item: selected with the row before it.
    with_prev: bool,
}

fn line(text: impl Into<String>, style: Style) -> Line {
    Line { left: text.into(), right: String::new(), style, right_style: style, heading: false, runs: Vec::new(), value: None, with_prev: false }
}

fn pair(left: impl Into<String>, right: impl Into<String>, style: Style, right_style: Style) -> Line {
    Line { left: left.into(), right: right.into(), style, right_style, heading: false, runs: Vec::new(), value: None, with_prev: false }
}

fn runs(runs: Vec<(String, Style)>) -> Line {
    Line { runs, ..line("", theme::text()) }
}

fn heading(text: &str) -> Line {
    Line { heading: true, ..line(text, Style::fg(c().accent).bold()) }
}

/// What a session is doing, in words.
fn status_words(s: &Session) -> String {
    match s.summary.status {
        SessionStatus::Idle => "Idle".into(),
        SessionStatus::Starting => "Starting".into(),
        SessionStatus::Closed => "Closed".into(),
        SessionStatus::Running => format!("Running: {}", transcript::phase(s)),
        SessionStatus::Waiting => "Waiting for your answer".into(),
    }
}

/// A key and, when a config layer set it, the layer.
fn keys_with_layer(keys: String, source: &str) -> String {
    if source == "default" {
        keys
    } else {
        format!("{keys} · {}", layer_name(source))
    }
}

/// The end of `s` that fits in `width` columns: a field's text where its cursor is.
fn tail(s: &str, width: usize) -> &str {
    let mut from = s.len();
    let mut used = 0;
    for (i, g) in unicode_segmentation::UnicodeSegmentation::grapheme_indices(s, true).rev() {
        used += lykos_term::grapheme_width(g);
        if used > width {
            break;
        }
        from = i;
    }
    &s[from..]
}

/// A dialog's keys on rows `width` wide, split between two of them.
fn key_rows(keys: &str, width: usize) -> Vec<String> {
    let mut rows: Vec<String> = vec![String::new()];
    for key in keys.split(" · ") {
        let row = rows.last_mut().expect("one row at least");
        if row.is_empty() {
            row.push_str(key);
        } else if row.width() + 3 + key.width() <= width {
            row.push_str(" · ");
            row.push_str(key);
        } else {
            rows.push(key.to_string());
        }
    }
    rows
}

/// A centred dialog over everything, as OpenCode's `DialogLayout`: the screen dimmed behind it, a title, a search
/// box where it takes a search, the body with a scroll bar when it is longer than the room, the keys it takes.
fn dialog(app: &App, buf: &mut Buffer) {
    let Some(d) = &app.dialog else { return };
    let (w, h) = (buf.width, buf.height);
    theme::dim(buf);
    let dw = w.saturating_sub(4).min(if matches!(d, Dialog::Aside { .. } | Dialog::Help { .. } | Dialog::Output { .. } | Dialog::Skills { .. }) { 100 } else { 72 });
    let inner = dw.saturating_sub(4) as usize;
    let searching = matches!(d, Dialog::Palette { .. } | Dialog::Skills { .. } | Dialog::List { .. } | Dialog::Sessions { .. } | Dialog::Timeline { .. } | Dialog::ModelPicker { .. });
    let search_h: u16 = if searching && h >= 14 { 3 } else { 0 };
    let room = h.saturating_sub(6 + search_h) as usize;
    let k = |id: &str| app.keymap.first(id);
    let close = format!("{} close", k("dialog.close"));
    let keyed = Style::fg(c().keybind);
    let mut scrolled = None;
    let mut dialog_max_scroll = None;
    let mut search: Option<(&str, String)> = None;
    let (title, lines, selected, keys): (String, Vec<Line>, Option<usize>, String) = match d {
        Dialog::Queue { selected } => (
            "Queued prompts".into(),
            app.queue.iter().map(|q| line(first_line(q), theme::text())).collect(),
            Some(*selected),
            format!("{} steer · {} edit · {} delete · {close}", k("dialog.select.submit"), k("queued_prompt.undo"), k("queued_prompt.delete")),
        ),
        Dialog::Message { selected, .. } => (
            "Message actions".into(),
            crate::app::MESSAGE_ACTIONS.iter().map(|(t, d)| pair(*t, *d, theme::text(), theme::muted())).collect(),
            Some(*selected),
            format!("{} choose · {close}", k("dialog.select.submit")),
        ),
        Dialog::Stash { selected } => (
            "Stashed prompts".into(),
            app.stash.entries.iter().rev().map(|e| line(first_line(&e.text), theme::text())).collect(),
            Some(*selected),
            format!("{} restore · {} delete · {close}", k("dialog.select.submit"), k("stash.delete")),
        ),
        Dialog::Palette { query, selected } => {
            let rows = app.palette(query);
            let mut lines = Vec::new();
            let mut at = None;
            let mut group = "";
            for (i, r) in rows.iter().enumerate() {
                // Grouped while nothing is searched, a blank row between groups; a search ranks across them.
                if query.is_empty() && r.group != group {
                    if !lines.is_empty() {
                        lines.push(Line { heading: true, ..line("", theme::text()) });
                    }
                    lines.push(heading(r.group));
                    group = r.group;
                }
                if i == *selected {
                    at = Some(lines.len());
                }
                let mut l = pair(&r.title, keys_with_layer(r.keys.clone(), &r.source), theme::text(), keyed);
                if let Some(v) = &r.value {
                    l.left.push_str(": ");
                    l.value = Some((v.clone(), Style::fg(c().accent).bold()));
                }
                lines.push(l);
            }
            if lines.is_empty() {
                lines.push(line("No matching commands", theme::muted()));
            }
            search = Some(("Search commands", query.clone()));
            let on_setting = rows.get(*selected).is_some_and(|r| r.value.is_some());
            let run = if on_setting { "change · ←→ value" } else { "run" };
            ("Commands".into(), lines, at, format!("{} {run} · {close}", k("dialog.select.submit")))
        }
        Dialog::Skills { query, selected } => {
            // Two rows a skill: its name on the left, its description on the right over two rows, cut with an
            // ellipsis past them.
            let skills = app.skills(query);
            let nw = skills.iter().map(|s| s.name.width()).max().unwrap_or(0).min(inner / 3);
            let dw = inner.saturating_sub(nw + 3).max(8);
            let mut lines = Vec::new();
            let mut at = None;
            for (i, s) in skills.iter().enumerate() {
                if i == *selected {
                    at = Some(lines.len());
                }
                let text = s.description.split_whitespace().collect::<Vec<_>>().join(" ");
                let rows = wrap(&text, dw);
                let first = rows.first().cloned().unwrap_or_default();
                let second = match rows.len() {
                    0 | 1 => String::new(),
                    2 => rows[1].clone(),
                    _ => {
                        let mut s = ellipsis(&rows[1], dw - 1);
                        if !s.ends_with('…') {
                            s.push('…');
                        }
                        s
                    }
                };
                let name = ellipsis(&s.name, nw);
                let pad = nw - name.width() + 2;
                lines.push(runs(vec![(format!("{name}{}", " ".repeat(pad)), theme::text().bold()), (first, theme::muted())]));
                lines.push(Line { with_prev: true, ..runs(vec![(" ".repeat(nw + 2), theme::text()), (second, theme::muted())]) });
            }
            if lines.is_empty() {
                let empty = if app.skills_loading() {
                    "Loading skills…"
                } else if query.is_empty() {
                    "No skills in ~/.lykos/skills, .lykos/skills or .agents/skills"
                } else {
                    "No matching skills"
                };
                lines.push(line(empty, theme::muted()));
            }
            search = Some(("Search skills", query.clone()));
            ("Skills".into(), lines, at, format!("{} use · {close}", k("dialog.select.submit")))
        }
        Dialog::Accounts { provider, selected, confirm } => {
            let entry = app.providers.iter().flatten().find(|p| &p.name == provider);
            let mut lines = Vec::new();
            let mut at = None;
            match &app.accounts {
                None => lines.push(line("Loading accounts…", theme::muted())),
                Some(accounts) => {
                    for (i, a) in accounts.iter().enumerate() {
                        if i == *selected {
                            at = Some(lines.len());
                        }
                        let kind = if a.kind == "oauth" { "browser" } else { "API key" };
                        let right = if *confirm == Some(a.id) {
                            "d again to remove".to_string()
                        } else {
                            format!("{kind} · added {}", crate::clock::local_date((a.created_at / 1000.0) as i64))
                        };
                        let rs = if *confirm == Some(a.id) { Style::fg(c().love) } else { theme::muted() };
                        lines.push(pair(a.label.clone(), right, theme::text(), rs));
                    }
                    if accounts.is_empty() {
                        // Configured with no credential in the pool: an environment variable or a declared source.
                        let why = entry.map_or(String::new(), |p| p.reason.clone());
                        lines.push(Line { heading: true, ..line(format!("No stored credential: {why}"), theme::muted()) });
                    }
                    for (j, browser) in app.account_adds(provider).into_iter().enumerate() {
                        if *selected == accounts.len() + j {
                            at = Some(lines.len());
                        }
                        lines.push(line(if browser { "+ Sign in with a browser" } else { "+ Add an API key" }, Style::fg(c().accent)));
                    }
                }
            }
            (format!("{provider} accounts"), lines, at, format!("{} add · d remove · {} back", k("dialog.select.submit"), k("dialog.close")))
        }
        Dialog::ModelPicker { provider, query, selected, rename } => {
            // Two rows a model: a dot (shown or hidden) and its name, its effort on the right; its id under it.
            let models = app.picker_rows(provider, query);
            let mut lines = Vec::new();
            let mut at = None;
            let room_w = inner.saturating_sub(1);
            for (i, m) in models.iter().enumerate() {
                let pref = app.prefs.model(&format!("{provider}/{}", m.id));
                let on = i == *selected;
                if on {
                    at = Some(lines.len());
                }
                let (dot, dot_style) = if pref.is_some_and(|p| p.shown) { ("● ", Style::fg(c().accent)) } else { ("○ ", theme::subtle()) };
                let name = match (rename, on) {
                    (Some(t), true) => format!("{}▏", tail(t, room_w.saturating_sub(5))),
                    _ => pref.filter(|p| !p.rename.is_empty()).map_or_else(|| m.name.clone(), |p| p.rename.clone()),
                };
                let effort = app.picker_effort(provider, m).map(|e| if on { format!("‹ {e} ›") } else { e }).unwrap_or_default();
                let name = ellipsis(&name, room_w.saturating_sub(effort.width() + 4));
                let pad = room_w.saturating_sub(2 + name.width() + effort.width());
                lines.push(runs(vec![(dot.into(), dot_style), (name, theme::text()), (" ".repeat(pad), theme::text()), (effort, Style::fg(c().accent))]));
                lines.push(Line { with_prev: true, ..runs(vec![("  ".into(), theme::text()), (ellipsis(&m.id, room_w.saturating_sub(2)), theme::muted())]) });
            }
            if lines.is_empty() {
                match &app.picker {
                    None => lines.push(line("Loading models…", theme::muted())),
                    Some(Err(e)) => lines.extend(wrap(e, inner.max(1)).into_iter().map(|l| line(l, Style::fg(c().love)))),
                    Some(Ok(_)) => lines.push(line(if query.is_empty() { "No models" } else { "No match" }, theme::muted())),
                }
            }
            search = Some(("Search models", query.clone()));
            let n = app.prefs.shown().filter(|(k, _)| k.strip_prefix(provider.as_str()).is_some_and(|r| r.starts_with('/'))).count();
            let keys = if rename.is_some() {
                format!("{} keep · {} cancel", k("dialog.select.submit"), k("dialog.close"))
            } else {
                format!("{} show/hide · ←→ effort · ctrl+r rename · {} back", k("dialog.select.submit"), k("dialog.close"))
            };
            (format!("{provider} models · {n} shown"), lines, at, keys)
        }
        Dialog::Provider(f) => {
            let key_only = f.provider.is_some();
            let mut lines = Vec::new();
            let field_w = inner.saturating_sub(12);
            for (i, field) in f.fields().iter().enumerate() {
                let value = f.shown(*field);
                let focused = i == f.focus;
                let (shown, style) = if field.choice() {
                    (format!("‹ {value} ›"), Style::fg(c().accent).bold())
                } else if value.is_empty() {
                    (field.placeholder(key_only).to_string(), theme::subtle())
                } else {
                    // Typed past the width: its end, where the cursor is.
                    (if focused { tail(&value, field_w).to_string() } else { ellipsis(&value, field_w) }, theme::text())
                };
                let caret = if focused && !field.choice() { "▏" } else { "" };
                let (shown, caret) = if focused && !field.choice() && f.shown(*field).is_empty() { (String::new(), format!("▏{shown}")) } else { (shown, caret.to_string()) };
                lines.push(runs(vec![(format!("{:<10}", field.label()), theme::muted()), (shown, style), (caret, theme::subtle())]));
            }
            if f.busy {
                lines.push(line("", theme::text()));
                lines.push(line("Saving…", theme::muted()));
            } else if let Some(e) = &f.error {
                lines.push(line("", theme::text()));
                lines.extend(wrap(e, inner.max(1)).into_iter().map(|l| line(l, Style::fg(c().love))));
            }
            let keys = if key_only {
                format!("{} save · {close}", k("dialog.select.submit"))
            } else {
                format!("↑↓ field · ←→ choice · {} next, save on the last · {close}", k("dialog.select.submit"))
            };
            (f.title(), lines, Some(f.focus), keys)
        }
        Dialog::Help { scroll } => {
            let mut rows = vec![
                line(format!("Press {} to see all available actions and commands in any context.", k("command.palette.show")), theme::muted()),
                pair("Leader", keys_with_layer(app.keymap.leader_label(), app.keymap.source("leader")), theme::text(), keyed),
            ];
            for g in keymap::GROUPS {
                rows.push(heading(g));
                for d in keymap::DEFS.iter().filter(|d| d.group == g) {
                    let keys = app.keymap.keys(d.id);
                    // An action with no key is dimmed, with nothing in the key column.
                    let style = if keys.is_empty() { theme::muted() } else { theme::text() };
                    let keys = if keys.is_empty() && app.keymap.source(d.id) != "default" { "none".to_string() } else { keys };
                    rows.push(pair(d.title, if keys.is_empty() { keys } else { keys_with_layer(keys, app.keymap.source(d.id)) }, style, keyed));
                }
            }
            scrolled = Some(*scroll);
            ("Help".into(), rows, None, format!("↑↓ scroll · {close}"))
        }
        Dialog::Images { index } => {
            let images = app.editor.images();
            let path = match images.get(*index) {
                Some(Chip::Image { path, .. }) => path.clone(),
                _ => String::new(),
            };
            let keys = if images.len() > 1 { format!("← previous · next → · {close}") } else { close.clone() };
            (format!("Image {} of {}", index + 1, images.len()), vec![line(path, theme::text())], None, keys)
        }
        Dialog::List { list, query, selected } => {
            let (mut lines, at) = select_lines(&app.list_rows(list, query), *selected);
            let (name, empty, extra) = match list {
                List::Models => (
                    "Select model",
                    if app.providers.is_none() { "Loading providers…" } else { "No provider connected: /connect adds one" },
                    format!(" · {} favorite · {} providers", k("model.dialog.favorite"), k("model.dialog.provider")),
                ),
                List::Efforts => ("Select thinking effort", if app.offered().is_some() { "This model has no effort levels" } else { "Loading…" }, String::new()),
                List::Agents => ("Select specialist", if app.offered().is_some() { "No specialists" } else { "Loading…" }, String::new()),
                List::Themes { .. } => ("Themes", "No themes", " · ←→ variant".into()),
                List::Providers => ("Connect a provider", if app.providers.is_none() { "Loading providers…" } else { "No providers" }, String::new()),
            };
            // A search that matches nothing says so, whatever the list.
            let empty = if query.is_empty() { empty } else { "No match" };
            if lines.is_empty() {
                lines.push(line(empty, theme::muted()));
            }
            search = Some(("Search", query.clone()));
            (name.into(), lines, at, format!("{} select{extra} · {close}", k("dialog.select.submit")))
        }
        Dialog::Info { info } => {
            // The label set apart from its value, as the palette sets an action apart from its keys.
            let row = |a: &str, b: String| pair(a, b, theme::muted(), theme::text());
            let unknown = || "unknown".to_string();
            let usage = app.current().and_then(|s| s.usage.clone()).unwrap_or_default();
            let no_mcp = vec![line("Type /mcp in a session to see its MCP servers", theme::text()), line("Declare them under mcp_servers: in config.yaml.", theme::muted())];
            match info {
                Info::Status => {
                    let link = match &app.link {
                        Link::Ready => "connected".to_string(),
                        Link::Connecting => "connecting".to_string(),
                        Link::Lost(m) | Link::Failed(m) => m.clone(),
                    };
                    let mut rows = vec![
                        row("Engine server", link),
                        row("Session", app.current().map_or_else(|| "none".into(), |s| status_words(s))),
                        row("Model", app.model_now().unwrap_or_else(unknown)),
                        row("Effort", app.effort_now().unwrap_or_else(|| "none".into())),
                        row("Specialist", app.specialist_now().unwrap_or_else(unknown)),
                        row("Theme", theme::c().name.to_string()),
                    ];
                    // The context window as the prompt box shows it, with the tokens behind the percent.
                    let est = if usage.context_estimated { "~" } else { "" };
                    let tokens = usage.context_tokens.map(|t| format!(" · {est}{} tokens", group(t.round() as u64))).unwrap_or_default();
                    // Before the first answer: the bar from the system prompt and tools, estimated; with no reading at
                    // all, an empty bar.
                    let tokens = if tokens.is_empty() { usage.head_tokens.map(|t| format!(" · ~{} tokens before a message", group(t.round() as u64))).unwrap_or_default() } else { tokens };
                    let (cells, pct, colour) = context_bar(app).unwrap_or_else(|| (bar_cells(0.0), "0%".into(), c().accent));
                    rows.push(pair("Context", format!("{cells} {pct}{tokens}"), theme::muted(), Style::fg(colour)));
                    ("Status".into(), rows, None, close.clone())
                }
                Info::Mcp => ("MCP servers".into(), no_mcp, None, close.clone()),
                Info::Usage => {
                    let t = &usage.tokens;
                    let mut rows = vec![
                        row("This session", usd_with_partial(usage.run_usd, usage.run_cost_partial)),
                        row("Today", usd(usage.today_usd)),
                        row("Calls", usage.calls.to_string()),
                        row("Cache hit", usage.cache_hit_ratio.map_or_else(unknown, |r| format!("{}%", (r * 100.0).round()))),
                        // P5 #53: the old footer's counters, each as the ledger counted it.
                        row("Fresh input", tokens(t.fresh)),
                        row("Cache read", tokens(t.cache_read)),
                        row("Cache write", tokens(t.cache_write)),
                        row("Output", tokens(t.output)),
                        row("Context", context_label(app).unwrap_or_else(unknown)),
                        row("Cache", usage.cache.as_ref().map_or_else(unknown, |c| format!("{} {} · {}", percent(c.pct), c.status, c.model))),
                        row(
                            "Outcome",
                            usage.outcome.as_ref().map_or_else(
                                || "not recorded".into(),
                                |o| match (&o.source, o.verified) {
                                    (Some(src), true) => format!("{} · verified by {src}", o.value),
                                    (Some(src), false) => format!("{} · unverified ({src})", o.value),
                                    (None, _) => format!("{} · unverified", o.value),
                                },
                            ),
                        ),
                    ];
                    for a in &usage.alerts {
                        let style = Style::fg(if a.severity == "danger" { c().love } else { c().gold });
                        rows.push(line(format!("⚠ {} · {}", a.id, a.message), style));
                        rows.push(line(format!("  {}", a.remedy), theme::muted()));
                    }
                    ("Usage".into(), rows, None, close.clone())
                }
                Info::Debug => (
                    "Debug  share this when reporting an issue".into(),
                    app.debug_rows().into_iter().map(|(a, b)| row(a, b)).collect(),
                    None,
                    format!("{} copy · {close}", k("debug.copy")),
                ),
            }
        }
        Dialog::Sessions { query, selected, all, confirm } => {
            let (mut lines, at) = select_lines(&app.session_rows(query, confirm.as_deref()), *selected);
            if lines.is_empty() {
                let empty = if app.past.is_none() {
                    "Loading sessions…"
                } else if query.is_empty() {
                    "No sessions"
                } else {
                    "No match"
                };
                lines.push(line(empty, theme::muted()));
            }
            let name = if *all { "Sessions  every project" } else { "Sessions" };
            search = Some(("Search sessions", query.clone()));
            let keys = format!(
                "{} open · {} delete · {} rename · {} pin · {} {} · {close}",
                k("dialog.select.submit"),
                k("session.delete"),
                k("session.list.rename"),
                k("session.pin.toggle"),
                k("session.list.all"),
                if *all { "this project" } else { "all projects" }
            );
            (name.into(), lines, at, keys)
        }
        Dialog::Timeline { query, selected } => {
            let (mut lines, at) = select_lines(&app.timeline_rows(query), *selected);
            if lines.is_empty() {
                lines.push(line(if query.is_empty() { "No prompts yet" } else { "No match" }, theme::muted()));
            }
            search = Some(("Search timeline", query.clone()));
            ("Timeline".into(), lines, at, format!("{} jump · {close}", k("dialog.select.submit")))
        }
        Dialog::Worktrees { selected, .. } => {
            let (mut lines, at) = select_lines(&app.worktree_rows(), *selected);
            if lines.is_empty() {
                lines.push(line(if app.worktrees.is_none() { "Loading worktrees…" } else { "No worktrees available" }, theme::muted()));
            }
            let keys = format!(
                "{} move · {} new · {} delete · {} refresh · {close}",
                k("dialog.select.submit"),
                k("dialog.move_session.new"),
                k("dialog.move_session.delete"),
                k("dialog.move_session.refresh")
            );
            ("Worktrees".into(), lines, at, keys)
        }
        Dialog::Permissions { selected, confirm } => {
            let mut lines = Vec::new();
            let mut at = None;
            let mut idx = 0usize;
            let mut push_item = |lines: &mut Vec<Line>, l: Line| {
                if idx == *selected {
                    at = Some(lines.len());
                }
                idx += 1;
                lines.push(l);
            };
            if let Some(e) = &app.permissions_error {
                lines.extend(wrap(&format!("Could not read or save the permissions: {e}"), inner.max(1)).into_iter().map(|l| Line { heading: true, ..line(l, Style::fg(c().love)) }));
            }
            match &app.permissions {
                None if app.permissions_error.is_some() => {}
                None => lines.push(line("Loading permissions…", theme::muted())),
                Some(p) => {
                    lines.push(heading("Settings"));
                    let setting = |name: &str, val: &str, hint: &str| Line {
                        left: format!("{name}: "),
                        right: hint.to_string(),
                        style: theme::text(),
                        right_style: theme::muted(),
                        value: Some((val.to_string(), Style::fg(c().accent))),
                        heading: false,
                        with_prev: false,
                        runs: Vec::new(),
                    };
                    let full = confirm.as_deref() == Some("full-access");
                    let mode = setting("Mode", &p.mode, if full { "Enter again for full-access" } else { "manual · accept-edits · auto · full-access" });
                    push_item(&mut lines, Line { right_style: if full { Style::fg(c().love) } else { mode.right_style }, ..mode });
                    push_item(&mut lines, setting("Outside read", &p.outside_read, "allow · ask · deny"));
                    push_item(&mut lines, setting("Outside write", &p.outside_write, "allow · ask · deny"));
                    lines.push(heading("Extra directories"));
                    for dir in &p.extra_dirs {
                        push_item(&mut lines, pair(dir.clone(), "d remove", theme::text(), theme::muted()));
                    }
                    push_item(&mut lines, pair("Add extra directory…", "path", Style::fg(c().accent), theme::muted()));
                    if !p.allow.is_empty() {
                        lines.push(heading("Remembered approvals"));
                        for pat in &p.allow {
                            push_item(&mut lines, pair(pat.clone(), "d revoke", theme::text(), theme::muted()));
                        }
                        let right = if confirm.as_deref() == Some("all") { "Enter again to confirm" } else { "clear all" };
                        let rs = if confirm.as_deref() == Some("all") { Style::fg(c().love) } else { theme::muted() };
                        push_item(&mut lines, pair("Revoke all approvals", right, Style::fg(c().love), rs));
                    }
                }
            }
            let keys = format!("{} / ←→ switch · d remove · {close}", k("dialog.select.submit"));
            ("Permissions".into(), lines, at, keys)
        }
        Dialog::Trust { cwd } => {
            let lines = vec![
                line("This workspace is not trusted yet.", theme::text()),
                line(cwd.clone(), Style::fg(c().accent)),
                line("", theme::text()),
                line("Trusting allows Lykos to load project config, skills, and tools here.", theme::muted()),
            ];
            let keys = format!("{} / y trust · n / {close}", k("dialog.select.submit"));
            ("Trust workspace?".into(), lines, None, keys)
        }
        Dialog::Context { data, scroll } => {
            scrolled = Some(*scroll);
            ("Context Usage".into(), context_lines(app, data.as_ref()), None, format!("↑↓ scroll · {close}"))
        }
        Dialog::Input { title, text, .. } => (title.clone(), vec![{
            // The part around the cursor, when it is longer than the row.
            let (before, after) = text.text().split_at(text.cursor());
            line(format!("{}▏{after}", tail(before, inner.saturating_sub(1))), theme::text())
        }], None, format!("{} confirm · {close}", k("dialog.select.submit"))),
        Dialog::Aside { title, answer, scroll } => {
            let to_lines = |w: usize| -> Vec<Line> {
                match answer {
                    Ok(a) => crate::markdown::render(a.trim_end(), w)
                        .into_iter()
                        .map(|spans| {
                            if spans.is_empty() {
                                line("", theme::text())
                            } else {
                                runs(spans.into_iter().map(|s| (s.text, s.style)).collect())
                            }
                        })
                        .collect(),
                    Err(e) => wrap(e, w).into_iter().map(|l| line(l, Style::fg(c().love))).collect(),
                }
            };
            let mut all = to_lines(inner.max(1));
            if all.len() > room && inner > 1 {
                all = to_lines(inner - 1);
            }
            scrolled = Some(*scroll);
            (title.clone(), all, None, format!("{} copy · ↑↓ scroll · {close}", k("aside.copy")))
        }
        // A sign-in: what it said, then its question with the answer typed so far, masked when it is a secret.
        Dialog::Login(l) => {
            let mut all: Vec<Line> = if l.lines.is_empty() && !l.failed { vec![line("Starting…", theme::muted())] } else { Vec::new() };
            let style = if l.failed { Style::fg(c().love) } else { theme::text() };
            all.extend(l.lines.iter().flat_map(|x| wrap(x, inner.max(1))).map(|x| line(x, style)));
            if let Some((prompt, secret)) = &l.ask {
                let shown = if *secret { "•".repeat(l.input.chars().count()) } else { l.input.clone() };
                all.push(line("", theme::text()));
                // A long question on rows of its own, and the end of a long answer, where the cursor is.
                let mut asked = wrap(&format!("{prompt}: "), inner.max(1));
                let last = asked.pop().filter(|l| l.width() < inner / 2).or_else(|| Some(String::new())).unwrap_or_default();
                let last = if last.is_empty() || last.ends_with(' ') { last } else { format!("{last} ") };
                all.extend(asked.into_iter().map(|l| line(l, Style::fg(c().accent))));
                let shown = tail(&shown, inner.saturating_sub(last.width() + 1)).to_string();
                all.push(runs(vec![(last, Style::fg(c().accent)), (format!("{shown}▏"), theme::text())]));
            }
            let end = all.len().saturating_sub(room);
            all.drain(..end);
            let keys = match (&l.ask, l.failed) {
                (Some(_), _) => format!("{} send · {} cancel", k("dialog.select.submit"), k("dialog.close")),
                (None, true) => close.clone(),
                (None, false) => format!("waiting for the browser · {} cancel", k("dialog.close")),
            };
            (format!("Sign in to {}", l.provider), all, None, keys)
        }
        // `dialog-shell-output.tsx`: the command as the title, the output's end, `Loading…` until the first read.
        Dialog::Output { command, text, offset, scroll, error, .. } => {
            let mut all: Vec<Line> = match (error, offset) {
                (Some(e), _) => wrap(e, inner.max(1)).into_iter().map(|l| line(l, Style::fg(c().love))).collect(),
                (None, None) => vec![line("Loading…", theme::muted())],
                (None, Some(_)) if text.is_empty() => vec![line("No output", theme::muted())],
                (None, Some(_)) => text.trim_end_matches('\n').split('\n').flat_map(|l| wrap(l, inner.max(1))).map(|l| line(l, theme::text())).collect(),
            };
            let end = all.len().saturating_sub(room);
            dialog_max_scroll = Some(end);
            let start = end.saturating_sub(*scroll);
            all.truncate(start + room);
            let shown = all.split_off(start);
            (format!("$ {}", first_line(command)), shown, None, format!("↑↓ scroll · {close}"))
        }
    };
    let search = search.filter(|_| search_h > 0);
    // A list longer than the dialog scrolls with its selection; the heading above the first row stays in view.
    // The selection stays in the middle, except near either end.
    let skip = scrolled.map_or_else(
        || {
            selected.map_or(0, |s| {
                let span = 1 + usize::from(lines.get(s + 1).is_some_and(|l| l.with_prev));
                // Where the mouse left it: adjust minimally to keep the selection in view, never jumping to center.
                match app.mouse_skip {
                    Some(p) => {
                        let p = crate::menu::keep_in_view(p, s, span, lines.len(), room);
                        if p > 0 && s == p && lines.get(p - 1).is_some_and(|l| l.heading) {
                            p - 1
                        } else {
                            p
                        }
                    }
                    None => crate::menu::centered(s, span, lines.len(), room),
                }
            })
        },
        |s| s.min(lines.len().saturating_sub(room)),
    );
    let body = (lines.len().min(room) as u16).max(1);
    // How many items are above and below the view, where the list scrolls; a heading or a second row is no item.
    let count = (lines.len() > body as usize && scrolled.is_none()).then(|| {
        let item = |l: &&Line| !l.heading && !l.with_prev;
        let above = lines[..skip].iter().filter(item).count();
        let below = lines[(skip + body as usize).min(lines.len())..].iter().filter(item).count();
        format!("↑ {above}  ↓ {below}")
    });
    let count = count.filter(|t| t.width() as u16 + 8 < dw);
    let keys_w = dw.saturating_sub(4 + count.as_ref().map_or(0, |t| t.width() as u16 + 2));
    // The keys on as many rows as they need and the screen has.
    let mut keys = key_rows(&keys, keys_w as usize);
    keys.truncate(h.saturating_sub(body + 4 + search_h) as usize + 1);
    let dh = body + 3 + search_h + keys.len() as u16;
    let (x, y) = ((w - dw) / 2, h.saturating_sub(dh) / 2);
    buf.fill(x, y, dw, dh, Style::default().on(c().surface));
    // What follows two spaces is a hint, not the name.
    let (name, hint) = title.split_once("  ").unwrap_or((&title, ""));
    let end = buf.text(x + 2, y + 1, dw.saturating_sub(4), name, theme::text().on(c().surface).bold());
    buf.text(end + 2, y + 1, (x + dw).saturating_sub(end + 4), hint, theme::muted().on(c().surface));
    let esc = k("dialog.close");
    let ew = esc.width() as u16;
    if ew + title.width() as u16 + 6 < dw {
        buf.text(x + dw - 2 - ew, y + 1, ew, &esc, theme::muted().on(c().surface));
    }
    // #58 item 6: the search in a box of its own, set apart from the list under it.
    if let Some((placeholder, query)) = &search {
        let caret = Cell { ch: '▏', style: Style::fg(c().accent).on(c().surface) };
        buf.border(x + 2, y + 2, dw.saturating_sub(4), 3, Style::fg(c().accent).on(c().surface));
        let tw = dw.saturating_sub(8);
        if query.is_empty() {
            buf.set(x + 4, y + 3, caret);
            buf.text(x + 5, y + 3, tw.saturating_sub(1), placeholder, theme::muted().on(c().surface));
        } else {
            let col = buf.text(x + 4, y + 3, tw, tail(query, tw.saturating_sub(1) as usize), theme::text().on(c().surface));
            buf.set(col, y + 3, caret);
        }
    }
    let top = y + 2 + search_h;
    {
        // Each body row's item, for the mouse: a heading is none, a second row its first row's.
        let mut hits = app.hits.borrow_mut();
        hits.dialog = Some((x, y, dw, dh));
        hits.dialog_skip = skip;
        hits.dialog_max_scroll = dialog_max_scroll.or_else(|| scrolled.map(|_| lines.len().saturating_sub(room)));
        if selected.is_some() {
            let mut item = None;
            let mut next = 0;
            for (i, l) in lines.iter().enumerate() {
                if l.heading {
                    item = None;
                } else if !l.with_prev || item.is_none() {
                    item = Some(next);
                    next += 1;
                }
                if let (Some(n), true) = (item, (skip..skip + body as usize).contains(&i)) {
                    hits.dialog_rows.push((top + (i - skip) as u16, n));
                }
            }
        }
    }
    // #58 item 11: where the view is in a longer list.
    let bar = lines.len() > body as usize;
    let width = (inner as u16).saturating_sub(u16::from(bar));
    for (i, l) in lines.iter().enumerate().skip(skip).take(body as usize) {
        let ly = top + (i - skip) as u16;
        let on = selected == Some(i) || (l.with_prev && i > 0 && selected == Some(i - 1));
        // A group's heading on a band of its own, so groups stand apart.
        let band = l.heading && !l.left.is_empty();
        let (style, right_style) = if on {
            buf.fill(x + 1, ly, dw.saturating_sub(2 + u16::from(bar)), 1, Style::default().on(c().accent));
            (Style::fg(c().surface).on(c().accent), Style::fg(c().surface).on(c().accent))
        } else if band {
            buf.fill(x + 1, ly, dw.saturating_sub(2 + u16::from(bar)), 1, Style::default().on(c().overlay));
            (l.style.on(c().overlay), l.right_style.on(c().overlay))
        } else {
            (l.style.on(c().surface), l.right_style.on(c().surface))
        };
        if !l.runs.is_empty() {
            let mut col = x + 2;
            for (t, st) in &l.runs {
                let st = if on {
                    style
                } else if st.bg == Color::Reset {
                    st.on(c().surface)
                } else {
                    *st
                };
                col = buf.text(col, ly, (x + 2 + width).saturating_sub(col), t, st);
            }
            continue;
        }
        let rw = (l.right.width() as u16).min(width);
        let lw = if rw == 0 { width } else { width.saturating_sub(rw + 2) };
        let end = buf.text(x + 2, ly, lw, &l.left, style);
        if let Some((v, vs)) = &l.value {
            let vs = if on { style.bold() } else { vs.on(c().surface) };
            buf.text(end, ly, (x + 2 + lw).saturating_sub(end), v, vs);
        }
        if rw > 0 {
            buf.text(x + 2 + width - rw, ly, rw, &l.right, right_style);
        }
    }
    if bar {
        let (n, b) = (lines.len(), body as usize);
        let thumb = (b * b / n).max(1);
        let at = skip.min(n - b) * (b - thumb) / (n - b).max(1);
        let sx = x + dw - 2;
        for i in 0..b {
            let on = (at..at + thumb).contains(&i);
            buf.set(sx, top + i as u16, Cell { ch: if on { '┃' } else { '│' }, style: Style::fg(if on { c().accent } else { c().overlay }).on(c().surface) });
        }
    }
    if let Some(count) = count {
        let cw = count.width() as u16;
        buf.text(x + dw - 2 - cw, y + dh - 1, cw, &count, theme::muted().on(c().surface));
    }
    for (i, row) in keys.iter().enumerate() {
        buf.text(x + 2, y + dh - (keys.len() - i) as u16, keys_w, row, theme::muted().on(c().surface));
    }
}

/// A select dialog's rows (`dialog-select.tsx`): each category headed (a search shows none), the row in use
/// marked, a favorite or pinned one starred. Returns the lines and the selected row's line.
fn select_lines(rows: &[ListRow], selected: usize) -> (Vec<Line>, Option<usize>) {
    let mut lines = Vec::new();
    let mut at = None;
    let mut group = "";
    for (i, r) in rows.iter().enumerate() {
        if !r.group.is_empty() && r.group != group {
            lines.push(heading(&r.group));
        }
        group = &r.group;
        if i == selected {
            at = Some(lines.len());
        }
        let mark = if r.current { "● " } else { "  " };
        let right = if r.favorite { format!("{} ★", r.detail) } else { r.detail.clone() };
        // The row in use (a configured provider, the model chosen) in the accent colour, to tell it apart.
        let title = if r.current { Style::fg(c().accent) } else { theme::text() };
        lines.push(pair(format!("{mark}{}", r.title), right, title, theme::muted()));
    }
    (lines, at)
}

/// A layer's name without its file, as a row has room for: `project`, `global`.
fn layer_name(source: &str) -> &str {
    source.split(" (").next().unwrap_or(source)
}

/// The permission mode's label and colour for the badge: Full Access in the error colour, since it asks nothing.
/// Manual, the default, is not named: as in Claude Code, the badge shows only when the mode asks less than that.
fn mode_badge(mode: &str) -> Option<(&'static str, Style)> {
    match mode {
        "full-access" => Some(("Full Access", Style::fg(c().love).bold())),
        "auto" => Some(("Auto", Style::fg(c().gold))),
        "accept-edits" => Some(("Accept Edits", Style::fg(c().accent))),
        _ => None,
    }
}

/// `component/prompt/metadata.tsx`: the specialist, the model's name, then the thinking effort in bold warning
/// colour; before a session answers, what a new one starts with. On the right, the context window's use as a bar,
/// then the permission mode.
fn metadata(app: &App, buf: &mut Buffer, x: u16, y: u16, width: u16) {
    let on = |st: Style| st.on(c().surface);
    if app.shell_mode() {
        let col = buf.text(x, y, width, "Shell", on(Style::fg(c().love).bold()));
        buf.text(col, y, (x + width).saturating_sub(col), "  runs here; its output goes with your next message", on(theme::muted()));
        return;
    }
    let mut end = x + width;
    if let Some((label, style)) = app.mode_now().and_then(mode_badge) {
        let w = label.chars().count() as u16;
        if w + 12 <= width {
            end -= w;
            buf.text(end, y, w, label, on(style));
            end -= 2;
        }
    }
    let width = end - x;
    let bar = context_bar(app);
    let bw = bar.as_ref().map_or(0, |(b, p, _)| (b.chars().count() + 1 + p.width()) as u16);
    let room = if bw + 4 <= width { end - bw - 2 } else { end };
    let model = app.model_now().or_else(|| app.current().map(|s| s.summary.model.clone()).filter(|m| !m.is_empty()));
    let Some(model) = model else {
        buf.text(x, y, width, "lykos", on(theme::muted()));
        return;
    };
    let mut col = x;
    if let Some(sp) = app.specialist_now() {
        let mut name = sp.clone();
        if let Some(f) = name.get(..1) {
            name = f.to_uppercase() + &sp[1..];
        }
        col = buf.text(col, y, room.saturating_sub(col), &name, on(Style::fg(c().accent).bold()));
        col = buf.text(col, y, room.saturating_sub(col), " · ", on(theme::muted()));
    }
    col = buf.text(col, y, room.saturating_sub(col), &model_name(app, &model), on(theme::text()));
    if let Some(effort) = app.effort_now() {
        col = buf.text(col, y, room.saturating_sub(col), " · ", on(theme::muted()));
        buf.text(col, y, room.saturating_sub(col), &effort, on(Style::fg(c().gold).bold()));
    }
    if let Some((cells, label, colour)) = bar.filter(|_| room < end) {
        let bx = end - bw;
        let col = buf.text(bx, y, bw, &cells, on(Style::fg(colour)));
        buf.text(col + 1, y, end.saturating_sub(col + 1), &label, on(theme::muted()));
    }
}

/// A model's display name from the session's list, else its id without the provider. The usage names a model as the
/// ledger does, without its provider (`bpm/x` for the session's `gateway/bpm/x`): that is the session's model, named
/// as it is, so the footer says one name before the first call and after it.
fn model_name(app: &App, model: &str) -> String {
    let full = app
        .current()
        .map(|s| s.summary.model.as_str())
        .filter(|f| f.len() > model.len() && f.ends_with(model) && f.as_bytes()[f.len() - model.len() - 1] == b'/')
        .unwrap_or(model);
    let split = full.split_once('/');
    let found = app.options.as_ref().and_then(|o| o.models.iter().find(|m| split == Some((m.provider.as_str(), m.id.as_str())) || m.id == model));
    match found {
        Some(m) if !m.name.is_empty() => m.name.clone(),
        // A gateway's id has a slash of its own: only the provider comes off.
        _ => split.map_or(full, |(_, id)| id).to_string(),
    }
}

/// Cells in the context bar.
const CONTEXT_CELLS: usize = 10;

fn bar_cells(p: f64) -> String {
    let filled = ((p / 100.0) * CONTEXT_CELLS as f64).round() as usize;
    (0..CONTEXT_CELLS).map(|i| if i < filled { '▰' } else { '▱' }).collect()
}

/// Tokens as Claude Code's `/context` writes them: `4.9k`, `1m`.
fn short(t: f64) -> String {
    let (v, unit) = if t >= 1e6 {
        (t / 1e6, "m")
    } else if t >= 1e3 {
        (t / 1e3, "k")
    } else {
        return format!("{}", t.round() as u64);
    };
    format!("{v:.1}").trim_end_matches(".0").to_string() + unit
}

/// `/context`'s window, after Claude Code's: a grid where each cell is a hundredth of the window, coloured by what
/// fills it, the parts beside it, then what each part holds. The parts are estimates and the window says so.
fn context_lines(app: &App, data: Option<&lykos_client::ContextBreakdown>) -> Vec<Line> {
    let Some(d) = data else {
        let why = match (app.current(), app.status()) {
            (None, _) => "No conversation yet: send a message first",
            (Some(_), Some(SessionStatus::Idle)) => "Loading…",
            _ => "Shown once the session is idle",
        };
        return vec![line(why, theme::muted())];
    };
    let colours = [c().subtle, c().accent, c().gold, c().pine, c().love];
    let window = d.window.filter(|w| *w > 0.0);
    let used = d.measured.unwrap_or_else(|| d.parts.iter().map(|p| p.tokens).sum());
    let pct = |t: f64| window.map_or(String::new(), |w| format!(" ({:.1}%)", t / w * 100.0).replace(".0%", "%"));
    let mut cells: Vec<Style> = Vec::new();
    if let Some(w) = window {
        for (i, p) in d.parts.iter().enumerate() {
            let n = if p.tokens > 0.0 { (p.tokens / w * 100.0).round().max(1.0) as usize } else { 0 };
            cells.extend(std::iter::repeat_n(Style::fg(colours[i % colours.len()]), n));
        }
    }
    cells.truncate(100);
    let model = d.model.as_deref().map(|m| model_name(app, m)).unwrap_or_default();
    let mut legend: Vec<Vec<(String, Style)>> = vec![
        vec![(model, theme::text().bold())],
        vec![(format!("{}/{} tokens{}", short(used), window.map_or("?".into(), short), pct(used)), theme::muted())],
        vec![],
        vec![("Estimated usage by category".into(), theme::muted())],
    ];
    for (i, p) in d.parts.iter().enumerate() {
        legend.push(vec![("■ ".into(), Style::fg(colours[i % colours.len()])), (format!("{}: {} tokens{}", p.name, short(p.tokens), pct(p.tokens)), theme::text())]);
    }
    if let Some(w) = window {
        let free = (w - used).max(0.0);
        legend.push(vec![("□ ".into(), theme::muted()), (format!("Free space: {}{}", short(free), pct(free)), theme::text())]);
    }
    let mut out = Vec::new();
    for r in 0..10.max(legend.len()) {
        let mut row: Vec<(String, Style)> = Vec::new();
        if r < 10 {
            for col in 0..10 {
                row.push(match cells.get(r * 10 + col) {
                    Some(st) => ("■ ".into(), *st),
                    None => ("□ ".into(), Style::fg(c().overlay)),
                });
            }
        } else {
            row.push((" ".repeat(20), theme::text()));
        }
        row.push(("  ".into(), theme::text()));
        row.extend(legend.get(r).cloned().unwrap_or_default());
        out.push(runs(row));
    }
    for p in d.parts.iter().filter(|p| p.count.is_some()) {
        let n = p.count.unwrap_or(0);
        let noun = match p.name.as_str() {
            "Memory files" => "file",
            "Messages" => "message",
            "Skills" => "skill",
            _ => "tool",
        };
        out.push(line("", theme::text()));
        out.push(line(p.name.clone(), theme::text().bold()));
        out.push(line(format!("└ {n} {noun}{} · {} tokens", if n == 1 { "" } else { "s" }, short(p.tokens)), theme::muted()));
        for item in &p.items {
            out.push(line(format!("  {} · {} tokens", item.name, short(item.tokens)), theme::muted()));
        }
    }
    out.push(line("", theme::text()));
    out.push(line(
        if d.measured.is_some() { "The total is the model's count; each part is estimated at 4 characters a token." } else { "Estimated at 4 characters a token: the model has not answered yet." },
        theme::muted(),
    ));
    out
}

/// #58 item 14: the context window's use as filled cells, its percent, and a colour that warms as it fills.
/// Before the first answer, the system prompt and tools' estimate stands in for the reading.
fn context_bar(app: &App) -> Option<(String, String, lykos_term::Color)> {
    let u = app.current()?.usage.as_ref()?;
    let head = || Some(u.head_tokens? / u.context_window.filter(|w| *w > 0.0)? * 100.0);
    let p = u.context_percent.or_else(head)?.clamp(0.0, 100.0);
    let cells = bar_cells(p);
    let colour = if p > 90.0 {
        c().love
    } else if p > 70.0 {
        c().gold
    } else {
        c().accent
    };
    let est = if u.context_estimated { "~" } else { "" };
    Some((cells, format!("{est}{}%", p.round() as u64), colour))
}

/// Fixed-capacity UTF-8 buffer on the stack so per-frame footer figures allocate nothing (rule 10).
pub(crate) struct StackStr<const N: usize> {
    buf: [u8; N],
    len: usize,
}

impl<const N: usize> StackStr<N> {
    fn new() -> Self {
        Self { buf: [0; N], len: 0 }
    }

    pub(crate) fn as_str(&self) -> &str {
        std::str::from_utf8(&self.buf[..self.len]).unwrap_or("")
    }
}

impl<const N: usize> std::fmt::Write for StackStr<N> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let bytes = s.as_bytes();
        let avail = N.saturating_sub(self.len);
        if bytes.len() > avail {
            return Err(std::fmt::Error);
        }
        self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        Ok(())
    }
}

/// Elapsed turn time, ticking once a second: `12s`, `1m 05s`, `1h 02m 05s`.
pub(crate) fn fmt_elapsed(secs: u64) -> StackStr<24> {
    use std::fmt::Write;
    let mut out = StackStr::new();
    if secs < 60 {
        let _ = write!(&mut out, "{secs}s");
    } else if secs < 3600 {
        let _ = write!(&mut out, "{}m {:02}s", secs / 60, secs % 60);
    } else {
        let _ = write!(&mut out, "{}h {:02}m {:02}s", secs / 3600, (secs % 3600) / 60, secs % 60);
    }
    out
}

/// Live output tokens streamed in this turn: `↓ 1.2k tokens`, or `↓ ~1.2k tokens` for a client-side estimate.
fn fmt_stream_tokens(count: u64, estimated: bool) -> StackStr<32> {
    use std::fmt::Write;
    let mut out = StackStr::new();
    let prefix = if estimated { "↓ ~" } else { "↓ " };
    if count >= 1_000_000 {
        let _ = write!(&mut out, "{prefix}{:.2}M tokens", count as f64 / 1_000_000.0);
    } else if count >= 1_000 {
        let _ = write!(&mut out, "{prefix}{:.1}k tokens", count as f64 / 1_000.0);
    } else {
        let _ = write!(&mut out, "{prefix}{count} tokens");
    }
    out
}

/// The row under the prompt box: the spinner, live turn figures and `esc interrupt` while running, else the
/// directory; on the right, the context window's use.
pub(crate) fn footer_line(app: &App, buf: &mut Buffer, x: u16, y: u16, width: u16, pad: u16) {
    let x = x + pad;
    let width = width.saturating_sub(2 * pad);
    // `footer.tsx`'s live counts (P5 #48), ahead of the context's use.
    let live = crate::composer::live(app).map(|l| match app.keymap.first("session.child.first") {
        k if k.is_empty() => l,
        k => format!("{k} {l}"),
    });
    // While idle, the directory needs little room so usage gets up to two thirds; while busy, cap usage at half so
    // the elapsed timer, streamed tokens and `esc interrupt` keep room on narrow screens.
    let busy = app.link == Link::Ready && (app.compacting() || app.running());
    let share = if busy { width as usize / 2 } else { width as usize * 2 / 3 };
    let room = share.saturating_sub(live.as_ref().map_or(0, |l| l.width() + 3));
    let right = match (live, usage_line(app, room)) {
        (Some(l), Some(c)) => Some(format!("{l} · {c}")),
        (l, c) => l.or(c),
    };
    let rw = right.as_ref().map_or(0, |r| r.width() as u16);
    let left_w = width.saturating_sub(rw + 2);
    let mut sp_buf = [0u8; 4];
    match &app.link {
        Link::Connecting => {
            let s = format!("{} connecting to the engine server", spinner(app));
            buf.text(x + 1, y, left_w, &s, theme::muted());
        }
        Link::Failed(m) | Link::Lost(m) => {
            buf.text(x + 1, y, left_w, m, Style::fg(c().love));
        }
        Link::Ready if app.opening() => {
            let mut col = x + 1;
            for s in transcript::shimmer("Opening...", app.tick, Style::fg(c().accent), c().text, app.prefs.animations) {
                col = buf.text(col, y, left_w.saturating_sub(col - x - 1), &s.text, s.style);
            }
        }
        Link::Ready if app.compacting() => {
            let accent = Style::fg(c().accent);
            let left_end = x + 1 + left_w;
            let sp = spinner(app).encode_utf8(&mut sp_buf);
            let mut col = buf.text(x + 1, y, left_w, sp, accent);
            col += 1;
            let rest = " cancel";
            let hint_w = 1 + 3 + rest.len() as u16;
            let word_end = left_end.saturating_sub(hint_w);
            for s in transcript::shimmer("Compacting...", app.tick, accent, c().text, app.prefs.animations) {
                col = buf.text(col, y, word_end.saturating_sub(col), &s.text, s.style);
            }
            if let Some(retry) = app.retry_label() {
                let avail = left_end.saturating_sub(col + hint_w + 1);
                if avail > 0 {
                    col = buf.text(col + 1, y, avail, &retry, Style::fg(c().gold));
                }
            } else if let Some(elapsed) = app.turn_elapsed().map(|d| fmt_elapsed(d.as_secs())) {
                let avail = left_end.saturating_sub(col + hint_w) as usize;
                if 1 + elapsed.as_str().width() <= avail {
                    col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), elapsed.as_str(), theme::muted());
                }
            }
            col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), "esc", theme::text());
            buf.text(col, y, left_end.saturating_sub(col), rest, theme::muted());
        }
        Link::Ready if app.running() => {
            let accent = Style::fg(c().accent);
            let left_end = x + 1 + left_w;
            let sp = spinner(app).encode_utf8(&mut sp_buf);
            let mut col = buf.text(x + 1, y, left_w, sp, accent);
            // The turn's word, as the transcript shows it.
            let turn = app.current().map_or(0, |s| crate::transcript::turn_of(&s.items, s.items.len().saturating_sub(1)));
            col += 1;
            // Reserve room for `esc interrupt` so neither the word nor the live figures push it into the usage line.
            let queued_compact = app.compaction_queued();
            let rest = if queued_compact {
                " cancel compact"
            } else if app.armed.is_some() {
                " again to interrupt"
            } else {
                " interrupt"
            };
            let armed_style = !queued_compact && app.armed.is_some();
            let hint_w = 1 + 3 + rest.len() as u16;
            let word_end = left_end.saturating_sub(hint_w);
            // The word says nothing about the turn: it goes first when the phase would not fit beside it.
            let word = format!("{}...", crate::transcript::busy_word(turn));
            let phase_w = app.current().map_or(0, |s| crate::transcript::phase(s).width() as u16 + 8);
            let word = if col + word.width() as u16 + phase_w <= word_end { word } else { String::new() };
            for s in transcript::shimmer(&word, app.tick, accent, c().text, app.prefs.animations) {
                col = buf.text(col, y, word_end.saturating_sub(col), &s.text, s.style);
            }
            if word.is_empty() {
                col -= 1;
            }
            let avail = left_end.saturating_sub(col + hint_w) as usize;
            let elapsed = app.turn_elapsed().map(|d| fmt_elapsed(d.as_secs()));
            let stream_tokens = app.turn_stream_tokens().map(|(n, est)| fmt_stream_tokens(n, est));
            let retry = app.retry_label();
            let phase = retry
                .clone()
                .unwrap_or_else(|| app.current().map_or_else(|| "waiting for the model".into(), crate::transcript::phase));
            if retry.is_some() {
                // LIVE-3: retry backoff takes priority over phase/tokens and truncates to fit rather than disappearing.
                let mut rem_avail = avail;
                let show_elapsed = elapsed.as_ref().is_some_and(|e| 1 + e.as_str().width() + 12 <= rem_avail);
                if show_elapsed {
                    rem_avail = rem_avail.saturating_sub(1 + elapsed.as_ref().unwrap().as_str().width());
                }
                if rem_avail > 1 {
                    let max_w = (rem_avail - 1) as u16;
                    col = buf.text(col + 1, y, max_w, &phase, Style::fg(c().gold));
                }
                if let Some(e) = elapsed.as_ref().filter(|_| show_elapsed) {
                    col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), e.as_str(), theme::muted());
                }
            } else {
                // Progressive width gating: elapsed first (always compact), then phase, then streamed tokens.
                let mut used = 0usize;
                let show_elapsed = elapsed.as_ref().is_some_and(|e| 1 + e.as_str().width() <= avail);
                if show_elapsed {
                    used += 1 + elapsed.as_ref().unwrap().as_str().width();
                }
                let show_phase = used + 1 + phase.width() <= avail;
                if show_phase {
                    used += 1 + phase.width();
                }
                let tok_sep = if show_elapsed { 3 } else { 1 };
                let show_tokens = stream_tokens.as_ref().is_some_and(|t| used + tok_sep + t.as_str().width() <= avail);
                if show_phase {
                    col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), &phase, theme::muted());
                }
                if let Some(e) = elapsed.as_ref().filter(|_| show_elapsed) {
                    col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), e.as_str(), theme::muted());
                }
                if let Some(t) = stream_tokens.as_ref().filter(|_| show_tokens) {
                    if show_elapsed {
                        col = buf.text(col, y, left_end.saturating_sub(col), " · ", theme::muted());
                    } else {
                        col += 1;
                    }
                    col = buf.text(col, y, left_end.saturating_sub(col), t.as_str(), theme::muted());
                }
            }
            col = buf.text(col + 1, y, left_end.saturating_sub(col + 1), "esc", if armed_style { Style::fg(c().gold) } else { theme::text() });
            buf.text(col, y, left_end.saturating_sub(col), rest, if armed_style { Style::fg(c().gold) } else { theme::muted() });
        }
        Link::Ready => {
            let (text, style) = if app.leader.is_some() {
                (leader_hint(app), Style::fg(c().gold))
            } else if app.search.is_some() {
                (format!("history search · {} older · enter send · any key keeps it", app.keymap.first("prompt.history.search")), Style::fg(c().gold))
            } else if let Some(n) = &app.notice {
                (n.clone(), Style::fg(c().love))
            } else {
                // Where it is: home as `~`, cut from the front so the folder's own name stays.
                (crate::sidebar::cut_left(&crate::sidebar::location(&app.cwd), usize::from(left_w)), theme::muted())
            };
            buf.text(x + 1, y, left_w, &text, style);
        }
    }
    // btw.tsx's footer slot: `/btw` and a spinner while an aside waits.
    if app.asides > 0 && app.link == Link::Ready {
        let label = format!("{} /btw", spinner(app));
        let lw = label.width() as u16;
        if lw + rw + 4 <= width {
            buf.text(x + width - rw - lw - 3, y, lw, &label, Style::fg(c().accent));
        }
    }
    if let Some(r) = right.filter(|_| rw + 2 <= width) {
        let rx = x + width - rw;
        buf.text(rx, y, rw, &r, theme::muted());
        // The alert stands out by how bad it is; the rest of the line is quiet.
        if let Some((before, badge)) = r.find('⚠').map(|i| r.split_at(i)) {
            let alerts = app.current().and_then(|s| s.usage.as_ref()).map(|u| &u.alerts);
            let worst = |s: &str| alerts.is_some_and(|a| a.iter().any(|a| a.severity == s));
            let colour = if worst("danger") { c().love } else if worst("warn") { c().gold } else { c().muted };
            buf.text(rx + before.width() as u16, y, rw, badge.split(" · ").next().unwrap_or(badge), Style::fg(colour));
        }
    }
}

/// The keys the leader waits for, as they are bound now: `ctrl+x  enter queue · e editor`.
fn leader_hint(app: &App) -> String {
    let leader = app.keymap.leader_label();
    let of = |id: &str, what: &str| Some(format!("{} {what}", app.keymap.first(id).strip_prefix(leader.as_str())?.trim_start()));
    let keys: Vec<String> = [("prompt.queue", "queue"), ("prompt.editor", "editor"), ("prompt.images.view", "images"), ("session.queued_prompts", "queued")].iter().filter_map(|(id, what)| of(id, what)).collect();
    format!("{leader}  {}", keys.join(" · "))
}

/// The context's tokens; its share of the window is the bar's, above the prompt.
fn context_label(app: &App) -> Option<String> {
    let u = app.current()?.usage.as_ref()?;
    let tokens = u.context_tokens?;
    let est = if u.context_estimated { "~" } else { "" };
    Some(format!("{est}{} tokens", group(tokens.round() as u64)))
}

/// `renderers/line.ts` `renderTriadLine` (P5 #53): fresh input, cache hit, cache write, output; the context; the
/// cache gauge; the run's cost; the top alert. Each number is the server's, only formatted. Segments drop whole,
/// widest layout first, until one fits `room`.
pub(crate) fn usage_line(app: &App, room: usize) -> Option<String> {
    let u = app.current()?.usage.as_ref()?;
    let t = &u.tokens;
    let hit = format!("⚡{}", percent(u.cache_hit_ratio));
    let triad = format!("↑{} {hit} ✎ {} ↓{}", tokens(t.fresh), tokens(t.cache_write), tokens(t.output));
    let ctx = context_label(app);
    let est = if u.context_estimated { "~" } else { "" };
    let ctx_short = u.context_percent.map(|p| format!("{est}{}% ctx", p.round() as u64));
    let cache = u.cache.as_ref().map(|c| format!("cache {} {}", percent(c.pct), c.status));
    let cost = Some(usd_with_partial(u.run_usd, u.run_cost_partial));
    let badge = alert_badge(&u.alerts);
    let cm = u.codemode_status.clone().filter(|s| !s.is_empty());
    let join = |parts: &[&Option<String>]| parts.iter().filter_map(|p| p.as_deref()).collect::<Vec<_>>().join(" · ");
    let (triad, hit) = (Some(triad), Some(hit));
    [
        join(&[&triad, &ctx, &cache, &cost, &badge, &cm]),
        join(&[&triad, &ctx, &cost, &badge, &cm]),
        join(&[&triad, &ctx_short, &cost, &badge, &cm]),
        join(&[&hit, &ctx_short, &cost, &badge, &cm]),
        join(&[&cost, &badge, &cm]),
    ]
    .into_iter()
    .find(|l| l.width() <= room)
}

/// `format.ts` `fmtPct`: a fraction as a whole percent, `?%` when unknown.
fn percent(fraction: Option<f64>) -> String {
    fraction.map_or_else(|| "?%".into(), |f| format!("{}%", (f * 100.0).round() as i64))
}

/// `format.ts` `fmtTokens`: `1.2k`, `3.40M`.
pub(crate) fn tokens(n: f64) -> String {
    match n.abs() {
        a if a >= 1_000_000.0 => format!("{:.2}M", n / 1_000_000.0),
        a if a >= 1_000.0 => format!("{:.1}k", n / 1_000.0),
        _ => format!("{}", n.round() as i64),
    }
}

/// A cost, the same everywhere it shows: cents, `<$0.01` below one; `$?` when unpriced, never `$0.00`.
pub(crate) fn usd(v: Option<f64>) -> String {
    match v {
        None => "$?".into(),
        Some(v) if v.is_nan() => "$?".into(),
        Some(v) if v > 0.0 && v < 0.005 => "<$0.01".into(),
        Some(v) => format!("${v:.2}"),
    }
}

/// LIVE-7: session cost with `+?` when priced and unpriced calls are mixed; `$?` when all calls are unpriced.
pub(crate) fn usd_with_partial(v: Option<f64>, partial: bool) -> String {
    let base = usd(v);
    if partial && base != "$?" {
        format!("{base}+?")
    } else {
        base
    }
}

/// `line.ts` `alertBadge`: the most severe alert in words, and how many more.
fn alert_badge(alerts: &[lykos_client::Alert]) -> Option<String> {
    let rank = |s: &str| match s {
        "danger" => 2,
        "warn" => 1,
        _ => 0,
    };
    let top = alerts.iter().max_by_key(|a| rank(&a.severity))?;
    Some(match alerts.len() - 1 {
        0 => format!("⚠ {}", ellipsis(first_line(&top.message), 40)),
        rest => format!("⚠ {} +{rest}", ellipsis(first_line(&top.message), 40)),
    })
}

pub(crate) fn group(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use lykos_client::{Event, EventData, SessionSummary, UsageData};

    #[test]
    fn a_reopened_session_shows_the_specialist_and_effort_its_resume_goes_on_with() {
        let mut app = crate::app::App::new("/w".into());
        app.connected();
        app.next_effort = Some("high".into());
        app.next_specialist = Some("debug".into());
        app.on_reply(crate::app::Then::Started { replaces: None }, Ok(serde_json::json!({ "id": "old" })));
        let mut summary = SessionSummary {
            id: "old".into(),
            cwd: "/w".into(),
            status: lykos_client::SessionStatus::Idle,
            model: "p/m".into(),
            title: None,
            started_at: String::new(),
            origin: "tui".into(),
            ledger_session_id: Some("L".into()),
            specialist: Some("build".into()),
            effort: Some("low".into()),
        };
        app.on_event(&Event { event: "session.status".into(), session: "old".into(), seq: 1, from: None, data: EventData::SessionStatus { session: summary.clone() } });
        assert_eq!(app.specialist_now().as_deref(), Some("build"), "its archive's, not the next session's");
        assert_eq!(app.effort_now().as_deref(), Some("low"));
        let mut buf = Buffer::new(80, 24);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Build · m · low"), "{s}");
        // A session whose archive names neither: unknown, never the next session's picks (finding 59).
        summary.specialist = None;
        summary.effort = None;
        app.on_event(&Event { event: "session.status".into(), session: "old".into(), seq: 2, from: None, data: EventData::SessionStatus { session: summary } });
        assert_eq!(app.specialist_now(), None);
        assert_eq!(app.effort_now(), None);
    }

    #[test]
    fn the_prompt_names_the_permission_mode_at_its_right_and_full_access_in_red() {
        let mut app = crate::app::App::new("/w".into());
        app.connected();
        let mut buf = Buffer::new(100, 24);
        draw(&app, &mut buf);
        assert!(!screen(&buf).contains("Manual"), "nothing is named before the mode is read");
        app.on_reply(crate::app::Then::Mode("/w".into()), Ok(serde_json::json!({ "mode": "full-access" })));
        let mut buf = Buffer::new(100, 24);
        draw(&app, &mut buf);
        let s = screen(&buf);
        let row = s.lines().find(|l| l.contains("Full Access")).unwrap_or_else(|| panic!("no badge in {s}"));
        assert!(row.trim_end().ends_with("Full Access"), "at the right: {row:?}");
        let y = s.lines().position(|l| l.contains("Full Access")).unwrap() as u16;
        let x = (0..buf.width).find(|&x| buf.get(x, y).ch == 'F').unwrap();
        assert_eq!(buf.get(x, y).style.fg, crate::theme::c().love, "red: it asks nothing");
        // Another project's mode is not this one's, and does not take its badge.
        app.on_reply(crate::app::Then::Mode("/other".into()), Ok(serde_json::json!({ "mode": "auto" })));
        assert_eq!(app.mode_now(), Some("full-access"));
        // Manual, the default, shows no badge.
        app.on_reply(crate::app::Then::Mode("/w".into()), Ok(serde_json::json!({ "mode": "manual" })));
        let mut buf = Buffer::new(100, 24);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(!s.contains("Manual") && !s.contains("Full Access"), "the default is not named: {s}");
    }

    #[test]
    fn a_fork_replaces_the_transcript_the_tab_shows_with_its_own() {
        let mut app = crate::app::App::new("/w".into());
        app.connected();
        app.on_reply(crate::app::Then::Started { replaces: None }, Ok(serde_json::json!({ "id": "s" })));
        let summary = SessionSummary {
            id: "s".into(),
            cwd: "/w".into(),
            status: lykos_client::SessionStatus::Idle,
            model: "p/m".into(),
            title: None,
            started_at: String::new(),
            origin: "tui".into(),
            ledger_session_id: Some("L".into()),
            specialist: None,
            effort: None,
        };
        let mut seq = 0;
        let mut send = |app: &mut crate::app::App, data: EventData| {
            seq += 1;
            app.on_event(&Event { event: String::new(), session: "s".into(), seq, from: None, data });
        };
        send(&mut app, EventData::SessionStatus { session: summary });
        for t in ["first question", "second question"] {
            send(&mut app, EventData::MessageUser { text: t.into(), prompt_id: None });
            send(&mut app, EventData::MessageDelta { text: format!("answer to {t}"), output_tokens: None });
            send(&mut app, EventData::TurnEnd);
        }
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("second question"));
        // The fork was cut before the second prompt: its history is the first turn, as long a list as before.
        send(&mut app, EventData::TranscriptReset);
        send(&mut app, EventData::MessageUser { text: "first question".into(), prompt_id: None });
        send(&mut app, EventData::MessageDelta { text: "answer to first question".into(), output_tokens: None });
        send(&mut app, EventData::TurnEnd);
        send(&mut app, EventData::MessageUser { text: "forked question".into(), prompt_id: None });
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(!s.contains("second question"), "the old conversation is gone: {s}");
        assert!(s.contains("first question") && s.contains("forked question"), "{s}");
    }

    fn shown(app: &App, w: u16, h: u16) -> String {
        let mut buf = Buffer::new(w, h);
        draw(app, &mut buf);
        screen(&buf)
    }

    fn screen(buf: &Buffer) -> String {
        let mut s = String::new();
        for y in 0..buf.height {
            for x in 0..buf.width {
                let ch = buf.get(x, y).ch;
                if ch != '\0' {
                    s.push(ch);
                }
            }
            s.push('\n');
        }
        s
    }

    #[test]
    fn a_gateway_models_footer_name_is_the_same_before_and_after_the_first_call() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        let summary = SessionSummary {
            id: "s1".into(),
            cwd: "/w".into(),
            status: SessionStatus::Idle,
            model: "omniroute/bpm/deepseek-v4".into(),
            title: None,
            started_at: "x".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 1, from: None, data: EventData::SessionStatus { session: summary } });
        let before = model_name(&app, &app.model_now().unwrap());
        app.on_event(&Event {
            event: "x".into(),
            session: "s1".into(),
            seq: 2,
            from: None,
            data: EventData::Usage { usage: UsageData { model: Some("bpm/deepseek-v4".into()), calls: 1, ..Default::default() } },
        });
        let after = model_name(&app, &app.model_now().unwrap());
        assert_eq!(before, "bpm/deepseek-v4");
        assert_eq!(after, before);
        // A model with no gateway part loses its provider only.
        assert_eq!(model_name(&app, "anthropic/claude"), "claude");
    }

    fn app_with_session() -> App {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        let summary = SessionSummary {
            id: "s1".into(),
            cwd: "C:/work".into(),
            status: SessionStatus::Running,
            model: "anthropic/claude".into(),
            title: Some("Fix it".into()),
            started_at: "x".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        let events = [
            EventData::SessionStatus { session: summary },
            EventData::MessageUser { text: "Fix it".into(), prompt_id: None },
            EventData::MessageDelta { text: "On it.".into(), output_tokens: None },
            EventData::ToolStart { tool_id: "t1".into(), name: "read".into(), summary: "src/main.rs".into(), args: serde_json::Value::Null, parent_id: None },
            EventData::Usage {
                usage: UsageData { model: Some("claude-opus".into()), effort: Some("high".into()), context_tokens: Some(12345.0), context_window: Some(200000.0), context_percent: Some(6.2), ..Default::default() },
            },
        ];
        for (i, data) in events.into_iter().enumerate() {
            app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: i as u64 + 1, from: None, data });
        }
        app
    }

    fn with_request(app: &mut App, kind: &str, title: &str, detail: &str, patch: Option<&str>, options: &[(&str, &str, Option<&str>)]) {
        let options = options.iter().map(|(v, l, n)| lykos_client::RequestOption { value: (*v).into(), label: (*l).into(), note: n.map(Into::into) }).collect();
        let request = lykos_client::RequestData { request_id: "r1".into(), kind: kind.into(), title: title.into(), detail: detail.into(), body: None, patch: patch.map(Into::into), options, assumption: Some("go on".into()), secret: false };
        app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 6, from: None, data: EventData::Request { request } });
    }

    #[test]
    fn the_footer_shows_the_old_triad_and_drops_whole_segments_to_fit() {
        let mut app = app_with_session();
        let usage = UsageData {
            context_tokens: Some(12345.0),
            context_percent: Some(6.2),
            run_usd: Some(0.0384),
            cache_hit_ratio: Some(0.74),
            tokens: lykos_client::TokenCounters { fresh: 1200.0, cache_read: 3400.0, cache_write: 500.0, output: 230.0, reasoning: 0.0 },
            cache: Some(lykos_client::CacheGauge { model: "m".into(), pct: Some(0.74), status: "fresh".into() }),
            alerts: vec![
                lykos_client::Alert { id: "budget.run".into(), severity: "warn".into(), message: "near the cap".into(), remedy: "raise it".into() },
                lykos_client::Alert { id: "context.full".into(), severity: "danger".into(), message: "context 91%".into(), remedy: "r".into() },
            ],
            outcome: Some(lykos_client::Outcome { value: "success".into(), source: Some("verification_command".into()), verified: true }),
            ..Default::default()
        };
        app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 6, from: None, data: EventData::Usage { usage } });
        assert_eq!(
            usage_line(&app, 200).as_deref(),
            Some("↑1.2k ⚡74% ✎ 500 ↓230 · 12,345 tokens · cache 74% fresh · $0.04 · ⚠ context 91% +1")
        );
        assert_eq!(usage_line(&app, 50).as_deref(), Some("⚡74% · 6% ctx · $0.04 · ⚠ context 91% +1"));
        assert_eq!(usage_line(&app, 30).as_deref(), Some("$0.04 · ⚠ context 91% +1"));
        assert_eq!(usage_line(&app, 5), None);
        app.dialog = Some(Dialog::Info { info: Info::Usage });
        let mut buf = Buffer::new(100, 40);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Cache write") && s.contains("500"), "{s}");
        assert!(s.contains("success · verified by verification_command"), "{s}");
        assert!(s.contains("⚠ budget.run · near the cap"), "{s}");
    }

    #[test]
    fn the_old_slash_commands_are_palette_actions_that_send_them() {
        let mut app = app_with_session();
        for (id, text) in [("lykos.mode", "/mode"), ("lykos.output_style", "/output-style"), ("lykos.codemode", "/codemode"), ("lykos.credential", "/credential")] {
            assert!(app.palette("").iter().any(|d| d.id == id), "{id} is in the palette");
            let actions = app.run(id, std::time::Instant::now(), 10);
            assert!(matches!(actions.as_deref(), Some([crate::app::Action::Prompt { text: t, .. }]) if t == text), "{id}: {actions:?}");
        }
        // `/permissions` opens an interactive settings popup rather than printing a report.
        assert!(app.palette("").iter().any(|d| d.id == "lykos.permissions"));
        let actions = app.run("lykos.permissions", std::time::Instant::now(), 10);
        assert!(matches!(app.dialog, Some(Dialog::Permissions { selected: 0, .. })));
        assert!(matches!(actions.as_deref(), Some([crate::app::Action::Call { method: "permissions.get", .. }])));
    }

    #[test]
    fn an_edit_approval_shows_its_diff_options_and_hints() {
        let mut app = app_with_session();
        let patch = "--- C:/work/a.rs
+++ C:/work/a.rs
@@ -1,2 +1,2 @@
 fn a() {}
-old
+new
";
        with_request(&mut app, "approval", "edit: C:/work/a.rs", "C:/work/a.rs", Some(patch), &[("y", "Allow once", None), ("a", "Always allow edit this session", Some("This will allow every edit for the rest of this session.")), ("n", "Deny", None)]);
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("△ Permission required"), "{s}");
        assert!(s.contains("← Edit a.rs"), "the path relative to the workspace: {s}");
        assert!(s.contains("-old") || s.contains("- old") || s.contains("old"), "{s}");
        assert!(s.contains("new"), "{s}");
        assert!(s.contains(" y Allow once ") && s.contains(" n Deny "), "{s}");
        // Too narrow for one row, they stand one under the other, whole.
        let mut narrow = Buffer::new(44, 40);
        draw(&app, &mut narrow);
        let n = screen(&narrow);
        let row = |t: &str| n.lines().position(|l| l.contains(t)).unwrap_or_else(|| panic!("{t}: {n}"));
        assert_eq!((row("a Always allow edit this session"), row("n Deny")), (row("y Allow once") + 1, row("y Allow once") + 2), "{n}");
        assert!(s.contains("ctrl+f fullscreen") && s.contains("enter confirm"), "{s}");
        app.on_key(crossterm::event::KeyEvent::from(crossterm::event::KeyCode::Right), std::time::Instant::now(), 10);
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("This will allow every edit for the rest of this session."), "a picked decision's note replaces the diff");
        app.on_key(crossterm::event::KeyEvent::new(crossterm::event::KeyCode::Char('f'), crossterm::event::KeyModifiers::CONTROL), std::time::Instant::now(), 10);
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert_eq!(s.lines().next().map(|l| l.contains("┃")), Some(true), "full screen starts on the top row: {s}");
        assert!(s.contains("ctrl+f minimize"), "{s}");
    }

    #[test]
    fn a_long_question_keeps_the_picked_option_in_view() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let mut app = app_with_session();
        let options: Vec<(String, String)> = (1..=16).map(|i| (i.to_string(), format!("Option number {i}"))).collect();
        let options: Vec<(&str, &str, Option<&str>)> = options.iter().map(|(v, l)| (v.as_str(), l.as_str(), None)).collect();
        with_request(&mut app, "question", &"A long question to read first. ".repeat(40), "", None, &options);
        let press = |app: &mut App, code| app.on_key(KeyEvent::new(code, KeyModifiers::NONE), std::time::Instant::now(), 10);
        assert!(shown(&app, 100, 30).contains("1. Option number 1"), "{}", shown(&app, 100, 30));
        for i in 2..=16 {
            press(&mut app, KeyCode::Down);
            assert!(shown(&app, 100, 30).contains(&format!("{i}. Option number {i}")), "option {i}");
        }
        press(&mut app, KeyCode::PageUp);
        press(&mut app, KeyCode::PageUp);
        press(&mut app, KeyCode::PageUp);
        press(&mut app, KeyCode::PageUp);
        press(&mut app, KeyCode::PageUp);
        assert!(shown(&app, 100, 30).contains("A long question to read first."), "scrolled by hand it stays");
        assert!(shown(&app, 100, 30).contains("↑ 0"));
    }

    #[test]
    fn an_approval_shows_tabs_and_hidden_characters_and_stops_at_its_end() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let mut app = app_with_session();
        let command = format!("a\tb\u{200b}c\u{202e}d\n{}", "line\n".repeat(40));
        with_request(&mut app, "approval", "bash: run a", &command, None, &[("y", "Allow once", None), ("n", "Deny", None)]);
        let s = shown(&app, 100, 30);
        assert!(s.contains("a    b\\u{200b}c\\u{202e}d"), "{s}");
        let press = |app: &mut App, code| {
            app.on_key(KeyEvent::new(code, KeyModifiers::NONE), std::time::Instant::now(), 10);
            shown(app, 100, 30)
        };
        for _ in 0..20 {
            press(&mut app, KeyCode::PageDown);
        }
        let end = shown(&app, 100, 30);
        assert_ne!(press(&mut app, KeyCode::Up), end, "one row up moves at once");
    }

    #[test]
    fn a_short_screen_still_shows_the_menu() {
        let mut app = App::new("/w".into());
        app.connected();
        app.on_key(crossterm::event::KeyEvent::from(crossterm::event::KeyCode::Char('/')), std::time::Instant::now(), 10);
        for h in [14, 18, 24, 40] {
            assert!(shown(&app, 80, h).contains("/btw"), "{h} rows: {}", shown(&app, 80, h));
            assert!(shown(&app, 80, h).contains("↓"), "{h} rows");
        }
    }

    #[test]
    fn the_active_tab_is_always_in_the_strip() {
        assert_eq!(tabs_shown(&[10, 10, 10], 2, 40), (0, 3));
        assert_eq!(tabs_shown(&[10; 8], 0, 40), (0, 3));
        let (from, to) = tabs_shown(&[10; 8], 7, 40);
        assert!(from > 0 && to == 8 && (to - from) * 10 + 6 <= 40, "{from} {to}");
        let (from, to) = tabs_shown(&[30; 8], 4, 20);
        assert!((from..to).contains(&4));
    }

    #[test]
    fn a_dialog_shows_the_end_of_a_long_field_and_all_its_keys() {
        assert_eq!(tail("abcdef", 3), "def");
        assert_eq!(tail("a漢字", 3), "字");
        assert_eq!(key_rows("enter open · ctrl+d delete · esc close", 25), ["enter open", "ctrl+d delete · esc close"]);
        let mut app = App::new("/w".into());
        app.dialog = Some(Dialog::Sessions { query: String::new(), selected: 0, all: false, confirm: None });
        let s = shown(&app, 60, 24);
        assert!(s.contains("esc close") || s.contains("escape close"), "{s}");
        let mut text = crate::editor::Editor::default();
        text.insert_str(&format!("{}END", "x".repeat(200)));
        app.dialog = Some(Dialog::Input { title: "Name".into(), text, purpose: crate::app::Purpose::PermissionDir });
        assert!(shown(&app, 60, 24).contains("END▏"));
    }

    #[test]
    fn selecting_or_covering_wide_text_keeps_the_row_in_place() {
        let mut app = app_with_session();
        app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 6, from: None, data: EventData::MessageDelta { text: "日本語のテキスト abc end".into(), output_tokens: None } });
        let plain = shown(&app, 60, 24);
        let row = plain.lines().position(|l| l.contains("abc end")).unwrap();
        let first = app.frame.get().unwrap();
        let at = first.top + row - first.y as usize;
        app.selection = Some(crate::app::Selection { anchor: (at, 0), head: (at, 40), dragged: true });
        assert_eq!(shown(&app, 60, 24).lines().nth(row), plain.lines().nth(row));
    }

    #[test]
    fn mini_mode_never_hides_a_request() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let mut app = app_with_session();
        app.mini = true;
        with_request(&mut app, "approval", "bash: run ls", "ls", None, &[("y", "Allow once", None), ("n", "Deny", None)]);
        app.on_key(KeyEvent::new(KeyCode::Char('f'), KeyModifiers::CONTROL), std::time::Instant::now(), 10);
        assert!(!app.request_ui().expanded);
    }

    #[test]
    fn a_question_lists_its_options_the_custom_row_and_the_assumption() {
        let mut app = app_with_session();
        with_request(&mut app, "question", "Which one?", "", None, &[("1", "Red", None), ("2", "Blue", None)]);
        let mut buf = Buffer::new(80, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        for want in ["Which one?", "1. Red", "2. Blue", "3. Type your own answer", "If nobody answers: go on", "↑↓ select", "enter submit", "esc dismiss"] {
            assert!(s.contains(want), "{want}: {s}");
        }
    }

    #[test]
    fn the_model_list_marks_the_model_in_use_and_a_light_theme_paints_the_background() {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.options = Some(
            serde_json::from_value(serde_json::json!({
                "model": "p/a", "effort": null, "efforts": [], "specialist": "build", "specialists": [], "providers": [],
                "models": [{ "provider": "p", "id": "a", "name": "Alpha", "contextWindow": 200000, "reasoning": true }]
            }))
            .unwrap(),
        );
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: 0 });
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("Loading providers…"), "{}", screen(&buf));
        let entry = lykos_client::ProviderEntry { name: "p".into(), login: "api_key".into(), oauth: None, api_key: None, configured: true, reason: String::new() };
        app.providers = Some(vec![entry]);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Select model") && s.contains("● Alpha") && s.contains("200K") && s.contains("Select models…"), "{s}");
        app.dialog = Some(Dialog::List { list: List::Models, query: "zzz".into(), selected: 0 });
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("No match"), "a search that matches nothing says so");
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: 0 });
        assert_eq!(buf.get(0, 29).style.bg, lykos_term::Color::Reset, "a dark theme leaves the terminal's background");
        theme::set("rose-pine-dawn");
        draw(&app, &mut buf);
        assert_eq!(buf.get(0, 29).style.bg, c().base.unwrap(), "a light one paints it");
        theme::set("sky");
    }

    #[test]
    fn the_model_picker_draws_each_model_shown_or_hidden_with_its_id_and_effort() {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.dialog = Some(Dialog::ModelPicker { provider: "p".into(), query: String::new(), selected: 0, rename: None });
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("Loading models…"));
        app.picker = Some(Ok(serde_json::from_value(serde_json::json!([
            { "id": "a-1", "name": "Alpha", "reasoning": true, "contextWindow": null, "efforts": ["off", "high"], "listed": true },
            { "id": "b-2", "name": "Beta", "reasoning": false, "contextWindow": null, "efforts": ["off"], "listed": true }
        ]))
        .unwrap()));
        app.prefs.model_entry("p/b-2", "Beta", None, false).shown = true;
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("p models · 1 shown") && s.contains("○ Alpha") && s.contains("‹ auto ›") && s.contains("a-1") && s.contains("● Beta") && s.contains("b-2"), "{s}");
        app.dialog = Some(Dialog::ModelPicker { provider: "p".into(), query: "zzz".into(), selected: 0, rename: None });
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("No match"));
        app.picker = Some(Err("the endpoint refused".into()));
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("the endpoint refused"));
    }

    #[test]
    fn the_mouse_finds_the_row_drawn_under_it_in_a_list_of_two_rows_an_item() {
        use crossterm::event::{KeyModifiers, MouseEvent, MouseEventKind};
        let mut app = App::new("/w".into());
        app.connected();
        app.picker = Some(Ok(serde_json::from_value(serde_json::json!([
            { "id": "a-1", "name": "Alpha", "reasoning": false, "contextWindow": null, "efforts": ["off"], "listed": true },
            { "id": "b-2", "name": "Beta", "reasoning": false, "contextWindow": null, "efforts": ["off"], "listed": true }
        ]))
        .unwrap()));
        app.dialog = Some(Dialog::ModelPicker { provider: "p".into(), query: String::new(), selected: 0, rename: None });
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        // Beta's name row and its id row under it are both Beta's.
        let s = screen(&buf);
        let beta = s.lines().position(|l| l.contains("Beta")).unwrap() as u16;
        let rows = app.hits.borrow().dialog_rows.clone();
        assert!(rows.contains(&(beta, 1)) && rows.contains(&(beta + 1, 1)), "{rows:?}");
        let x = app.hits.borrow().dialog.unwrap().0 + 3;
        app.on_mouse(MouseEvent { kind: MouseEventKind::Moved, column: x, row: beta + 1, modifiers: KeyModifiers::NONE }, std::time::Instant::now());
        assert!(matches!(app.dialog, Some(Dialog::ModelPicker { selected: 1, .. })));
    }

    #[test]
    fn the_palette_and_the_help_show_each_actions_keys_and_where_they_were_set() {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.on_config(Ok(serde_json::json!({ "keybinds": { "input.undo": { "value": "alt+u", "source": "project (C:/w/.lykos/config.yaml)" } } })));
        app.dialog = Some(Dialog::Palette { query: "undo".into(), selected: 0 });
        let mut buf = Buffer::new(100, 30);
        assert_eq!(draw(&app, &mut buf), None, "no prompt cursor under a dialog");
        let s = screen(&buf);
        assert!(s.contains("Commands") && s.contains("undo▏") && s.contains("Undo in input") && s.contains("alt+u · project"), "{s}");
        app.dialog = Some(Dialog::Help { scroll: 0 });
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Press ctrl+p to see all available actions"), "{s}");
        assert!(s.contains("Leader") && s.contains("ctrl+x") && !s.contains("· default") && !s.contains("none"), "{s}");
        // The help grows as actions are added, so find the input actions by scrolling rather than at a fixed offset.
        let found = (0..400).step_by(10).any(|scroll| {
            app.dialog = Some(Dialog::Help { scroll });
            draw(&app, &mut buf);
            screen(&buf).contains("Undo in input")
        });
        assert!(found, "scrolled to the input actions");
    }

    #[test]
    fn skills_show_the_name_left_and_two_rows_of_description_and_a_long_list_counts_what_is_hidden() {
        let mut app = app_with_session();
        let long = "word ".repeat(80);
        let commands: Vec<lykos_client::CommandInfo> = (0..30)
            .map(|i| lykos_client::CommandInfo { name: format!("/skill:s{i:02}"), description: if i == 0 { long.clone() } else { "short".into() }, source: "skill".into() })
            .collect();
        app.on_event(&Event { event: "commands".into(), session: "s1".into(), seq: 6, from: None, data: EventData::Commands { commands } });
        app.dialog = Some(Dialog::Skills { query: String::new(), selected: 0 });
        let mut buf = Buffer::new(120, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        let rows: Vec<&str> = s.lines().filter(|l| l.contains("word")).collect();
        assert_eq!(rows.len(), 2, "two rows of description: {s}");
        assert!(rows[0].contains("/skill:s00") && rows[1].contains("word…"), "{s}");
        assert!(s.contains("↑ 0  ↓ "), "{s}");
        // The selection stays in the middle: twelve down, items are hidden above as well.
        app.dialog = Some(Dialog::Skills { query: String::new(), selected: 12 });
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("/skill:s12") && !s.contains("↑ 0 ") && !s.contains("below"), "{s}");
    }

    #[test]
    fn the_provider_popup_shows_every_field_with_the_key_masked() {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.ask_custom();
        if let Some(Dialog::Provider(f)) = &mut app.dialog {
            f.name = "local".into();
            f.key = "secret".into();
        }
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Add a custom provider") && s.contains("Base URL") && s.contains("‹ OpenAI Chat Completions ›"), "{s}");
        assert!(s.contains("••••••") && !s.contains("secret"), "{s}");
        theme::set("gruvbox-dark");
        assert_eq!(theme::c().pair, "gruvbox-light");
        theme::set("sky");
    }

    #[test]
    fn the_home_screen_has_the_prompt_box_and_the_directory() {
        let mut app = App::new("C:/work".into());
        app.connected();
        let mut buf = Buffer::new(100, 30);
        let cursor = draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Ask anything"), "{s}");
        assert!(s.contains("C:/work"), "{s}");
        assert!(cursor.is_some());
    }

    #[test]
    fn a_long_directory_keeps_its_own_folder_in_the_footer() {
        let mut app = App::new("C:/a/very/long/path/that/goes/on/and/on/past/the/width/of/the/footer/lykos-project".into());
        app.connected();
        let mut buf = Buffer::new(60, 20);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("…") && s.contains("lykos-project"), "{s}");
    }

    #[test]
    fn the_home_screen_names_the_default_specialist_model_and_effort_and_a_toast_shows_over_it() {
        let mut app = App::new("C:/work".into());
        app.connected();
        app.on_config(Ok(serde_json::json!({ "keybinds": {}, "defaults": { "model": "deepseek/deepseek-v4-flash", "effort": "low", "specialist": "build" } })));
        app.toast(crate::app::ToastKind::Success, "Copied to clipboard".into());
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Build · deepseek-v4-flash · low"), "{s}");
        assert!(s.lines().nth(1).is_some_and(|l| l.contains("┃ ✓ Copied to clipboard")), "{s}");
    }

    fn push_todo(app: &mut App, id: &str, list: &str, seq: u64) {
        let start = EventData::ToolStart { tool_id: id.into(), name: "todo".into(), summary: "add".into(), args: serde_json::Value::Null, parent_id: None };
        let end: EventData = serde_json::from_value(serde_json::json!({ "type": "tool.end", "toolId": id, "name": "todo", "ok": true, "preview": list }))
            .unwrap_or_else(|e| panic!("tool.end: {e}"));
        for (i, data) in [start, end].into_iter().enumerate() {
            app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: seq + i as u64, from: None, data });
        }
    }

    #[test]
    fn shell_mode_marks_the_prompt_and_its_command_shows_as_a_shell_call() {
        let mut app = app_with_session();
        app.editor.set("!git status");
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("Shell  runs here; its output goes with your next message"), "{}", screen(&buf));
        app.editor.reset();
        app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 6, from: None, data: EventData::TurnEnd });
        let start = EventData::ToolStart { tool_id: "shell-1".into(), name: "bash".into(), summary: "git status".into(), args: serde_json::json!({ "command": "git status" }), parent_id: None };
        let end: EventData = serde_json::from_value(serde_json::json!({ "type": "tool.end", "toolId": "shell-1", "name": "bash", "ok": true, "preview": "nothing to commit" })).unwrap_or_else(|e| panic!("tool.end: {e}"));
        for (i, data) in [start, end].into_iter().enumerate() {
            app.on_event(&Event { event: "x".into(), session: "s1".into(), seq: 7 + i as u64, from: None, data });
        }
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("! git status") && s.contains("nothing to commit") && !s.contains("1 command") && !s.contains("Shell  runs here"), "{s}");
    }

    #[test]
    fn a_recap_shows_dim_under_the_reference_mark() {
        let mut app = app_with_session();
        app.on_recap("s1".into(), false, Ok("Fixing the parser. Next: run the tests.".into()));
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("※ Fixing the parser. Next: run the tests."), "{}", screen(&buf));
    }

    #[test]
    fn the_todo_panel_shows_open_work_hides_on_its_key_and_returns_with_a_new_list() {
        let mut app = app_with_session();
        push_todo(&mut app, "t2", "task list (2 open of 3):\n1 [x] Read the parser\n2 [>] Fix the off-by-one\n3 [ ] Run the tests", 6);
        // 100 columns: the sidebar is not beside the session, so the panel shows.
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        for want in ["✔ Read the parser", "◼ Fix the off-by-one", "◻ Run the tests"] {
            assert!(s.contains(want), "missing {want:?}\n{s}");
        }
        app.toggle_todos();
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(!screen(&buf).contains("◼ Fix the off-by-one"), "hidden by its key\n{}", screen(&buf));
        push_todo(&mut app, "t3", "task list (1 open of 3):\n1 [x] Read the parser\n2 [x] Fix the off-by-one\n3 [>] Run the tests", 8);
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("◼ Run the tests"), "a new list shows the panel again\n{}", screen(&buf));
        // Past 120 columns the sidebar beside shows the list: the panel steps aside.
        let mut wide = Buffer::new(160, 30);
        draw(&app, &mut wide);
        assert_eq!(screen(&wide).matches("◼ Run the tests").count(), 1, "{}", screen(&wide));
        // All done: nothing left to show.
        push_todo(&mut app, "t4", "task list (0 open of 3):\n1 [x] Read the parser\n2 [x] Fix the off-by-one\n3 [x] Run the tests", 10);
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        assert!(!screen(&buf).contains("✔ Run the tests"), "{}", screen(&buf));
    }

    #[test]
    fn the_todo_panel_keeps_the_work_in_progress_and_counts_what_it_leaves_out() {
        use crate::sidebar::{panel_rows, Status, Todo};
        let mut todos: Vec<Todo> = (1..=8).map(|i| Todo { status: Status::Done, text: format!("done {i}") }).collect();
        todos.push(Todo { status: Status::Doing, text: "now".into() });
        todos.extend((1..=4).map(|i| Todo { status: Status::Pending, text: format!("next {i}") }));
        todos.push(Todo { status: Status::Dropped, text: "gone".into() });
        // 20 rows: 6 shown.
        let rows = panel_rows(&todos, 20);
        assert_eq!(rows.len(), 7, "{rows:?}");
        assert_eq!(rows[0].2, "now");
        assert_eq!(rows[6].2, "… +7 completed");
        assert!(rows.iter().all(|r| r.2 != "gone"));
        assert!(panel_rows(&todos, 10).is_empty(), "no room under 11 rows");
    }

    #[test]
    fn the_session_screen_shows_model_effort_context_and_the_turn() {
        let mut app = app_with_session();
        let mut buf = Buffer::new(100, 30);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Running read…"), "low verbosity folds the tool into its activity
{s}");
        app.prefs.verbosity = crate::transcript::Verbosity::High;
        draw(&app, &mut buf);
        let s = screen(&buf);
        let word = format!("{}...", crate::transcript::busy_word(1));
        assert!(s.contains(&format!("{word} running read 0s esc interrupt")), "the turn's word, phase and elapsed time beside the spinner: {s}");
        // On an 80-col terminal the phase yields to `esc interrupt` and neither overwrites the usage line.
        let mut narrow = Buffer::new(80, 24);
        draw(&app, &mut narrow);
        let footer = screen(&narrow).lines().last().unwrap().to_string();
        assert!(footer.contains("esc interrupt"), "esc interrupt stays visible on an 80-col screen: {footer:?}");
        assert!(footer.contains("12,345 tokens · $?"), "usage line is not overwritten on an 80-col screen: {footer:?}");
        for want in ["Fix it", "On it.", "read src/main.rs", "claude-opus · high", "12,345 tokens · $?", "esc interrupt", "▰▱▱▱▱▱▱▱▱▱ 6%"] {
            assert!(s.contains(want), "missing {want:?} in\n{s}");
        }
        app.dialog = Some(Dialog::Info { info: Info::Status });
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("▰▱▱▱▱▱▱▱▱▱ 6% · 12,345 tokens"), "status shows the context bar\n{s}");
        // `/context`'s window: the grid, the parts beside it, then what each holds.
        let parts = vec![
            lykos_client::ContextPart { name: "System prompt".into(), tokens: 4000.0, ..Default::default() },
            lykos_client::ContextPart { name: "Memory files".into(), tokens: 300.0, count: Some(1), items: vec![lykos_client::ContextItem { name: "AGENTS.md".into(), tokens: 300.0 }] },
        ];
        let data = lykos_client::ContextBreakdown { model: Some("claude-opus".into()), window: Some(200000.0), measured: Some(12345.0), parts };
        app.dialog = Some(Dialog::Context { data: Some(data), scroll: 0 });
        let mut buf = Buffer::new(100, 40);
        draw(&app, &mut buf);
        let s = screen(&buf);
        for want in ["Context Usage", "■ □ □", "12.3k/200k tokens (6.2%)", "System prompt: 4k tokens (2%)", "Free space: 187.7k", "└ 1 file · 300 tokens", "AGENTS.md · 300 tokens"] {
            assert!(s.contains(want), "missing {want:?} in\n{s}");
        }
        // A toast sits at the top right and wraps.
        app.dialog = None;
        app.toast(crate::app::ToastKind::Info, "a message long enough that it has to wrap onto a second line of the toast".into());
        draw(&app, &mut buf);
        let s = screen(&buf);
        let row = s.lines().nth(1).unwrap();
        assert!(row.find("a message").unwrap() > 40, "on the right\n{s}");
        assert!(s.lines().nth(2).unwrap().contains("toast"), "wrapped\n{s}");
    }

    #[test]
    fn typed_text_and_the_cursor_land_in_the_box() {
        let mut app = app_with_session();
        app.editor.insert_str("hello");
        let mut buf = Buffer::new(60, 20);
        let (cx, cy) = draw(&app, &mut buf).unwrap();
        assert!(screen(&buf).contains("hello"));
        assert_eq!(buf.get(cx - 1, cy).ch, 'o');
    }

    #[test]
    fn a_tiny_terminal_draws_without_panicking() {
        let mut busy = app_with_session();
        busy.editor.insert_str(&"long words in the prompt ".repeat(20));
        for app in [&app_with_session(), &busy, &App::new("C:/work".into())] {
            for w in 1..60 {
                for h in 1..20 {
                    let mut buf = Buffer::new(w, h);
                    draw(app, &mut buf);
                }
            }
        }
    }

    /// #38's 1 MB paste, in-process: each keystroke's handling, paint, diff and write, with the paste as a chip and
    /// then expanded into the buffer. A measurement, not a check: it prints.
    #[test]
    #[ignore = "a measurement: cargo test --release -p lykos-tui -- --ignored --nocapture one_megabyte"]
    fn one_megabyte_paste_then_typing() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        use std::time::Instant;
        let line = "0123456789 the quick brown fox jumps over the lazy dog 0123456789
";
        let big = line.repeat((1 << 20) / line.len() + 1)[..1 << 20].to_string();
        let mut app = App::new("C:/work".into());
        app.connected();
        let mut term = lykos_term::Terminal::new(Vec::<u8>::new(), 120, 40);
        let mut frame = |app: &App| {
            term.draw(|b| draw(app, b)).unwrap();
            term.writer().clear();
        };
        let report = |name: &str, mut t: Vec<u128>| {
            t.sort();
            println!("{name}: p50 {} us, p95 {} us, max {} us (n={})", t[t.len() / 2], t[t.len() * 95 / 100], t[t.len() - 1], t.len());
        };
        let keys = [KeyCode::Char('a'), KeyCode::Char('b'), KeyCode::Left, KeyCode::Backspace, KeyCode::Up, KeyCode::Down, KeyCode::Right];
        let run = |app: &mut App, frame: &mut dyn FnMut(&App)| {
            let mut out = Vec::new();
            for i in 0..210 {
                let t = Instant::now();
                app.input_cols = input_cols(app, 120);
                app.on_key(KeyEvent::new(keys[i % keys.len()], KeyModifiers::NONE), Instant::now(), 10);
                frame(app);
                out.push(t.elapsed().as_micros());
            }
            out
        };
        let t = Instant::now();
        app.on_paste(&big);
        frame(&app);
        println!("paste to chip on screen: {} us", t.elapsed().as_micros());
        let chip = run(&mut app, &mut frame);
        report("keystroke with the chip", chip);
        app.editor.set("");
        app.on_paste(&big);
        let t = Instant::now();
        app.on_paste(&big);
        frame(&app);
        assert!(app.editor.text().len() > 1 << 19, "expanded");
        println!("expanding it: {} us", t.elapsed().as_micros());
        let text = run(&mut app, &mut frame);
        report("keystroke with 1 MB of text", text);
    }

    #[test]
    fn groups_thousands() {
        assert_eq!(group(0), "0");
        assert_eq!(group(1234567), "1,234,567");
    }

    #[test]
    fn chat_and_dialog_scroll_never_overshoot_past_either_end() {
        let mut app = App::new("/w".into());
        app.connected();
        let summary = lykos_client::SessionSummary { id: "s1".into(), cwd: "/w".into(), status: lykos_client::SessionStatus::Idle, model: "m".into(), title: None, started_at: String::new(), origin: "tui".into(), ledger_session_id: None, specialist: None, effort: None };
        let mut s = lykos_client::Session::new(summary);
        for i in 0..40 {
            s.items.push(Item::User(format!("prompt {i}")));
            s.items.push(Item::Assistant(format!("answer {i}")));
        }
        app.store.sessions.insert("s1".into(), s);
        app.session = Some("s1".into());
        let mut buf = Buffer::new(80, 20);
        draw(&app, &mut buf);
        let max = app.max_scroll.get().expect("max_scroll recorded after draw");
        assert!(max > 10, "long transcript scrolls");
        // Scrolling up 100 times past the top must stay clamped at max.
        for _ in 0..100 {
            app.scroll_chat(true, 3);
        }
        assert_eq!(app.scroll, max, "clamped at top");
        // One scroll down immediately moves off the top.
        app.scroll_chat(false, 3);
        assert_eq!(app.scroll, max - 3, "first scroll down moves immediately");
        // Scrolling down 100 times past the bottom stays at 0.
        for _ in 0..100 {
            app.scroll_chat(false, 3);
        }
        assert_eq!(app.scroll, 0, "clamped at bottom");
        app.scroll_chat(true, 3);
        assert_eq!(app.scroll, 3, "first scroll up moves immediately");
        // Aside dialog clamps down-scroll too.
        let long_text = (0..60).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        app.dialog = Some(Dialog::Aside { title: "Aside".into(), answer: Ok(long_text), scroll: 0 });
        draw(&app, &mut buf);
        let dmax = app.hits.borrow().dialog_max_scroll.expect("dialog_max_scroll recorded");
        assert!(dmax > 0);
        for _ in 0..100 {
            app.on_scroll(false, 3);
        }
        assert!(matches!(app.dialog, Some(Dialog::Aside { scroll, .. }) if scroll == dmax), "aside clamped at bottom");
        app.on_scroll(true, 3);
        assert!(matches!(app.dialog, Some(Dialog::Aside { scroll, .. }) if scroll == dmax - 3), "first scroll up moves immediately");
    }

    #[test]
    fn popup_wheel_scrolls_smoothly_regardless_of_cursor_position() {
        use crossterm::event::{KeyModifiers, MouseEvent, MouseEventKind};
        let mouse = |kind, column, row| MouseEvent { kind, column, row, modifiers: KeyModifiers::NONE };
        let mut app = App::new("/w".into());
        app.connected();
        app.dialog = Some(Dialog::Palette { query: String::new(), selected: 0 });
        let mut buf = Buffer::new(80, 24);
        draw(&app, &mut buf);
        let now = std::time::Instant::now();
        let (col, bottom_y) = {
            let h = app.hits.borrow();
            let area = h.dialog.expect("dialog drawn");
            let &(y, _) = h.dialog_rows.last().expect("rows drawn");
            (area.0 + 4, y)
        };
        // Hover on the bottom visible row of the popup.
        app.on_mouse(mouse(MouseEventKind::Moved, col, bottom_y), now);
        draw(&app, &mut buf);
        assert_eq!(app.hits.borrow().dialog_skip, 0, "hover keeps viewport still");
        let hovered_sel = match app.dialog {
            Some(Dialog::Palette { selected, .. }) => selected,
            _ => panic!("palette open"),
        };
        assert!(hovered_sel > 5, "cursor is in the lower half");
        // Scrolling UP while cursor is at the bottom must NOT jump the viewport down!
        app.on_mouse(mouse(MouseEventKind::ScrollUp, col, bottom_y), now);
        draw(&app, &mut buf);
        assert_eq!(app.hits.borrow().dialog_skip, 0, "wheel up at bottom does not jump viewport down");
        let after_up = match app.dialog {
            Some(Dialog::Palette { selected, .. }) => selected,
            _ => panic!("palette open"),
        };
        assert_eq!(after_up, hovered_sel - 1);
        // A redundant Moved at the same coordinates must not hijack selection back.
        app.on_mouse(mouse(MouseEventKind::Moved, col, bottom_y), now);
        assert!(matches!(app.dialog, Some(Dialog::Palette { selected, .. }) if selected == after_up));
        // Scrolling DOWN repeatedly must advance skip monotonically without jumping backward.
        let mut prev_skip = app.hits.borrow().dialog_skip;
        for _ in 0..10 {
            app.on_mouse(mouse(MouseEventKind::ScrollDown, col, bottom_y), now);
            draw(&app, &mut buf);
            let next_skip = app.hits.borrow().dialog_skip;
            assert!(next_skip >= prev_skip, "skip must not jump backwards ({prev_skip} -> {next_skip})");
            prev_skip = next_skip;
        }
        assert!(prev_skip > 0, "viewport actually scrolled down");
    }

    #[test]
    fn permissions_popup_switches_mode_outside_rules_dirs_and_approvals() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        let now = std::time::Instant::now();
        let mut app = App::new("/w".into());
        app.connected();
        let out = app.open_permissions();
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.get", .. }]));
        assert!(matches!(app.dialog, Some(Dialog::Permissions { selected: 0, .. })));
        app.on_reply(
            crate::app::Then::Permissions("/w".into()),
            Ok(serde_json::json!({
                "mode": "manual",
                "outside": { "read": "ask", "write": "deny" },
                "extraDirs": ["/data/shared"],
                "allow": ["git status"]
            })),
        );
        let mut buf = Buffer::new(80, 24);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Permissions") && s.contains("Mode: manual") && s.contains("Outside read: ask") && s.contains("/data/shared") && s.contains("git status"), "{s}");
        // Enter on Mode cycles manual -> accept-edits.
        let out = app.on_key(key(KeyCode::Enter), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.set", params, .. }] if params["args"] == "mode accept-edits"));
        // Left on manual stays there; from auto, full-access takes a second Enter.
        assert!(app.on_key(key(KeyCode::Left), now, 10).is_empty());
        app.permissions.as_mut().unwrap().mode = "auto".into();
        assert!(app.on_key(key(KeyCode::Enter), now, 10).is_empty());
        let mut buf = Buffer::new(80, 24);
        draw(&app, &mut buf);
        assert!(screen(&buf).contains("Enter again for full-access"));
        let out = app.on_key(key(KeyCode::Enter), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.set", params, .. }] if params["args"] == "mode full-access"));
        // Down to Outside read, Right cycles ask -> deny.
        app.on_key(key(KeyCode::Down), now, 10);
        let out = app.on_key(key(KeyCode::Right), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.set", params, .. }] if params["args"] == "outside read deny"));
        // Down to Outside write, Left cycles deny -> ask.
        app.on_key(key(KeyCode::Down), now, 10);
        let out = app.on_key(key(KeyCode::Left), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.set", params, .. }] if params["args"] == "outside write ask"));
        // Down to extra dir, `d` removes it.
        app.on_key(key(KeyCode::Down), now, 10);
        let out = app.on_key(key(KeyCode::Char('d')), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "permissions.set", params, .. }] if params["args"] == "dir remove /data/shared"));
        // Down to Add extra directory..., Enter opens input dialog.
        app.on_key(key(KeyCode::Down), now, 10);
        app.on_key(key(KeyCode::Enter), now, 10);
        assert!(matches!(app.dialog, Some(Dialog::Input { purpose: crate::app::Purpose::PermissionDir, .. })));
    }

    #[test]
    fn untrusted_workspace_opens_trust_dialog_and_confirming_trusts_and_retries() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        let now = std::time::Instant::now();
        let mut app = App::new("/w".into());
        app.connected();
        app.editor.set("hello");
        app.on_key(key(KeyCode::Enter), now, 10);
        app.start_failed("untrusted workspace: workspace is not trusted: /w".into());
        assert!(matches!(&app.dialog, Some(Dialog::Trust { cwd }) if cwd == "/w"));
        assert_eq!(app.editor.text(), "hello", "prompt restored");
        let mut buf = Buffer::new(80, 20);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Trust workspace?") && s.contains("/w"), "{s}");
        // Pressing Enter sends workspace.trust; its reply retries the prompt.
        let out = app.on_key(key(KeyCode::Enter), now, 10);
        assert!(matches!(&out[..], [crate::app::Action::Call { method: "workspace.trust", .. }]));
        assert!(app.dialog.is_none());
        let retry = app.on_reply(crate::app::Then::Trusted, Ok(serde_json::json!({ "projectId": "p1", "source": "prompt" })));
        assert_eq!(retry, vec![crate::app::Action::Start { model: None }]);
        assert!(app.notice.is_none());
    }

    fn status_summary(id: &str, status: SessionStatus) -> SessionSummary {
        SessionSummary {
            id: id.into(),
            cwd: "C:/work".into(),
            status,
            model: "anthropic/claude".into(),
            title: Some(format!("Tab {id}")),
            started_at: "x".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        }
    }

    #[test]
    fn footer_shows_elapsed_time_and_survives_compaction_and_clears_when_idle() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 0;
        let mut ev = |app: &mut App, at: Instant, data: EventData| {
            seq += 1;
            app.on_event_at(&Event { event: String::new(), session: "s1".into(), seq, from: None, data }, at);
        };
        let footer = |app: &App| {
            let mut buf = Buffer::new(120, 24);
            draw(app, &mut buf);
            screen(&buf).lines().last().unwrap().to_string()
        };

        ev(&mut app, t0, EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) });
        ev(&mut app, t0, EventData::MessageUser { text: "go".into(), prompt_id: None });
        assert!(footer(&app).contains("0s"), "starts at 0s: {}", footer(&app));

        app.on_tick(t0 + Duration::from_secs(12));
        assert!(footer(&app).contains("12s"), "ticks seconds: {}", footer(&app));

        // Approval wait keeps the same clock.
        ev(&mut app, t0 + Duration::from_secs(40), EventData::SessionStatus { session: status_summary("s1", SessionStatus::Waiting) });
        ev(&mut app, t0 + Duration::from_secs(65), EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) });
        assert!(footer(&app).contains("1m 05s"), "formats minutes with padded seconds: {}", footer(&app));

        // Mid-turn compaction keeps the clock and resumes cleanly into the running turn.
        ev(&mut app, t0 + Duration::from_secs(66), EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        app.on_tick(t0 + Duration::from_secs(68));
        assert!(footer(&app).contains("Compacting") && footer(&app).contains("1m 08s"), "clock survives mid-turn compaction: {}", footer(&app));
        ev(&mut app, t0 + Duration::from_secs(69), EventData::Compaction { phase: "end".into(), aborted: false, error: None, summary: Some("mid".into()) });
        assert!(footer(&app).contains("1m 09s") && footer(&app).contains("esc interrupt"), "clock resumes after mid-turn compaction: {}", footer(&app));

        // Post-run compaction (Idle before Compaction start, before TurnEnd) preserves the turn's elapsed clock.
        ev(&mut app, t0 + Duration::from_secs(70), EventData::SessionStatus { session: status_summary("s1", SessionStatus::Idle) });
        ev(&mut app, t0 + Duration::from_secs(70), EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        app.on_tick(t0 + Duration::from_secs(75));
        let f = footer(&app);
        assert!(f.contains("Compacting") && f.contains("1m 15s") && f.contains("esc cancel"), "clock survives post-run compaction: {f:?}");

        ev(&mut app, t0 + Duration::from_secs(76), EventData::Compaction { phase: "end".into(), aborted: false, error: None, summary: Some("ok".into()) });
        ev(&mut app, t0 + Duration::from_secs(76), EventData::TurnEnd);
        app.on_tick(t0 + Duration::from_secs(80));
        let idle = footer(&app);
        assert!(!idle.contains("1m 15s") && !idle.contains("1m 20s") && idle.contains("C:/work"), "elapsed disappears when idle: {idle:?}");

        // Manual /compact from idle ticks its own clock and clears when compaction ends.
        let t_cmp = t0 + Duration::from_secs(100);
        ev(&mut app, t_cmp, EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        app.on_tick(t_cmp + Duration::from_secs(4));
        assert!(footer(&app).contains("Compacting") && footer(&app).contains("4s"), "idle compaction shows elapsed: {}", footer(&app));
        ev(&mut app, t_cmp + Duration::from_secs(5), EventData::Compaction { phase: "end".into(), aborted: false, error: None, summary: Some("done".into()) });
        assert!(!footer(&app).contains("5s") && footer(&app).contains("C:/work"), "idle compaction clears on end: {}", footer(&app));

        assert_eq!(fmt_elapsed(3725).as_str(), "1h 02m 05s");
        assert_eq!(fmt_stream_tokens(1_234_567, false).as_str(), "↓ 1.23M tokens");
    }

    #[test]
    fn footer_shows_live_streamed_tokens_real_and_estimated_and_clears_when_idle() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        let mut seq = 0;
        let mut ev = |app: &mut App, at: Instant, data: EventData| {
            seq += 1;
            app.on_event_at(&Event { event: String::new(), session: "s1".into(), seq, from: None, data }, at);
        };
        let footer = |app: &App| {
            let mut buf = Buffer::new(140, 24);
            draw(app, &mut buf);
            screen(&buf).lines().last().unwrap().to_string()
        };

        // Turn 1: provider sends no mid-stream usage -> client estimate marked with `~` (4 chars/token).
        ev(&mut app, t0, EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) });
        ev(&mut app, t0, EventData::MessageUser { text: "go".into(), prompt_id: None });
        assert!(!footer(&app).contains("tokens"), "no token count before streaming starts: {}", footer(&app));
        ev(&mut app, t0 + Duration::from_secs(3), EventData::ThinkingDelta { text: "a".repeat(800), output_tokens: None });
        ev(&mut app, t0 + Duration::from_secs(5), EventData::MessageDelta { text: "b".repeat(4000), output_tokens: None });
        let f = footer(&app);
        assert!(f.contains("↓ ~1.2k tokens") && f.contains("5s"), "estimated count carries ~ mark: {f:?}");

        // Turn end replaces live count with real footer usage.
        ev(&mut app, t0 + Duration::from_secs(6), EventData::Usage {
            usage: UsageData {
                model: Some("claude-opus".into()),
                tokens: lykos_client::TokenCounters { fresh: 100.0, cache_read: 0.0, cache_write: 0.0, output: 1350.0, reasoning: 0.0 },
                ..Default::default()
            },
        });
        ev(&mut app, t0 + Duration::from_secs(6), EventData::SessionStatus { session: status_summary("s1", SessionStatus::Idle) });
        ev(&mut app, t0 + Duration::from_secs(6), EventData::TurnEnd);
        let idle = footer(&app);
        assert!(!idle.contains("~1.2k") && idle.contains("↓1.4k"), "idle shows real usage without estimate: {idle:?}");

        // Turn 2: provider sends real mid-stream usage -> shown unmarked (no `~`).
        let t1 = t0 + Duration::from_secs(10);
        ev(&mut app, t1, EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) });
        ev(&mut app, t1, EventData::MessageUser { text: "next".into(), prompt_id: None });
        ev(&mut app, t1 + Duration::from_secs(2), EventData::MessageDelta { text: "hi".into(), output_tokens: Some(1200) });
        let f2 = footer(&app);
        assert!(f2.contains("↓ 1.2k tokens") && !f2.contains("~1.2k") && f2.contains("2s"), "real count has no ~ mark: {f2:?}");

        // The next model call streams before its provider reports a count: the footer moves on from the last one.
        ev(&mut app, t1 + Duration::from_secs(3), EventData::MessageDelta { text: "z".repeat(400), output_tokens: None });
        let f3 = footer(&app);
        assert!(f3.contains("~1.3k"), "1200 real + 100 estimated, marked: {f3:?}");
        ev(&mut app, t1 + Duration::from_secs(4), EventData::MessageDelta { text: "z".into(), output_tokens: Some(1400) });
        let f4 = footer(&app);
        assert!(f4.contains("↓ 1.4k tokens") && !f4.contains('~'), "a new real count replaces the estimate: {f4:?}");
    }

    #[test]
    fn background_tabs_keep_independent_turn_clocks_and_stream_counts() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("a".into());
        app.on_event_at(&Event { event: String::new(), session: "a".into(), seq: 1, from: None, data: EventData::SessionStatus { session: status_summary("a", SessionStatus::Running) } }, t0);
        app.on_event_at(&Event { event: String::new(), session: "a".into(), seq: 2, from: None, data: EventData::MessageUser { text: "task a".into(), prompt_id: None } }, t0);
        app.on_event_at(&Event { event: String::new(), session: "a".into(), seq: 3, from: None, data: EventData::MessageDelta { text: "x".into(), output_tokens: Some(300) } }, t0 + Duration::from_secs(5));

        app.started("b".into());
        app.on_event_at(&Event { event: String::new(), session: "b".into(), seq: 1, from: None, data: EventData::SessionStatus { session: status_summary("b", SessionStatus::Running) } }, t0 + Duration::from_secs(20));
        app.on_event_at(&Event { event: String::new(), session: "b".into(), seq: 2, from: None, data: EventData::MessageUser { text: "task b".into(), prompt_id: None } }, t0 + Duration::from_secs(20));
        app.on_event_at(&Event { event: String::new(), session: "b".into(), seq: 3, from: None, data: EventData::MessageDelta { text: "y".repeat(160), output_tokens: None } }, t0 + Duration::from_secs(25));

        let footer = |app: &App| {
            let mut buf = Buffer::new(140, 24);
            draw(app, &mut buf);
            screen(&buf).lines().last().unwrap().to_string()
        };

        // Currently on tab B at t0 + 35s -> 15s elapsed, ~40 tokens.
        app.on_tick(t0 + Duration::from_secs(35));
        let fb = footer(&app);
        assert!(fb.contains("15s") && fb.contains("↓ ~40 tokens"), "tab B has its own clock and tokens: {fb:?}");

        // Switch to tab A (Ctrl+1) at t0 + 35s -> 35s elapsed, 300 real tokens.
        app.on_key(KeyEvent::new(KeyCode::Char('1'), KeyModifiers::CONTROL), t0 + Duration::from_secs(35), 10);
        let fa = footer(&app);
        assert!(fa.contains("35s") && fa.contains("↓ 300 tokens") && !fa.contains("~300"), "tab A kept its own clock in background: {fa:?}");
    }

    #[test]
    fn mini_mode_footer_shows_elapsed_time_and_streamed_tokens() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.mini = true;
        app.connected();
        app.started("s1".into());
        app.on_event_at(&Event { event: String::new(), session: "s1".into(), seq: 1, from: None, data: EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) } }, t0);
        app.on_event_at(&Event { event: String::new(), session: "s1".into(), seq: 2, from: None, data: EventData::MessageUser { text: "go".into(), prompt_id: None } }, t0);
        app.on_event_at(&Event { event: String::new(), session: "s1".into(), seq: 3, from: None, data: EventData::MessageDelta { text: "z".repeat(400), output_tokens: None } }, t0 + Duration::from_secs(12));
        let h = mini_height(&app, 120, 24, 0);
        let mut buf = Buffer::new(120, h);
        draw_mini(&app, &mut buf, &[], 24);
        let s = screen(&buf);
        assert!(s.contains("12s") && s.contains("↓ ~100 tokens"), "mini mode shows elapsed time and streamed tokens:\n{s}");
    }

    #[test]
    fn aside_dialog_renders_markdown_styled_and_copies_raw() {
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
        use std::time::Instant;

        let raw = "# Heading\n\n- first item\n\n```rs\nlet x = 1;\n```";
        let mut app = App::new("/w".into());
        app.connected();
        app.dialog = Some(Dialog::Aside { title: "/btw explain".into(), answer: Ok(raw.into()), scroll: 0 });
        let mut buf = Buffer::new(80, 24);
        draw(&app, &mut buf);
        let s = screen(&buf);
        assert!(s.contains("Heading") && !s.contains("# Heading"), "heading renders without raw `# `:\n{s}");
        assert!(s.contains("• first item") && !s.contains("- first item"), "list renders with bullet:\n{s}");
        assert!(s.contains("let x = 1;") && !s.contains("```rs"), "code fence renders without raw backticks:\n{s}");

        // Heading cell is styled bold (not plain body text).
        let heading_cell = (0..buf.height)
            .find_map(|y| {
                let row: String = (0..buf.width).map(|x| buf.get(x, y).ch).collect();
                let col = row.find("Heading")?;
                let x = row[..col].chars().count() as u16;
                Some(buf.get(x, y))
            })
            .expect("Heading cell found");
        assert!(heading_cell.style.attr.has(Attr::BOLD), "heading should be bold: {:?}", heading_cell.style);

        // `c` still copies the raw markdown text.
        let out = app.on_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE), Instant::now(), 10);
        assert_eq!(out, vec![crate::app::Action::Copy(raw.into())]);
    }

    #[test]
    fn live3_retry_backoff_shows_countdown_in_footer_and_clears_on_end() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        app.on_event_at(
            &Event { event: String::new(), session: "s1".into(), seq: 1, from: None, data: EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) } },
            t0,
        );
        app.on_event_at(
            &Event {
                event: String::new(),
                session: "s1".into(),
                seq: 2,
                from: None,
                data: EventData::Retry {
                    detail: None,
                    phase: "start".into(),
                    attempt: 1,
                    max_attempts: 3,
                    delay_ms: 5000,
                    reason: Some("429 rate limit".into()),
                    success: None,
                    error: None,
                },
            },
            t0,
        );
        let footer = |app: &App| {
            let mut buf = Buffer::new(140, 24);
            draw(app, &mut buf);
            screen(&buf).lines().last().unwrap().to_string()
        };
        let f0 = footer(&app);
        assert!(f0.contains("retrying in 5s (attempt 1/3): 429 rate limit"), "initial retry countdown: {f0:?}");

        // 3 seconds later: countdown ticks down to 2s.
        app.on_tick(t0 + Duration::from_secs(3));
        let f3 = footer(&app);
        assert!(f3.contains("retrying in 2s (attempt 1/3): 429 rate limit"), "countdown after 3s: {f3:?}");

        // Retry ends: returns to normal phase.
        app.on_event_at(
            &Event {
                event: String::new(),
                session: "s1".into(),
                seq: 3,
                from: None,
                data: EventData::Retry {
                    detail: None,
                    phase: "end".into(),
                    attempt: 1,
                    max_attempts: 0,
                    delay_ms: 0,
                    reason: None,
                    success: Some(true),
                    error: None,
                },
            },
            t0 + Duration::from_secs(5),
        );
        let fend = footer(&app);
        assert!(!fend.contains("retrying in"), "retry cleared after end: {fend:?}");
    }

    #[test]
    fn live6_running_subagent_row_shows_elapsed_and_tool_count() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        app.on_event_at(
            &Event { event: String::new(), session: "s1".into(), seq: 1, from: None, data: EventData::SessionStatus { session: status_summary("s1", SessionStatus::Running) } },
            t0,
        );
        app.on_event_at(
            &Event {
                event: String::new(),
                session: "s1".into(),
                seq: 2,
                from: None,
                data: EventData::ToolStart {
                    tool_id: "ag-1".into(),
                    name: "agent".into(),
                    summary: "inspect ledger".into(),
                    args: serde_json::json!({}),
                    parent_id: None,
                },
            },
            t0,
        );
        app.on_event_at(
            &Event {
                event: String::new(),
                session: "s1".into(),
                seq: 3,
                from: None,
                data: EventData::ToolUpdate { tool_id: "ag-1".into(), tool_count: Some(3) },
            },
            t0 + Duration::from_secs(5),
        );
        app.on_tick(t0 + Duration::from_secs(14));

        let rows = crate::composer::entries(&app, crate::composer::Tab::Subagents);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].running);
        assert_eq!(rows[0].status, "Running · 14s · 3 tools");

        app.on_event_at(
            &Event {
                event: String::new(),
                session: "s1".into(),
                seq: 4,
                from: None,
                data: EventData::ToolEnd {
                    note: None,
                    tool_id: "ag-1".into(),
                    name: "agent".into(),
                    ok: true,
                    preview: None,
                    diff: None,
                    parent_id: None,
                    duration_ms: Some(15_000),
                },
            },
            t0 + Duration::from_secs(15),
        );
        let rows_after = crate::composer::entries(&app, crate::composer::Tab::Subagents);
        assert!(!rows_after[0].running);
        assert_eq!(rows_after[0].status, "");
    }

    #[test]
    fn live7_unpriced_and_partial_costs_show_question_mark_never_zero() {
        assert_eq!(usd_with_partial(None, false), "$?");
        assert_eq!(usd_with_partial(None, true), "$?");
        assert_eq!(usd_with_partial(Some(0.0384), false), "$0.04");
        assert_eq!(usd_with_partial(Some(0.0384), true), "$0.04+?");

        let mut app = App::new("C:/work".into());
        app.connected();
        app.started("s1".into());
        app.on_event(&Event {
            event: String::new(),
            session: "s1".into(),
            seq: 1,
            from: None,
            data: EventData::SessionStatus { session: status_summary("s1", SessionStatus::Idle) },
        });
        app.on_event(&Event {
            event: String::new(),
            session: "s1".into(),
            seq: 2,
            from: None,
            data: EventData::Usage {
                usage: lykos_client::UsageData {
                    calls: 1,
                    run_usd: None,
                    run_cost_partial: false,
                    ..Default::default()
                },
            },
        });
        let line_unknown = usage_line(&app, 120).expect("usage line");
        assert!(line_unknown.contains("$?"), "unpriced shows $?: {line_unknown:?}");
        assert!(!line_unknown.contains("$0.00"), "never $0.00 for unpriced: {line_unknown:?}");
        let mut sbuf = Buffer::new(140, 24);
        crate::sidebar::draw(&app, &mut sbuf);
        let sb_unknown = screen(&sbuf);
        assert!(sb_unknown.contains("cost unknown"), "sidebar shows cost unknown: {sb_unknown:?}");

        app.on_event(&Event {
            event: String::new(),
            session: "s1".into(),
            seq: 3,
            from: None,
            data: EventData::Usage {
                usage: lykos_client::UsageData {
                    calls: 2,
                    run_usd: Some(0.5),
                    run_cost_partial: true,
                    ..Default::default()
                },
            },
        });
        let line_partial = usage_line(&app, 120).expect("usage line");
        assert!(line_partial.contains("$0.50+?"), "partial shows +?: {line_partial:?}");
        let mut sbuf2 = Buffer::new(140, 24);
        crate::sidebar::draw(&app, &mut sbuf2);
        let sb_partial = screen(&sbuf2);
        assert!(sb_partial.contains("$0.50+? spent"), "sidebar shows +? spent: {sb_partial:?}");
    }
}

/// The text cut to `max` columns, with an ellipsis where it was cut.
fn ellipsis(text: &str, max: usize) -> String {
    if text.width() <= max {
        return text.to_string();
    }
    let mut out = String::new();
    let mut w = 1;
    for ch in text.chars() {
        let cw = unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0);
        if w + cw > max {
            break;
        }
        w += cw;
        out.push(ch);
    }
    out.push('…');
    out
}
