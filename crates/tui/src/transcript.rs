//! The transcript laid out as rows, as OpenCode's session screen at `4332e24` lays it out:
//! `routes/session/grouping/session.ts` (which parts group), `group-view.tsx` and `activity-summary.ts` (what a group
//! says), `message-parts.tsx` (thinking) and `context/thinking.ts` (a thought's title).
//!
//! Low verbosity, the default, folds each run of tool calls and thoughts between answers into one line,
//! "3 commands, 1 edit, 2 thoughts, 4 reads". Medium and high leave them out, grouping only adjacent thoughts
//! (while thinking is hidden) and adjacent reads and searches (while grouping is on); high opens those. A click on a
//! group's line opens or closes it.
//!
//! A block that can no longer change (nothing in it runs, and something came after it) is laid out once and kept,
//! and the settled run from the first item is shared from frame to frame, so a frame lays out only what is new.
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use lykos_client::{Item, Session, SessionStatus, ToolState};
use lykos_term::{display_width, Attr, Style};
use unicode_segmentation::UnicodeSegmentation;

use crate::markdown::{self, Span};
use crate::theme::{self, c};
use crate::wrap::{wrap, wrap_marked};

pub const SPINNER: [char; 10] = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/// What shows in place of "Thinking" while the model works: a famous city as a verb, at most four a country, one a
/// turn, the same wherever it shows.
pub const BUSY_WORDS: [&str; 102] = [
    "New Yorking", "Los Angelesing", "Chicagoing", "San Franciscoing", "Torontoing", "Vancouvering", "Montrealing",
    "Mexico Citying", "Guadalajaraing", "Rio de Janeiroing", "Sao Pauloing", "Buenos Airesing", "Limaing",
    "Santiagoing", "Bogotaing", "Havanaing", "Londoning", "Edinburghing", "Manchestering", "Liverpooling",
    "Dublining", "Parising", "Marseilleing", "Lyoning", "Niceing", "Madriding", "Barcelonaing", "Sevilleing",
    "Valenciaing", "Lisboning", "Portoing", "Romeing", "Milaning", "Veniceing", "Florenceing", "Berlining",
    "Muniching", "Hamburging", "Frankfurting", "Amsterdaming", "Brusselsing", "Zuriching", "Genevaing", "Viennaing",
    "Salzburging", "Pragueing", "Budapesting", "Warsawing", "Krakowing", "Athensing", "Istanbuling", "Moscowing",
    "Saint Petersburging", "Stockholming", "Osloing", "Copenhagening", "Helsinkiing", "Reykjaviking", "Cairoing",
    "Alexandriaing", "Marrakeshing", "Casablancaing", "Cape Towning", "Johannesburging", "Nairobiing", "Lagosing",
    "Dubaiing", "Abu Dhabiing", "Dohaing", "Tel Aviving", "Mumbaiing", "Delhiing", "Bangaloreing", "Kolkataing",
    "Bangkoking", "Chiang Maiing", "Ha Noiing", "Saigoning", "Da Nanging", "Hoi Aning", "Singaporeing",
    "Kuala Lumpuring", "Jakartaing", "Manilaing", "Beijinging", "Shanghaiing", "Hong Konging", "Guangzhouing",
    "Taipeiing", "Seouling", "Busaning", "Tokyoing", "Kyotoing", "Osakaing", "Sapporoing", "Sydneying",
    "Melbourneing", "Brisbaneing", "Perthing", "Aucklanding", "Wellingtoning", "Kathmanduing",
];

/// `text` with a band of light sweeping across it, one column a tick: the letters it passes brighten from `base` toward
/// `light`, and each dot lifts (`.` `·` `˙`) as the band crosses it. With animations off it is `text` in `base`.
pub fn shimmer(text: &str, tick: u64, base: Style, light: lykos_term::Color, animate: bool) -> Vec<Span> {
    if !animate {
        return vec![Span { text: text.to_string(), style: base, link: None }];
    }
    const REACH: i64 = 3;
    let n = text.chars().count() as i64;
    let pos = (tick as i64).rem_euclid(n + 2 * REACH + 4) - REACH;
    text.chars()
        .enumerate()
        .map(|(i, ch)| {
            let d = (i as i64 - pos).abs();
            let t = (1.0 - d as f32 / REACH as f32).max(0.0);
            let ch = match (ch, d) {
                ('.', 0) => '˙',
                ('.', 1) => '·',
                (ch, _) => ch,
            };
            Span { text: ch.to_string(), style: Style { fg: theme::mix(base.fg, light, t), ..base }, link: None }
        })
        .collect()
}

/// The word for the `turn`-th prompt of a session.
pub fn busy_word(turn: usize) -> &'static str {
    BUSY_WORDS[turn.wrapping_mul(2_654_435_761) % BUSY_WORDS.len()]
}

/// What a running session waits on: any running tool in the current turn (including parallel ones), an open
/// thought, an open reply, or the model.
pub fn phase(session: &Session) -> String {
    if session.is_compacting() {
        return "compacting".into();
    }
    for item in session.items.iter().rev() {
        match item {
            Item::Tool { state: ToolState::Running, name, children, .. } => {
                let name = children.iter().rev().find(|c| c.state == ToolState::Running).map_or(name, |c| &c.name);
                return format!("running {name}");
            }
            Item::User(_) => break,
            _ => {}
        }
    }
    if session.is_thinking() {
        return "thinking".into();
    }
    if session.is_writing() {
        return "writing".into();
    }
    "waiting for the model".into()
}

/// Which prompt of the session item `i` answers: the user messages up to it.
pub fn turn_of(items: &[Item], i: usize) -> usize {
    items.iter().take(i + 1).filter(|x| matches!(x, Item::User(_))).count()
}

/// `session.verbosity`: low, medium or high, low by default (`grouping/session.ts` `defaultVerbosity`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Verbosity {
    #[default]
    Low,
    Medium,
    High,
}

impl Verbosity {
    pub fn name(self) -> &'static str {
        match self {
            Verbosity::Low => "low",
            Verbosity::Medium => "medium",
            Verbosity::High => "high",
        }
    }

    pub fn parse(s: &str) -> Option<Verbosity> {
        [Verbosity::Low, Verbosity::Medium, Verbosity::High].into_iter().find(|v| v.name() == s)
    }

    pub fn next(self) -> Verbosity {
        match self {
            Verbosity::Low => Verbosity::Medium,
            Verbosity::Medium => Verbosity::High,
            Verbosity::High => Verbosity::Low,
        }
    }

    pub fn prev(self) -> Verbosity {
        self.next().next()
    }
}

/// What the transcript toggles set.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Look {
    /// `session.thinking` "show": every thought in full. "hide" (the default) folds them.
    pub show_thinking: bool,
    /// `session.grouping` "auto" (the default): adjacent reads and searches fold into one line.
    pub grouping: bool,
    pub verbosity: Verbosity,
    pub animations: bool,
}

impl Default for Look {
    fn default() -> Look {
        Look { show_thinking: false, grouping: true, verbosity: Verbosity::Low, animations: true }
    }
}

/// Collapsed shell output lines, as Claude Code shows.
const SHELL_COLLAPSED_LINES: usize = 3;
/// Collapsed inline diff lines, as Claude Code shows.
const DIFF_COLLAPSED_LINES: usize = 10;
/// Collapsed error output lines, as Claude Code shows.
const ERROR_COLLAPSED_LINES: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Activity,
    Exploration,
    Reasoning,
    Codemode,
    Compaction,
    Tool,
}

/// A group, by its first item and kind: what a click opens and closes.
pub type GroupId = (usize, Kind);

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub indent: u16,
    pub text: String,
    pub style: Style,
    pub bar: Option<Style>,
    pub bg: Option<Style>,
    /// Columns skipped on the left before painting `bg` (0 fills from the row's left edge).
    pub bg_inset: u16,
    /// An answer's rows: its markdown drawn (`markdown.rs`); `text` is then what they say, for a copy.
    pub spans: Vec<Span>,
    /// What a copy does with it (`markdown::copy`).
    pub copy: u8,
}

impl Row {
    pub fn plain(indent: u16, text: String, style: Style) -> Row {
        Row { indent, text, style, bar: None, bg: None, bg_inset: 0, spans: Vec::new(), copy: 0 }
    }

    pub fn rich(indent: u16, mut spans: Vec<Span>) -> Row {
        let copy = markdown::take_marks(&mut spans);
        Row { indent, text: spans.iter().map(|s| s.text.as_str()).collect(), style: theme::text(), bar: None, bg: None, bg_inset: 0, spans, copy }
    }

    /// The link drawn `col` columns into the row, if one is.
    pub fn link_at(&self, col: usize) -> Option<&str> {
        let mut at = self.indent as usize;
        for s in &self.spans {
            let w = lykos_term::display_width(&s.text);
            if (at..at + w).contains(&col) {
                return s.link.as_deref();
            }
            at += w;
        }
        None
    }

    pub fn blank() -> Row {
        Row::plain(0, String::new(), Style::default())
    }
}

#[derive(Debug)]
enum Node {
    Leaf(usize),
    Group { kind: Kind, first: usize, last: usize, children: Vec<Node> },
}

impl Node {
    fn first(&self) -> usize {
        match self {
            Node::Leaf(i) => *i,
            Node::Group { first, .. } => *first,
        }
    }

    fn last(&self) -> usize {
        match self {
            Node::Leaf(i) => *i,
            Node::Group { last, .. } => *last,
        }
    }
}

/// `explorationTools`, in Lykos's tool names.
fn exploration(name: &str) -> bool {
    matches!(name, "read" | "grep" | "find" | "glob" | "search" | "web_fetch" | "web_search")
}

/// `partPath`: the groups an item sits in, outermost first. Answers, prompts and notes stand alone, as do questions.
fn path(item: &Item, look: Look) -> Vec<Kind> {
    let mut out = Vec::new();
    let (inner, part) = match item {
        Item::Thinking(..) => ((!look.show_thinking).then_some(Kind::Reasoning), true),
        // A `!` command is the person's own, and stands alone as their prompt does.
        Item::Tool { id, .. } if is_own_shell(id) => (None, false),
        Item::Tool { name, .. } if name != "ask" => ((look.grouping && exploration(name)).then_some(Kind::Exploration), true),
        _ => (None, false),
    };
    if part && look.verbosity == Verbosity::Low {
        out.push(Kind::Activity);
    }
    out.extend(inner);
    out
}

/// `groupEntries`: adjacent items whose paths share a prefix share those groups.
fn nodes(items: &[Item], from: usize, look: Look) -> Vec<Node> {
    let mut top: Vec<Node> = Vec::new();
    let mut open: Vec<Kind> = Vec::new();
    for (i, item) in items.iter().enumerate().skip(from) {
        let p = path(item, look);
        let keep = open.iter().zip(&p).take_while(|(a, b)| a == b).count();
        open.truncate(keep);
        // The open groups are the last node at each depth: descend to the deepest one kept.
        let mut level = &mut top;
        for _ in 0..keep {
            let Some(Node::Group { children, last, .. }) = level.last_mut() else { unreachable!("an open group is the last node") };
            *last = i;
            level = children;
        }
        for &kind in &p[keep..] {
            level.push(Node::Group { kind, first: i, last: i, children: Vec::new() });
            open.push(kind);
            let Some(Node::Group { children, .. }) = level.last_mut() else { unreachable!() };
            level = children;
        }
        level.push(Node::Leaf(i));
    }
    top
}

/// `reasoningSummary`: a thought that opens with a bold line has that line as its title.
fn thought_title(text: &str) -> (Option<&str>, &str) {
    let t = text.trim();
    if let Some(rest) = t.strip_prefix("**") {
        if let Some(end) = rest.find("**") {
            let title = &rest[..end];
            let after = &rest[end + 2..];
            if !title.is_empty() && !title.contains('\n') && (after.is_empty() || after.starts_with("\n\n") || after.starts_with("\r\n\r\n")) {
                return (Some(title.trim()), after.trim());
            }
        }
    }
    (None, t)
}

/// `canonicalToolName`, as the summaries count: a shell is a command; edit, write and patch are edits.
fn category(name: &str) -> &'static str {
    match name {
        "bash" | "powershell" | "shell" => "command",
        "edit" | "write" | "patch" | "ast_edit" => "edit",
        "read" => "read",
        _ => "tool",
    }
}

