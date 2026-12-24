//! The approval prompt and the question (P5 #46), as OpenCode's TUI at `4332e24` draws them:
//! `routes/session/permission.tsx` (`PermissionPrompt`, `SessionQuestion`) and `routes/session/form.tsx`
//! (`FormPrompt` with one field). Either takes the prompt box's place while the session's oldest request waits. The
//! answer goes back through `session.answer`, so the gate and the `ask` tool decide what it means, as they do with
//! the old TUI: `y`, `a`, `f` or `n` for an approval, an option's number or typed text for a question, and nothing
//! for the question's stated assumption.
use std::rc::Rc;
use std::time::Instant;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use lykos_client::RequestData;
use lykos_term::{Buffer, Cell, Style};
use unicode_width::UnicodeWidthStr;

use crate::app::{Action, App, TYPING_GRACE};
use crate::diff;
use crate::editor::Editor;
use crate::theme::{self, c};
use crate::wrap::wrap;

/// Where the prompt for request `id` is: the option picked, full screen or not, typing an answer, the body's scroll,
/// and the prompt's text while an answer is typed in its place.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ui {
    pub id: String,
    pub selected: usize,
    pub expanded: bool,
    pub editing: bool,
    pub scroll: usize,
    /// The question was scrolled by hand: it stays there until a key moves the selection, which it else follows.
    pub free: bool,
    pub(crate) draft: Option<Box<Editor>>,
}

/// `SessionQuestion`'s height while it is not full screen.
const MAX_HEIGHT: u16 = 15;

/// The diff an approval shows, laid out once per request, width, view and wrap.
pub type Laid = Option<(String, usize, bool, bool, Rc<diff::Layout>)>;

fn approval(r: &RequestData) -> bool {
    r.kind == "approval"
}

/// The gate's kind, as the server writes the title: `bash: run ls`.
fn kind(r: &RequestData) -> &str {
    r.title.split(':').next().unwrap_or("")
}

impl App {
    /// The request the session waits on, if any.
    pub fn request(&self) -> Option<&RequestData> {
        self.current()?.requests.first()
    }

    /// The prompt state for the request shown, reset when another one comes.
    pub fn request_ui(&self) -> Ui {
        match self.request() {
            Some(r) if self.req.id == r.request_id => self.req.clone(),
            Some(r) => Ui { id: r.request_id.clone(), editing: !approval(r) && r.options.is_empty(), ..Ui::default() },
            None => Ui::default(),
        }
    }

    fn answer(&mut self, r: &RequestData, answer: String) -> Vec<Action> {
        self.leave_editing();
        self.req = Ui::default();
        let Some(session) = self.session.clone() else { return Vec::new() };
        self.take_request(&session, &r.request_id);
        self.sync_request();
        vec![Action::Answer { session, request_id: r.request_id.clone(), answer }]
    }

