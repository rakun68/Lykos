use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::buffer::{Attr, Buffer, Cell, Color, Scroll, Style};

/// The screen: the frame on it, and the bytes of the next one. One `write` per frame.
///
/// Inline (OpenCode's split footer, `mini/runtime.lifecycle.ts`): the frame is a footer on the screen's bottom
/// rows, and rows printed above it scroll up into the terminal's own scrollback, where they stay.
pub struct Terminal<W: Write> {
    out: W,
    front: Buffer,
    back: Buffer,
    bytes: Vec<u8>,
    /// The first frame, and the one after a resize, repaints every cell.
    full: bool,
    cursor: Option<(u16, u16)>,
    /// Inline: the screen's height, and the first row not yet printed on. The footer sits right under the printed
    /// rows until they reach the bottom; from then on it keeps to the bottom rows and printing scrolls.
    screen_h: Option<u16>,
    top: u16,
    /// What goes out ahead of the next frame: rows printed above the footer, a footer that moved.
    pending: Vec<u8>,
}

impl<W: Write> Terminal<W> {
    pub fn new(out: W, width: u16, height: u16) -> Terminal<W> {
        Terminal {
            out,
            front: Buffer::new(width, height),
            back: Buffer::new(width, height),
            bytes: Vec::with_capacity(64 * 1024),
            full: true,
            cursor: None,
            screen_h: None,
            top: 0,
            pending: Vec::new(),
        }
    }

    /// A footer `footer` rows tall on a screen `height` rows tall, from row `row` (the cursor's) down; the rows
    /// above are the shell's.
    pub fn inline(out: W, width: u16, height: u16, row: u16, footer: u16) -> Terminal<W> {
        let footer = footer.clamp(1, height.saturating_sub(1).max(1));
        let mut t = Terminal::new(out, width, footer);
        t.screen_h = Some(height);
        t.top = row.min(height.saturating_sub(1));
        t.make_room(footer);
        t
    }

    /// Scrolls up what is on screen until `rows` fit from `top` down.
    fn make_room(&mut self, rows: u16) {
        let h = self.screen_h.unwrap_or(rows);
        let over = (self.top + rows).saturating_sub(h);
        if over > 0 {
            push_move(&mut self.pending, 0, h.saturating_sub(1));
            self.pending.extend_from_slice(&b"\n".repeat(over as usize));
            self.top = self.top.saturating_sub(over);
        }
    }

    /// The frame's size; inline, the footer's.
    pub fn size(&self) -> (u16, u16) {
        (self.back.width, self.back.height)
    }

    /// The screen's size.
    pub fn screen(&self) -> (u16, u16) {
        (self.back.width, self.screen_h.unwrap_or(self.back.height))
    }

    fn origin(&self) -> u16 {
        if self.screen_h.is_some() {
            self.top
        } else {
            0
        }
    }

    pub fn resize(&mut self, width: u16, height: u16) {
        let Some(_) = self.screen_h else {
            self.front = Buffer::new(width, height);
            self.back = Buffer::new(width, height);
            self.full = true;
            return;
        };
        // The terminal reflowed what was on screen: the footer is cleared from where it now starts and drawn anew.
        self.screen_h = Some(height);
        let footer = self.back.height.min(height.saturating_sub(1).max(1));
        self.front = Buffer::new(width, footer);
        self.back = Buffer::new(width, footer);
        self.top = self.top.min(height.saturating_sub(footer));
        push_move(&mut self.pending, 0, self.top);
        self.pending.extend_from_slice(b"\x1b[J");
        self.full = true;
    }

    /// Inline: the footer's height. Taller, the rows above scroll up when it would not fit; shorter, it gives the
    /// rows back to what is printed next.
    pub fn set_footer(&mut self, rows: u16) {
        let Some(h) = self.screen_h else { return };
        let rows = rows.clamp(1, h.saturating_sub(1).max(1));
        if rows == self.back.height {
            return;
        }
        push_move(&mut self.pending, 0, self.top);
        self.pending.extend_from_slice(b"\x1b[J");
        self.make_room(rows);
        let w = self.back.width;
        self.front = Buffer::new(w, rows);
        self.back = Buffer::new(w, rows);
        self.full = true;
    }