/// What lays a session out: its items, whether it runs, and which groups the person opened.
struct Ctx<'a> {
    items: &'a [Item],
    /// Where what follows an item starts to count: a follow-up typed while a reply or a thought streams waits below
    /// it, and the block above it still grows.
    end: usize,
    running: bool,
    closed: bool,
    open_thinking: bool,
    look: Look,
    width: usize,
    tick: u64,
    opened: Option<&'a BTreeMap<GroupId, bool>>,
}

impl Ctx<'_> {
    fn spinner(&self) -> char {
        if self.look.animations {
            SPINNER[(self.tick % 10) as usize]
        } else {
            '⋯'
        }
    }

    /// A thought is done once anything follows it, its thinking block closed, or the session stopped.
    fn done(&self, i: usize) -> bool {
        i + 1 < self.end || !self.running || !self.open_thinking
    }

    fn active(&self, i: usize) -> bool {
        match &self.items[i] {
            Item::Thinking(..) => !self.done(i),
            Item::Tool { state, .. } => *state == ToolState::Running,
            Item::Compaction { running, .. } => *running && !self.closed,
            _ => false,
        }
    }

    fn expanded(&self, id: GroupId) -> bool {
        self.opened.and_then(|o| o.get(&id).copied()).unwrap_or_else(|| default_open(self.look, id.1))
    }
}

/// Whether a group shows open before a click: exploration at high verbosity.
pub fn default_open(look: Look, kind: Kind) -> bool {
    look.verbosity == Verbosity::High && kind == Kind::Exploration
}

fn leaves(node: &Node, out: &mut Vec<usize>) {
    match node {
        Node::Leaf(i) => out.push(*i),
        Node::Group { children, .. } => children.iter().for_each(|c| leaves(c, out)),
    }
}

/// `activitySummary`: what finished, counted; while nothing has, what runs (`busyLabel`).
fn activity_label(ctx: &Ctx, ids: &[usize]) -> (String, bool) {
    let mut counts: [(&str, usize); 5] = [("command", 0), ("edit", 0), ("thought", 0), ("read", 0), ("tool", 0)];
    let mut bump = |name: &str| {
        if let Some(c) = counts.iter_mut().find(|(n, _)| *n == name) {
            c.1 += 1;
        }
    };
    for &i in ids {
        if ctx.active(i) {
            continue;
        }
        match &ctx.items[i] {
            Item::Thinking(t, _) if !t.trim().is_empty() => bump("thought"),
            Item::Tool { name, .. } => bump(category(name)),
            _ => {}
        }
    }
    let failed = ids.iter().filter(|&&i| matches!(&ctx.items[i], Item::Tool { state: ToolState::Error, .. })).count();
    let mut label = counts.iter().filter(|(_, n)| *n > 0).map(|(name, n)| format!("{n} {name}{}", if *n == 1 { "" } else { "s" })).collect::<Vec<_>>().join(", ");
    if failed > 0 {
        label.push_str(&format!(", {failed} failed"));
    }
    let busy = ids.iter().copied().find(|&i| ctx.active(i));
    if !label.is_empty() || busy.is_none() {
        return (label, busy.is_some());
    }
    let running = match &ctx.items[busy.unwrap_or_default()] {
        Item::Tool { name, .. } => format!("Running {}…", if category(name) == "command" { "command" } else { name.as_str() }),
        _ => format!("{}…", busy_word(turn_of(ctx.items, busy.unwrap_or_default()))),
    };
    (running, true)
}

/// `GroupContent`'s exploration label: "Explored: 2 reads, 1 search".
fn exploration_label(ctx: &Ctx, ids: &[usize], done: bool, width: usize) -> String {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for &i in ids {
        let Item::Tool { name, .. } = &ctx.items[i] else { continue };
        let n = match name.as_str() {
            "grep" | "find" | "glob" | "search" | "web_search" => "search",
            "web_fetch" => "fetch",
            other => other,
        };
        match counts.iter_mut().find(|(k, _)| *k == n) {
            Some(c) => c.1 += 1,
            None => counts.push((n, 1)),
        }
    }
    let names: Vec<String> = counts
        .iter()
        .map(|(n, k)| format!("{k} {}", if *k == 1 { n.to_string() } else if *n == "search" || *n == "fetch" { format!("{n}es") } else { format!("{n}s") }))
        .collect();
    let mut label = format!("{}: {}", if done { "Explored" } else { "Exploring" }, names.join(", "));
    // What was read and searched for, as far as the line goes.
    let mut seen: Vec<&str> = Vec::new();
    for &i in ids {
        let Item::Tool { name, summary, .. } = &ctx.items[i] else { continue };
        let line = summary.lines().next().unwrap_or_default();
        let what = if name == "read" { line.rsplit(['/', '\\']).next().unwrap_or(line) } else { line };
        if what.is_empty() || what == name || seen.contains(&what) {
            continue;
        }
        let sep = if seen.is_empty() { " · " } else { ", " };
        if display_width(&label) + sep.len() + display_width(what) + 2 > width {
            label.push_str(if seen.is_empty() { "" } else { ", …" });
            break;
        }
        label.push_str(sep);
        label.push_str(&crate::editor::sanitize(what));
        seen.push(what);
    }
    label
}

/// Lays out one node. Group lines are noted in `heads`, by row, for the mouse.
fn render(ctx: &Ctx, node: &Node, indent: u16, rows: &mut Vec<Row>, heads: &mut Vec<(usize, GroupId)>) {
    let w = ctx.width.saturating_sub(indent as usize);
    match node {
        Node::Leaf(i) => item_rows(ctx, *i, indent, rows, heads),
        Node::Group { kind, first, last, children } => {
            let id = (*first, *kind);
            let open = ctx.expanded(id);
            let mut ids = Vec::new();
            leaves(node, &mut ids);
            let closed = *last + 1 < ctx.end || !ctx.running;
            match kind {
                Kind::Activity => {
                    let (label, active) = activity_label(ctx, &ids);
                    if label.is_empty() {
                        return;
                    }
                    let icon = if !open && active { ctx.spinner() } else if open { '−' } else { '+' };
                    heads.push((rows.len(), id));
                    push_wrapped(rows, indent, &format!("{icon} {label}"), w, theme::muted());
                    if open {
                        for child in children {
                            rows.push(Row::blank());
                            render(ctx, child, indent + 2, rows, heads);
                        }
                    }
                }
                Kind::Exploration => {
                    let done = closed || ids.iter().all(|&i| !ctx.active(i));
                    let icon = if done { '→' } else { ctx.spinner() };
                    heads.push((rows.len(), id));
                    push_wrapped(rows, indent, &format!("{icon} {}", exploration_label(ctx, &ids, done, w.saturating_sub(2))), w, theme::muted());
                    if open {
                        for child in children {
                            render(ctx, child, indent + 2, rows, heads);
                        }
                    }
                }
                Kind::Reasoning => {
                    let thoughts: Vec<usize> = ids.iter().copied().filter(|&i| matches!(&ctx.items[i], Item::Thinking(t, _) if !t.trim().is_empty())).collect();
                    if thoughts.is_empty() {
                        return;
                    }
                    let latest = thoughts.iter().rev().find_map(|&i| match &ctx.items[i] {
                        Item::Thinking(t, _) => thought_title(t).0,
                        _ => None,
                    });
                    let done = closed || thoughts.iter().all(|&i| ctx.done(i));
                    let header = if !done {
                        let word = busy_word(turn_of(ctx.items, thoughts[0]));
                        format!("{} {}", ctx.spinner(), latest.map_or(format!("{word}…"), |t| format!("{word}: {t}")))
                    } else {
                        let mut h = format!("{} Thought", if open { '−' } else { '+' });
                        let took: Vec<u64> = thoughts.iter().filter_map(|&i| if let Item::Thinking(_, ms) = &ctx.items[i] { *ms } else { None }).collect();
                        if !took.is_empty() {
                            h.push_str(&format!(" for {}", fmt_duration(took.iter().sum())));
                        }
                        if let Some(t) = latest.filter(|_| !open) {
                            h.push_str(&format!(": {t}"));
                        }
                        if thoughts.len() > 1 {
                            h.push_str(&format!(" · {} steps", thoughts.len()));
                        }
                        h
                    };
                    heads.push((rows.len(), id));
                    push_wrapped(rows, indent, &header, w, Style::fg(c().gold));
                    if open {
                        let bg = Some(thought_bg());
                        let bg_inset = 2;
                        let text_indent = 3;
                        let box_w = ctx.width.saturating_sub(text_indent as usize + 1);
                        let edge = Row { indent: 0, text: String::new(), style: thought_style(), bar: None, bg, bg_inset, spans: Vec::new(), copy: 0 };
                        rows.push(edge.clone());
                        for &i in &thoughts {
                            if let Item::Thinking(t, _) = &ctx.items[i] {
                                let clean = crate::editor::sanitize(t.trim());
                                for line in wrap(&clean, box_w) {
                                    rows.push(Row { indent: text_indent, text: line, style: thought_style(), bar: None, bg, bg_inset, spans: Vec::new(), copy: 0 });
                                }
                            }
                        }
                        rows.push(edge);
                        rows.push(Row::blank());
                    }
                }
                Kind::Codemode | Kind::Compaction | Kind::Tool => {}
            }
        }
    }
}

fn thought_bg() -> Style {
    Style::default().on(c().thought)
}

fn thought_style() -> Style {
    Style { fg: c().subtle, attr: Attr::ITALIC, ..Style::default() }
}

fn push_wrapped(rows: &mut Vec<Row>, indent: u16, text: &str, width: usize, style: Style) {
    let clean = crate::editor::sanitize(text);
    for (line, copy) in wrap_marked(&clean, width) {
        rows.push(Row { copy, ..Row::plain(indent, line, style) });
    }
}

/// The columns a call's line takes while it is closed: a script typed into the shell must not fill the screen.
const HEAD_ROWS: usize = 2;

/// A call's line. Closed, it is cut to `HEAD_ROWS`; returns whether it was, or would be.
fn push_head(rows: &mut Vec<Row>, indent: u16, text: &str, note: Option<&str>, width: usize, style: Style, open: bool) -> bool {
    let width = width.max(1);
    let note = note.map(|n| format!(" ({n})")).unwrap_or_default();
    let max_bytes = (HEAD_ROWS + 1) * width.max(20) * 8;
    let cut = text.len() > max_bytes;
    let bounded = if cut && !open { &text[..floor_char_boundary(text, max_bytes)] } else { text };
    let clean = crate::editor::sanitize(bounded);
    let mut lines = wrap_marked(clean.trim_end(), width);
    let long = cut || lines.len() > HEAD_ROWS;
    if long && !open {
        lines.truncate(HEAD_ROWS);
        if let Some((last, _)) = lines.last_mut() {
            *last = cut_width(last, width.saturating_sub(1 + display_width(&note)));
            last.push('…');
            last.push_str(&note);
        }
    } else if !note.is_empty() {
        match lines.last_mut() {
            Some((last, _)) if display_width(last) + display_width(&note) <= width => last.push_str(&note),
            _ => lines.push((note.trim_start().to_string(), 0)),
        }
    }
    rows.extend(lines.into_iter().map(|(line, copy)| Row { copy, ..Row::plain(indent, line, style) }));
    long
}

/// `text` cut to `width` columns.
fn cut_width(text: &str, width: usize) -> String {
    let mut used = 0;
    text.graphemes(true)
        .take_while(|g| {
            used += lykos_term::grapheme_width(g);
            used <= width
        })
        .collect()
}

/// A call as its line says it: its icon, its name and what it was given. A shell's icon says its name.
fn call_line(icon: char, name: &str, summary: &str) -> String {
    match (is_shell_tool(name), summary.is_empty() || summary == name) {
        (true, false) => format!("{icon} {summary}"),
        (_, true) => format!("{icon} {name}"),
        _ => format!("{icon} {name} {summary}"),
    }
}

/// One item, as it stands alone.
/// A user message: a bar in the accent colour (muted for a follow-up) on a raised background, padded a row above
/// and below.
pub fn prompt_rows(text: &str, width: usize, user: bool, rows: &mut Vec<Row>) {
    let user_bg = Style::default().on(c().surface);
    let bar = Style::fg(if user { c().accent } else { c().muted }).on(c().surface);
    let edge = Row { indent: 0, text: String::new(), style: theme::text(), bar: Some(bar), bg: Some(user_bg), bg_inset: 0, spans: Vec::new(), copy: 0 };
    rows.push(edge.clone());
    let clean = crate::editor::sanitize(text);
    for (line, copy) in wrap_marked(&clean, width.saturating_sub(3)) {
        rows.push(Row { indent: 2, text: line, style: theme::text(), bar: Some(bar), bg: Some(user_bg), bg_inset: 0, spans: Vec::new(), copy });
    }
    rows.push(edge);
    rows.push(Row::blank());
}