    /// Whether a key belongs to the sentence being typed when a request came, not to the request: a `y` or an Enter meant
    /// for the prompt must not approve anything. Letters go on into the prompt until the typing pauses.
    pub(crate) fn typing_grace(&mut self, key: &KeyEvent, now: Instant) -> bool {
        let Some(at) = self.grace else { return false };
        if self.request().is_none() || now.saturating_duration_since(at) >= TYPING_GRACE {
            self.grace = None;
            return false;
        }
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) {
            return false;
        }
        self.type_on(key, now);
        true
    }

    /// The same for a dialog that asks (`Dialog::Trust`): Esc alone always closes it.
    pub(crate) fn dialog_grace(&mut self, key: &KeyEvent, now: Instant) -> bool {
        let typing = self.grace.is_some_and(|at| now.saturating_duration_since(at) < TYPING_GRACE);
        if !typing || key.code == KeyCode::Esc || key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) {
            self.grace = None;
            return false;
        }
        self.type_on(key, now);
        true
    }

    /// The sentence goes on in the prompt, under whatever took its place.
    fn type_on(&mut self, key: &KeyEvent, now: Instant) {
        self.grace = Some(now);
        let prompt = self.req.draft.as_deref_mut().unwrap_or(&mut self.editor);
        match key.code {
            KeyCode::Char(ch) => prompt.insert_char(ch),
            KeyCode::Backspace => prompt.backspace(),
            _ => {}
        }
    }

    /// The box is the request's when it asks for typing, and the prompt's again once that request is gone. Called
    /// whenever the shown session or its requests change.
    pub(crate) fn sync_request(&mut self) {
        let now = self.request().map(|r| (r.request_id.clone(), !approval(r) && r.options.is_empty()));
        if now.as_ref().is_none_or(|(id, _)| *id != self.req.id) {
            self.leave_editing();
            self.req = self.request_ui();
        }
        if now.is_some_and(|(_, typed)| typed) {
            self.start_editing();
        }
    }

    /// A key while a request waits. `None` passes it on: a key with ctrl or alt (the palette, the tabs), and, while an
    /// answer is typed, the editing keys.
    pub fn request_key(&mut self, key: &KeyEvent) -> Option<Vec<Action>> {
        let r = self.request()?.clone();
        self.req = self.request_ui();
        let modified = key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER);
        // Mini mode has no full screen: the key would hide the request it still answers.
        if !self.mini && !self.req.editing && self.keymap.matches(key, false).contains(&"permission.prompt.fullscreen") {
            self.req.expanded = !self.req.expanded;
            return Some(Vec::new());
        }
        if approval(&r) {
            if modified {
                return None;
            }
            let n = r.options.len().max(1);
            if let Some(by) = scroll_by(key.code, 1) {
                self.scroll_request(by);
                return Some(Vec::new());
            }
            let ui = &mut self.req;
            match key.code {
                KeyCode::Left | KeyCode::Char('h') => ui.selected = (ui.selected + n - 1) % n,
                KeyCode::Right | KeyCode::Char('l') => ui.selected = (ui.selected + 1) % n,
                KeyCode::Enter => {
                    let value = r.options.get(ui.selected).map(|o| o.value.clone()).unwrap_or_else(|| "n".into());
                    return Some(self.answer(&r, value));
                }
                // `SessionQuestion`'s dismiss: full screen closes first, then Esc rejects.
                KeyCode::Esc if ui.expanded => ui.expanded = false,
                KeyCode::Esc => return Some(self.answer(&r, "n".into())),
                // The gate's own letters, as the old TUI takes them.
                KeyCode::Char(ch) if r.options.iter().any(|o| o.value.chars().eq(std::iter::once(ch))) => return Some(self.answer(&r, ch.to_string())),
                KeyCode::Char(_) => {}
                _ => return None,
            }
            return Some(Vec::new());
        }
        let n = r.options.len();
        let textual = n == 0;
        if let Some(by) = scroll_by(key.code, 0) {
            self.scroll_request(by);
            return Some(Vec::new());
        }
        self.scroll_request(0);
        self.req.free = false;
        if self.req.editing {
            match key.code {
                KeyCode::Enter if !key.modifiers.contains(KeyModifiers::SHIFT) && !modified => {
                    let text = self.editor.expanded().trim().to_string();
                    if text.is_empty() && !textual {
                        self.leave_editing();
                        return Some(Vec::new());
                    }
                    return Some(self.answer(&r, text));
                }
                KeyCode::Esc | KeyCode::Up if !textual && !modified => {
                    self.leave_editing();
                    return Some(Vec::new());
                }
                // Dismissed: the `ask` tool takes the question's assumption.
                KeyCode::Esc => return Some(self.answer(&r, String::new())),
                _ => return None,
            }
        }
        if modified {
            return None;
        }
        let total = n + 1;
        match key.code {
            KeyCode::Char(d @ '1'..='9') if (d as usize - '0' as usize) <= total => {
                let i = d as usize - '1' as usize;
                if i < n {
                    return Some(self.answer(&r, (i + 1).to_string()));
                }
                self.req.selected = n;
                self.start_editing();
            }
            KeyCode::Up | KeyCode::Char('k') => self.req.selected = (self.req.selected + total - 1) % total,
            KeyCode::Down | KeyCode::Char('j') => self.req.selected = (self.req.selected + 1) % total,
            KeyCode::Enter if self.req.selected < n => return Some(self.answer(&r, (self.req.selected + 1).to_string())),
            KeyCode::Enter => self.start_editing(),
            KeyCode::Esc if self.req.expanded => self.req.expanded = false,
            KeyCode::Esc => return Some(self.answer(&r, String::new())),
            // `FormPrompt`'s key interceptor: typing on "Type your own answer" starts the answer.
            KeyCode::Char(ch) if self.req.selected == n && !ch.is_control() && ch != ' ' => {
                self.start_editing();
                self.editor.insert_str(&ch.to_string());
            }
            KeyCode::Char(_) => {}
            _ => return None,
        }
        Some(Vec::new())
    }

    /// The prompt's text steps aside while an answer is typed in the editor.
    fn start_editing(&mut self) {
        self.req.editing = true;
        self.req.expanded = false;
        if self.req.draft.is_none() {
            let register = self.editor.register.clone();
            self.req.draft = Some(Box::new(std::mem::take(&mut self.editor)));
            self.editor.register = register;
            self.menu = None;
        }
    }

    pub(crate) fn leave_editing(&mut self) {
        self.req.editing = false;
        if let Some(draft) = self.req.draft.take() {
            let register = std::mem::take(&mut self.editor.register);
            self.editor = *draft;
            self.editor.register = register;
        }
    }
}