    /// Inline: `rows` go above the footer, into the scrollback, once. They go out with the next frame.
    pub fn print_above(&mut self, rows: &Buffer) {
        let Some(h) = self.screen_h else { return };
        let footer = self.back.height;
        if rows.height == 0 || footer >= h {
            return;
        }
        push_move(&mut self.pending, 0, self.top);
        self.pending.extend_from_slice(b"\x1b[J");
        let mut y = 0;
        while y < rows.height {
            // Into the free rows under the last printed one; with none left, scroll up as many as fit above the
            // footer and write them in the gap.
            let free = h - footer - self.top;
            let n = (rows.height - y).min(if free > 0 { free } else { h - footer });
            self.top += n;
            self.make_room(footer);
            for i in 0..n {
                push_move(&mut self.pending, 0, self.top - n + i);
                push_row(&mut self.pending, rows, y + i);
            }
            y += n;
        }
        self.full = true;
    }

    /// Inline: clears the footer and leaves the cursor where it started, so what is printed next follows the rows
    /// printed above it.
    pub fn leave(&mut self) -> io::Result<()> {
        if self.screen_h.is_none() {
            return Ok(());
        }
        let mut bytes = std::mem::take(&mut self.pending);
        push_move(&mut bytes, 0, self.origin());
        bytes.extend_from_slice(b"\x1b[0m\x1b[J\x1b[?25h");
        self.out.write_all(&bytes)?;
        self.out.flush()
    }

    /// Repaint every cell on the next frame.
    pub fn invalidate(&mut self) {
        self.full = true;
    }

    /// Draw a frame: `paint` fills a cleared buffer and returns where the cursor goes (`None` hides it).
    /// Returns the number of bytes written; 0 when the frame equals the one on screen.
    pub fn draw(&mut self, paint: impl FnOnce(&mut Buffer) -> Option<(u16, u16)>) -> io::Result<usize> {
        self.back.clear();
        let cursor = paint(&mut self.back);
        self.bytes.clear();
        self.bytes.extend_from_slice(b"\x1b[?2026h\x1b[?25l");
        let origin = self.origin();
        let pending = !self.pending.is_empty();
        if pending {
            self.bytes.append(&mut self.pending);
        }
        if self.full {
            if self.screen_h.is_some() {
                push_move(&mut self.bytes, 0, origin);
                self.bytes.extend_from_slice(b"\x1b[0m\x1b[J");
            } else {
                self.bytes.extend_from_slice(b"\x1b[0m\x1b[2J");
            }
        }
        let scrolled = self.back.scroll.filter(|_| !self.full).is_some_and(|s| scroll(&mut self.front, s, origin, &mut self.bytes));
        let changed = diff(&self.front, &self.back, self.full, origin, &mut self.bytes);
        if !changed && !scrolled && !pending && cursor == self.cursor && !self.full {
            return Ok(0);
        }
        if let Some((x, y)) = cursor {
            push_move(&mut self.bytes, x, y + origin);
            self.bytes.extend_from_slice(b"\x1b[?25h");
        }
        self.bytes.extend_from_slice(b"\x1b[?2026l");
        self.out.write_all(&self.bytes)?;
        self.out.flush()?;
        std::mem::swap(&mut self.front, &mut self.back);
        self.full = false;
        self.cursor = cursor;
        Ok(self.bytes.len())
    }

    pub fn writer(&mut self) -> &mut W {
        &mut self.out
    }
}

/// Scrolls the screen's rows `s.top..s.top + s.rows` by `s.by` inside a scroll region (DECSTBM, then SU or SD),
/// and `front` with them: the rows that came in are blank, as the terminal leaves them. Returns whether a scroll
/// was emitted.
fn scroll(front: &mut Buffer, s: Scroll, origin: u16, out: &mut Vec<u8>) -> bool {
    let n = s.by.unsigned_abs() as usize;
    let (top, rows, w) = (s.top as usize, s.rows as usize, front.width as usize);
    if n == 0 || n >= rows || top + rows > front.height as usize {
        return false;
    }
    out.extend_from_slice(b"\x1b[0m\x1b[");
    push_num(out, (top + origin as usize + 1) as u32);
    out.push(b';');
    push_num(out, (top + rows + origin as usize) as u32);
    out.extend_from_slice(b"r\x1b[");
    push_num(out, n as u32);
    out.push(if s.by > 0 { b'S' } else { b'T' });
    out.extend_from_slice(b"\x1b[r");
    let region = &mut front.cells[top * w..(top + rows) * w];
    if s.by > 0 {
        region.rotate_left(n * w);
        region[(rows - n) * w..].fill(Cell::default());
    } else {
        region.rotate_right(n * w);
        region[..n * w].fill(Cell::default());
    }
    if front.has_clusters() {
        let start = top * w;
        let end = (top + rows) * w;
        let shift = n * w;
        let mut updated = std::collections::BTreeMap::new();
        for (idx, g) in std::mem::take(&mut front.clusters) {
            if idx < start || idx >= end {
                updated.insert(idx, g);
            } else if s.by > 0 {
                if idx >= start + shift {
                    updated.insert(idx - shift, g);
                }
            } else if idx + shift < end {
                updated.insert(idx + shift, g);
            }
        }
        front.clusters = updated;
    }
    true
}