fn fmt_duration(ms: u64) -> String {
    if ms >= 1000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else {
        format!("{ms}ms")
    }
}

fn item_rows(ctx: &Ctx, i: usize, indent: u16, rows: &mut Vec<Row>, heads: &mut Vec<(usize, GroupId)>) {
    let w = ctx.width.saturating_sub(indent as usize);
    match &ctx.items[i] {
        // A user message: a bar in the accent colour on a raised background, padded a row above and below.
        item @ (Item::User(text) | Item::Followup(text)) => prompt_rows(text, ctx.width, matches!(item, Item::User(_)), rows),
        Item::Assistant(text) => {
            for spans in markdown::render(text.trim_end(), w.saturating_sub(3)) {
                rows.push(Row::rich(indent + 3, spans));
            }
            rows.push(Row::blank());
        }
        // Under a reply: which model wrote it and how long its turn took.
        Item::ReplyEnd { model, duration_ms } => {
            let line = [model.clone(), duration_ms.map(fmt_duration)].into_iter().flatten().collect::<Vec<_>>().join(" · ");
            push_wrapped(rows, indent + 3, &format!("▣ {line}"), w.saturating_sub(3), theme::muted());
            rows.push(Row::blank());
        }
        // Thinking shown (`ReasoningPart` outside hide mode): a header, then the thought in an inset surface box.
        Item::Thinking(text, ms) => {
            if text.trim().is_empty() {
                return;
            }
            let gold = Style::fg(c().gold);
            let spans = if ctx.done(i) {
                Vec::new()
            } else {
                let mut spans = vec![Span { text: format!("{} ", ctx.spinner()), style: gold, link: None }];
                spans.extend(shimmer(&format!("{}…", busy_word(turn_of(ctx.items, i))), ctx.tick, gold, c().text, ctx.look.animations));
                spans
            };
            let header = if !spans.is_empty() {
                spans.iter().map(|s| s.text.as_str()).collect()
            } else {
                ms.map_or("Thought".to_string(), |ms| format!("Thought for {}", fmt_duration(ms)))
            };
            rows.push(Row { indent: indent + 2, text: header, style: gold, bar: None, bg: None, bg_inset: 0, spans, copy: 0 });
            thought_box(ctx, text, rows);
        }
        Item::Tool { id: tool_id, name, summary, state, note, preview, diff, duration_ms, children, .. } => {
            if name == "codemode" || !children.is_empty() {
                let id = (i, Kind::Codemode);
                let open = ctx.expanded(id);
                let total = children.len();
                let failed = children.iter().filter(|c| c.state == ToolState::Error).count();
                let (icon, style) = match state {
                    ToolState::Running => (ctx.spinner(), Style::fg(c().accent)),
                    ToolState::Ok => (if open { '−' } else { '+' }, theme::muted()),
                    ToolState::Error => ('✗', Style::fg(c().love)),
                };
                let mut meta = format!("{total} call{}", if total == 1 { "" } else { "s" });
                if failed > 0 {
                    meta.push_str(&format!(", {failed} failed"));
                }
                if let Some(ms) = duration_ms {
                    meta.push_str(&format!(", {}", fmt_duration(*ms)));
                }
                heads.push((rows.len(), id));
                push_wrapped(rows, indent + 3, &format!("{icon} {name} ({meta})"), w.saturating_sub(3), style);
                if open {
                    for child in children {
                        let (c_icon, c_style) = match child.state {
                            ToolState::Running => (ctx.spinner(), Style::fg(c().accent)),
                            ToolState::Ok => (tool_icon(&child.name), theme::muted()),
                            ToolState::Error => ('✗', Style::fg(c().love)),
                        };
                        let c_dur = child.duration_ms.map(|ms| format!(" {}", fmt_duration(ms))).unwrap_or_default();
                        let room = w.saturating_sub(5);
                        let what = crate::editor::sanitize(child.summary.lines().next().unwrap_or_default());
                        let line = cut_width(&call_line(c_icon, &child.name, &what), room.saturating_sub(display_width(&c_dur)));
                        rows.push(Row::plain(indent + 5, format!("{line}{c_dur}"), c_style));
                    }
                }
                if *state == ToolState::Error {
                    if let Some(p) = preview.as_deref() {
                        push_tool_text_body(rows, heads, id, p, indent + 5, w.saturating_sub(5), Style::fg(c().love), ERROR_COLLAPSED_LINES, false, open);
                    }
                }
            } else {
                let (icon, style) = match state {
                    ToolState::Running => (ctx.spinner(), Style::fg(c().accent)),
                    ToolState::Ok => (tool_icon(name), theme::muted()),
                    ToolState::Error => ('✗', Style::fg(c().love)),
                };
                let head_row = rows.len();
                let id = (i, Kind::Tool);
                let open = *state != ToolState::Running && ctx.expanded(id);
                let note = note.as_deref();
                let long = if is_own_shell(tool_id) {
                    // Claude Code's bash mode: `!` and the command, in the shell mode's colour.
                    let mark = if *state == ToolState::Running { ctx.spinner() } else { '!' };
                    push_head(rows, indent + 3, &format!("{mark} {summary}"), note, w.saturating_sub(3), Style::fg(c().love), open)
                } else {
                    push_head(rows, indent + 3, &call_line(icon, name, summary), note, w.saturating_sub(3), style, open)
                };
                if *state != ToolState::Running {
                    let body_indent = indent + 5;
                    let body_w = w.saturating_sub(5);
                    let expandable = if *state == ToolState::Error {
                        preview.as_deref().is_some_and(|p| {
                            push_tool_text_body(rows, heads, id, p, body_indent, body_w, Style::fg(c().love), ERROR_COLLAPSED_LINES, is_shell_tool(name), open)
                        })
                    } else if let Some(d) = diff.as_ref().filter(|d| !d.lines.is_empty()) {
                        push_tool_diff_body(rows, heads, id, d, body_indent, body_w, open)
                    } else if is_shell_tool(name) && preview.as_deref().is_none_or(|p| p.trim().is_empty()) {
                        rows.push(Row::plain(body_indent, "(no output)".into(), theme::muted()));
                        false
                    } else if is_shell_tool(name) {
                        preview.as_deref().is_some_and(|p| {
                            push_tool_text_body(rows, heads, id, p, body_indent, body_w, theme::muted(), SHELL_COLLAPSED_LINES, true, open)
                        })
                    } else if let Some(p) = preview.as_deref().filter(|p| !p.trim().is_empty()) {
                        if open {
                            push_tool_text_body(rows, heads, id, p, body_indent, body_w, theme::muted(), SHELL_COLLAPSED_LINES, false, true);
                        }
                        true
                    } else {
                        false
                    };
                    if expandable || long {
                        heads.push((head_row, id));
                    }
                }
            }
        }
        Item::System(text) => push_wrapped(rows, indent + 3, text, w.saturating_sub(3), theme::muted()),
        Item::Error(text) => push_wrapped(rows, indent + 3, &format!("✗ {text}"), w.saturating_sub(3), Style::fg(c().love)),
        Item::Retry { reason, attempt, max_attempts } => {
            let tries = if *attempt == 1 { "Retried once".to_string() } else { format!("Retried {attempt} times") };
            push_wrapped(rows, indent + 3, &format!("! {tries} (at most {max_attempts}): {reason}"), w.saturating_sub(3), Style::fg(c().gold));
        }
        // Claude Code's away summary: dim, after a reference mark.
        Item::Recap(text) => {
            push_wrapped(rows, indent + 3, &format!("※ {}", text.trim()), w.saturating_sub(3), theme::muted());
            rows.push(Row::blank());
        }
        // A compaction is a thought's line under its own name: `+ Compaction` opens the summary the model is sent in
        // place of what it cut, in the thought's box (OpenCode shows it as a whole message instead).
        Item::Compaction { running, summary, failed } => {
            let style = compaction_style();
            let header = match (running, failed, summary) {
                (true, ..) if !ctx.closed => format!("{} Compacting…", ctx.spinner()),
                (true, ..) => "Compaction did not finish".to_string(),
                (false, Some(why), _) if why == "cancelled" => "Compaction cancelled".to_string(),
                (false, Some(why), _) => why.clone(),
                (false, None, None) => "Compaction".to_string(),
                (false, None, Some(_)) => {
                    let id = (i, Kind::Compaction);
                    let open = ctx.expanded(id);
                    heads.push((rows.len(), id));
                    push_wrapped(rows, indent, &format!("{} Compaction", if open { '−' } else { '+' }), w, style);
                    if open {
                        thought_box(ctx, summary.as_deref().unwrap_or_default(), rows);
                    }
                    return;
                }
            };
            push_wrapped(rows, indent, &header, w, style);
        }
    }
}

/// The thought's colour moved part way toward the error colour, so a compaction reads as a thought's kin, not one.
pub fn compaction_style() -> Style {
    Style::fg(theme::mix(c().gold, c().love, 0.4))
}

/// An open thought's inset box, holding `text`.
fn thought_box(ctx: &Ctx, text: &str, rows: &mut Vec<Row>) {
    let bg = Some(thought_bg());
    let bg_inset = 2;
    let text_indent = 3;
    let box_w = ctx.width.saturating_sub(text_indent as usize + 1);
    let edge = Row { indent: 0, text: String::new(), style: thought_style(), bar: None, bg, bg_inset, spans: Vec::new(), copy: 0 };
    rows.push(edge.clone());
    let clean = crate::editor::sanitize(text.trim());
    for line in wrap(&clean, box_w) {
        rows.push(Row { indent: text_indent, text: line, style: thought_style(), bar: None, bg, bg_inset, spans: Vec::new(), copy: 0 });
    }
    rows.push(edge);
    rows.push(Row::blank());
}

/// `routes/session/index.tsx`'s inline tool icons: `→` reads, `←` writes, `✱` searches, `%` the web, `$` a shell.
fn tool_icon(name: &str) -> char {
    match name {
        "read" | "ls" => '→',
        "write" | "edit" | "ast_edit" => '←',
        "grep" | "find" | "glob" | "search" | "ast_grep" => '✱',
        "web_fetch" | "web_search" => '%',
        "bash" | "powershell" => '$',
        _ => '⚙',
    }
}

/// A command the person ran with `!`: the engine names its call `shell-<id>`.
fn is_own_shell(id: &str) -> bool {
    id.starts_with("shell-")
}

fn is_shell_tool(name: &str) -> bool {
    matches!(name, "bash" | "powershell" | "shell")
}

/// Counts logical lines in `s` (`\r\n`, `\n`, or lone `\r`) without allocating.
fn count_lines(s: &str) -> usize {
    let bytes = s.as_bytes();
    let mut count = 1usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' || (b == b'\r' && bytes.get(i + 1) != Some(&b'\n')) {
            count += 1;
        }
    }
    count
}

/// Byte offset where the last `n` logical lines of `s` start.
fn tail_lines_start(s: &str, n: usize) -> usize {
    let bytes = s.as_bytes();
    let mut seen = 0usize;
    let mut i = bytes.len();
    while i > 0 {
        i -= 1;
        if bytes[i] == b'\n' || (bytes[i] == b'\r' && bytes.get(i + 1) != Some(&b'\n')) {
            seen += 1;
            if seen == n {
                return i + 1;
            }
        }
    }
    0
}

/// Byte offset right before the `n`-th line break of `s`, so `&s[..end]` holds the first `n` logical lines.
fn head_lines_end(s: &str, n: usize) -> usize {
    let bytes = s.as_bytes();
    let mut seen = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            seen += 1;
            if seen == n {
                return if i > 0 && bytes[i - 1] == b'\r' { i - 1 } else { i };
            }
        } else if b == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
            seen += 1;
            if seen == n {
                return i;
            }
        }
    }
    bytes.len()
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn hidden_label(n: usize) -> String {
    format!("… +{n} {}", if n == 1 { "line" } else { "lines" })
}