/// How far a key scrolls a request's box; the arrows only where they pick nothing (`line` 1).
fn scroll_by(code: KeyCode, line: isize) -> Option<isize> {
    match code {
        KeyCode::Up if line > 0 => Some(-line),
        KeyCode::Down if line > 0 => Some(line),
        KeyCode::PageUp => Some(-10),
        KeyCode::PageDown => Some(10),
        _ => None,
    }
}

impl App {
    /// Scrolls the request's box from where it was drawn, never past its end.
    pub(crate) fn scroll_request(&mut self, by: isize) {
        self.req = self.request_ui();
        let (at, max) = self.hits.borrow().request_scroll.unwrap_or((self.req.scroll, usize::MAX));
        self.req.scroll = at.saturating_add_signed(by).min(max);
        // Two keys can come before the next frame.
        self.hits.borrow_mut().request_scroll = Some((self.req.scroll, max));
        self.req.free = true;
    }
}

/// One row inside the box.
enum Line {
    Blank,
    Spans(u16, Vec<(String, Style)>),
}

/// The box's rows above its actions: the header, then the body, which scrolls. A diff stands in the body at `diff.0`,
/// borrowed from its layout: a long one is not copied for each frame.
struct Content {
    head: Vec<Line>,
    body: Vec<Line>,
    diff: Option<(usize, Rc<diff::Layout>)>,
    /// The body's first row of each option, and the row after the last.
    options: Vec<usize>,
}

impl Content {
    fn len(&self) -> usize {
        self.body.len() + self.diff.as_ref().map_or(0, |(_, l)| l.rows.len())
    }
}

/// `text` as it is, for an approval: tabs as spaces, and what a terminal hides (escape sequences, zero-width and
/// direction characters) as its code, so nothing is approved unseen.
fn visible(text: &str) -> std::borrow::Cow<'_, str> {
    if text.bytes().all(|b| (0x20..0x7f).contains(&b) || b == b'\n') {
        return text.into();
    }
    let mut out = String::with_capacity(text.len());
    let mut before = '\0';
    for ch in text.chars() {
        match ch {
            '\n' => out.push(ch),
            '\t' => out.push_str("    "),
            // An emoji or a Persian word is joined by these; next to plain letters they only hide.
            '\u{200c}' | '\u{200d}' if !before.is_ascii() => out.push(ch),
            '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e01ef}' => out.extend(ch.escape_unicode()),
            _ if ch.is_control() => out.extend(ch.escape_unicode()),
            _ => out.push(ch),
        }
        before = ch;
    }
    out.into()
}

fn spans(indent: u16, s: &[(&str, Style)]) -> Line {
    Line::Spans(indent, s.iter().map(|(t, st)| (t.to_string(), *st)).collect())
}

