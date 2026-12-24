//! Completion for `/` commands and `@` files, as OpenCode's `component/prompt/autocomplete.tsx` at `4332e24` does
//! it: `/` at the start of the prompt completes commands, `@` after a space (or at the start) completes files, the
//! query is what follows up to the cursor, results are fuzzy with a prefix match scoring double. Ten show at a time and
//! the list scrolls with the selection, a row under it counting what is above and below (#58 item 1).
use lykos_client::CommandInfo;

/// The rows shown at once.
pub const LIMIT: usize = 10;
/// The most matches a list holds: past this a query narrows it.
const MAX: usize = 500;

/// What the prompt runs itself, before the session's own commands.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Local {
    Btw,
    Recap,
    Editor,
    Memory,
    Images,
    Queue,
    Stash,
    StashList,
    StashPop,
    Help,
    Models,
    Effort,
    Agents,
    Themes,
    Connect,
    Status,
    Context,
    Usage,
    Mcps,
    Permissions,
    Debug,
    /// Leaves the client; the sessions stay on the server.
    Exit,
    /// A session action (`keymap::DEFS`), P5 #42.
    Run(&'static str),
}

pub const LOCAL: [(Local, &str, &str); 35] = [
    (Local::Btw, "/btw", "Ask a side question; the answer stays out of the conversation"),
    (Local::Recap, "/recap", "Recap the task and the next step"),
    (Local::Editor, "/editor", "Open the prompt in your editor"),
    (Local::Memory, "/memory", "Open the project's memory file (AGENTS.md) in your editor"),
    (Local::Images, "/images", "View the images attached to the prompt"),
    (Local::Queue, "/queue", "Manage queued prompts"),
    (Local::Stash, "/stash", "Stash the prompt"),
    (Local::StashList, "/stash list", "List stashed prompts"),
    (Local::StashPop, "/stash pop", "Pop the last stashed prompt"),
    (Local::Help, "/help", "Every key, and the config layer that set it"),
    // OpenCode's slash names for its lists (`app.tsx`).
    (Local::Models, "/model", "Switch model"),
    (Local::Effort, "/effort", "Switch effort"),
    (Local::Agents, "/agents", "Switch specialist"),
    (Local::Themes, "/themes", "Switch theme"),
    (Local::Connect, "/connect", "Connect a provider"),
    (Local::Status, "/status", "View status"),
    (Local::Context, "/context", "What fills the context window"),
    (Local::Usage, "/usage", "Tokens, cache and spend"),
    (Local::Mcps, "/mcps", "MCP servers"),
    (Local::Permissions, "/permissions", "Manage permissions"),
    (Local::Debug, "/debug", "View debug info"),
    (Local::Run("command.palette.show"), "/config", "Open settings and command palette"),
    (Local::Run("session.new"), "/new", "Start a new session"),
    (Local::Run("session.new"), "/clear", "Start a new session"),
    (Local::Run("session.toggle.thinking"), "/thinking", "Expand or collapse thinking"),
    (Local::Run("session.verbosity.cycle"), "/verbose", "Cycle how much of each tool call shows"),
    (Local::Run("session.list"), "/sessions", "Switch session"),
    (Local::Run("open.menu"), "/open", "Open session or project"),
    (Local::Run("session.timeline"), "/timeline", "Jump to message"),
    (Local::Run("session.move"), "/worktrees", "Manage workspaces"),
    (Local::Run("messages.copy"), "/copy", "Copy last assistant message"),
    (Local::Run("diff.open"), "/diff", "Open diff viewer"),
    (Local::Run("session.todos.toggle"), "/todos", "Show or hide the todo list"),
    (Local::Exit, "/exit", "Exit the application"),
    (Local::Exit, "/quit", "Exit the application"),
];

/// The session's own commands typed bare open their list; with an argument they go to the session.
pub fn bare(name: &str) -> Option<Local> {
    match name {
        "/model" => Some(Local::Models),
        "/effort" => Some(Local::Effort),
        "/specialist" => Some(Local::Agents),
        "/permissions" => Some(Local::Permissions),
        "/login" => Some(Local::Connect),
        "/resume" => Some(Local::Run("session.list")),
        "/hotkeys" => Some(Local::Help),
        "/rename" => Some(Local::Run("session.rename")),
        _ => None,
    }
}

pub fn local(name: &str) -> Option<Local> {
    LOCAL.iter().find(|(_, n, _)| *n == name).map(|(l, _, _)| *l)
}

