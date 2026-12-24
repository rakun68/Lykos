//! The prompt box's text editor (P5 #38, spec decision 6). Every OpenCode `input.*` action at `4332e24`
//! (`config/keybind.ts`), plus what the old TUI's editor (`lykos/tui/editor.ts`) does that OpenCode's lacks: a
//! selection that typing replaces, word-coalesced undo, a cut and copy register, and paste sanitizing.
//!
//! A large paste or an image is one character of the buffer, a chip from Unicode's private use plane that draws as
//! its label (OpenCode `pasteInputText`: `[Pasted ~N lines]` for 3 or more lines or over 150 characters). Editing
//! stays as fast with a 1 MB paste as with none, and submitting expands each chip.
use std::cell::RefCell;
use std::rc::Rc;

use lykos_term::grapheme_width;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthChar;

/// Chip `i` is the character `CHIP_BASE + i`, in Supplementary Private Use Area-B: no keyboard types it, and icon
/// fonts (Nerd Fonts) take area A, so their characters can be pasted.
const CHIP_BASE: u32 = 0x100000;
const CHIP_MAX: u32 = 0x10FFFD;

/// The old editor's cap on steps. Each step is a whole-buffer snapshot, so the bytes are capped too: a 1 MB
/// prompt keeps 16 steps, not 200 MB.
const MAX_UNDO: usize = 200;
const MAX_UNDO_BYTES: usize = 16 << 20;
/// A pasted tab becomes this many spaces (`lykos/tui/editor.ts` `PASTE_TAB_WIDTH`).
const PASTE_TAB_WIDTH: usize = 4;

/// An image pasted from the clipboard, sent inline with the prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PastedImage {
    pub name: String,
    pub mime_type: String,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Chip {
    Pasted { text: String, lines: usize },
    /// An image: a workspace `@path` (attached by the session from disk) or a clipboard image (sent inline).
    Image { path: String, n: usize, inline: Option<PastedImage> },
}

impl Chip {
    pub fn label(&self) -> String {
        match self {
            Chip::Pasted { lines, .. } => format!("[Pasted ~{lines} lines]"),
            Chip::Image { n, .. } => format!("[Image {n}]"),
        }
    }