/// Renders a tool's text output (bash tail, error text, or expanded preview).
/// Cuts huge collapsed output before sanitizing and wrapping; returns whether the tool can toggle open/closed.
#[allow(clippy::too_many_arguments)]
fn push_tool_text_body(
    rows: &mut Vec<Row>,
    heads: &mut Vec<(usize, GroupId)>,
    id: GroupId,
    raw: &str,
    indent: u16,
    width: usize,
    style: Style,
    limit: usize,
    tail: bool,
    open: bool,
) -> bool {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return false;
    }
    let body_w = width.max(1);
    if open {
        let clean = crate::editor::sanitize(trimmed);
        if clean.trim().is_empty() {
            return false;
        }
        push_wrapped(rows, indent, &clean, body_w, style);
        return true;
    }
    let total_raw = count_lines(trimmed);
    let take_raw = if total_raw <= limit + 1 { total_raw } else { limit };
    let hidden_raw = total_raw.saturating_sub(take_raw);
    let raw_slice = if hidden_raw == 0 {
        trimmed
    } else if tail {
        &trimmed[tail_lines_start(trimmed, take_raw)..]
    } else {
        &trimmed[..head_lines_end(trimmed, take_raw)]
    };
    let max_bytes = (limit + 1) * body_w.max(20) * 8;
    let byte_cut = raw_slice.len() > max_bytes;
    let bounded = if !byte_cut {
        raw_slice
    } else if tail {
        &raw_slice[ceil_char_boundary(raw_slice, raw_slice.len() - max_bytes)..]
    } else {
        &raw_slice[..floor_char_boundary(raw_slice, max_bytes)]
    };
    let clean = crate::editor::sanitize(bounded);
    if clean.trim().is_empty() && hidden_raw == 0 && !byte_cut {
        return false;
    }
    let wrapped = wrap(&clean, body_w);
    if hidden_raw == 0 && !byte_cut && wrapped.len() <= limit + 1 {
        for line in wrapped {
            rows.push(Row::plain(indent, line, style));
        }
        return false;
    }
    let keep = limit.min(wrapped.len());
    let extra_wrapped = wrapped.len().saturating_sub(keep);
    let extra_bytes = if byte_cut { (raw_slice.len() - bounded.len()).div_ceil(body_w) } else { 0 };
    let hidden = (hidden_raw + extra_wrapped + extra_bytes).max(1);
    if tail {
        heads.push((rows.len(), id));
        rows.push(Row::plain(indent, hidden_label(hidden), theme::muted()));
        for line in &wrapped[wrapped.len() - keep..] {
            rows.push(Row::plain(indent, line.clone(), style));
        }
    } else {
        for line in &wrapped[..keep] {
            rows.push(Row::plain(indent, line.clone(), style));
        }
        heads.push((rows.len(), id));
        rows.push(Row::plain(indent, hidden_label(hidden), theme::muted()));
    }
    true
}

/// Renders an edit/write tool's inline diff in `diff.rs`'s colours, each line numbered where the patch says which it is:
/// a new file from 1, a patch from its hunks' headers. Between hunks a `⋯` row stands for what is left out.
fn push_tool_diff_body(
    rows: &mut Vec<Row>,
    heads: &mut Vec<(usize, GroupId)>,
    id: GroupId,
    diff_data: &lykos_client::DiffData,
    indent: u16,
    width: usize,
    open: bool,
) -> bool {
    let more = diff_data.more_added + diff_data.more_removed;
    let total = diff_data.lines.len();
    if total == 0 {
        return false;
    }
    let hunks = diff_data.lines.iter().any(|l| l.kind == "hunk");
    let numbered = hunks || diff_data.lines.iter().all(|l| l.kind == "add");
    let digits = if numbered { last_number(&diff_data.lines).to_string().len() } else { 0 };
    let body_w = width.max(1);
    let text_w = body_w.saturating_sub(2 + if numbered { digits + 1 } else { 0 }).max(1);
    // Collapsed, the body is bounded in rows as the shell body is: one minified line must not lay out thousands of
    // rows, nor sanitize megabytes, on every frame. One row more than the limit fits; past that, the limit and a label.
    let budget = if open { usize::MAX } else { DIFF_COLLAPSED_LINES + 1 };
    let start = rows.len();
    let mut ends = Vec::new(); // the row count after each line laid out whole
    let mut cut = false;
    let (mut old, mut new) = (1u32, 1u32);
    for line in &diff_data.lines {
        let left = budget - (rows.len() - start);
        if left == 0 {
            cut = true;
            break;
        }
        if line.kind == "hunk" {
            let around;
            (old, new, around) = hunk_start(&line.text);
            if rows.len() > start || !around.is_empty() {
                let text = cut_width(&crate::editor::sanitize(&format!("⋯ {around}")), body_w);
                rows.push(Row { bg: Some(Style::default().on(c().surface)), bg_inset: indent, ..Row::plain(indent, text.trim_end().to_string(), theme::muted().on(c().surface)) });
            }
            ends.push(rows.len() - start);
            continue;
        }
        let max_bytes = left.saturating_mul(text_w.max(20)).saturating_mul(8);
        let bounded = if open || line.text.len() <= max_bytes { &line.text[..] } else { &line.text[..floor_char_boundary(&line.text, max_bytes)] };
        let clean = crate::editor::sanitize(bounded);
        let mut pieces = wrap(&clean, text_w);
        let whole = bounded.len() == line.text.len() && pieces.len() <= left;
        pieces.truncate(left);
        let kind = match line.kind.as_str() {
            "add" => crate::diff::Kind::Add,
            "del" => crate::diff::Kind::Del,
            _ => crate::diff::Kind::Ctx,
        };
        let no = if kind == crate::diff::Kind::Del { old } else { new };
        old += u32::from(kind != crate::diff::Kind::Add);
        new += u32::from(kind != crate::diff::Kind::Del);
        push_diff_line(rows, kind, pieces, indent, numbered.then_some((no, digits)));
        if !whole {
            cut = true;
            break;
        }
        ends.push(rows.len() - start);
    }
    let long = rows.len() - start > DIFF_COLLAPSED_LINES + 1;
    if open || !cut {
        if more > 0 {
            rows.push(Row::plain(indent, hidden_label(more), theme::muted()));
        }
        // Open, it can still be closed when its closed form would be cut.
        return open && long;
    }
    let keep = DIFF_COLLAPSED_LINES.min(rows.len() - start);
    rows.truncate(start + keep);
    let whole_lines = ends.iter().filter(|&&e| e <= keep).count();
    heads.push((rows.len(), id));
    rows.push(Row::plain(indent, hidden_label(total - whole_lines + more), theme::muted()));
    true
}

/// Where a hunk starts in the old file and the new, and the code its header names (`@@ -4,2 +4,3 @@ fn main`).
fn hunk_start(header: &str) -> (u32, u32, &str) {
    let mut parts = header.trim_start_matches('@').trim_start().splitn(3, ' ');
    let mut number = |sign: char| parts.next().and_then(|p| p.strip_prefix(sign)).and_then(|p| p.split(',').next()).and_then(|n| n.parse().ok()).unwrap_or(1);
    let (old, new) = (number('-'), number('+'));
    (old, new, parts.next().map_or("", |r| r.trim_start_matches('@').trim()))
}

/// The highest line number a diff shows.
fn last_number(lines: &[lykos_client::DiffLine]) -> u32 {
    let (mut old, mut new, mut last) = (1u32, 1u32, 1u32);
    for l in lines {
        match l.kind.as_str() {
            "hunk" => (old, new, _) = hunk_start(&l.text),
            "add" => new += 1,
            "del" => old += 1,
            _ => (old, new) = (old + 1, new + 1),
        }
        last = last.max(old.max(new).saturating_sub(1));
    }
    last
}

/// One diff line's wrapped pieces, coloured by its kind, after its number and sign.
fn push_diff_line(rows: &mut Vec<Row>, kind: crate::diff::Kind, pieces: Vec<String>, indent: u16, number: Option<(u32, usize)>) {
    let (line_bg, gutter_bg) = crate::diff::background(kind);
    let (ch, sign_fg) = crate::diff::sign(kind);
    let sign_style = Style::fg(sign_fg).on(gutter_bg.bg);
    let text_style = Style::fg(c().text).on(line_bg.bg);
    for (idx, piece) in pieces.into_iter().enumerate() {
        let no = number.map_or(String::new(), |(n, digits)| if idx == 0 { format!("{n:>digits$} ") } else { " ".repeat(digits + 1) });
        let sign = if idx == 0 { format!("{ch} ") } else { "  ".to_string() };
        let text = format!("{no}{sign}{piece}");
        let spans = vec![
            Span { text: no, style: gutter_bg, link: None },
            Span { text: sign, style: sign_style, link: None },
            Span { text: piece, style: text_style, link: None },
        ];
        rows.push(Row { indent, text, style: text_style, bar: None, bg: Some(line_bg), bg_inset: indent, spans, copy: 0 });
    }
}

/// A laid-out block: its rows, and its group lines by row within it.
#[derive(Debug, Default)]
pub struct Block {
    pub rows: Vec<Row>,
    pub heads: Vec<(usize, GroupId)>,
    /// The items it holds, whether it stands alone, and whether it is done changing: an item follows it or the
    /// session stopped, and nothing in it runs.
    pub first: usize,
    pub last: usize,
    pub leaf: bool,
    pub done: bool,
    /// A streaming answer's first row that may still become or grow a markdown table (mini mode holds it back).
    pub table_hold: Option<usize>,
}

/// Blocks in order, and the row each starts on.
#[derive(Clone, Debug, Default)]
pub struct Part {
    blocks: Vec<Rc<Block>>,
    starts: Vec<usize>,
}

impl Part {
    fn push(&mut self, block: Rc<Block>, start: usize) {
        self.blocks.push(block);
        self.starts.push(start);
    }
}

/// The transcript as laid out for one frame: the settled blocks, shared with the cache from frame to frame so a
/// long session is not walked again, then the rest.
#[derive(Debug, Default)]
pub struct Layout {
    head: Rc<Part>,
    tail: Part,
    pub total: usize,
}

impl Layout {
    /// The block row `i` is in, and the row it starts on.
    fn locate(&self, i: usize) -> Option<(&Block, usize)> {
        let part = if self.tail.starts.first().is_some_and(|&s| i >= s) { &self.tail } else { &*self.head };
        let b = part.starts.partition_point(|&s| s <= i).checked_sub(1)?;
        Some((&part.blocks[b], part.starts[b]))
    }

    /// The row `i`.
    pub fn row(&self, i: usize) -> Option<&Row> {
        let (b, start) = self.locate(i)?;
        b.rows.get(i - start)
    }

    /// The first row of the block that starts with item `item`, when it stands alone (a prompt or an answer).
    pub fn item_row(&self, item: usize) -> Option<usize> {
        [&*self.head, &self.tail].into_iter().find_map(|p| {
            let b = p.blocks.binary_search_by_key(&item, |b| b.first).ok()?;
            p.blocks[b].leaf.then_some(p.starts[b])
        })
    }

    /// The item of the block row `i` is in, when that block stands alone (a prompt or an answer).
    pub fn item_at(&self, i: usize) -> Option<usize> {
        let (b, _) = self.locate(i)?;
        b.leaf.then_some(b.first)
    }

    /// The group whose line is row `i`.
    pub fn head_at(&self, i: usize) -> Option<GroupId> {
        let (b, start) = self.locate(i)?;
        b.heads.iter().find(|(r, _)| *r == i - start).map(|(_, id)| *id)
    }

    /// Every block, with the row it starts on.
    pub fn blocks(&self) -> impl Iterator<Item = (usize, &Block)> {
        let (h, t): (&Part, &Part) = (&self.head, &self.tail);
        h.starts.iter().copied().zip(h.blocks.iter().map(|b| &**b)).chain(t.starts.iter().copied().zip(t.blocks.iter().map(|b| &**b)))
    }

    /// A block after the session's own: what the screen adds under them.
    pub fn push(&mut self, block: Block) {
        let n = block.rows.len();
        self.tail.push(Rc::new(block), self.total);
        self.total += n;
    }

    #[cfg(test)]
    fn block(&self, k: usize) -> (&Rc<Block>, usize) {
        let h = self.head.blocks.len();
        if k < h {
            (&self.head.blocks[k], self.head.starts[k])
        } else {
            (&self.tail.blocks[k - h], self.tail.starts[k - h])
        }
    }
}

/// What the kept blocks were laid out for; anything else lays them out again.
#[derive(Debug, Default, PartialEq)]
struct Key {
    session: String,
    width: usize,
    look: Option<Look>,
    theme: u32,
}