#[derive(Clone, Debug, PartialEq)]
pub enum Pick {
    Local(Local),
    /// A session command, inserted as typed.
    Command(String),
    File(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub label: String,
    pub detail: String,
    pub pick: Pick,
    /// A command that runs with no argument, so Tab runs it (#58 item 15).
    pub bare: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Trigger {
    Slash,
    At,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Menu {
    pub trigger: Trigger,
    /// The byte offset of the `/` or `@`.
    pub at: usize,
    pub entries: Vec<Entry>,
    pub selected: usize,
    /// The first entry shown while the mouse selects: the window stays put under it.
    pub pinned: Option<usize>,
}

impl Menu {
    /// The first entry shown in a window of `room`: the selection stays in the middle, except near either end, or
    /// smoothly scrolled from where the mouse left it.
    pub fn first(&self, room: usize) -> usize {
        match self.pinned {
            Some(p) => keep_in_view(p, self.selected, 1, self.entries.len(), room),
            None => centered(self.selected, 1, self.entries.len(), room),
        }
    }

    /// The rows it takes: the window, and a count row when there is more than fits.
    pub fn height(&self) -> usize {
        self.entries.len().min(LIMIT) + usize::from(self.entries.len() > LIMIT)
    }
}

/// The first of `room` rows shown out of `len`, keeping the item at `at` (`span` rows tall) in the middle, except
/// near either end: what the completion and every dialog list scroll by.
pub fn centered(at: usize, span: usize, len: usize, room: usize) -> usize {
    at.saturating_sub(room.saturating_sub(span) / 2).min(len.saturating_sub(room))
}

/// Adjusts `skip` by the smallest amount needed to keep `[at, at + span)` inside `[skip, skip + room)`.
pub fn keep_in_view(skip: usize, at: usize, span: usize, len: usize, room: usize) -> usize {
    let max = len.saturating_sub(room);
    let mut p = skip.min(max);
    if at < p {
        p = at;
    } else if at + span > p + room {
        p = (at + span).saturating_sub(room);
    }
    p.min(max)
}

/// Which completion the cursor is in, if any: the trigger, its offset, and the query.
pub fn trigger(text: &str, cursor: usize) -> Option<(Trigger, usize, &str)> {
    let before = &text[..cursor];
    if let Some(q) = before.strip_prefix('/') {
        if !q.contains(char::is_whitespace) || local(before).is_some() || LOCAL.iter().any(|(_, n, _)| n.starts_with(before)) {
            return Some((Trigger::Slash, 0, q));
        }
    }
    let at = before.rfind(|c: char| c == '@' || c.is_whitespace())?;
    if !before[at..].starts_with('@') {
        return None;
    }
    if at > 0 && !before[..at].ends_with(char::is_whitespace) {
        return None;
    }
    Some((Trigger::At, at, &before[at + 1..]))
}

/// A subsequence match, case-insensitive; higher is better. Consecutive letters and an early start score more,
/// and a prefix match doubles the score.
pub fn score(query: &str, candidate: &str) -> Option<u32> {
    let q: Vec<char> = query.to_lowercase().chars().collect();
    score_of(&q, candidate)
}

/// `score` for a query already in lower case.
fn score_of(q: &[char], candidate: &str) -> Option<u32> {
    if q.is_empty() {
        return Some(1);
    }
    if candidate.is_ascii() {
        score_chars(q, candidate.bytes().map(|b| b.to_ascii_lowercase() as char))
    } else {
        score_chars(q, candidate.to_lowercase().chars())
    }
}

fn score_chars(q: &[char], candidate: impl Iterator<Item = char>) -> Option<u32> {
    let (mut qi, mut run, mut total, mut first, mut len) = (0, 0u32, 0u32, None, 0usize);
    // The first letters matched one after another from the start: the query is a prefix.
    let mut prefix = true;
    for ch in candidate {
        if qi < q.len() && ch == q[qi] {
            first.get_or_insert(len);
            run += 1;
            total += 10 + run * 5;
            qi += 1;
        } else {
            prefix &= qi == q.len();
            run = 0;
        }
        len += 1;
    }
    if qi < q.len() {
        return None;
    }
    let start_bonus = 50u32.saturating_sub(first.unwrap_or(0) as u32);
    let base = total + start_bonus + 100u32.saturating_sub(len as u32).min(100) / 10;
    Some(if prefix { base * 2 } else { base })
}

fn rank(query: &str, entries: impl Iterator<Item = Entry>, key: impl Fn(&Entry) -> &str) -> Vec<Entry> {
    let mut scored: Vec<(u32, Entry)> = entries.filter_map(|e| score(query, key(&e)).map(|s| (s, e))).collect();
    scored.sort_by_key(|e| std::cmp::Reverse(e.0));
    scored.into_iter().take(MAX).map(|(_, e)| e).collect()
}

pub fn commands(query: &str, session: &[CommandInfo]) -> Vec<Entry> {
    rank(query, all_commands(session).into_iter(), |e| e.label.trim_start_matches('/'))
}

/// Every command, the prompt's own first: what the completion ranks and the palette lists.
pub fn all_commands(session: &[CommandInfo]) -> Vec<Entry> {
    let locals = LOCAL.iter().map(|(l, n, d)| Entry { label: n.to_string(), detail: d.to_string(), pick: Pick::Local(*l), bare: *l != Local::Btw });
    // A built-in that takes no argument, or does something useful without one (it lists, reports or opens its
    // picker). One whose description shows an argument (`<provider>`), and `/followup`, need one.
    let theirs = session.iter().filter(|c| local(&c.name).is_none()).map(|c| Entry {
        label: c.name.clone(),
        detail: c.description.clone(),
        pick: Pick::Command(c.name.clone()),
        bare: bare(&c.name).is_some() || (c.source == "builtin" && !c.description.contains('<') && !matches!(c.name.as_str(), "/followup" | "/btw")),
    });
    locals.chain(theirs).collect()
}

/// Scored where they are: a repository has up to 200,000 of them, and only the ones shown are copied.
pub fn files(query: &str, files: &[String]) -> Vec<Entry> {
    let q: Vec<char> = query.to_lowercase().chars().collect();
    let mut scored: Vec<(u32, &String)> = files.iter().filter_map(|f| score_of(&q, f).map(|s| (s, f))).collect();
    scored.sort_by_key(|e| std::cmp::Reverse(e.0));
    scored.into_iter().take(MAX).map(|(_, f)| Entry { label: f.clone(), detail: String::new(), pick: Pick::File(f.clone()), bare: false }).collect()
}

pub const IMAGE_EXTENSIONS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

pub fn is_image(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// Built-in session commands known even before a session has booted and sent its `commands` event.
const SESSION_BUILTINS: &[&str] = &[
    "/help", "/hotkeys", "/session", "/copy", "/export", "/undo", "/redo", "/rewind",
    "/verbose", "/thinking", "/effort", "/usage", "/context", "/mode", "/permissions",
    "/add-dir", "/init", "/resume", "/fork", "/close-session", "/rename", "/name",
    "/exit", "/quit", "/compact", "/followup", "/specialist", "/output-style",
    "/codemode", "/model", "/login", "/provider", "/credential", "/new", "/clear",
];

/// Whether `word` (without its leading `/`) is a command word rather than a path like `/usr/bin`.
pub fn is_command_word(word: &str) -> bool {
    let mut chars = word.chars();
    let Some(first) = chars.next() else { return false };
    first.is_ascii_alphabetic() && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
}

/// Whether `command` (with its leading `/`) is a known local, built-in, skill, or extension command.
pub fn is_known_command(command: &str, session_commands: &[CommandInfo]) -> bool {
    let lower = command.to_ascii_lowercase();
    LOCAL.iter().any(|(_, n, _)| n.split_whitespace().next() == Some(lower.as_str()))
        || bare(&lower).is_some()
        || SESSION_BUILTINS.contains(&lower.as_str())
        || session_commands.iter().any(|c| c.name.eq_ignore_ascii_case(&lower))
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut dp: Vec<usize> = (0..=b.len()).collect();
    for (i, &ca) in a.iter().enumerate() {
        let mut prev = dp[0];
        dp[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            let tmp = dp[j + 1];
            let cost = usize::from(ca != cb);
            dp[j + 1] = (dp[j + 1] + 1).min(dp[j] + 1).min(prev + cost);
            prev = tmp;
        }
    }
    dp[b.len()]
}

/// Closest known slash commands to a mistyped `word` (without leading `/`), for "Unknown command /word".
pub fn closest_commands(word: &str, session_commands: &[CommandInfo], limit: usize) -> Vec<String> {
    let q = word.to_ascii_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let max_dist = (q.len() / 2).max(2);
    let mut seen = std::collections::BTreeSet::new();
    let mut candidates = Vec::new();
    for (_, name, _) in LOCAL {
        let base = name.split_whitespace().next().unwrap_or(name);
        if seen.insert(base.to_ascii_lowercase()) {
            candidates.push(base.to_string());
        }
    }
    for &name in SESSION_BUILTINS {
        if seen.insert(name.to_ascii_lowercase()) {
            candidates.push(name.to_string());
        }
    }
    for c in session_commands {
        if seen.insert(c.name.to_ascii_lowercase()) {
            candidates.push(c.name.clone());
        }
    }
    let mut scored: Vec<(usize, String)> = candidates
        .into_iter()
        .filter_map(|name| {
            let bare = name.trim_start_matches('/').to_ascii_lowercase();
            let d = edit_distance(&q, &bare);
            let prefix = bare.starts_with(&q) || q.starts_with(&bare);
            (prefix || d <= max_dist).then_some(((if prefix { 0 } else { 10 }) + d, name))
        })
        .collect();
    scored.sort();
    scored.into_iter().take(limit).map(|(_, name)| name).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_built_in_commands_are_the_servers() {
        let ts = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../lykos/surface/commands.ts")).unwrap();
        let list = ts.split("BUILTIN_COMMANDS").nth(1).and_then(|s| s.split("\n];").next()).unwrap();
        let theirs: std::collections::BTreeSet<&str> = list.split("name: \"").skip(1).filter_map(|s| s.split('"').next()).collect();
        assert_eq!(theirs, SESSION_BUILTINS.iter().copied().collect());
    }

    #[test]
    fn slash_completes_at_the_start_and_at_after_a_space() {
        assert_eq!(trigger("/st", 3), Some((Trigger::Slash, 0, "st")));
        assert_eq!(trigger("/stash p", 8), Some((Trigger::Slash, 0, "stash p")));
        assert_eq!(trigger("/btw why", 8), None, "past the command: no completion");
        assert_eq!(trigger("look at @src/ma", 15), Some((Trigger::At, 8, "src/ma")));
        assert_eq!(trigger("a@b", 3), None, "an @ inside a word is not a mention");
        assert_eq!(trigger("@x y", 4), None);
        assert_eq!(trigger("x /y", 4), None);
    }

    #[test]
    fn a_prefix_beats_a_scattered_match_and_ten_show() {
        let names: Vec<String> = ["src/main.rs", "docs/maintenance.md", "Makefile"].iter().map(|s| s.to_string()).collect();
        assert_eq!(files("ma", &names)[0].label, "Makefile");
        assert!(files("zz", &names).is_empty());
        let many: Vec<String> = (0..30).map(|i| format!("f{i}")).collect();
        let all = files("f", &many);
        assert_eq!(all.len(), 30, "every match, so the list scrolls to each");
        let mut m = Menu { trigger: Trigger::At, at: 0, entries: all, selected: 0, pinned: None };
        assert_eq!((m.first(LIMIT), m.height()), (0, LIMIT + 1));
        m.selected = 14;
        assert_eq!(m.first(LIMIT), 10, "the selection stays in the middle");
        m.selected = 2;
        assert_eq!(m.first(LIMIT), 0, "near the top the window does not move");
        m.selected = 29;
        assert_eq!(m.first(LIMIT), 20, "nor near the bottom");
        let got = commands("stash", &[]);
        assert_eq!(got[0].label, "/stash");
        assert!(got.iter().any(|e| e.label == "/stash pop"));
    }

    #[test]
    fn session_commands_follow_the_local_ones() {
        let theirs = [
            CommandInfo { name: "/skill:tdd".into(), description: "tests first".into(), source: "skill".into() },
            CommandInfo { name: "/context".into(), description: "what is occupying the context window".into(), source: "builtin".into() },
            CommandInfo { name: "/login".into(), description: "add a credential: /login <provider>".into(), source: "builtin".into() },
            CommandInfo { name: "/followup".into(), description: "queue a follow-up".into(), source: "builtin".into() },
            CommandInfo { name: "/model".into(), description: "switch model: /model <provider/model>".into(), source: "builtin".into() },
        ];
        let got = commands("tdd", &theirs);
        assert_eq!(got[0].pick, Pick::Command("/skill:tdd".into()));
        let bare_of = |name: &str| all_commands(&theirs).into_iter().find(|e| e.label == name).map(|e| e.bare);
        assert_eq!(bare_of("/skill:tdd"), Some(false), "a skill takes the prompt");
        assert_eq!(bare_of("/context"), Some(true));
        assert_eq!(bare_of("/login"), Some(true), "bare, it opens its list");
        assert_eq!(bare_of("/followup"), Some(false));
        assert_eq!(bare_of("/model"), Some(true));
        assert_eq!(bare_of("/effort"), Some(true));
        assert_eq!(commands("eff", &[])[0].pick, Pick::Local(Local::Effort));
        assert_eq!(all_commands(&theirs).iter().filter(|e| e.label.starts_with("/model")).count(), 1, "one /model, no /models");
        assert_eq!(bare_of("/btw"), Some(false));
        assert!(is_image("a/B.PNG") && !is_image("a.rs"));
    }
}