/// `permissionPresentation` for the gate's kinds: an icon and a title (none for a shell command), and the lines
/// under them.
fn presentation(app: &App, r: &RequestData) -> (Option<String>, Vec<String>) {
    let path = |p: &str| p.strip_prefix(app.current().map_or("", |s| s.summary.cwd.as_str())).map(|p| p.trim_start_matches(['/', '\\']).to_string()).filter(|p| !p.is_empty()).unwrap_or_else(|| p.to_string());
    match kind(r) {
        "bash" => (None, vec![format!("$ {}", r.detail)]),
        "write" => (Some(format!("← Write {}", path(&r.detail))), Vec::new()),
        "edit" => (Some(format!("← Edit {}", path(&r.detail))), Vec::new()),
        "read" => (Some(format!("→ Read {}", path(&r.detail))), Vec::new()),
        // The gate's title is `kind: summary`, and the summary is the detail: it is said once.
        _ => (Some(format!("⚙ {}", r.title)), if r.title.ends_with(&r.detail) { Vec::new() } else { vec![r.detail.clone()] }),
    }
}

/// The diff of a write or an edit, laid out for `width`.
fn diff_layout(app: &App, r: &RequestData, width: usize) -> Option<Rc<diff::Layout>> {
    let patch = r.patch.as_deref()?;
    let (split, wrap) = (width > 120, app.prefs.diff_wrap);
    let mut laid = app.req_diff.borrow_mut();
    if let Some((id, w, s, wr, lay)) = laid.as_ref() {
        if *id == r.request_id && *w == width && *s == split && *wr == wrap {
            return Some(lay.clone());
        }
    }
    let lay = Rc::new(diff::layout(&diff::parse(patch), width, split, wrap));
    *laid = Some((r.request_id.clone(), width, split, wrap, lay.clone()));
    Some(lay)
}

/// The box's rows for `width` columns of text.
fn content(app: &App, r: &RequestData, ui: &Ui, width: usize) -> Content {
    let raised = |s: Style| s.on(c().surface);
    let text = raised(theme::text());
    let muted = raised(theme::muted());
    let mut head = vec![Line::Blank];
    let mut body = Vec::new();
    let mut diff = None;
    let mut options = Vec::new();
    if approval(r) {
        head.push(spans(1, &[("△", raised(Style::fg(c().gold))), (" Permission required", text)]));
        let (title, lines) = presentation(app, r);
        if let Some(t) = title {
            head.push(spans(3, &[(&visible(&t), text)]));
        }
        head.push(Line::Blank);
        if let Some(note) = r.options.get(ui.selected).and_then(|o| o.note.as_deref()) {
            body.extend(wrap(note, width.saturating_sub(1)).into_iter().map(|l| Line::Spans(1, vec![(l, muted)])));
        } else {
            let style = if kind(r) == "bash" { text } else { muted };
            for l in lines {
                body.extend(wrap(&visible(&l), width.saturating_sub(1)).into_iter().map(|l| Line::Spans(1, vec![(l, style)])));
            }
            if let Some(lay) = diff_layout(app, r, width) {
                diff = Some((body.len(), lay));
            }
            for l in r.body.iter().flat_map(|b| b.lines()) {
                body.extend(wrap(&visible(l), width.saturating_sub(1)).into_iter().map(|l| Line::Spans(1, vec![(l, muted)])));
            }
        }
    } else {
        head.push(spans(1, &[("Question", muted)]));
        head.push(Line::Blank);
        // The question scrolls with its options: a long one must not leave them no room.
        for l in wrap(&r.title, width.saturating_sub(1)) {
            body.push(Line::Spans(1, vec![(l, text)]));
        }
        body.push(Line::Blank);
        let focused = raised(Style::fg(c().accent));
        let own = if ui.editing { "" } else { "Type your own answer" };
        let labels = r.options.iter().map(|o| o.label.as_str()).chain((!r.options.is_empty()).then_some(own));
        for (i, label) in labels.enumerate() {
            options.push(body.len());
            let (number, words) = if ui.selected == i { (focused, focused) } else { (muted, text) };
            let n = format!("{}. ", i + 1);
            let indent = n.len() as u16;
            let mut rows = wrap(label, width.saturating_sub(1 + n.len())).into_iter();
            body.push(Line::Spans(1, vec![(n, number), (rows.next().unwrap_or_default(), words)]));
            body.extend(rows.map(|l| Line::Spans(1 + indent, vec![(l, words)])));
        }
        options.push(body.len());
        if let Some(a) = r.assumption.as_deref().filter(|a| !a.is_empty()) {
            body.push(Line::Blank);
            for l in wrap(&format!("If nobody answers: {a}"), width.saturating_sub(1)) {
                body.push(Line::Spans(1, vec![(l, muted)]));
            }
        }
    }
    Content { head, body, diff, options }
}