/// One row of `rows`, every cell, as `diff` writes a changed one, then the attributes reset.
fn push_row(out: &mut Vec<u8>, rows: &Buffer, y: u16) {
    let w = rows.width as usize;
    let base = y as usize * w;
    let mut style: Option<Style> = None;
    let row = &rows.cells[base..base + w];
    for (x, cell) in row.iter().enumerate() {
        if cell.ch == '\0' {
            continue;
        }
        if style != Some(cell.style) {
            push_style(out, style, cell.style);
            style = Some(cell.style);
        }
        // As `diff` draws it: a symbol a terminal may draw one column wide gets the column after it cleared in its
        // style first, and the next cell goes by its column, so a printed row keeps the columns and colours it had in
        // the footer.
        let unsure = x + 1 < w && row[x + 1].ch == '\0' && (rows.cluster(base + x).is_some() || !sure_wide(cell.ch));
        let column = |out: &mut Vec<u8>, col: usize| {
            out.extend_from_slice(b"\x1b[");
            push_num(out, col as u32 + 1);
            out.push(b'G');
        };
        if unsure {
            column(out, x + 1);
            out.push(b' ');
            column(out, x);
        }
        push_char(out, rows, base + x, cell);
        if unsure {
            column(out, x + 2);
        }
    }
    out.extend_from_slice(b"\x1b[0m");
}

/// Append the escapes that turn `front` into `back`, drawn from screen row `origin`. Moves the cursor only where a
/// run of changes breaks, and sets attributes only where they differ from the cell before. Returns whether any
/// cell changed.
fn diff(front: &Buffer, back: &Buffer, full: bool, origin: u16, out: &mut Vec<u8>) -> bool {
    let mut changed = false;
    let mut style: Option<Style> = None;
    let mut at: Option<(u16, u16)> = None;
    let w = back.width as usize;
    let any_clusters = front.has_clusters() || back.has_clusters();
    for y in 0..back.height {
        let row = y as usize * w;
        let (b_row, f_row) = (&back.cells[row..row + w], &front.cells[row..row + w]);
        if !full && !any_clusters && b_row == f_row {
            continue;
        }
        let mut x = 0;
        while x < w {
            let cell = &b_row[x];
            if cell.ch == '\0' {
                x += 1;
                continue;
            }
            let idx = row + x;
            let wide = x + 1 < w && b_row[x + 1].ch == '\0';
            if !full
                && *cell == f_row[x]
                && (!any_clusters || back.cluster(idx) == front.cluster(idx))
                && !(wide && b_row[x + 1] != f_row[x + 1])
            {
                x += 1;
                continue;
            }
            changed = true;
            let x16 = x as u16;
            // A terminal may draw a symbol or an emoji (⚡, ⚠) one column wide where the buffer gave it two. The column
            // after it is cleared first, so one drawn narrow leaves no cell of the frame before; one drawn wide writes
            // over the space. The cell after it is placed with a move, never where the terminal's cursor happens to be.
            let unsure = wide && (back.cluster(idx).is_some() || !sure_wide(cell.ch));
            if unsure || at != Some((x16, y)) {
                push_move(out, x16 + u16::from(unsure), y + origin);
            }
            if style != Some(cell.style) {
                push_style(out, style, cell.style);
                style = Some(cell.style);
            }
            if unsure {
                out.push(b' ');
                push_move(out, x16, y + origin);
            }
            push_char(out, back, idx, cell);
            at = if unsure { None } else { Some((x16 + if wide { 2 } else { 1 }, y)) };
            x += 1;
        }
    }
    if changed {
        out.extend_from_slice(b"\x1b[0m");
    }
    changed
}

/// A wide character every terminal draws two columns wide: CJK, Hangul and the fullwidth forms. Others the buffer
/// counts as wide (symbols, emoji) differ between terminals and fonts.
fn sure_wide(ch: char) -> bool {
    matches!(ch as u32, 0x1100..=0x115F | 0x2E80..=0x303E | 0x3041..=0x33FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xA000..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6 | 0x20000..=0x3FFFD)
}

fn push_char(out: &mut Vec<u8>, buf: &Buffer, idx: usize, cell: &Cell) {
    if let Some(g) = buf.cluster(idx) {
        out.extend_from_slice(g.as_bytes());
        return;
    }
    let mut b = [0u8; 4];
    out.extend_from_slice(cell.ch.encode_utf8(&mut b).as_bytes());
}

