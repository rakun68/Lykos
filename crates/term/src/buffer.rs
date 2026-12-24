use std::collections::BTreeMap;

use unicode_segmentation::UnicodeSegmentation;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Display width of one grapheme cluster in terminal columns (0, 1, or 2).
/// Control clusters have width 0 so they are skipped by the buffer and counted as 0 by wrapping and hit-testing.
#[inline]
pub fn grapheme_width(g: &str) -> usize {
    let mut chars = g.chars();
    let Some(first) = chars.next() else { return 0 };
    if chars.next().is_none() {
        if first.is_ascii() {
            return usize::from(!first.is_ascii_control());
        }
        return first.width().unwrap_or(0);
    }
    if first.is_control() {
        return 0;
    }
    UnicodeWidthStr::width(g).min(2)
}

/// Display width of `s` in terminal columns, matching [`Buffer::text`] exactly.
#[inline]
pub fn display_width(s: &str) -> usize {
    if s.is_ascii() {
        return s.bytes().filter(|b| !b.is_ascii_control()).count();
    }
    s.graphemes(true).map(grapheme_width).sum()
}

/// A colour: the terminal's default, one of the 256 indexed colours, or 24-bit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Color {
    #[default]
    Reset,
    Indexed(u8),
    Rgb(u8, u8, u8),
}

/// Text attributes, as bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Attr(pub u8);

impl Attr {
    pub const NONE: Attr = Attr(0);
    pub const BOLD: Attr = Attr(1);
    pub const DIM: Attr = Attr(2);
    pub const ITALIC: Attr = Attr(4);
    pub const UNDERLINE: Attr = Attr(8);
    pub const REVERSE: Attr = Attr(16);
    pub const STRIKE: Attr = Attr(32);

    pub const fn with(self, other: Attr) -> Attr {
        Attr(self.0 | other.0)
    }

    pub const fn has(self, other: Attr) -> bool {
        self.0 & other.0 == other.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Style {
    pub fg: Color,
    pub bg: Color,
    pub attr: Attr,
}

impl Style {
    pub const fn fg(fg: Color) -> Style {
        Style { fg, bg: Color::Reset, attr: Attr::NONE }
    }

    pub const fn bold(self) -> Style {
        Style { attr: self.attr.with(Attr::BOLD), ..self }
    }

    pub const fn dim(self) -> Style {
        Style { attr: self.attr.with(Attr::DIM), ..self }
    }

    pub const fn on(self, bg: Color) -> Style {
        Style { bg, ..self }
    }
}

/// One screen cell. `ch == '\0'` marks the right half of a wide character, which the terminal draws itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cell {
    pub ch: char,
    pub style: Style,
}

impl Default for Cell {
    fn default() -> Self {
        Cell { ch: ' ', style: Style::default() }
    }
}

/// A frame: `width * height` cells, row by row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Buffer {
    pub width: u16,
    pub height: u16,
    pub cells: Vec<Cell>,
    /// Multi-codepoint grapheme clusters (combining marks, VS16, ZWJ/skin-tone emoji), keyed by cell index.
    /// Empty for frames with only single-codepoint cells, keeping `Cell` small and `Copy`.
    pub(crate) clusters: BTreeMap<usize, Box<str>>,
    /// A hint from the painter: rows `top..top + rows` show what the frame before showed `by` rows lower (up when
    /// positive). The terminal scrolls them in place and writes only what then differs.
    pub scroll: Option<Scroll>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scroll {
    pub top: u16,
    pub rows: u16,
    pub by: i32,
}

impl Buffer {
    pub fn new(width: u16, height: u16) -> Buffer {
        Buffer { width, height, cells: vec![Cell::default(); width as usize * height as usize], clusters: BTreeMap::new(), scroll: None }
    }

    pub fn clear(&mut self) {
        self.cells.fill(Cell::default());
        self.clusters.clear();
        self.scroll = None;
    }