/// The rows under the box: the options and the key hints (`SessionQuestion`), or only the hints (`FormPrompt`).
fn actions_height(app: &App, r: &RequestData, width: u16) -> u16 {
    if !approval(r) {
        2
    } else if one_row(app, r, width) {
        3
    } else if stacked(r, width) {
        r.options.len() as u16 + 3
    } else {
        4
    }
}

/// An option as its button says it: the key that takes it, then what it does.
fn button(o: &lykos_client::RequestOption) -> String {
    if o.value.chars().count() == 1 { format!(" {} {} ", o.value, o.label) } else { format!(" {} ", o.label) }
}

/// Whether the decisions are too wide for one row and stand one under the other.
fn stacked(r: &RequestData, width: u16) -> bool {
    4 + r.options.iter().map(|o| button(o).width() + 1).sum::<usize>() > width as usize
}

/// Whether the decisions and the hints fit on one row (`SessionQuestion` stacks them when narrow).
fn one_row(app: &App, r: &RequestData, width: u16) -> bool {
    let options: usize = r.options.iter().map(|o| button(o).width() + 1).sum();
    let hints = app.keymap.first("permission.prompt.fullscreen").width() + " fullscreen  ⇆ select  enter confirm".width();
    width >= 80 && 3 + options + 1 + hints + 3 <= width as usize
}

/// The editor rows a typed answer takes, at most 6 (`FormPrompt`'s `maxHeight`).
fn editor_rows(app: &App, ui: &Ui, width: usize) -> usize {
    if ui.editing {
        app.editor.layout(width).len().clamp(1, 6)
    } else {
        0
    }
}

fn inner_width(width: u16) -> usize {
    width.saturating_sub(5) as usize
}

/// The box's height while it is not full screen, its footer line under it included.
pub fn height(app: &App, width: u16, screen_h: u16) -> u16 {
    let Some(r) = app.request() else { return 0 };
    let ui = app.request_ui();
    let content = content(app, r, &ui, inner_width(width));
    let edit = editor_rows(app, &ui, inner_width(width).saturating_sub(4));
    // A typed answer to a question with options takes the place of its "Type your own answer" row.
    let edit = if !r.options.is_empty() && edit > 0 { edit - 1 } else { edit };
    let rows = content.head.len() + content.len() + edit + 1 + actions_height(app, r, width) as usize;
    (rows as u16).min(MAX_HEIGHT).min(screen_h.saturating_sub(4).max(6)) + 1
}