fn push_num(out: &mut Vec<u8>, n: u32) {
    let mut buf = [0u8; 10];
    let mut i = buf.len();
    let mut n = n;
    loop {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend_from_slice(&buf[i..]);
}

fn push_move(out: &mut Vec<u8>, x: u16, y: u16) {
    out.extend_from_slice(b"\x1b[");
    push_num(out, y as u32 + 1);
    out.push(b';');
    push_num(out, x as u32 + 1);
    out.push(b'H');
}

/// Whether the terminal takes 24-bit colour; without it a colour goes as the nearest of the 256.
static TRUECOLOR: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn set_truecolor(on: bool) {
    TRUECOLOR.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// The nearest of the 256-colour palette's cube and grey ramp.
fn nearest_256(r: u8, g: u8, b: u8) -> u8 {
    let level = |v: u8| if v < 48 { 0 } else if v < 115 { 1 } else { (v - 35) / 40 };
    let value = |l: u8| if l == 0 { 0 } else { 55 + 40 * i32::from(l) };
    let far = |x: [i32; 3]| (x[0] - i32::from(r)).pow(2) + (x[1] - i32::from(g)).pow(2) + (x[2] - i32::from(b)).pow(2);
    let (cr, cg, cb) = (level(r), level(g), level(b));
    let mean = (i32::from(r) + i32::from(g) + i32::from(b)) / 3;
    let step = ((mean - 3) / 10).clamp(0, 23);
    let grey = 8 + 10 * step;
    if far([grey; 3]) < far([value(cr), value(cg), value(cb)]) { 232 + step as u8 } else { 16 + 36 * cr + 6 * cg + cb }
}

fn push_color(out: &mut Vec<u8>, color: Color, base: u32) {
    match color {
        Color::Reset => push_num(out, base + 9),
        Color::Indexed(i) => {
            push_num(out, base + 8);
            out.extend_from_slice(b";5;");
            push_num(out, i as u32);
        }
        Color::Rgb(r, g, b) if !TRUECOLOR.load(std::sync::atomic::Ordering::Relaxed) => push_color(out, Color::Indexed(nearest_256(r, g, b)), base),
        Color::Rgb(r, g, b) => {
            push_num(out, base + 8);
            out.extend_from_slice(b";2;");
            push_num(out, r as u32);
            out.push(b';');
            push_num(out, g as u32);
            out.push(b';');
            push_num(out, b as u32);
        }
    }
}

/// The escape that turns the attributes `from` into `style`: only what changed, unless an attribute is turned off,
/// which takes a reset and the whole style again. A colour change alone was a full reset and both colours, about
/// three times the bytes on a shimmer or a highlighted line (Neon's TUI gaps, F4).
fn push_style(out: &mut Vec<u8>, from: Option<Style>, style: Style) {
    if let Some(from) = from.filter(|f| f.attr.0 & !style.attr.0 == 0) {
        out.extend_from_slice(b"\x1b[");
        let start = out.len();
        let sep = |out: &mut Vec<u8>| {
            if out.len() > start {
                out.push(b';');
            }
        };
        for (attr, code) in [(Attr::BOLD, 1), (Attr::DIM, 2), (Attr::ITALIC, 3), (Attr::UNDERLINE, 4), (Attr::REVERSE, 7), (Attr::STRIKE, 9)] {
            if style.attr.has(attr) && !from.attr.has(attr) {
                sep(out);
                push_num(out, code);
            }
        }
        if style.fg != from.fg {
            sep(out);
            push_color(out, style.fg, 30);
        }
        if style.bg != from.bg {
            sep(out);
            push_color(out, style.bg, 40);
        }
        out.push(b'm');
        return;
    }
    out.extend_from_slice(b"\x1b[0");
    for (attr, code) in [(Attr::BOLD, 1), (Attr::DIM, 2), (Attr::ITALIC, 3), (Attr::UNDERLINE, 4), (Attr::REVERSE, 7), (Attr::STRIKE, 9)] {
        if style.attr.has(attr) {
            out.push(b';');
            push_num(out, code);
        }
    }
    if style.fg != Color::Reset {
        out.push(b';');
        push_color(out, style.fg, 30);
    }
    if style.bg != Color::Reset {
        out.push(b';');
        push_color(out, style.bg, 40);
    }
    out.push(b'm');
}

/// Raw mode and the alternate screen for as long as it lives; restored on drop, and on panic.
pub struct TerminalGuard;

/// Inline: no alternate screen and no mouse, so the terminal keeps its own scrollback and selection.
static INLINE: AtomicBool = AtomicBool::new(false);

impl TerminalGuard {
    pub fn enter() -> io::Result<TerminalGuard> {
        TerminalGuard::start()
    }

    /// Raw mode and bracketed paste on the screen as it is, for a [`Terminal::inline`] footer.
    pub fn enter_inline() -> io::Result<TerminalGuard> {
        INLINE.store(true, Ordering::SeqCst);
        TerminalGuard::start()
    }

    fn start() -> io::Result<TerminalGuard> {
        resume()?;
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            restore();
            hook(info);
        }));
        Ok(TerminalGuard)
    }
}