    /// Copies `src` into this buffer's top-left corner, its grapheme clusters with its cells: a cell alone holds only
    /// a cluster's first code point.
    pub fn copy_left(&mut self, src: &Buffer) {
        let (bw, lw) = (self.width as usize, (src.width as usize).min(self.width as usize));
        let rows = src.height.min(self.height) as usize;
        for y in 0..rows {
            let from = y * src.width as usize;
            self.cells[y * bw..y * bw + lw].copy_from_slice(&src.cells[from..from + lw]);
        }
        if !self.clusters.is_empty() {
            self.clusters.retain(|&i, _| i / bw >= rows || i % bw >= lw);
        }
        for (&i, g) in &src.clusters {
            let (y, x) = (i / src.width as usize, i % src.width as usize);
            if y < rows && x < lw {
                self.clusters.insert(y * bw + x, g.clone());
            }
        }
    }

    #[inline]
    fn index(&self, x: u16, y: u16) -> usize {
        y as usize * self.width as usize + x as usize
    }

    #[inline]
    pub(crate) fn has_clusters(&self) -> bool {
        !self.clusters.is_empty()
    }

    #[inline]
    pub(crate) fn cluster(&self, idx: usize) -> Option<&str> {
        if self.clusters.is_empty() {
            None
        } else {
            self.clusters.get(&idx).map(|s| &**s)
        }
    }

    pub fn get(&self, x: u16, y: u16) -> &Cell {
        &self.cells[self.index(x, y)]
    }

    pub fn set(&mut self, x: u16, y: u16, cell: Cell) {
        if x < self.width && y < self.height {
            let i = self.index(x, y);
            if self.cells[i].ch != cell.ch {
                if !self.clusters.is_empty() {
                    self.clusters.remove(&i);
                }
                self.cut(x, x + 1, y);
            }
            self.cells[i] = cell;
        }
    }

    /// Columns `from..to` of row `y` are about to be written: a wide character half inside them would leave its other
    /// half behind, which the terminal draws over what is written or shifts the row by. That half becomes a space.
    #[inline]
    fn cut(&mut self, from: u16, to: u16, y: u16) {
        let (a, b) = (self.index(from, y), self.index(to, y));
        if from > 0 && from < self.width && self.cells[a].ch == '\0' {
            self.cells[a - 1].ch = ' ';
            if !self.clusters.is_empty() {
                self.clusters.remove(&(a - 1));
            }
        }
        if to < self.width && self.cells[b].ch == '\0' {
            self.cells[b].ch = ' ';
        }
    }

    /// Fill a rectangle's background with `style`.
    pub fn fill(&mut self, x: u16, y: u16, w: u16, h: u16, style: Style) {
        let has_clusters = !self.clusters.is_empty();
        for row in y..y.saturating_add(h).min(self.height) {
            if w > 0 {
                self.cut(x, x.saturating_add(w).min(self.width), row);
            }
            for col in x..x.saturating_add(w).min(self.width) {
                let i = self.index(col, row);
                if has_clusters {
                    self.clusters.remove(&i);
                }
                self.cells[i] = Cell { ch: ' ', style };
            }
        }
    }

    /// Write `text` from `(x, y)`, clipped at `x + max` columns. Returns the column after the last cell written.
    /// Control characters are skipped; each grapheme cluster is one cell group, and a wide cluster that would not fit
    /// is not drawn.
    pub fn text(&mut self, x: u16, y: u16, max: u16, text: &str, style: Style) -> u16 {
        if y >= self.height {
            return x;
        }
        let end = x.saturating_add(max).min(self.width);
        let mut col = x;
        // The first cell's other half, before the cell says no more what it was; the last one's, once it is known.
        if x < end && !text.is_empty() && self.cells[self.index(x, y)].ch == '\0' {
            self.cut(x, self.width, y);
        }
        if text.is_ascii() {
            let has_clusters = !self.clusters.is_empty();
            for b in text.bytes() {
                if b.is_ascii_control() {
                    continue;
                }
                if col >= end {
                    break;
                }
                let i = self.index(col, y);
                if has_clusters {
                    self.clusters.remove(&i);
                }
                self.cells[i] = Cell { ch: b as char, style };
                col += 1;
            }
            self.cut_after(x, col, y);
            return col;
        }
        for g in text.graphemes(true) {
            let w = grapheme_width(g) as u16;
            if w == 0 {
                continue;
            }
            if col + w > end {
                break;
            }
            let first = g.chars().next().unwrap();
            let i = self.index(col, y);
            self.cells[i] = Cell { ch: first, style };
            if g.len() > first.len_utf8() {
                self.clusters.insert(i, g.into());
            } else if !self.clusters.is_empty() {
                self.clusters.remove(&i);
            }
            if w == 2 {
                let i1 = i + 1;
                if !self.clusters.is_empty() {
                    self.clusters.remove(&i1);
                }
                self.cells[i1] = Cell { ch: '\0', style };
            }
            col += w;
        }
        self.cut_after(x, col, y);
        col
    }