/// Draws the box at `x`, `y`, `width` wide and `h` high (its footer line under it), and returns where the cursor
/// goes when an answer is typed.
fn draw_box(app: &App, buf: &mut Buffer, x: u16, y: u16, width: u16, h: u16) -> Option<(u16, u16)> {
    let r = app.request()?;
    let ui = app.request_ui();
    let iw = inner_width(width);
    let content = content(app, r, &ui, iw);
    let acts = actions_height(app, r, width);
    let surface = Style::default().on(c().surface);
    let bar = Style::fg(c().accent);
    let body_h = h.saturating_sub(acts) as usize;
    buf.fill(x, y, width, body_h as u16, surface);
    for row in 0..h {
        buf.set(x, y + row, Cell { ch: '┃', style: if (row as usize) < body_h { bar.on(c().surface) } else { bar } });
    }
    let tx = x + 2;
    let paint = |buf: &mut Buffer, line: &Line, y: u16| {
        if let Line::Spans(indent, s) = line {
            let mut col = tx + indent;
            for (t, st) in s {
                col = buf.text(col, y, (tx + iw as u16).saturating_sub(col), t, *st);
            }
        }
    };
    let head = content.head.len().min(body_h);
    for (i, line) in content.head.iter().take(head).enumerate() {
        paint(buf, line, y + i as u16);
    }
    // The body scrolls in what is left, a row of padding under it.
    let top = y + head as u16;
    let room = body_h.saturating_sub(head + 1);
    // A typed answer, on the editor's rows: in place of the last option's row, or alone for a question without any.
    let edit = editor_rows(app, &ui, iw.saturating_sub(4));
    let own = r.options.len();
    let edit_at = if own == 0 || approval(r) { content.len() } else { content.options[own] };
    let replaced = usize::from(own > 0 && edit > 0);
    let total = content.len() + edit - replaced;
    let max = total.saturating_sub(room);
    let mut scroll = ui.scroll.min(max);
    if !approval(r) && !ui.free {
        // What the keys act on stays in view.
        let (from, to) = if edit > 0 { (edit_at, edit_at + edit) } else { (content.options.get(ui.selected).copied().unwrap_or(0), content.options.get(ui.selected + 1).copied().unwrap_or(0)) };
        scroll = scroll.max(to.saturating_sub(room)).min(from).min(max);
    }
    let row_y = |i: usize| (i >= scroll && i < scroll + room).then(|| top + (i - scroll) as u16);
    let (diff_at, diff_rows) = content.diff.as_ref().map_or((usize::MAX, 0), |(at, l)| (*at, l.rows.len()));
    for i in scroll..total.min(scroll + room) {
        let y = top + (i - scroll) as u16;
        // The editor's rows push the rest down.
        let i = if edit > 0 && i >= edit_at + replaced {
            if i < edit_at + edit {
                continue;
            }
            i - edit + replaced
        } else {
            i
        };
        match &content.diff {
            Some((_, lay)) if i >= diff_at && i < diff_at + diff_rows => diff::paint(buf, tx + 1, y, iw.saturating_sub(1) as u16, lay.digits, &lay.rows[i - diff_at]),
            _ => paint(buf, &content.body[if i >= diff_at { i - diff_rows } else { i }], y),
        }
        if !ui.editing && !r.options.is_empty() && !approval(r) {
            if let Some(o) = content.options.windows(2).position(|w| (w[0]..w[1]).contains(&i)) {
                app.hits.borrow_mut().request_options.push((y, tx, tx + iw as u16, o));
            }
        }
    }
    let mut cursor = None;
    if edit > 0 {
        let ex = tx + 1 + if own == 0 { 0 } else { (own + 1).to_string().len() as u16 + 2 };
        let ew = (tx + iw as u16).saturating_sub(ex) as usize;
        let rows = app.editor.layout(ew.max(1));
        let (crow, ccol) = app.editor.locate(&rows, app.editor.cursor());
        let first = (crow + 1).saturating_sub(edit);
        let style = Style::fg(c().accent).on(c().surface);
        if app.editor.is_empty() {
            let hint = if own == 0 { "Type your answer" } else { "Type your own answer" };
            if let Some(y) = row_y(edit_at) {
                buf.text(ex, y, ew as u16, hint, Style::fg(c().muted).on(c().surface));
            }
        }
        for (i, row) in rows.iter().skip(first).take(edit).enumerate() {
            let Some(y) = row_y(edit_at + i) else { continue };
            if r.secret {
                // One mark a character, and as wide as the text it stands for, so the cursor is at its place.
                buf.text(ex, y, ew as u16, &"•".repeat(app.editor.cols(row.start, row.end)), style);
            } else {
                crate::view::input_row(&app.editor, buf, ex, y, ew as u16, *row, app.editor.selection(), style);
            }
        }
        cursor = row_y(edit_at + crow - first).map(|y| (ex + ccol as u16, y));
    }
    app.hits.borrow_mut().request_scroll = Some((scroll, max));
    if max > 0 && head > 1 {
        let count = format!("↑ {scroll}  ↓ {}", max - scroll);
        buf.text((x + width).saturating_sub(count.width() as u16 + 2), y + 1, count.width() as u16, &count, theme::muted().on(c().surface));
    }
    actions(app, r, &ui, max > 0, buf, x, y + body_h as u16, width);
    cursor
}