    fn expand(&self) -> String {
        match self {
            Chip::Pasted { text, .. } => text.clone(),
            Chip::Image { inline: Some(_), n, .. } => format!("[Image {n}]"),
            Chip::Image { path, inline: None, .. } => format!("@{path}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Insert,
    Delete,
    Structural,
}

#[derive(Clone, Debug)]
struct Snap {
    text: String,
    cursor: usize,
}

/// A layout and what it was made for: the text's revision and the width.
type Laid = (u64, usize, Rc<Vec<Row>>);

/// One visual row of the input: a byte range of the buffer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Row {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Default)]
pub struct Editor {
    text: String,
    cursor: usize,
    anchor: Option<usize>,
    /// The visual column up and down keep while they cross shorter rows.
    goal: Option<usize>,
    undo: Vec<Snap>,
    redo: Vec<Snap>,
    last: Option<Kind>,
    chips: Vec<Chip>,
    /// What cut and copy took: the in-process clipboard (the system one is the terminal's).
    pub register: String,
    /// Bumped by every change to the text: the layout below is reused until it moves.
    rev: u64,
    /// The last layout, by revision and width. A frame asks for it several times, and a long paste is slow to wrap.
    laid: RefCell<Option<Laid>>,
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// What the old editor's `sanitizePastedText` does: CR to LF, escape sequences out, tabs to spaces, other controls out.
pub fn sanitize(text: &str) -> String {
    if !text.bytes().any(|b| (b < 0x20 && b != b'\n') || b == 0x7f || b == 0xc2) {
        return text.to_string();
    }
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\x1b' => match it.peek() {
                // OSC / DCS / APC / PM / SOS: up to BEL (OSC) or ST (`ESC \`).
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    let osc = it.next() == Some(']');
                    while let Some(c) = it.next() {
                        if (osc && c == '\x07') || (c == '\x1b' && it.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                it.next();
                            }
                            break;
                        }
                    }
                }
                // CSI: parameters, intermediates, one final byte.
                Some('[') => {
                    it.next();
                    while let Some(&c) = it.peek() {
                        it.next();
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // Character-set designation (`ESC ( B`, etc.).
                Some('(' | ')' | '*' | '+') => {
                    it.next();
                    it.next();
                }
                Some(&c) if ('@'..='_').contains(&c) => {
                    it.next();
                }
                _ => {}
            },
            '\t' => out.push_str(&" ".repeat(PASTE_TAB_WIDTH)),
            '\n' => out.push('\n'),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Two fields are the same when they show the same: the text and the cursor.
impl PartialEq for Editor {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text && self.cursor == other.cursor
    }
}

impl Editor {
    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    pub fn chip(&self, c: char) -> Option<&Chip> {
        let n = c as u32;
        if (CHIP_BASE..=CHIP_MAX).contains(&n) {
            self.chips.get((n - CHIP_BASE) as usize)
        } else {
            None
        }
    }

    /// The images in the buffer now, in order.
    pub fn images(&self) -> Vec<&Chip> {
        self.text.chars().filter_map(|c| self.chip(c)).filter(|c| matches!(c, Chip::Image { .. })).collect()
    }

    /// A character's display width; a chip is its label's.
    pub fn width_of(&self, c: char) -> usize {
        match self.chip(c) {
            Some(chip) => chip.label().chars().map(|c| c.width().unwrap_or(0)).sum(),
            None => c.width().unwrap_or(0),
        }
    }

    /// Where the character a person sees at `at` ends: an emoji and its skin tone, a letter and its accents.
    fn next(&self, at: usize) -> usize {
        let b = self.text.as_bytes();
        match b.get(at) {
            None => at,
            // Plain text, the common case, needs no look at what follows.
            Some(c) if c.is_ascii() && b.get(at + 1).is_none_or(u8::is_ascii) => at + 1,
            _ => at + self.text[at..].graphemes(true).next().map_or(0, str::len),
        }
    }

    /// Where the character a person sees before `at` starts.
    fn prev(&self, at: usize) -> usize {
        at - self.text[..at].graphemes(true).next_back().map_or(0, str::len)
    }

    /// The characters a person sees in a range, each with the offset it starts at.
    pub fn clusters(&self, start: usize, end: usize) -> impl Iterator<Item = (usize, &str)> {
        let mut at = start;
        std::iter::from_fn(move || {
            (at < end).then(|| {
                let from = at;
                at = self.next(from).min(end);
                (from, &self.text[from..at])
            })
        })
    }

    /// A cluster's display width, as it is drawn.
    fn width_at(&self, cluster: &str) -> usize {
        let mut it = cluster.chars();
        match (it.next(), it.next()) {
            (Some(c), None) => self.width_of(c),
            _ => grapheme_width(cluster),
        }
    }

    /// The selection as a byte range, start before end; none while the anchor is unset or on the cursor.
    pub fn selection(&self) -> Option<(usize, usize)> {
        let a = self.anchor?;
        if a == self.cursor {
            return None;
        }
        Some((a.min(self.cursor), a.max(self.cursor)))
    }

    /// The text as submitted: every chip expanded.
    pub fn expanded(&self) -> String {
        self.expand_range(0, self.text.len())
    }

    fn expand_range(&self, start: usize, end: usize) -> String {
        let mut out = String::with_capacity(end - start);
        for c in self.text[start..end].chars() {
            match self.chip(c) {
                Some(chip) => out.push_str(&chip.expand()),
                None => out.push(c),
            }
        }
        out
    }

    /// Replaces the whole buffer (history recall, a stash pop, the external editor), as one undo step.
    pub fn set(&mut self, text: &str) {
        self.record(Kind::Structural);
        self.text = text.to_string();
        self.cursor = self.text.len();
        self.anchor = None;
        self.goal = None;
    }

    /// The next free number of an image in the prompt.
    fn next_image(&self) -> usize {
        self.images().iter().map(|c| if let Chip::Image { n, .. } = c { *n } else { 0 }).max().unwrap_or(0) + 1
    }

    /// Keeps a clipboard image and returns the character that stands for it in the text.
    fn keep_image(&mut self, mime_type: String, data: String, n: usize) -> Option<char> {
        // The data is base64: 4 characters carry 3 bytes.
        let bytes = data.len() / 4 * 3;
        let size = if bytes >= 1024 { format!("{} KB", bytes.div_ceil(1024)) } else { format!("{bytes} B") };
        let name = format!("clipboard image {n}");
        let path = format!("{name} ({mime_type}, {size})");
        self.keep(Chip::Image { path, n, inline: Some(PastedImage { name, mime_type, data }) })
    }

    fn keep(&mut self, chip: Chip) -> Option<char> {
        let n = CHIP_BASE + self.chips.len() as u32;
        let c = char::from_u32(n).filter(|_| n <= CHIP_MAX)?;
        self.chips.push(chip);
        Some(c)
    }

    /// A sent or kept prompt comes back ahead of what is typed now, as one undo step: its clipboard images are chips
    /// again where its text names them.
    pub fn put_back(&mut self, text: &str, images: Vec<PastedImage>) {
        self.record(Kind::Structural);
        let mut back = text.to_string();
        let mut free = self.next_image();
        for image in images {
            let was = image.name.strip_prefix("clipboard image ").and_then(|n| n.parse::<usize>().ok());
            let n = was.filter(|n| *n >= free).unwrap_or(free);
            free = n + 1;
            let Some(c) = self.keep_image(image.mime_type, image.data, n) else { continue };
            match was.map(|n| format!("[Image {n}]")).and_then(|l| back.find(&l).map(|at| at..at + l.len())) {
                Some(label) => back.replace_range(label, c.encode_utf8(&mut [0; 4])),
                None => {
                    if !back.is_empty() && !back.ends_with(char::is_whitespace) {
                        back.push(' ');
                    }
                    back.push(c);
                }
            }
        }
        if !back.is_empty() && !self.text.is_empty() {
            back.push('\n');
        }
        self.text.insert_str(0, &back);
        self.cursor = self.text.len();
        self.anchor = None;
        self.settle();
    }

    /// Another prompt's text after this one's, its pastes and images with it.
    pub fn append(&mut self, other: Editor) {
        if other.is_empty() {
            return;
        }
        self.record(Kind::Structural);
        if !self.text.is_empty() {
            self.text.push('\n');
        }
        for c in other.text.chars() {
            let kept = match other.chip(c).cloned() {
                None => Some(c),
                Some(Chip::Image { inline: Some(i), .. }) => {
                    let n = self.next_image();
                    self.keep_image(i.mime_type, i.data, n)
                }
                Some(Chip::Image { path, inline: None, .. }) => {
                    let n = self.next_image();
                    self.keep(Chip::Image { path, n, inline: None })
                }
                Some(chip) => self.keep(chip),
            };
            self.text.extend(kept);
        }
        self.cursor = self.text.len();
        self.anchor = None;
        self.settle();
    }

    /// Replaces a byte range with `with`, as one undo step: a completion.
    pub fn replace(&mut self, start: usize, end: usize, with: &str) {
        self.record(Kind::Structural);
        let (start, end) = (self.floor(start), self.floor(end.max(start)));
        self.text.replace_range(start..end, with);
        self.cursor = start + with.len();
        self.anchor = None;
        self.settle();
    }

    /// Empties the buffer and its history: what a submit does.
    pub fn reset(&mut self) {
        let register = std::mem::take(&mut self.register);
        *self = Editor { register, ..Editor::default() };
    }

    fn record(&mut self, kind: Kind) {
        self.rev += 1;
        if self.last != Some(kind) || kind == Kind::Structural {
            self.undo.push(Snap { text: self.text.clone(), cursor: self.cursor });
            let mut bytes: usize = self.undo.iter().map(|s| s.text.len()).sum();
            while self.undo.len() > 1 && (self.undo.len() > MAX_UNDO || bytes > MAX_UNDO_BYTES) {
                bytes -= self.undo.remove(0).text.len();
            }
        }
        self.last = Some(kind);
        self.redo.clear();
    }

    /// Ends a run of typing, so the next keystroke starts a new undo step.
    fn settle(&mut self) {
        self.last = None;
        self.goal = None;
    }

    pub fn undo(&mut self) -> bool {
        let Some(s) = self.undo.pop() else { return false };
        self.rev += 1;
        self.redo.push(Snap { text: std::mem::replace(&mut self.text, s.text), cursor: self.cursor });
        self.cursor = s.cursor.min(self.text.len());
        self.anchor = None;
        self.settle();
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(s) = self.redo.pop() else { return false };
        self.rev += 1;
        self.undo.push(Snap { text: std::mem::replace(&mut self.text, s.text), cursor: self.cursor });
        self.cursor = s.cursor.min(self.text.len());
        self.anchor = None;
        self.settle();
        true
    }

    fn delete_range(&mut self, start: usize, end: usize) {
        self.text.replace_range(start..end, "");
        self.cursor = start;
        self.anchor = None;
        self.goal = None;
    }

    /// Deletes the selection, if any; true when it did.
    fn take_selection(&mut self) -> bool {
        match self.selection() {
            Some((s, e)) => {
                self.delete_range(s, e);
                true
            }
            None => {
                self.anchor = None;
                false
            }
        }
    }

    pub fn insert_char(&mut self, c: char) {
        if c.is_control() && c != '\n' {
            return;
        }
        // A space or a newline ends the word being typed: undo takes back a word, not a letter.
        let kind = if c.is_whitespace() { Kind::Structural } else { Kind::Insert };
        self.record(kind);
        self.take_selection();
        self.text.insert(self.cursor, c);
        self.cursor += c.len_utf8();
        if kind == Kind::Structural {
            self.last = None;
        }
        self.goal = None;
    }

    pub fn newline(&mut self) {
        self.insert_char('\n');
    }

    pub fn insert_str(&mut self, s: &str) {
        self.record(Kind::Structural);
        self.take_selection();
        self.text.insert_str(self.cursor, s);
        self.cursor += s.len();
        self.settle();
    }

    fn add_chip(&mut self, chip: Chip) -> bool {
        let Some(c) = self.keep(chip) else { return false };
        self.insert_str(&c.to_string());
        true
    }

    /// A bracketed paste: sanitized, and a chip when it is 3 lines or more, or over 150 characters.
    pub fn paste(&mut self, raw: &str) {
        let clean = sanitize(raw);
        let body = clean.trim();
        let lines = body.matches('\n').count() + 1;
        // OpenCode `pasteInputText`: pasting the text of the chip just before the cursor again expands it.
        let before = self.text[..self.cursor].chars().next_back();
        if before.and_then(|c| self.chip(c)).is_some_and(|c| matches!(c, Chip::Pasted { text, .. } if text == body)) && self.expand_chip_at_cursor() {
            return;
        }
        if (lines >= 3 || body.chars().count() > 150) && self.add_chip(Chip::Pasted { text: body.to_string(), lines }) {
            return;
        }
        self.insert_str(&clean);
    }

    /// A paste as its text, however long: Ctrl+Shift+V.
    pub fn paste_text(&mut self, raw: &str) {
        self.insert_str(&sanitize(raw));
    }

    /// Takes back `c` when it is just before the cursor, with nothing selected: a key that was a paste's start.
    pub fn take_before(&mut self, c: char) -> bool {
        if self.anchor.is_some() || !self.text[..self.cursor].ends_with(c) {
            return false;
        }
        let at = self.cursor - c.len_utf8();
        self.record(Kind::Structural);
        self.delete_range(at, self.cursor);
        true
    }

    pub fn attach_image(&mut self, path: &str) {
        let n = self.next_image();
        if self.add_chip(Chip::Image { path: path.to_string(), n, inline: None }) {
            self.insert_char(' ');
        }
    }

    /// Attaches an image pasted from the clipboard as an `[Image N]` chip.
    pub fn attach_pasted_image(&mut self, mime_type: &str, data: String) -> usize {
        let n = self.next_image();
        if let Some(c) = self.keep_image(mime_type.to_string(), data, n) {
            self.insert_str(c.encode_utf8(&mut [0; 4]));
            self.insert_char(' ');
        }
        n
    }

    /// The clipboard images whose chips are still in the prompt, in order.
    pub fn inline_images(&self) -> Vec<PastedImage> {
        self.text
            .chars()
            .filter_map(|c| match self.chip(c) {
                Some(Chip::Image { inline: Some(img), .. }) => Some(img.clone()),
                _ => None,
            })
            .collect()
    }

    /// Turns the chip under or just before the cursor back into its text (OpenCode `expandPastedText`).
    pub fn expand_chip_at_cursor(&mut self) -> bool {
        let before = self.text[..self.cursor].chars().next_back();
        let at = self.text[self.cursor..].chars().next();
        let (start, c) = match (at.filter(|c| self.chip(*c).is_some()), before.filter(|c| self.chip(*c).is_some())) {
            (Some(c), _) => (self.cursor, c),
            (None, Some(c)) => (self.cursor - c.len_utf8(), c),
            _ => return false,
        };
        let Some(Chip::Pasted { text, .. }) = self.chip(c).cloned() else { return false };
        self.record(Kind::Structural);
        self.text.replace_range(start..start + c.len_utf8(), &text);
        self.cursor = start + text.len();
        self.anchor = None;
        self.settle();
        true
    }

    // --- Deleting: `input.backspace`, `input.delete`, `input.delete.*`.

    pub fn backspace(&mut self) {
        self.record(Kind::Delete);
        if self.take_selection() {
            return;
        }
        let start = self.prev(self.cursor);
        self.delete_range(start, self.cursor);
    }

    pub fn delete(&mut self) {
        self.record(Kind::Delete);
        if self.take_selection() {
            return;
        }
        let end = self.next(self.cursor);
        self.delete_range(self.cursor, end);
    }

    pub fn delete_word_backward(&mut self) {
        self.record(Kind::Structural);
        if self.take_selection() {
            return;
        }
        let start = self.word_backward_from(self.cursor);
        self.delete_range(start, self.cursor);
    }

    pub fn delete_word_forward(&mut self) {
        self.record(Kind::Structural);
        if self.take_selection() {
            return;
        }
        let end = self.word_forward_from(self.cursor);
        self.delete_range(self.cursor, end);
    }

    /// `input.delete.line`: the logical line and its newline.
    pub fn delete_line(&mut self) {
        self.record(Kind::Structural);
        let (s, e) = (self.line_start(self.cursor), self.line_end(self.cursor));
        let (s, e) = if e < self.text.len() { (s, e + 1) } else if s > 0 { (s - 1, e) } else { (s, e) };
        self.delete_range(s, e);
    }

    /// `input.delete.to.line.end` (ctrl+k): to the line's end, or the newline itself when already there.
    pub fn delete_to_line_end(&mut self) {
        self.record(Kind::Structural);
        if self.take_selection() {
            return;
        }
        let e = self.line_end(self.cursor);
        let e = if e == self.cursor && e < self.text.len() { e + 1 } else { e };
        let to = self.cursor;
        self.register = self.text[to..e].to_string();
        self.delete_range(to, e);
    }

    /// `input.delete.to.line.start` (ctrl+u).
    pub fn delete_to_line_start(&mut self) {
        self.record(Kind::Structural);
        if self.take_selection() {
            return;
        }
        let s = self.line_start(self.cursor);
        self.register = self.text[s..self.cursor].to_string();
        self.delete_range(s, self.cursor);
    }

    // --- Clipboard: the old editor's register.

    pub fn copy(&mut self) -> Option<String> {
        let (s, e) = self.selection()?;
        self.register = self.expand_range(s, e);
        Some(self.register.clone())
    }

    pub fn cut(&mut self) -> Option<String> {
        let out = self.copy()?;
        self.record(Kind::Structural);
        self.take_selection();
        Some(out)
    }

    // --- Moving and selecting. `extend` starts or grows the selection; without it a move drops it.

    fn move_to(&mut self, to: usize, extend: bool) {
        if extend {
            self.anchor.get_or_insert(self.cursor);
        } else {
            self.anchor = None;
        }
        self.cursor = to.min(self.text.len());
        self.last = None;
    }

    pub fn left(&mut self, extend: bool) {
        self.goal = None;
        if !extend {
            if let Some((s, _)) = self.selection() {
                return self.move_to(s, false);
            }
        }
        let to = self.prev(self.cursor);
        self.move_to(to, extend);
    }

    pub fn right(&mut self, extend: bool) {
        self.goal = None;
        if !extend {
            if let Some((_, e)) = self.selection() {
                return self.move_to(e, false);
            }
        }
        let to = self.next(self.cursor);
        self.move_to(to, extend);
    }

    fn word_forward_from(&self, from: usize) -> usize {
        let mut i = from;
        let mut it = self.text[from..].chars().peekable();
        while let Some(&c) = it.peek() {
            if is_word(c) {
                break;
            }
            i += c.len_utf8();
            it.next();
        }
        while let Some(&c) = it.peek() {
            if !is_word(c) {
                break;
            }
            i += c.len_utf8();
            it.next();
        }
        i
    }

    fn word_backward_from(&self, from: usize) -> usize {
        let mut i = from;
        let mut it = self.text[..from].chars().rev().peekable();
        while let Some(&c) = it.peek() {
            if is_word(c) {
                break;
            }
            i -= c.len_utf8();
            it.next();
        }
        while let Some(&c) = it.peek() {
            if !is_word(c) {
                break;
            }
            i -= c.len_utf8();
            it.next();
        }
        i
    }

    pub fn word_forward(&mut self, extend: bool) {
        self.goal = None;
        let to = self.word_forward_from(self.cursor);
        self.move_to(to, extend);
    }

    pub fn word_backward(&mut self, extend: bool) {
        self.goal = None;
        let to = self.word_backward_from(self.cursor);
        self.move_to(to, extend);
    }

    fn line_start(&self, at: usize) -> usize {
        self.text[..at].rfind('\n').map_or(0, |i| i + 1)
    }

    fn line_end(&self, at: usize) -> usize {
        self.text[at..].find('\n').map_or(self.text.len(), |i| at + i)
    }

    pub fn line_home(&mut self, extend: bool) {
        self.goal = None;
        let to = self.line_start(self.cursor);
        self.move_to(to, extend);
    }

    pub fn line_end_(&mut self, extend: bool) {
        self.goal = None;
        let to = self.line_end(self.cursor);
        self.move_to(to, extend);
    }

    pub fn buffer_home(&mut self, extend: bool) {
        self.goal = None;
        self.move_to(0, extend);
    }

    pub fn buffer_end(&mut self, extend: bool) {
        self.goal = None;
        let to = self.text.len();
        self.move_to(to, extend);
    }

    pub fn select_all(&mut self) {
        self.anchor = Some(0);
        self.cursor = self.text.len();
        self.goal = None;
        self.last = None;
    }

    /// Selects the word under `at` (a double click).
    pub fn select_word(&mut self, at: usize) {
        let at = self.floor(at);
        let start = self.text[..at].char_indices().rev().take_while(|(_, c)| is_word(*c)).last().map_or(at, |(i, _)| i);
        let end = self.text[at..].char_indices().take_while(|(_, c)| is_word(*c)).last().map_or(at, |(i, c)| at + i + c.len_utf8());
        self.anchor = Some(start);
        self.cursor = end;
        self.goal = None;
    }

    /// Puts the cursor at a byte offset (a click), or extends the selection to it (a drag).
    pub fn click(&mut self, at: usize, extend: bool) {
        let at = self.floor(at);
        self.goal = None;
        self.move_to(at, extend);
    }

    fn floor(&self, mut at: usize) -> usize {
        at = at.min(self.text.len());
        while !self.text.is_char_boundary(at) {
            at -= 1;
        }
        at
    }

    // --- Visual rows: wrapping at `width` columns after a space where a row has one, mid-word where it has not
    // (`wrap::wrap`'s rule), a chip never split. One space may hang past the edge, so a row never starts with the
    // space a word ended on.

    pub fn layout(&self, width: usize) -> Rc<Vec<Row>> {
        let width = width.max(1);
        if let Some((rev, w, rows)) = self.laid.borrow().as_ref() {
            if *rev == self.rev && *w == width {
                return rows.clone();
            }
        }
        let rows = Rc::new(self.wrap(width));
        *self.laid.borrow_mut() = Some((self.rev, width, rows.clone()));
        rows
    }

    fn wrap(&self, width: usize) -> Vec<Row> {
        let mut rows = Vec::new();
        let mut start = 0;
        let mut col = 0;
        // The byte offset after the row's last space: where a word that overflows moves down from.
        let mut brk: Option<usize> = None;
        for (i, c) in self.clusters(0, self.text.len()) {
            if c == "\n" {
                rows.push(Row { start, end: i });
                start = i + 1;
                col = 0;
                brk = None;
                continue;
            }
            let w = self.width_at(c);
            let room = if c == " " { width + 1 } else { width };
            if col + w > room && col > 0 {
                match brk.filter(|&b| b > start) {
                    Some(b) => {
                        rows.push(Row { start, end: b });
                        col = self.cols(b, i);
                        start = b;
                    }
                    None => {
                        rows.push(Row { start, end: i });
                        start = i;
                        col = 0;
                    }
                }
                if col + w > room && col > 0 {
                    rows.push(Row { start, end: i });
                    start = i;
                    col = 0;
                }
                brk = None;
            }
            col += w;
            if c == " " {
                brk = Some(i + 1);
            }
        }
        rows.push(Row { start, end: self.text.len() });
        rows
    }

    pub(crate) fn cols(&self, from: usize, to: usize) -> usize {
        self.clusters(from, to).map(|(_, c)| self.width_at(c)).sum()
    }

    /// The visual (row, column) of a byte offset. An offset on a wrap point belongs to the row it starts.
    pub fn locate(&self, rows: &[Row], at: usize) -> (usize, usize) {
        let row = rows.iter().rposition(|r| r.start <= at).unwrap_or(0);
        (row, self.cols(rows[row].start, at.min(rows[row].end)))
    }

    /// The byte offset nearest to visual column `col` on `row`.
    pub fn offset_at(&self, rows: &[Row], row: usize, col: usize) -> usize {
        let r = rows[row.min(rows.len() - 1)];
        let mut used = 0;
        for (i, c) in self.clusters(r.start, r.end) {
            let w = self.width_at(c);
            if used + w > col {
                return i;
            }
            used += w;
        }
        r.end
    }

    /// `input.move.up`: one visual row up. False at the top row, where the caller recalls history instead.
    pub fn up(&mut self, width: usize, extend: bool) -> bool {
        self.vertical(width, extend, -1)
    }

    pub fn down(&mut self, width: usize, extend: bool) -> bool {
        self.vertical(width, extend, 1)
    }

    fn vertical(&mut self, width: usize, extend: bool, dir: i32) -> bool {
        let rows = self.layout(width);
        let (row, col) = self.locate(&rows, self.cursor);
        let goal = *self.goal.get_or_insert(col);
        let target = row as i64 + dir as i64;
        if target < 0 || target >= rows.len() as i64 {
            return false;
        }
        let to = self.offset_at(&rows, target as usize, goal);
        let keep = self.goal;
        self.move_to(to, extend);
        self.goal = keep;
        true
    }

    /// `input.visual.line.home` / `.end`: the ends of the visual row.
    pub fn visual_home(&mut self, width: usize, extend: bool) {
        let rows = self.layout(width);
        let (row, _) = self.locate(&rows, self.cursor);
        self.goal = None;
        self.move_to(rows[row].start, extend);
    }

    /// On a row that wraps, the end is before its last character: the offset after it starts the next row.
    pub fn visual_end(&mut self, width: usize, extend: bool) {
        let rows = self.layout(width);
        let (row, _) = self.locate(&rows, self.cursor);
        self.goal = None;
        let r = rows[row];
        let soft = row + 1 < rows.len() && rows[row + 1].start == r.end;
        let to = if soft { self.prev(r.end).max(r.start) } else { r.end };
        self.move_to(to, extend);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(s: &str) -> Editor {
        let mut e = Editor::default();
        for c in s.chars() {
            e.insert_char(c);
        }
        e
    }

    #[test]
    fn words_move_and_delete_by_word() {
        let mut e = typed("hello big world");
        e.word_backward(false);
        assert_eq!(&e.text()[e.cursor()..], "world");
        e.word_backward(false);
        e.word_forward(false);
        assert_eq!(&e.text()[..e.cursor()], "hello big");
        e.buffer_end(false);
        e.delete_word_backward();
        assert_eq!(e.text(), "hello big ");
        e.buffer_home(false);
        e.delete_word_forward();
        assert_eq!(e.text(), " big ");
    }

    #[test]
    fn line_actions_work_on_logical_lines() {
        let mut e = typed("one\ntwo three\nfour");
        e.up(80, false);
        e.line_home(false);
        e.word_forward(false);
        e.delete_to_line_end();
        assert_eq!(e.text(), "one\ntwo\nfour");
        assert_eq!(e.register, " three");
        e.delete_to_line_start();
        assert_eq!(e.text(), "one\n\nfour");
        e.delete_line();
        assert_eq!(e.text(), "one\nfour");
        e.line_end_(false);
        e.delete_to_line_end();
        assert_eq!(e.text(), "one\nfour", "at the buffer's end nothing is left to join");
    }

    #[test]
    fn typing_replaces_a_selection_and_undo_takes_back_a_word() {
        let mut e = typed("hello world");
        e.word_backward(true);
        e.insert_char('X');
        assert_eq!(e.text(), "hello X");
        let mut e = typed("one two three");
        e.undo();
        assert_eq!(e.text(), "one two ");
        e.undo();
        assert_eq!(e.text(), "one two");
        e.redo();
        assert_eq!(e.text(), "one two ");
    }

    #[test]
    fn select_all_copy_cut_and_shift_moves() {
        let mut e = typed("abc def");
        e.select_all();
        assert_eq!(e.copy().as_deref(), Some("abc def"));
        e.buffer_home(false);
        e.right(true);
        e.right(true);
        assert_eq!(e.cut().as_deref(), Some("ab"));
        assert_eq!(e.text(), "c def");
        e.insert_str(&e.register.clone());
        assert_eq!(e.text(), "abc def");
    }

    #[test]
    fn up_and_down_move_by_visual_row_and_report_the_edges() {
        let mut e = typed("abcdefghij");
        // Width 4: rows abcd / efgh / ij; the cursor is at the end, row 2 column 2.
        assert!(e.up(4, false));
        assert_eq!(&e.text()[..e.cursor()], "abcdef");
        assert!(e.up(4, false));
        assert!(!e.up(4, false), "the top row: history takes over");
        e.visual_end(4, false);
        assert_eq!(&e.text()[..e.cursor()], "abc", "a wrapped row ends before its last character");
        e.visual_home(4, false);
        assert_eq!(e.cursor(), 0);
    }

    #[test]
    fn a_large_paste_is_one_chip_that_expands_on_submit() {
        let mut e = typed("see ");
        let big = "line\n".repeat(200_000);
        e.paste(&big);
        assert_eq!(e.text().chars().count(), 5, "four typed characters and one chip");
        assert_eq!(e.width_of(e.text().chars().last().unwrap()), "[Pasted ~200000 lines]".len());
        assert_eq!(e.expanded(), format!("see {}", big.trim()));
        e.backspace();
        assert_eq!(e.text(), "see ", "a chip deletes as one character");
        for _ in 0..50 {
            e.insert_str(&big);
        }
        let sizes: Vec<usize> = e.undo.iter().map(|s| s.text.len()).collect();
        assert!(sizes[..sizes.len() - 1].iter().sum::<usize>() <= MAX_UNDO_BYTES, "undo is capped by bytes, newest step aside: {sizes:?}");
        e.set("see ");
        e.paste("short");
        assert_eq!(e.text(), "see short");
    }

    #[test]
    fn a_chip_expands_back_into_its_text_in_place() {
        let mut e = Editor::default();
        e.paste("a\nb\nc");
        assert!(e.expand_chip_at_cursor());
        assert_eq!(e.text(), "a\nb\nc");
        let mut e = Editor::default();
        e.paste("a\nb\nc");
        e.paste("a\nb\nc");
        assert_eq!(e.text(), "a\nb\nc", "the same paste again expands the chip");
    }

    #[test]
    fn images_are_sent_as_at_paths() {
        let mut e = typed("look ");
        e.attach_image("shots/a.png");
        e.insert_str("and ");
        e.attach_image("b.jpg");
        assert_eq!(e.expanded(), "look @shots/a.png and @b.jpg ");
        assert_eq!(e.images().len(), 2);
    }

    #[test]
    fn a_paste_loses_escapes_and_controls_and_keeps_its_indentation() {
        assert_eq!(sanitize("a\r\n\tb\x1b[31mred\x1b[0m\x07\x1b]0;title\x07"), "a\n    bred");
    }

    #[test]
    fn select_word_and_click() {
        let mut e = typed("foo bar_baz qux");
        e.select_word(6);
        assert_eq!(e.copy().as_deref(), Some("bar_baz"));
        e.click(1, false);
        e.click(3, true);
        assert_eq!(e.copy().as_deref(), Some("oo"));
    }

    #[test]
    fn wide_characters_and_chips_wrap_whole() {
        let mut e = typed("漢字漢");
        let rows = e.layout(4);
        assert_eq!(rows.len(), 2);
        e.paste(&"x".repeat(200));
        let rows = e.layout(10);
        let last = rows.last().unwrap();
        assert_eq!(e.text()[last.start..last.end].chars().count(), 1, "the chip is on a row of its own");
    }

    fn rows_of(e: &Editor, width: usize) -> Vec<String> {
        e.layout(width).iter().map(|r| e.text()[r.start..r.end].to_string()).collect()
    }

    #[test]
    fn wraps_at_spaces_and_breaks_only_a_word_wider_than_the_row() {
        let e = typed("hello world");
        assert_eq!(rows_of(&e, 8), ["hello ", "world"], "a word moves down whole");
        assert_eq!(rows_of(&e, 5), ["hello ", "world"], "the space hangs, the next row starts on the word");
        assert_eq!(rows_of(&typed("abcdefghij"), 4), ["abcd", "efgh", "ij"]);
        assert_eq!(rows_of(&typed("a bcdefghij"), 4), ["a ", "bcde", "fghi", "j"]);
        assert_eq!(rows_of(&typed("hello   world"), 5), ["hello ", "  ", "world"], "one space hangs, the rest wrap");
        assert_eq!(rows_of(&typed("ab cd\nef gh"), 4), ["ab ", "cd", "ef ", "gh"]);
        assert_eq!(rows_of(&typed("漢字 漢字漢"), 6), ["漢字 ", "漢字漢"]);
        let rows = e.layout(8);
        assert_eq!(e.locate(&rows, 6), (1, 0), "the offset after the space starts the next row");
        assert_eq!(e.locate(&rows, 5), (0, 5));
    }

    #[test]
    fn a_character_of_several_code_points_is_one() {
        for g in ["👍🏽", "e\u{301}", "👩\u{200d}💻"] {
            let mut e = Editor::default();
            e.insert_str(&format!("a{g}"));
            assert_eq!(e.clusters(0, e.text().len()).count(), 2, "{g}");
            e.left(false);
            assert_eq!(e.cursor(), 1, "{g}");
            e.right(false);
            e.backspace();
            assert_eq!(e.text(), "a", "{g}");
        }
    }

    #[test]
    fn a_prompt_put_back_has_its_images_where_it_names_them() {
        let mut e = Editor::default();
        e.insert_str("see ");
        e.attach_pasted_image("image/png", "AAAA".into());
        e.insert_str("and ");
        e.attach_pasted_image("image/png", "BBBB".into());
        let (text, images) = (e.expanded(), e.inline_images());
        let mut back = Editor::default();
        back.insert_str("typed since");
        back.put_back(&text, images.clone());
        assert_eq!(back.expanded(), format!("{text}\ntyped since"));
        assert_eq!(back.inline_images(), images);
        back.undo();
        assert_eq!(back.text(), "typed since", "one undo step");
    }
}