/// Cached incremental layout for an active streaming `Item::Assistant` block.
#[derive(Debug, Default)]
struct StreamCache {
    item: usize,
    width: usize,
    settled_bytes: usize,
    settled_rows: Vec<Row>,
    /// The code block the settled text ends in the middle of.
    fence: Option<markdown::OpenFence>,
    last_len: usize,
    last_done: bool,
    /// Whether the text ended in a blank line: trailing newlines change no row, but they settle a table's hold.
    last_blank: bool,
    last_tail: [u8; 16],
    last_block: Option<Rc<Block>>,
}

fn tail_sample(s: &str) -> [u8; 16] {
    let mut out = [0u8; 16];
    let b = s.as_bytes();
    let take = b.len().min(16);
    out[..take].copy_from_slice(&b[b.len() - take..]);
    out
}

/// The kept blocks, by first item: the last item and the opened groups they were laid out with. And the settled
/// run from the first item, as the last layout had it: the items it holds and its rows.
#[derive(Debug, Default)]
pub struct Cache {
    key: Key,
    opened: u64,
    items: usize,
    tool_ends: u64,
    resets: u64,
    blocks: HashMap<usize, (usize, u64, Rc<Block>)>,
    head: Rc<Part>,
    head_items: usize,
    head_rows: usize,
    stream: StreamCache,
}

/// A hash of which groups in `node` are open: a click lays the block out again.
fn opened_sig(ctx: &Ctx, node: &Node) -> u64 {
    match node {
        Node::Leaf(i) => match &ctx.items[*i] {
            Item::Tool { name, children, .. } if name == "codemode" || !children.is_empty() => {
                (u64::from(ctx.expanded((*i, Kind::Codemode))) << 4) ^ (children.len() as u64)
            }
            Item::Tool { .. } => u64::from(ctx.expanded((*i, Kind::Tool))) << 6,
            Item::Compaction { .. } => u64::from(ctx.expanded((*i, Kind::Compaction))) << 5,
            _ => 0,
        },
        Node::Group { kind, first, children, .. } => {
            let own = u64::from(ctx.expanded((*first, *kind))) << (*kind as u64);
            children.iter().fold(own.wrapping_mul(31).wrapping_add(*first as u64), |h, c| h.wrapping_mul(1_000_003) ^ opened_sig(ctx, c))
        }
    }
}