/// `SessionQuestion`'s options and hints, or `FormPrompt`'s hints, on the terminal's own background.
fn actions(app: &App, r: &RequestData, ui: &Ui, more: bool, buf: &mut Buffer, x: u16, y: u16, width: u16) {
    let key = theme::text();
    let word = theme::muted();
    let hints: Vec<(String, &str)> = if approval(r) {
        let full = app.keymap.first("permission.prompt.fullscreen");
        let mut h = Vec::new();
        if !app.mini {
            h.push((full, if ui.expanded { "minimize" } else { "fullscreen" }));
        }
        if r.options.len() > 1 {
            h.push(("⇆".into(), "select"));
        }
        h.push(("enter".into(), "confirm"));
        h
    } else {
        let mut h = Vec::new();
        if !ui.editing && !r.options.is_empty() {
            h.push(("↑↓".into(), "select"));
            if ui.expanded || more && !app.mini {
                h.push((app.keymap.first("permission.prompt.fullscreen"), if ui.expanded { "minimize" } else { "fullscreen" }));
            }
        }
        h.push(("enter".into(), "submit"));
        h.push(("esc".into(), if ui.editing && !r.options.is_empty() { "close" } else { "dismiss" }));
        h
    };
    let hint_w: usize = hints.iter().map(|(k, w)| k.width() + 1 + w.width()).sum::<usize>() + 2 * hints.len().saturating_sub(1);
    let draw_hints = |buf: &mut Buffer, hx: u16, hy: u16| {
        let mut col = hx;
        for (k, w) in &hints {
            col = buf.text(col, hy, width, k, key) + 1;
            col = buf.text(col, hy, width, w, word) + 2;
        }
    };
    if !approval(r) {
        draw_hints(buf, x + 3, y);
        return;
    }
    let mut col = x + 3;
    let column = stacked(r, width);
    for (i, o) in r.options.iter().enumerate() {
        let on = ui.selected == i;
        let style = if on { Style::fg(c().surface).on(c().accent) } else { Style::fg(c().text).on(c().overlay) };
        let row = y + 1 + if column { i as u16 } else { 0 };
        let start = if column { x + 3 } else { col };
        col = buf.text(start, row, (x + width).saturating_sub(start), &button(o), style) + 1;
        app.hits.borrow_mut().request_options.push((row, start, col - 1, i));
    }
    if !one_row(app, r, width) {
        draw_hints(buf, x + 3, y + if column { r.options.len() as u16 + 1 } else { 2 });
    } else {
        draw_hints(buf, (x + width).saturating_sub(hint_w as u16 + 3).max(col + 1), y + 1);
    }
}

/// The box in the prompt's place, then the footer line.
pub fn draw(app: &App, buf: &mut Buffer, x: u16, y: u16, width: u16, screen_h: u16) -> Option<(u16, u16)> {
    let h = height(app, width, screen_h).saturating_sub(1);
    let ui = app.request_ui();
    if !ui.expanded {
        app.hits.borrow_mut().request = Some((x, y, width, h));
    }
    let cursor = if ui.expanded { None } else { draw_box(app, buf, x, y, width, h) };
    if ui.expanded {
        // Full screen draws it over everything; this place keeps its rows.
        buf.fill(x, y, width, h, Style::default());
    }
    crate::view::footer_line(app, buf, x, y + h, width, 0);
    cursor
}

/// `SessionQuestion` full screen: from the top row to the one above the last, two columns in from each side.
pub fn draw_expanded(app: &App, buf: &mut Buffer) {
    if app.request().is_none() || !app.request_ui().expanded {
        return;
    }
    let (w, h) = (buf.width, buf.height);
    buf.fill(0, 0, w, h - 1, Style::default());
    {
        let mut hits = app.hits.borrow_mut();
        hits.request = Some((0, 0, w, h - 1));
        hits.request_options.clear();
    }
    draw_box(app, buf, 2, 0, w.saturating_sub(4), h - 1);
}