/// Raw mode, the alternate screen, bracketed paste and the mouse: what `enter` turns on, and `resume` turns back
/// on after `suspend` (the external editor runs in between).
pub fn resume() -> io::Result<()> {
    crossterm::terminal::enable_raw_mode()?;
    if INLINE.load(Ordering::SeqCst) {
        return crossterm::execute!(io::stdout(), crossterm::event::EnableBracketedPaste, crossterm::event::EnableFocusChange);
    }
    // Through crossterm, so Windows turns on its VT processing; every frame after is raw bytes.
    crossterm::execute!(
        io::stdout(),
        crossterm::terminal::EnterAlternateScreen,
        crossterm::event::EnableBracketedPaste,
        crossterm::event::EnableMouseCapture,
        crossterm::event::EnableFocusChange
    )
}

/// The terminal as it was before `enter`, while the guard still lives.
pub fn suspend() {
    restore();
}

fn restore() {
    let mut out = io::stdout();
    let _ = out.write_all(b"\x1b[0m\x1b[?25h");
    if INLINE.load(Ordering::SeqCst) {
        let _ = crossterm::execute!(out, crossterm::event::DisableFocusChange, crossterm::event::DisableBracketedPaste);
        let _ = crossterm::terminal::disable_raw_mode();
        return;
    }
    let _ = crossterm::execute!(
        out,
        crossterm::event::DisableFocusChange,
        crossterm::event::DisableMouseCapture,
        crossterm::event::DisableBracketedPaste,
        crossterm::terminal::LeaveAlternateScreen
    );
    let _ = crossterm::terminal::disable_raw_mode();
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello(t: &mut Terminal<Vec<u8>>, s: &str) -> usize {
        t.draw(|b| {
            b.text(0, 0, 10, s, Style::default());
            None
        })
        .unwrap()
    }

    /// Neon's TUI gaps, F4: a colour change sends that colour only; turning an attribute off resets.
    #[test]
    fn a_colour_has_a_nearest_of_the_256() {
        assert_eq!([nearest_256(255, 0, 0), nearest_256(0, 0, 0), nearest_256(255, 255, 255), nearest_256(128, 128, 128)], [196, 16, 231, 244]);
    }

    #[test]
    fn a_terminal_no_rows_tall_is_no_crash() {
        let mut t = Terminal::inline(Vec::new(), 10, 0, 3, 2);
        t.resize(10, 0);
    }

    #[test]
    fn a_style_change_sends_only_what_changed() {
        let red = Style { fg: Color::Rgb(255, 0, 0), bg: Color::Rgb(1, 2, 3), attr: Attr::BOLD };
        let mut out = Vec::new();
        push_style(&mut out, None, red);
        assert_eq!(out, b"\x1b[0;1;38;2;255;0;0;48;2;1;2;3m");
        out.clear();
        push_style(&mut out, Some(red), Style { fg: Color::Indexed(4), ..red });
        assert_eq!(out, b"\x1b[38;5;4m", "only the foreground changed");
        out.clear();
        push_style(&mut out, Some(red), Style { attr: Attr(Attr::BOLD.0 | Attr::ITALIC.0), bg: Color::Reset, ..red });
        assert_eq!(out, b"\x1b[3;49m", "an added attribute and a colour back to the default");
        out.clear();
        push_style(&mut out, Some(red), Style { attr: Attr::NONE, ..red });
        assert_eq!(out, b"\x1b[0;38;2;255;0;0;48;2;1;2;3m", "bold turned off takes a reset");
    }

    #[test]
    fn an_unchanged_frame_writes_nothing() {
        let mut t = Terminal::new(Vec::new(), 10, 2);
        assert!(hello(&mut t, "hello") > 0);
        assert_eq!(hello(&mut t, "hello"), 0);
    }

    #[test]
    fn inline_the_footer_draws_on_the_bottom_rows_and_printed_rows_scroll_up_above_it() {
        // The shell's prompt was on row 2 of 5: the footer goes under it, and nothing scrolls yet.
        let mut t = Terminal::inline(Vec::new(), 4, 5, 1, 2);
        hello(&mut t, "ab");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        assert!(s.starts_with("\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0m\x1b[J"), "{s:?}");
        assert!(s.contains("\x1b[2;1H\x1b[0mab"), "{s:?}");
        let mut rows = Buffer::new(4, 2);
        rows.text(0, 0, 4, "one", Style::default());
        rows.text(0, 1, 4, "two", Style::default());
        t.print_above(&rows);
        hello(&mut t, "ab");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        // Two free rows: the footer clears, the rows go where it was, and it moves down under them.
        assert!(s.starts_with("\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[J\x1b[2;1H\x1b[0mone \x1b[0m\x1b[3;1H\x1b[0mtwo \x1b[0m"), "{s:?}");
        assert!(s.contains("\x1b[4;1H\x1b[0mab"), "the footer is on the bottom rows now: {s:?}");
        t.print_above(&rows);
        hello(&mut t, "ab");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        // None free: scroll two at the bottom, write them in the gap.
        assert!(s.starts_with("\x1b[?2026h\x1b[?25l\x1b[4;1H\x1b[J\x1b[5;1H\n\n\x1b[2;1H\x1b[0mone \x1b[0m\x1b[3;1H\x1b[0mtwo \x1b[0m"), "{s:?}");
        // More rows than fit above the footer go up in turns.
        t.print_above(&Buffer::new(4, 7));
        assert_eq!(String::from_utf8_lossy(&t.pending).matches("\x1b[5;1H").count(), 3, "3 + 3 + 1");
        hello(&mut t, "ab");
        t.writer().clear();
        t.set_footer(3);
        hello(&mut t, "ab");
        assert!(String::from_utf8(std::mem::take(t.writer())).unwrap().contains("\x1b[3;1H\x1b[0mab"), "a taller footer starts higher");
        t.set_footer(1);
        hello(&mut t, "ab");
        assert!(String::from_utf8(std::mem::take(t.writer())).unwrap().contains("\x1b[3;1H\x1b[0mab"), "a shorter one stays under the rows");
    }

    #[test]
    fn a_scroll_hint_moves_the_rows_in_place_and_writes_only_the_new_one() {
        let lines = ["a", "b", "c", "d"];
        let mut t = Terminal::new(Vec::new(), 4, 4);
        let frame = |t: &mut Terminal<Vec<u8>>, from: usize, by: Option<i32>| {
            t.draw(|b| {
                for y in 0..3 {
                    b.text(0, y, 4, lines[from + y as usize], Style::default());
                }
                b.scroll = by.map(|by| Scroll { top: 0, rows: 3, by });
                None
            })
            .unwrap();
            String::from_utf8(std::mem::take(t.writer())).unwrap()
        };
        frame(&mut t, 0, None);
        let s = frame(&mut t, 1, Some(1));
        assert_eq!(s, "\x1b[?2026h\x1b[?25l\x1b[0m\x1b[1;3r\x1b[1S\x1b[r\x1b[3;1H\x1b[0md\x1b[0m\x1b[?2026l", "{s:?}");
        let s = frame(&mut t, 0, Some(-1));
        assert!(s.contains("\x1b[1T") && s.contains("\x1b[1;1H\x1b[0ma") && !s.contains('b'), "{s:?}");
    }

    /// A terminal that draws every character one column wide: what row 0 shows after `bytes`.
    fn narrow_screen(bytes: &str, row: &mut Vec<char>) {
        let mut chars = bytes.chars();
        let (mut line, mut col) = (0usize, 0usize);
        while let Some(c) = chars.next() {
            if c == '\x1b' {
                let mut seq = String::new();
                for d in chars.by_ref() {
                    seq.push(d);
                    if d.is_ascii_alphabetic() && d != '[' {
                        break;
                    }
                }
                if let Some(pos) = seq.strip_prefix('[').and_then(|p| p.strip_suffix('H')) {
                    let mut at = pos.split(';').map(|x| x.parse::<usize>().unwrap_or(1) - 1);
                    (line, col) = (at.next().unwrap_or(0), at.next().unwrap_or(0));
                }
                if let Some(n) = seq.strip_prefix('[').and_then(|p| p.strip_suffix('G')) {
                    col = n.parse::<usize>().unwrap_or(1) - 1;
                }
                continue;
            }
            if line == 0 {
                row[col] = c;
            }
            col += 1;
        }
    }

    #[test]
    fn a_symbol_drawn_one_column_wide_over_an_older_frame_leaves_none_of_it_beside_it() {
        let mut t = Terminal::new(Vec::new(), 10, 2);
        let mut row = vec![' '; 10];
        hello(&mut t, "hello");
        narrow_screen(&String::from_utf8(std::mem::take(t.writer())).unwrap(), &mut row);
        hello(&mut t, "⚡ok");
        narrow_screen(&String::from_utf8(std::mem::take(t.writer())).unwrap(), &mut row);
        assert_eq!(row.iter().collect::<String>(), "⚡ ok      ", "the e of hello is not left beside ⚡");
    }

    #[test]
    fn a_row_printed_into_the_scrollback_keeps_its_columns_after_a_symbol_drawn_narrow() {
        let mut t = Terminal::inline(Vec::new(), 10, 5, 0, 1);
        hello(&mut t, "x");
        std::mem::take(t.writer());
        let mut rows = Buffer::new(10, 1);
        rows.text(0, 0, 10, "⚡ok", Style::default());
        t.print_above(&rows);
        hello(&mut t, "x");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        let mut row = vec![' '; 10];
        narrow_screen(&s, &mut row);
        assert_eq!(row.iter().collect::<String>(), "⚡ ok      ", "o is in column 3, as the live frame put it: {s:?}");
        // The column after the symbol takes the row's colours, as in the footer, whichever width it is drawn.
        let mut lit = Buffer::new(4, 1);
        lit.text(0, 0, 4, "⚡ok", Style { bg: Color::Indexed(4), ..Style::default() });
        let mut out = Vec::new();
        push_row(&mut out, &lit, 0);
        let out = String::from_utf8(out).unwrap();
        assert!(out.contains("\x1b[2G \x1b[1G⚡\x1b[3Gok"), "{out:?}");
        let mut cjk = Buffer::new(10, 1);
        cjk.text(0, 0, 10, "中ok", Style::default());
        let mut out = Vec::new();
        push_row(&mut out, &cjk, 0);
        assert!(String::from_utf8(out).unwrap().contains("中ok"), "every terminal draws CJK two columns wide: no move");
    }

    #[test]
    fn the_cell_after_a_symbol_drawn_wide_is_placed_with_a_move_and_after_cjk_is_not() {
        let mut t = Terminal::new(Vec::new(), 10, 2);
        hello(&mut t, "⚡ok");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        assert!(s.contains("\x1b[1;2H\x1b[0m \x1b[1;1H⚡\x1b[1;3Hok"), "a terminal that drew ⚡ one column wide still puts o in column 3: {s:?}");
        let mut t = Terminal::new(Vec::new(), 10, 2);
        hello(&mut t, "中ok");
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        assert!(s.contains("中ok"), "{s:?}");
    }

    #[test]
    fn a_one_cell_change_writes_one_move_and_one_cell() {
        let mut t = Terminal::new(Vec::new(), 10, 2);
        hello(&mut t, "hello");
        t.writer().clear();
        hello(&mut t, "hallo");
        let s = String::from_utf8(t.writer().clone()).unwrap();
        assert_eq!(s, "\x1b[?2026h\x1b[?25l\x1b[1;2H\x1b[0ma\x1b[0m\x1b[?2026l");
    }

    /// Minimal VT emulator supporting CUP, ED(2), DECSTBM, SU and SD.
    fn emulate(bytes: &str, screen: &mut [Vec<char>]) {
        let (h, w) = (screen.len(), screen[0].len());
        let (mut line, mut col) = (0usize, 0usize);
        let (mut r_top, mut r_bot) = (0usize, h);
        let mut chars = bytes.chars();
        while let Some(c) = chars.next() {
            if c == '\x1b' {
                let mut seq = String::new();
                for d in chars.by_ref() {
                    seq.push(d);
                    if d.is_ascii_alphabetic() && d != '[' {
                        break;
                    }
                }
                if let Some(rest) = seq.strip_prefix('[') {
                    let (body, cmd) = rest.split_at(rest.len().saturating_sub(1));
                    match cmd {
                        "H" => {
                            let mut at = body.split(';').map(|x| x.parse::<usize>().unwrap_or(1).saturating_sub(1));
                            (line, col) = (at.next().unwrap_or(0), at.next().unwrap_or(0));
                        }
                        "J" if body == "2" => {
                            for row in screen.iter_mut() {
                                row.fill(' ');
                            }
                        }
                        "r" => {
                            if body.is_empty() {
                                (r_top, r_bot) = (0, h);
                            } else {
                                let mut at = body.split(';').map(|x| x.parse::<usize>().unwrap_or(1));
                                r_top = at.next().unwrap_or(1).saturating_sub(1);
                                r_bot = at.next().unwrap_or(h).min(h);
                            }
                            (line, col) = (0, 0);
                        }
                        "S" => {
                            let n = body.parse::<usize>().unwrap_or(1).min(r_bot - r_top);
                            screen[r_top..r_bot].rotate_left(n);
                            for row in &mut screen[r_bot - n..r_bot] {
                                row.fill(' ');
                            }
                        }
                        "T" => {
                            let n = body.parse::<usize>().unwrap_or(1).min(r_bot - r_top);
                            screen[r_top..r_bot].rotate_right(n);
                            for row in &mut screen[r_top..r_top + n] {
                                row.fill(' ');
                            }
                        }
                        _ => {}
                    }
                }
                continue;
            }
            if line < h && col < w {
                screen[line][col] = c;
            }
            col += 1;
        }
    }

    #[test]
    fn a_scroll_into_blank_rows_writes_the_scroll_escape() {
        let mut t = Terminal::new(Vec::new(), 4, 3);
        let draw_rows = |t: &mut Terminal<Vec<u8>>, rows: [&str; 3], by: Option<i32>| {
            let n = t
                .draw(|b| {
                    for (y, s) in rows.iter().enumerate() {
                        b.text(0, y as u16, 4, s, Style::default());
                    }
                    b.scroll = by.map(|by| Scroll { top: 0, rows: 3, by });
                    None
                })
                .unwrap();
            (n, String::from_utf8(std::mem::take(t.writer())).unwrap())
        };
        draw_rows(&mut t, ["a", "b", "c"], None);
        let (n, s) = draw_rows(&mut t, ["b", "c", ""], Some(1));
        assert!(n > 0, "scroll into blank rows must write the scroll escape");
        assert_eq!(s, "\x1b[?2026h\x1b[?25l\x1b[0m\x1b[1;3r\x1b[1S\x1b[r\x1b[?2026l");
    }

    #[test]
    fn scrolling_into_a_blank_row_and_back_leaves_the_screen_intact() {
        let mut t = Terminal::new(Vec::new(), 4, 3);
        let mut screen = vec![vec![' '; 4]; 3];
        let rows = |screen: &[Vec<char>]| -> Vec<String> {
            screen.iter().map(|r| r.iter().collect::<String>().trim_end().to_string()).collect()
        };
        let mut step = |lines: [&str; 3], by: Option<i32>| -> Vec<String> {
            t.draw(|b| {
                for (y, s) in lines.iter().enumerate() {
                    b.text(0, y as u16, 4, s, Style::default());
                }
                b.scroll = by.map(|by| Scroll { top: 0, rows: 3, by });
                None
            })
            .unwrap();
            let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
            emulate(&s, &mut screen);
            rows(&screen)
        };
        step(["a", "b", "c"], None);
        let after_down = step(["b", "c", ""], Some(1));
        let after_up = step(["a", "b", "c"], Some(-1));
        assert_eq!(after_up, ["a", "b", "c"]);
        assert_eq!(after_down, ["b", "c", ""]);
    }

    #[test]
    fn a_frame_with_only_pending_bytes_writes_them() {
        let mut t = Terminal::inline(Vec::new(), 4, 5, 1, 2);
        hello(&mut t, "ab");
        t.writer().clear();
        t.pending.extend_from_slice(b"\x1b[1;1Hnote");
        let n = hello(&mut t, "ab");
        assert!(n > 0, "pending bytes must be flushed even when the footer cells are unchanged");
        assert!(t.pending.is_empty());
        let s = String::from_utf8(std::mem::take(t.writer())).unwrap();
        assert_eq!(s, "\x1b[?2026h\x1b[?25l\x1b[1;1Hnote\x1b[?2026l");
    }

    #[test]
    fn grapheme_clusters_keep_combining_marks_and_draw_emoji_as_one_wide_cell() {
        for (sample, want_cols) in [
            ("e\u{301}", 1u16),
            ("❤\u{fe0f}", 2),
            ("👨\u{200d}👩\u{200d}👧", 2),
            ("👍🏽", 2),
            ("🇻🇳", 2),
        ] {
            let mut b = Buffer::new(20, 1);
            let cols = b.text(0, 0, 20, sample, Style::default());
            assert_eq!(cols, want_cols, "columns for {sample:?}");
            if want_cols == 2 {
                assert_eq!(b.get(1, 0).ch, '\0', "continuation cell for {sample:?}");
            }
            let mut t = Terminal::new(Vec::new(), 20, 1);
            t.draw(|buf| {
                buf.text(0, 0, 20, sample, Style::default());
                None
            })
            .unwrap();
            let out = String::from_utf8(std::mem::take(t.writer())).unwrap();
            assert!(out.contains(sample), "terminal output must contain {sample:?}, got {out:?}");
        }
    }
}