/// Lays out `session` at `width`, reusing the blocks `cache` kept.
pub fn layout(cache: &RefCell<Cache>, session: &Session, look: Look, width: usize, tick: u64, opened: Option<&BTreeMap<GroupId, bool>>) -> Layout {
    let items = &session.items;
    let running = matches!(session.summary.status, SessionStatus::Running | SessionStatus::Waiting | SessionStatus::Starting);
    let closed = session.summary.status == SessionStatus::Closed;
    let end = if session.is_writing() || session.is_thinking() {
        items.iter().rposition(|i| !matches!(i, Item::Followup(_))).map_or(items.len(), |i| i + 1)
    } else {
        items.len()
    };
    let ctx = Ctx { items, end, running, closed, open_thinking: session.is_thinking(), look, width, tick, opened };
    let mut cache = cache.borrow_mut();
    let opened_hash = opened.map_or(0, |o| o.iter().fold(17u64, |h, ((i, k), on)| h.wrapping_mul(1_000_003) ^ (((*i as u64) << 5) | ((*k as u64) << 1) | u64::from(*on))));
    let same = cache.key.session == session.summary.id && cache.key.width == width && cache.key.look == Some(look) && cache.key.theme == theme::version();
    // A session rebuilt shorter (an undo) has new items where the kept ones were.
    // A transcript replaced (a fork) may come back as long as it was: its count says so.
    let rebuilt = !same || items.len() < cache.items || session.tool_ends < cache.tool_ends || session.resets != cache.resets;
    if rebuilt {
        cache.resets = session.resets;
        cache.key = Key { session: session.summary.id.clone(), width, look: Some(look), theme: theme::version() };
        cache.blocks.clear();
        cache.stream = StreamCache::default();
    } else if session.tool_ends != cache.tool_ends {
        // A tool that finished changed its own item: only the blocks from it on are laid out again.
        let from = session.changed_since(cache.tool_ends).unwrap_or(0);
        cache.blocks.retain(|_, (last, _, _)| *last < from);
    }
    // A click lays the settled run out again, from the kept blocks.
    if rebuilt || cache.opened != opened_hash || session.tool_ends != cache.tool_ends {
        cache.opened = opened_hash;
        cache.tool_ends = session.tool_ends;
        (cache.head, cache.head_items, cache.head_rows) = (Rc::default(), 0, 0);
    }
    cache.items = items.len();
    let mut head = std::mem::take(&mut cache.head);
    let (mut tail, mut total, mut growing) = (Part::default(), cache.head_rows, true);
    for node in nodes(items, cache.head_items, look) {
        let (first, last) = (node.first(), node.last());
        let sig = opened_sig(&ctx, &node);
        let quiet = !(first..=last).any(|i| ctx.active(i));
        let settled = last + 1 < end && quiet;
        let done = (last + 1 < end || !running) && quiet;
        let kept = cache.blocks.get(&first).filter(|(l, s, _)| settled && *l == last && *s == sig).map(|(_, _, b)| b.clone());
        let block = if let Some(b) = kept {
            b
        } else if !settled && matches!(node, Node::Leaf(i) if matches!(&ctx.items[i], Item::Assistant(_))) {
            let Node::Leaf(i) = node else { unreachable!() };
            let Item::Assistant(text) = &ctx.items[i] else { unreachable!() };
            let trimmed = text.trim_end();
            let sample = tail_sample(trimmed);
            let blank = markdown::ends_in_blank_line(text);
            let can_reuse = cache.stream.item == i
                && cache.stream.width == width
                && trimmed.len() >= cache.stream.settled_bytes
                && trimmed.is_char_boundary(cache.stream.settled_bytes);
            if can_reuse
                && trimmed.len() == cache.stream.last_len
                && done == cache.stream.last_done
                && blank == cache.stream.last_blank
                && sample == cache.stream.last_tail
                && cache.stream.last_block.is_some()
            {
                cache.stream.last_block.clone().unwrap()
            } else {
                if !can_reuse {
                    cache.stream = StreamCache { item: i, width, ..StreamCache::default() };
                }
                let tail = &trimmed[cache.stream.settled_bytes..];
                let rendered = markdown::render_streaming(tail, width.saturating_sub(3), cache.stream.fence.take());
                let table_hold = rendered.hold.filter(|_| !blank).map(|h| h + cache.stream.settled_rows.len());
                cache.stream.fence = rendered.fence;
                if rendered.settled_bytes > 0 {
                    cache.stream.settled_bytes += rendered.settled_bytes;
                    cache.stream.settled_rows.extend(rendered.settled.into_iter().map(|s| Row::rich(3, s)));
                }
                let mut rows = Vec::with_capacity(cache.stream.settled_rows.len() + rendered.open.len() + 1);
                rows.extend(cache.stream.settled_rows.iter().cloned());
                rows.extend(rendered.open.into_iter().map(|s| Row::rich(3, s)));
                rows.push(Row::blank());
                let b = Rc::new(Block { first, last, leaf: true, done, rows, heads: Vec::new(), table_hold });
                cache.stream.last_len = trimmed.len();
                cache.stream.last_done = done;
                cache.stream.last_blank = blank;
                cache.stream.last_tail = sample;
                cache.stream.last_block = Some(b.clone());
                b
            }
        } else {
            let mut b = Block { first, last, leaf: matches!(node, Node::Leaf(_)), done, ..Block::default() };
            render(&ctx, &node, 0, &mut b.rows, &mut b.heads);
            if matches!(node, Node::Group { .. }) && !b.rows.is_empty() {
                b.rows.push(Row::blank());
            }
            let b = Rc::new(b);
            if settled {
                if cache.stream.item == first && cache.stream.last_block.is_some() {
                    cache.stream = StreamCache::default();
                }
                cache.blocks.insert(first, (last, sig, b.clone()));
            }
            b
        };
        let n = block.rows.len();
        // The run from the first item grows while each block is settled; the first that is not ends it.
        if growing && settled {
            Rc::make_mut(&mut head).push(block, total);
            (cache.head_items, cache.head_rows) = (last + 1, total + n);
        } else {
            growing = false;
            tail.push(block, total);
        }
        total += n;
    }
    cache.head = head.clone();
    Layout { head, tail, total }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lykos_client::SessionSummary;

    #[test]
    fn a_shimmer_lifts_the_dot_under_its_light_and_brightens_the_letters_near_it() {
        let base = Style::fg(lykos_term::Color::Rgb(0, 0, 0));
        let white = lykos_term::Color::Rgb(255, 255, 255);
        let text = |spans: &[Span]| spans.iter().map(|s| s.text.as_str()).collect::<String>();
        // "Opening..." is 10 columns; the band is at column tick - 3.
        let at_dots = shimmer("Opening...", 11, base, white, true);
        assert_eq!(text(&at_dots), "Opening·˙·", "the dot under the light jumps highest, its neighbours half");
        assert_eq!(at_dots[8].style.fg, white, "the band's centre is the light");
        assert_eq!(at_dots[0].style.fg, base.fg, "far from it, the base");
        assert_eq!(text(&shimmer("Opening...", 11, base, white, false)), "Opening...", "animations off: still");
    }

    fn tool(name: &str, state: ToolState) -> Item {
        Item::Tool { id: name.into(), name: name.into(), summary: "x".into(), state, note: None, preview: None, diff: None, duration_ms: None, children: Vec::new(), tool_count: 0 }
    }

    fn session(items: Vec<Item>, status: SessionStatus) -> Session {
        let summary = SessionSummary { id: "s1".into(), cwd: "/w".into(), status, model: "m".into(), title: None, started_at: String::new(), origin: "tui".into(), ledger_session_id: None, specialist: None, effort: None };
        let mut s = Session::new(summary);
        s.items = items;
        s
    }

    fn text(l: &Layout) -> Vec<String> {
        (0..l.total).map(|i| l.row(i).map(|r| r.text.clone()).unwrap_or_default()).filter(|t| !t.is_empty()).collect()
    }

    fn work() -> Vec<Item> {
        vec![
            Item::User("go".into()),
            Item::Thinking("**Reading the code**\n\nfirst".into(), None),
            tool("read", ToolState::Ok),
            tool("grep", ToolState::Ok),
            tool("bash", ToolState::Ok),
            tool("edit", ToolState::Ok),
            Item::Thinking("again".into(), None),
            Item::Assistant("done".into()),
        ]
    }

    #[test]
    fn low_folds_a_run_into_one_summary_and_a_click_opens_it() {
        let s = session(work(), SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let l = layout(&cache, &s, Look::default(), 60, 0, None);
        assert_eq!(text(&l), ["go", "+ 1 command, 1 edit, 2 thoughts, 1 read, 1 tool", "done"]);
        let head = (0..l.total).find_map(|i| l.head_at(i)).unwrap();
        assert_eq!(head, (1, Kind::Activity));
        let opened = BTreeMap::from([(head, true)]);
        let l = layout(&cache, &s, Look::default(), 60, 0, Some(&opened));
        let t = text(&l);
        assert_eq!(t[1], "− 1 command, 1 edit, 2 thoughts, 1 read, 1 tool");
        assert!(t.contains(&"+ Thought: Reading the code".to_string()), "{t:?}");
        assert!(t.contains(&"→ Explored: 1 read, 1 search · x".to_string()), "{t:?}");
        assert!(t.contains(&"$ x".to_string()), "{t:?}");
    }

    #[test]
    fn medium_groups_thoughts_and_reads_high_opens_reads_and_show_lists_thoughts() {
        let s = session(work(), SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        assert_eq!(text(&layout(&cache, &s, medium, 60, 0, None)), ["go", "+ Thought: Reading the code", "→ Explored: 1 read, 1 search · x", "$ x", "(no output)", "← edit x", "+ Thought", "done"]);
        let high = Look { verbosity: Verbosity::High, ..Look::default() };
        let t = text(&layout(&cache, &s, high, 60, 0, None));
        assert!(t.contains(&"→ read x".to_string()) && t.contains(&"✱ grep x".to_string()), "{t:?}");
        let ungrouped = Look { verbosity: Verbosity::Medium, grouping: false, show_thinking: true, ..Look::default() };
        let shown = layout(&cache, &s, ungrouped, 60, 0, None);
        let t = text(&shown);
        assert_eq!(&t[..6], ["go", "Thought", "**Reading the code**", "first", "→ read x", "✱ grep x"], "shown in full, the title in it");
        fn find_row<'a>(l: &'a Layout, needle: &str) -> Option<&'a Row> {
            (0..l.total).filter_map(|i| l.row(i)).find(|r| r.text == needle)
        }
        let first_shown = find_row(&shown, "first").expect("shown thought row");
        assert!(first_shown.bg == Some(Style::default().on(c().thought)) && first_shown.bar.is_none() && first_shown.bg_inset == 2, "thinking body uses distinct thought role inset by 2 cols");
        assert_ne!(c().thought, c().surface, "thought background differs from user message surface");
        assert!(find_row(&shown, "→ read x").unwrap().bg.is_none() && find_row(&shown, "done").unwrap().bg.is_none(), "tool calls and assistant replies keep default background");
        let grouped = layout(&cache, &s, medium, 60, 0, None);
        assert!(find_row(&grouped, "+ Thought: Reading the code").unwrap().bg.is_none(), "collapsed + Thought toggle keeps default background");
        let head = (0..grouped.total).find_map(|i| grouped.head_at(i)).unwrap();
        let opened = BTreeMap::from([(head, true)]);
        let expanded = layout(&cache, &s, medium, 60, 0, Some(&opened));
        assert!(find_row(&expanded, "− Thought").unwrap().bg.is_none(), "expanded − Thought header stays above the box");
        let first_exp = find_row(&expanded, "first").expect("expanded thought row");
        assert!(first_exp.bg == Some(Style::default().on(c().thought)) && first_exp.bar.is_none() && first_exp.bg_inset == 2, "thoughts under - Thought use thought role inset by 2 cols");
        // At Low verbosity (nested inside Activity with indent = 2), inset must still be 2, not 4.
        let low_opened = BTreeMap::from([((1, Kind::Activity), true), ((1, Kind::Reasoning), true)]);
        let low_exp = layout(&cache, &s, Look::default(), 60, 0, Some(&low_opened));
        let low_thought = find_row(&low_exp, "first").expect("low-verbosity expanded thought row");
        assert_eq!(low_thought.bg_inset, 2, "nested thought box stays inset by 2 cols, not 4");
    }

    /// PR 88 audit finding 45: the footer says what a running turn waits on, including parallel tools and bare ends.
    #[test]
    fn the_phase_names_what_a_running_turn_waits_on() {
        use lykos_client::{Event, EventData, Store};
        let mut store = Store::default();
        let mut seq = 0u64;
        let mut push = |store: &mut Store, data: EventData| {
            seq += 1;
            assert!(store.apply(&Event { event: String::new(), session: "s1".into(), seq, from: None, data }));
        };
        let summary = SessionSummary { id: "s1".into(), cwd: "/w".into(), status: SessionStatus::Running, model: "m".into(), title: None, started_at: String::new(), origin: "tui".into(), ledger_session_id: None, specialist: None, effort: None };
        push(&mut store, EventData::SessionStatus { session: summary });
        push(&mut store, EventData::MessageUser { text: "go".into(), prompt_id: None });
        assert_eq!(phase(&store.sessions["s1"]), "waiting for the model");
        push(&mut store, EventData::ThinkingDelta { text: "hm".into(), output_tokens: None });
        assert_eq!(phase(&store.sessions["s1"]), "thinking");
        // Even a bare ThinkingEnd (no duration) closes thinking immediately in both phase and transcript layout.
        push(&mut store, EventData::ThinkingEnd { duration_ms: None });
        assert_eq!(phase(&store.sessions["s1"]), "waiting for the model");
        let cache = RefCell::new(Cache::default());
        let shown = Look { verbosity: Verbosity::Medium, show_thinking: true, animations: false, ..Look::default() };
        assert_eq!(text(&layout(&cache, &store.sessions["s1"], shown, 60, 0, None))[1], "Thought");
        push(&mut store, EventData::MessageDelta { text: "a".into(), output_tokens: None });
        assert_eq!(phase(&store.sessions["s1"]), "writing");
        // Even a bare MessageEnd (no model/duration) closes writing.
        push(&mut store, EventData::MessageEnd { model: None, duration_ms: None });
        assert_eq!(phase(&store.sessions["s1"]), "waiting for the model");
        // Parallel tools: if the second finishes first, the first still reports as running.
        push(&mut store, EventData::ToolStart { tool_id: "t1".into(), name: "bash".into(), summary: "sleep".into(), args: serde_json::Value::Null, parent_id: None });
        push(&mut store, EventData::ToolStart { tool_id: "t2".into(), name: "read".into(), summary: "a.rs".into(), args: serde_json::Value::Null, parent_id: None });
        assert_eq!(phase(&store.sessions["s1"]), "running read");
        push(&mut store, EventData::ToolEnd { note: None, tool_id: "t2".into(), name: "read".into(), ok: true, preview: None, diff: None, parent_id: None, duration_ms: None });
        assert_eq!(phase(&store.sessions["s1"]), "running bash");
        push(&mut store, EventData::ToolEnd { note: None, tool_id: "t1".into(), name: "bash".into(), ok: true, preview: None, diff: None, parent_id: None, duration_ms: None });
        assert_eq!(phase(&store.sessions["s1"]), "waiting for the model");
    }

    /// PR 88 audit findings 38, 39.
    #[test]
    fn a_reply_shows_its_model_and_time_and_a_thought_how_long_it_took() {
        let items = vec![
            Item::User("go".into()),
            Item::Thinking("hm".into(), Some(2_500)),
            Item::Assistant("done".into()),
            Item::ReplyEnd { model: Some("p/m".into()), duration_ms: Some(4_200) },
        ];
        let s = session(items, SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        assert_eq!(text(&layout(&cache, &s, medium, 60, 0, None)), ["go", "+ Thought for 2.5s", "done", "▣ p/m · 4.2s"]);
        let shown = Look { verbosity: Verbosity::Medium, show_thinking: true, ..Look::default() };
        assert_eq!(text(&layout(&cache, &s, shown, 60, 0, None))[1], "Thought for 2.5s");
    }

    #[test]
    fn a_running_run_says_what_runs_and_settled_blocks_are_kept() {
        let mut items = vec![Item::User("go".into()), tool("bash", ToolState::Running)];
        let s = session(items.clone(), SessionStatus::Running);
        let cache = RefCell::new(Cache::default());
        let look = Look { animations: false, ..Look::default() };
        assert_eq!(text(&layout(&cache, &s, look, 60, 0, None))[1], "⋯ Running command…");
        items[1] = tool("bash", ToolState::Ok);
        items.push(Item::Assistant("ok".into()));
        let mut s = session(items, SessionStatus::Running);
        let a = layout(&cache, &s, look, 60, 0, None);
        let b = layout(&cache, &s, look, 60, 0, None);
        assert!(Rc::ptr_eq(a.block(1).0, b.block(1).0), "a finished run is laid out once");
        assert!(Rc::ptr_eq(a.block(2).0, b.block(2).0), "unchanged streaming tail is reused across ticks");
        assert_eq!(a.item_row(2), Some(a.block(2).1));
        if let Item::Assistant(t) = &mut s.items[2] {
            t.push_str(" more");
        }
        let c = layout(&cache, &s, look, 60, 1, None);
        assert!(!Rc::ptr_eq(a.block(2).0, c.block(2).0), "a new delta re-lays out the streaming tail");
        drop((a, b, c));
        assert_eq!(cache.borrow().head_items, 2, "the settled run holds the prompt and the run");
        // A click on a group in the settled run lays it out again.
        let s = session(vec![Item::User("go".into()), tool("bash", ToolState::Ok), Item::Assistant("ok".into())], SessionStatus::Idle);
        let opened = BTreeMap::from([((1, Kind::Activity), true)]);
        assert!(text(&layout(&cache, &s, look, 60, 0, Some(&opened))).contains(&"$ x".to_string()));
        assert!(!text(&layout(&cache, &s, look, 60, 0, None)).contains(&"$ x".to_string()));
    }

    #[test]
    fn a_long_session_lays_out_only_what_is_new() {
        let mut items = Vec::new();
        for i in 0..10_000 {
            items.push(if i % 2 == 0 { Item::User(format!("q{i}")) } else { Item::Assistant(format!("a{i}")) });
        }
        let s = session(items, SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let first = layout(&cache, &s, Look::default(), 60, 0, None);
        let again = layout(&cache, &s, Look::default(), 60, 0, None);
        assert!(Rc::ptr_eq(&first.head, &again.head), "the settled run is shared, not walked");
        assert_eq!((first.total, again.total), (again.total, first.blocks().count() * 3), "a blank, the text, a blank");
        assert_eq!(again.row(again.total - 2).map(|r| r.text.as_str()), Some("a9999"));
    }

    /// PR 88 audit finding 47: a late tool end lays out its own block again, not the history before it.
    #[test]
    fn a_late_tool_end_keeps_the_blocks_before_it() {
        let mut items = Vec::new();
        for i in 0..10_000 {
            items.push(if i % 2 == 0 { Item::User(format!("q{i}")) } else { Item::Assistant(format!("a{i}")) });
        }
        let late = items.len();
        items.push(tool("bash", ToolState::Running));
        items.push(Item::Assistant("after".into()));
        let mut s = session(items, SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let look = Look { verbosity: Verbosity::High, animations: false, ..Look::default() };
        let before = layout(&cache, &s, look, 60, 0, None);
        s.items[late] = tool("bash", ToolState::Ok);
        (s.tool_ends, s.changed) = (1, vec![late]);
        let at = std::time::Instant::now();
        let after = layout(&cache, &s, look, 60, 0, None);
        let took = at.elapsed();
        assert!(Rc::ptr_eq(before.block(0).0, after.block(0).0), "the first block is kept");
        assert!(Rc::ptr_eq(before.block(late - 1).0, after.block(late - 1).0), "the block right before the tool is kept");
        assert!(!Rc::ptr_eq(before.block(late).0, after.block(late).0), "the tool's own block is laid out again");
        assert!(text(&after).contains(&"$ x".to_string()));
        eprintln!("relayout after a late tool end, 10,000 items: {took:?}");
    }

    #[test]
    fn codemode_with_200_nested_calls_renders_collapsed_and_expanded() {
        let mut store = lykos_client::Store::default();
        let summary = SessionSummary { id: "s1".into(), cwd: "/w".into(), status: SessionStatus::Idle, model: "m".into(), title: None, started_at: String::new(), origin: "tui".into(), ledger_session_id: None, specialist: None, effort: None };
        let mut seq = 0u64;
        let mut push = |data: lykos_client::EventData| {
            seq += 1;
            assert!(store.apply(&lykos_client::Event { event: "e".into(), session: "s1".into(), seq, from: None, data }));
        };
        push(lykos_client::EventData::SessionStatus { session: summary });
        push(lykos_client::EventData::MessageUser { text: "run script".into(), prompt_id: None });
        push(lykos_client::EventData::ToolStart {
            tool_id: "cm-1".into(),
            name: "codemode".into(),
            summary: "script".into(),
            args: serde_json::Value::Null,
            parent_id: None,
        });
        for idx in 1..=200u64 {
            let cid = format!("cm-1/{idx}");
            let name = if idx % 2 == 0 { "read" } else { "grep" };
            push(lykos_client::EventData::ToolStart {
                tool_id: cid.clone(),
                name: name.into(),
                summary: format!("arg-{idx}"),
                args: serde_json::Value::Null,
                parent_id: Some("cm-1".into()),
            });
            push(lykos_client::EventData::ToolEnd {
                note: None,
                tool_id: cid,
                name: name.into(),
                ok: idx % 40 != 0,
                preview: None,
                diff: None,
                parent_id: Some("cm-1".into()),
                duration_ms: Some(5),
            });
        }
        push(lykos_client::EventData::ToolEnd {
            note: None,
            tool_id: "cm-1".into(),
            name: "codemode".into(),
            ok: true,
            preview: Some("done".into()),
            diff: None,
            parent_id: None,
            duration_ms: Some(1500),
        });
        push(lykos_client::EventData::MessageDelta { text: "finished".into(), output_tokens: None });

        let s = &store.sessions["s1"];
        let cm_children = match &s.items[1] {
            Item::Tool { name, children, .. } if name == "codemode" => children.len(),
            other => panic!("expected codemode tool at item 1, got {other:?}"),
        };
        assert_eq!(cm_children, 200);

        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };

        // Collapsed by default: one summary line with nested count, failed count (5), and duration (1.5s).
        let collapsed = layout(&cache, s, medium, 80, 0, None);
        let collapsed_rows = text(&collapsed);
        assert!(
            collapsed_rows.iter().any(|r| r.contains("+ codemode (200 calls, 5 failed, 1.5s)")),
            "collapsed rows: {collapsed_rows:?}"
        );
        assert_eq!(collapsed_rows.len(), 3, "user + collapsed codemode + assistant");

        let cm_head = (0..collapsed.total).find_map(|r| collapsed.head_at(r)).expect("codemode head");
        assert_eq!(cm_head, (1, Kind::Codemode));

        // Expanded: header switches to `−` and all 200 nested rows render with name, status, and duration.
        let opened = BTreeMap::from([(cm_head, true)]);
        let expanded = layout(&cache, s, medium, 80, 0, Some(&opened));
        let expanded_rows = text(&expanded);
        assert!(
            expanded_rows.iter().any(|r| r.contains("− codemode (200 calls, 5 failed, 1.5s)")),
            "expanded header: {:?}",
            &expanded_rows[..3]
        );
        assert_eq!(expanded_rows.len(), 203, "user + codemode header + 200 nested rows + assistant");
        assert!(expanded_rows.iter().any(|r| r.contains("→ read") && r.ends_with(" 5ms")), "ok nested row");
        assert!(expanded_rows.iter().any(|r| r.contains("✗ read") && r.ends_with(" 5ms")), "failed nested row");
    }

    #[test]
    fn a_compaction_is_a_thought_line_that_opens_its_summary() {
        use lykos_client::EventData;
        let find_row = |l: &Layout, needle: &str| (0..l.total).filter_map(|i| l.row(i)).find(|r| r.text == needle).cloned();
        let mut store = lykos_client::Store::default();
        let summary = SessionSummary { id: "s1".into(), cwd: "/w".into(), status: SessionStatus::Running, model: "m".into(), title: None, started_at: String::new(), origin: "tui".into(), ledger_session_id: None, specialist: None, effort: None };
        let mut seq = 0u64;
        let mut push = |store: &mut lykos_client::Store, data: EventData| {
            seq += 1;
            assert!(store.apply(&lykos_client::Event { event: "e".into(), session: "s1".into(), seq, from: None, data }));
        };
        push(&mut store, EventData::SessionStatus { session: summary });
        push(&mut store, EventData::MessageUser { text: "go".into(), prompt_id: None });
        push(&mut store, EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        let cache = RefCell::new(Cache::default());
        let running = text(&layout(&cache, &store.sessions["s1"], Look::default(), 60, 0, None));
        assert!(running.iter().any(|r| r.ends_with("Compacting…")), "{running:?}");

        push(&mut store, EventData::Compaction { phase: "end".into(), aborted: false, error: None, summary: Some("## Goal
fix the wrap".into()) });
        push(&mut store, EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        push(&mut store, EventData::Compaction { phase: "end".into(), aborted: true, error: None, summary: None });
        let s = &store.sessions["s1"];
        let shut = layout(&cache, s, Look::default(), 60, 0, None);
        assert_eq!(text(&shut), ["go", "+ Compaction", "Compaction cancelled"]);
        let head = (0..shut.total).find_map(|r| shut.head_at(r)).expect("the compaction opens");
        assert_eq!(head, (1, Kind::Compaction));
        assert!((0..shut.total).filter_map(|r| shut.head_at(r)).count() == 1, "a cancelled one does not open");
        let row = find_row(&shut, "+ Compaction").expect("header");
        assert_eq!(row.style, compaction_style(), "its own colour");
        assert_ne!(row.style, Style::fg(c().gold), "not the thought's");

        let open = layout(&cache, s, Look::default(), 60, 0, Some(&BTreeMap::from([(head, true)])));
        let t = text(&open);
        assert_eq!(&t[1..4], ["− Compaction", "## Goal", "fix the wrap"], "{t:?}");
        assert!(t.contains(&"fix the wrap".to_string()));
        assert_eq!(find_row(&open, "fix the wrap").unwrap().bg, Some(Style::default().on(c().thought)), "the thought's box");
    }

    #[test]
    fn the_compaction_colour_reads_at_aa_on_every_light_background() {
        for p in theme::PALETTES.iter().filter(|p| p.light()) {
            theme::set(p.name);
            let fg = compaction_style().fg;
            for back in [c().base.unwrap(), c().surface, c().overlay] {
                assert!(theme::contrast(fg, back) >= 4.5, "{}: {:.2}", p.name, theme::contrast(fg, back));
            }
        }
        theme::set("sky");
    }

    #[test]
    fn idle_compaction_spins_until_end_or_session_close() {
        use lykos_client::EventData;
        let mut store = lykos_client::Store::default();
        let make_summary = |status| SessionSummary {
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
        let mut seq = 0u64;
        let mut push = |store: &mut lykos_client::Store, data: EventData| {
            seq += 1;
            assert!(store.apply(&lykos_client::Event { event: "e".into(), session: "s1".into(), seq, from: None, data }));
        };
        push(&mut store, EventData::SessionStatus { session: make_summary(SessionStatus::Idle) });
        push(&mut store, EventData::MessageUser { text: "go".into(), prompt_id: None });
        push(&mut store, EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });

        let cache = RefCell::new(Cache::default());
        let t0 = text(&layout(&cache, &store.sessions["s1"], Look::default(), 60, 0, None));
        let t1 = text(&layout(&cache, &store.sessions["s1"], Look::default(), 60, 1, None));
        assert_eq!(t0.last().map(String::as_str), Some("⠋ Compacting…"), "idle compaction shows spinner: {t0:?}");
        assert_eq!(t1.last().map(String::as_str), Some("⠙ Compacting…"), "spinner ticks across frames: {t1:?}");

        // Once the session ends without an end event, it reads "Compaction did not finish".
        push(&mut store, EventData::SessionStatus { session: make_summary(SessionStatus::Closed) });
        let closed = text(&layout(&cache, &store.sessions["s1"], Look::default(), 60, 2, None));
        assert_eq!(closed.last().map(String::as_str), Some("Compaction did not finish"), "{closed:?}");
    }

    #[test]
    fn replayed_interrupted_compaction_shows_did_not_finish() {
        use lykos_client::EventData;
        let mut store = lykos_client::Store::default();
        let summary = SessionSummary {
            id: "s1".into(),
            cwd: "/w".into(),
            status: SessionStatus::Idle,
            model: "m".into(),
            title: None,
            started_at: String::new(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        let mut seq = 0u64;
        let mut push = |store: &mut lykos_client::Store, data: EventData| {
            seq += 1;
            assert!(store.apply(&lykos_client::Event { event: "e".into(), session: "s1".into(), seq, from: None, data }));
        };
        push(&mut store, EventData::SessionStatus { session: summary });
        push(&mut store, EventData::TranscriptReset);
        push(&mut store, EventData::MessageUser { text: "go".into(), prompt_id: None });
        push(&mut store, EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None });
        push(&mut store, EventData::TranscriptReplayed);

        let s = &store.sessions["s1"];
        assert!(
            matches!(&s.items[1], Item::Compaction { running: false, failed: Some(f), .. } if f == "Compaction did not finish"),
            "the replay closes the compaction it never saw end: {:?}",
            s.items[1]
        );
        assert!(!s.is_compacting(), "so nothing waits on it");
        let cache = RefCell::new(Cache::default());
        let rows = text(&layout(&cache, s, Look::default(), 60, 0, None));
        assert_eq!(rows, ["go", "Compaction did not finish"]);
    }

    fn tool_with(name: &str, summary: &str, state: ToolState, preview: Option<&str>, diff: Option<lykos_client::DiffData>) -> Item {
        Item::Tool {
            id: format!("id-{name}"),
            name: name.into(),
            summary: summary.into(),
            state,
            note: None,
            preview: preview.map(str::to_string),
            diff,
            duration_ms: None,
            children: Vec::new(),
            tool_count: 0,
        }
    }

    #[test]
    fn bash_tool_shows_collapsed_tail_and_expands_on_toggle() {
        let out = (1..=10).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n");
        let s = session(
            vec![Item::User("run".into()), tool_with("bash", "seq 10", ToolState::Ok, Some(&out), None), Item::Assistant("done".into())],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let collapsed = layout(&cache, &s, medium, 60, 0, None);
        let t = text(&collapsed);
        assert_eq!(t, ["run", "$ seq 10", "… +7 lines", "line 8", "line 9", "line 10", "done"]);
        let head = (0..collapsed.total).find_map(|r| collapsed.head_at(r)).expect("bash tool is expandable");
        let opened = BTreeMap::from([(head, true)]);
        let expanded = layout(&cache, &s, medium, 60, 0, Some(&opened));
        let t_open = text(&expanded);
        assert!(t_open.contains(&"line 1".to_string()) && t_open.contains(&"line 10".to_string()), "{t_open:?}");
        assert!(!t_open.iter().any(|l| l.starts_with("… +")), "{t_open:?}");
        // Collapsing again restores the 3-line tail.
        let closed = layout(&cache, &s, medium, 60, 0, Some(&BTreeMap::from([(head, false)])));
        assert_eq!(text(&closed), t);

        // 4 lines: showing the 4th line avoids wasting a row on "… +1 line".
        let four = "a\nb\nc\nd";
        let s4 = session(vec![Item::User("run".into()), tool_with("bash", "four", ToolState::Ok, Some(four), None)], SessionStatus::Idle);
        let l4 = layout(&cache, &s4, medium, 60, 0, None);
        assert_eq!(text(&l4), ["run", "$ four", "a", "b", "c", "d"]);
    }

    #[test]
    fn edit_and_write_tools_show_coloured_inline_diff_and_expand() {
        let mut lines = vec![lykos_client::DiffLine { kind: "hunk".into(), text: "@@ -1,1 +1,14 @@".into() }];
        lines.push(lykos_client::DiffLine { kind: "del".into(), text: "old line".into() });
        for n in 1..=13 {
            lines.push(lykos_client::DiffLine { kind: "add".into(), text: format!("new line {n}") });
        }
        let diff = lykos_client::DiffData { path: "src/lib.rs".into(), lines, ..Default::default() };
        let s = session(
            vec![Item::User("fix".into()), tool_with("edit", "src/lib.rs", ToolState::Ok, None, Some(diff)), Item::Assistant("ok".into())],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let collapsed = layout(&cache, &s, medium, 80, 0, None);
        let t = text(&collapsed);
        assert!(t.contains(&"← edit src/lib.rs".to_string()), "{t:?}");
        assert!(!t.iter().any(|l| l.contains("@@")), "the raw header is not shown: {t:?}");
        assert!(t.contains(&" 1 - old line".to_string()) && t.contains(&" 9 + new line 9".to_string()), "numbered: {t:?}");
        assert!(t.iter().any(|l| l.contains("- old line")), "{t:?}");
        assert!(t.iter().any(|l| l.contains("+ new line 1")), "{t:?}");
        assert!(t.contains(&"… +4 lines".to_string()), "14 changed lines -> 10 shown + 4 hidden: {t:?}");
        assert!(!t.iter().any(|l| l.contains("new line 13")), "{t:?}");

        let del_row = (0..collapsed.total).filter_map(|r| collapsed.row(r)).find(|r| r.text.contains("- old line")).expect("del row");
        assert_eq!(del_row.bg, Some(crate::diff::background(crate::diff::Kind::Del).0));
        let add_row = (0..collapsed.total).filter_map(|r| collapsed.row(r)).find(|r| r.text.contains("+ new line 1")).expect("add row");
        assert_eq!(add_row.bg, Some(crate::diff::background(crate::diff::Kind::Add).0));

        let head = (0..collapsed.total).find_map(|r| collapsed.head_at(r)).expect("edit diff is expandable");
        let expanded = layout(&cache, &s, medium, 80, 0, Some(&BTreeMap::from([(head, true)])));
        let t_open = text(&expanded);
        assert!(t_open.iter().any(|l| l.contains("+ new line 13")), "{t_open:?}");
        assert!(!t_open.iter().any(|l| l.starts_with("… +")), "{t_open:?}");
    }

    #[test]
    fn a_collapsed_diff_of_a_minified_line_lays_out_ten_rows() {
        let line = "x".repeat(2_000_000);
        let lines = vec![
            lykos_client::DiffLine { kind: "hunk".into(), text: "@@ -1 +1 @@".into() },
            lykos_client::DiffLine { kind: "add".into(), text: line },
            lykos_client::DiffLine { kind: "add".into(), text: "after".into() },
        ];
        let diff = lykos_client::DiffData { path: "app.min.js".into(), lines, ..Default::default() };
        let s = session(vec![Item::User("fix".into()), tool_with("edit", "app.min.js", ToolState::Ok, None, Some(diff))], SessionStatus::Idle);
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let collapsed = layout(&cache, &s, medium, 80, 0, None);
        let t = text(&collapsed);
        let body = t.iter().filter(|l| l.starts_with("1 + ") || l.starts_with("    x")).count();
        assert_eq!(body, DIFF_COLLAPSED_LINES, "ten rows of the long line: {t:?}");
        assert!(t.contains(&"… +2 lines".to_string()), "the long line and the one after it are hidden: {t:?}");
        let head = (0..collapsed.total).find_map(|r| collapsed.head_at(r)).expect("the diff expands");
        let open = layout(&cache, &s, medium, 80, 0, Some(&BTreeMap::from([(head, true)])));
        assert!(text(&open).iter().any(|l| l.contains("+ after")), "opened, all of it shows");
        assert!((0..open.total).find_map(|r| open.head_at(r)).is_some(), "and it closes again");
    }

    #[test]
    fn failed_tool_shows_error_text_in_error_colour_and_expands() {
        let err = (1..=15).map(|n| format!("err line {n}")).collect::<Vec<_>>().join("\n");
        let s = session(
            vec![
                Item::User("go".into()),
                tool_with("read", "missing.rs", ToolState::Error, Some(&err), None),
                tool_with("bash", "false", ToolState::Error, Some(&err), None),
            ],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let ungrouped = Look { verbosity: Verbosity::Medium, grouping: false, ..Look::default() };
        let collapsed = layout(&cache, &s, ungrouped, 80, 0, None);
        let t = text(&collapsed);
        // Non-shell error shows head (first 10 lines + "… +5 lines").
        assert!(t.contains(&"err line 1".to_string()) && t.contains(&"err line 10".to_string()), "{t:?}");
        // Shell error shows tail (last 10 lines including err line 15).
        assert!(t.contains(&"err line 15".to_string()), "{t:?}");
        assert!(t.contains(&"… +5 lines".to_string()), "{t:?}");
        let err_row = (0..collapsed.total).filter_map(|r| collapsed.row(r)).find(|r| r.text == "err line 1").expect("error row");
        assert_eq!(err_row.style, Style::fg(c().love));

        let heads: Vec<GroupId> = (0..collapsed.total).filter_map(|r| collapsed.head_at(r)).collect();
        let read_head = heads.iter().copied().find(|(i, _)| *i == 1).expect("failed read is expandable");
        let expanded = layout(&cache, &s, ungrouped, 80, 0, Some(&BTreeMap::from([(read_head, true)])));
        let read_block_rows: Vec<&str> = expanded.block(1).0.rows.iter().map(|r| r.text.as_str()).collect();
        assert!(read_block_rows.contains(&"err line 15"), "expanding failed read shows all lines: {read_block_rows:?}");
    }

    #[test]
    fn read_tool_shows_no_body_by_default_and_expands_on_toggle() {
        let s = session(
            vec![Item::User("inspect".into()), tool_with("read", "src/main.rs", ToolState::Ok, Some("fn main() {}\n// line 2"), None)],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let high = Look { verbosity: Verbosity::High, ..Look::default() };
        let collapsed = layout(&cache, &s, high, 80, 0, None);
        let t = text(&collapsed);
        assert_eq!(t, ["inspect", "→ Explored: 1 read · main.rs", "→ read src/main.rs"], "read has no body by default: {t:?}");

        let read_head = (0..collapsed.total).filter_map(|r| collapsed.head_at(r)).find(|(_, k)| *k != Kind::Exploration).expect("read with preview can be toggled");
        let expanded = layout(&cache, &s, high, 80, 0, Some(&BTreeMap::from([(read_head, true)])));
        let t_open = text(&expanded);
        assert!(t_open.contains(&"fn main() {}".to_string()) && t_open.contains(&"// line 2".to_string()), "{t_open:?}");
    }

    #[test]
    fn tool_output_strips_ansi_escapes_and_expands_tabs() {
        let dirty = "\x1b[31mred\x1b[0m\tcol\x1b]0;window title\x07\x07";
        let s = session(
            vec![Item::User("go".into()), tool_with("bash", "echo", ToolState::Ok, Some(dirty), None)],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let t = text(&layout(&cache, &s, medium, 80, 0, None));
        assert_eq!(t, ["go", "$ echo", "red    col"]);
    }

    #[test]
    fn collapsed_body_for_10000_line_output_renders_bounded_rows_and_caches() {
        let huge = (1..=10_000).map(|n| format!("output line {n}")).collect::<Vec<_>>().join("\n");
        let long_single = "x".repeat(50_000);
        let s = session(
            vec![
                Item::User("go".into()),
                tool_with("bash", "huge", ToolState::Ok, Some(&huge), None),
                tool_with("bash", "wide", ToolState::Ok, Some(&long_single), None),
                Item::Assistant("done".into()),
            ],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let a = layout(&cache, &s, medium, 60, 0, None);
        let b = layout(&cache, &s, medium, 60, 0, None);
        assert!(a.block(1).0.rows.len() <= 5, "10,000-line collapsed bash renders bounded rows, got {}", a.block(1).0.rows.len());
        assert!(a.block(2).0.rows.len() <= 5, "50,000-char single-line collapsed bash renders bounded rows, got {}", a.block(2).0.rows.len());
        let t1: Vec<&str> = a.block(1).0.rows.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(t1, ["$ huge", "… +9997 lines", "output line 9998", "output line 9999", "output line 10000"]);
        assert!(Rc::ptr_eq(a.block(1).0, b.block(1).0), "settled tool block with body is cached across frames");
    }

    #[test]
    fn low_verbosity_activity_group_shows_tool_bodies_when_opened() {
        let out = (1..=6).map(|n| format!("row {n}")).collect::<Vec<_>>().join("\n");
        let s = session(
            vec![Item::User("go".into()), tool_with("bash", "cmd", ToolState::Ok, Some(&out), None), Item::Assistant("done".into())],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let shut = layout(&cache, &s, Look::default(), 60, 0, None);
        assert_eq!(text(&shut), ["go", "+ 1 command", "done"]);
        let opened_act = BTreeMap::from([((1, Kind::Activity), true)]);
        let act_open = layout(&cache, &s, Look::default(), 60, 0, Some(&opened_act));
        let t = text(&act_open);
        assert!(t.contains(&"$ cmd".to_string()) && t.contains(&"… +3 lines".to_string()) && t.contains(&"row 6".to_string()), "{t:?}");
        let tool_head = (0..act_open.total).filter_map(|r| act_open.head_at(r)).find(|(_, k)| *k != Kind::Activity).expect("nested bash head");
        let both = BTreeMap::from([((1, Kind::Activity), true), (tool_head, true)]);
        let full = text(&layout(&cache, &s, Look::default(), 60, 0, Some(&both)));
        assert!(full.contains(&"row 1".to_string()) && full.contains(&"row 6".to_string()), "{full:?}");
    }

    #[test]
    fn write_diff_and_failed_codemode_show_bodies_and_opened_hash_separates_tool_kind() {
        let write_diff = lykos_client::DiffData {
            path: "new.rs".into(),
            lines: vec![
                lykos_client::DiffLine { kind: "add".into(), text: "pub fn a() {}".into() },
                lykos_client::DiffLine { kind: "add".into(), text: "pub fn b() {}".into() },
            ],
            ..Default::default()
        };
        let cm_err = Item::Tool {
            id: "cm".into(),
            name: "codemode".into(),
            summary: "script".into(),
            state: ToolState::Error,
            note: None,
            preview: Some("script timed out".into()),
            diff: None,
            duration_ms: Some(1200),
            children: Vec::new(),
            tool_count: 0,
        };
        let s = session(
            vec![
                tool_with("bash", "seq 6", ToolState::Ok, Some("1\n2\n3\n4\n5\n6"), None),
                tool_with("read", "a.rs", ToolState::Ok, Some("hello"), None),
                tool_with("write", "new.rs", ToolState::Ok, None, Some(write_diff)),
                cm_err,
            ],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let medium = Look { verbosity: Verbosity::Medium, ..Look::default() };
        let base = layout(&cache, &s, medium, 80, 0, None);
        let t = text(&base);
        assert!(t.iter().any(|l| l.contains("+ pub fn a() {}")), "write shows inline diff: {t:?}");
        assert!(t.contains(&"script timed out".to_string()), "failed codemode shows error: {t:?}");

        // TUI-18 guard: ((0, Kind::Tool), false) and ((1, Kind::Exploration), false) must not hash equal.
        let a = BTreeMap::from([((0, Kind::Tool), true)]);
        let b = BTreeMap::from([((1, Kind::Exploration), true)]);
        let la = layout(&cache, &s, medium, 80, 0, Some(&a));
        let lb = layout(&cache, &s, medium, 80, 0, Some(&b));
        assert!(text(&la).contains(&"1".to_string()) && !text(&lb).contains(&"1".to_string()));
        assert!(!text(&la).contains(&"→ read a.rs".to_string()) && text(&lb).contains(&"→ read a.rs".to_string()));
    }

    #[test]
    fn non_markdown_items_strip_ansi_escapes_and_expand_tabs() {
        let s = session(
            vec![
                Item::User("u\t\x1b[32mhi\x1b[0m".into()),
                Item::Thinking("t\t\x1b[33mnote\x1b[0m".into(), None),
                Item::System("a\tb\x1b[31mred\x1b[0m".into()),
                Item::Compaction { running: false, summary: None, failed: Some("err\t\x1b[31mbad\x1b[0m".into()) },
            ],
            SessionStatus::Idle,
        );
        let cache = RefCell::new(Cache::default());
        let look = Look { show_thinking: true, verbosity: Verbosity::High, ..Look::default() };
        let l = layout(&cache, &s, look, 80, 0, None);
        let lines = text(&l);
        assert!(lines.contains(&"u    hi".to_string()), "user prompt sanitized: {lines:?}");
        assert!(lines.contains(&"t    note".to_string()), "thinking text sanitized: {lines:?}");
        assert!(lines.contains(&"a    bred".to_string()), "system line sanitized: {lines:?}");
        assert!(lines.contains(&"err    bad".to_string()), "compaction error sanitized: {lines:?}");
        assert!(lines.iter().all(|r| !r.contains('\x1b') && !r.contains('\t') && !r.contains("[31m")), "{lines:?}");
    }

    #[test]
    fn streaming_reply_caches_settled_prefix_and_skips_reparse_on_ticks() {
        let mut s = session(vec![Item::User("write a long reply".into()), Item::Assistant(String::new())], SessionStatus::Running);
        let cache = RefCell::new(Cache::default());
        let look = Look::default();

        // Stream 20 paragraphs and a fenced code block, laying out on each delta.
        let mut full = String::new();
        for i in 0..20 {
            let chunk = format!("Paragraph {i}: some streaming text with **bold** and `code`.\n\n");
            full.push_str(&chunk);
            if let Item::Assistant(t) = &mut s.items[1] {
                t.push_str(&chunk);
            }
            let _ = layout(&cache, &s, look, 60, i as u64, None);
        }
        let code = "```rust\nfn main() {\n    println!(\"hi\");\n}\n```\n\ntail line";
        full.push_str(code);
        if let Item::Assistant(t) = &mut s.items[1] {
            t.push_str(code);
        }
        let _ = layout(&cache, &s, look, 60, 21, None);

        // 10 animation ticks with no new delta must parse 0 bytes.
        crate::markdown::reset_parsed_bytes();
        for tick in 22..32 {
            let _ = layout(&cache, &s, look, 60, tick, None);
        }
        assert_eq!(crate::markdown::parsed_bytes(), 0, "80 ms animation ticks must not re-parse an unchanged streaming reply");

        // Appending a small delta to the tail must parse only the open tail, not the whole reply.
        crate::markdown::reset_parsed_bytes();
        if let Item::Assistant(t) = &mut s.items[1] {
            t.push_str(" more");
        }
        full.push_str(" more");
        let after_delta = layout(&cache, &s, look, 60, 32, None);
        assert!(
            crate::markdown::parsed_bytes() < full.len() / 4,
            "delta should only parse the open tail, not the full {} bytes (parsed {})",
            full.len(),
            crate::markdown::parsed_bytes()
        );

        // Incremental layout must produce the exact same rows as a fresh full layout.
        let fresh_cache = RefCell::new(Cache::default());
        let fresh = layout(&fresh_cache, &s, look, 60, 32, None);
        assert_eq!(text(&after_delta), text(&fresh), "incremental streaming layout must match full layout");
    }
}