    /// What was written from `x` ended before column `col`: a second half left there has lost its first.
    #[inline]
    fn cut_after(&mut self, x: u16, col: u16, y: u16) {
        if col > x && col < self.width {
            let i = self.index(col, y);
            if self.cells[i].ch == '\0' {
                self.cells[i].ch = ' ';
            }
        }
    }

    /// A box border with rounded corners.
    pub fn border(&mut self, x: u16, y: u16, w: u16, h: u16, style: Style) {
        if w < 2 || h < 2 {
            return;
        }
        let (r, b) = (x + w - 1, y + h - 1);
        for col in x + 1..r {
            self.set(col, y, Cell { ch: '─', style });
            self.set(col, b, Cell { ch: '─', style });
        }
        for row in y + 1..b {
            self.set(x, row, Cell { ch: '│', style });
            self.set(r, row, Cell { ch: '│', style });
        }
        self.set(x, y, Cell { ch: '╭', style });
        self.set(r, y, Cell { ch: '╮', style });
        self.set(x, b, Cell { ch: '╰', style });
        self.set(r, b, Cell { ch: '╯', style });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wide_characters_take_two_cells_and_are_clipped_whole() {
        let mut b = Buffer::new(5, 1);
        let end = b.text(0, 0, 5, "a漢字", Style::default());
        assert_eq!(end, 5);
        assert_eq!(b.get(1, 0).ch, '漢');
        assert_eq!(b.get(2, 0).ch, '\0');
        let mut c = Buffer::new(4, 1);
        assert_eq!(c.text(0, 0, 4, "a漢字", Style::default()), 3);
        assert_eq!(c.get(3, 0).ch, ' ');
    }

    #[test]
    fn copy_left_keeps_each_cluster_at_its_new_place() {
        let mut left = Buffer::new(4, 2);
        left.text(0, 1, 4, "e\u{301}x", Style::default());
        let mut screen = Buffer::new(10, 2);
        screen.text(0, 0, 10, "a\u{301}", Style::default()); // under the copy: must go
        screen.text(6, 1, 4, "o\u{308}", Style::default()); // right of it: must stay
        screen.copy_left(&left);
        assert_eq!(screen.cluster(10), Some("e\u{301}"), "row 1, column 0 on the wider screen");
        assert_eq!(screen.cluster(0), None);
        assert_eq!(screen.cluster(16), Some("o\u{308}"));
        assert_eq!(screen.get(1, 1).ch, 'x');
    }

    #[test]
    fn covering_half_a_wide_character_blanks_the_other_half() {
        let row = |b: &Buffer| b.cells.iter().map(|c| c.ch).collect::<String>();
        let wide = || {
            let mut b = Buffer::new(6, 1);
            b.text(0, 0, 6, "漢字漢", Style::default());
            b
        };
        let mut b = wide();
        b.text(1, 0, 2, "ab", Style::default());
        assert_eq!(row(&b), " ab 漢\0");
        let mut b = wide();
        b.fill(1, 0, 2, 1, Style::default());
        assert_eq!(row(&b), "    漢\0");
        let mut b = wide();
        b.set(2, 0, Cell { ch: '│', style: Style::default() });
        assert_eq!(row(&b), "漢\0│ 漢\0");
        let mut b = wide();
        b.text(1, 0, 4, "é漢", Style::default());
        assert_eq!(row(&b), " é漢\0漢\0");
    }
}
