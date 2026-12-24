//! `lykos-tui`: Lykos's terminal interface (P5 #37). It draws at once, connects to the engine server on a
//! thread (starting one when none runs), and from then on waits on one channel for keys, server events and
//! request replies. It sleeps while nothing on screen moves and draws only after a change.
mod app;
mod clock;
mod composer;
mod diff;
mod diffview;
mod editor;
mod form;
mod history;
mod keymap;
mod login;
mod markdown;
mod menu;
mod models;
mod mouse;
mod mini;
mod paste;
mod prefs;
mod pty;
mod request;
mod sidebar;
mod stash;
mod tabs;
mod terminal;
mod theme;
mod transcript;
mod view;
mod wrap;

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use crossterm::event::Event as TermEvent;
use lykos_client::{Client, Event, EventData, Options, SessionOptions, SessionStatus, SessionSummary, Update};
use lykos_term::{Buffer, Style, Terminal, TerminalGuard};
use serde_json::{json, Value};

use app::{Action, App, Link, Then};

/// One frame of the spinner.
const TICK: Duration = Duration::from_millis(80);

enum Msg {
    Input(TermEvent),
    /// A paste the input thread read (`paste::Read::Paste`).
    Paste { text: String, after: Option<char>, full: bool },
    /// An image read from the system clipboard on `prompt.paste`.
    ClipboardImage(Option<paste::ClipboardImage>),
    Server(Update),
    Connected,
    /// The engine server runs an older build than the one on disk.
    Stale,
    ConnectFailed(String),
    Started(String),
    /// A request failed; for a prompt, its text, to put back.
    Failed(String),
    /// A prompt of this session that did not go through: its text and images come back to it.
    PromptFailed { session: String, message: String, text: String, images: Vec<editor::PastedImage> },
    /// The session under way could not start.
    StartFailed(String),
    /// An answer did not reach its session: the session, the request's id, and why.
    AnswerFailed(String, String, String),
    /// A compaction's cancel failed, for that session.
    CancelFailed(String, String),
    Files(String, Vec<String>),
    /// A side question's session, prompt, and answer.
    Aside(String, String, Result<String, String>),
    /// A recap's answer: the session, whether it was asked while away, and the text.
    Recap(String, bool, Result<String, String>),
    /// A `!` command ended: the session, and whether it could be run.
    Shell(String, Result<(), String>),
    /// `config.keybinds`' answer.
    Keybinds(Result<Value, String>),
    /// `session.options`' answer.
    Options(String, Result<SessionOptions, String>),
    /// An `Action::Call`'s answer.
    Reply(Then, Result<Value, String>),
    /// A terminal's output, or `None` once its shell exited (P5 #48).
    Term(u64, Option<Vec<u8>>),
}

/// The input thread reads the terminal unless `pause` is set, and says so in `parked`: the external editor owns
/// the terminal meanwhile. It polls a fifth of a second at a time so it can see the flag.
struct Input {
    pause: AtomicBool,
    parked: AtomicBool,
}

const INPUT_POLL: Duration = Duration::from_millis(200);

struct Args {
    cwd: String,
    model: Option<String>,
    trust: bool,
    mini: bool,
    session: Option<String>,
    prompt: Option<String>,
}

const HELP: &str = "lykos-tui [--cwd DIR] [--model PROVIDER/MODEL] [--trust-workspace] [--mini] [-s ID] [--prompt TEXT]\n\
  --cwd DIR            the workspace (default: the current directory)\n\
  --model M            the model for new sessions (default: the config's)\n\
  --trust-workspace    start sessions in a workspace not yet trusted\n\
  --mini               no full screen: the transcript goes into the terminal's scrollback\n\
  -s, --session ID     resume the ledger session ID\n\
  --prompt TEXT        send TEXT as the first prompt\n";

fn args() -> Result<Args, String> {
    let mut out = Args { cwd: String::new(), model: None, trust: false, mini: false, session: None, prompt: None };
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--cwd" => out.cwd = it.next().ok_or("--cwd needs a directory")?,
            "--model" => out.model = Some(it.next().ok_or("--model needs a model")?),
            "--trust-workspace" => out.trust = true,
            "--mini" => out.mini = true,
            "-s" | "--session" => out.session = Some(it.next().ok_or("--session needs a session id")?),
            "--prompt" => out.prompt = Some(it.next().ok_or("--prompt needs a text")?),
            "-h" | "--help" => return Err(HELP.into()),
            "-V" | "--version" => return Err(format!("lykos-tui {}\n", env!("CARGO_PKG_VERSION"))),
            other => return Err(format!("unknown argument: {other}\n{HELP}")),
        }
    }
    if out.cwd.is_empty() {
        out.cwd = std::env::current_dir().map_err(|e| e.to_string())?.display().to_string();
    }
    Ok(out)
}

fn main() {
    let args = match args() {
        Ok(a) => a,
        Err(text) => {
            print!("{text}");
            std::process::exit(if text.starts_with("unknown") || text.contains("needs") { 2 } else { 0 });
        }
    };
    if let Err(e) = run(args) {
        eprintln!("lykos-tui: {e}");
        std::process::exit(1);
    }
    // The input thread is blocked reading the terminal; exit rather than wait for it.
    std::process::exit(0);
}

fn run(args: Args) -> io::Result<()> {
    let (w, h) = crossterm::terminal::size()?;
    let guard = if args.mini { TerminalGuard::enter_inline()? } else { TerminalGuard::enter()? };
    let mut term = if args.mini {
        let row = crossterm::cursor::position().map_or(h.saturating_sub(1), |(_, y)| y);
        Terminal::inline(io::stdout(), w, h, row, 6)
    } else {
        Terminal::new(io::stdout(), w, h)
    };
    let mut mini = args.mini.then(mini::Mini::default);
    let mut app = App::new(args.cwd.clone());
    app.mini = args.mini;
    // OpenCode draws at once: the TUI starts on the settings this directory had last time (keys, colours, the
    // defaults the header names) while the engine server starts, and takes the server's when they arrive. Only a
    // first run here, with nothing remembered, shows the loading screen.
    let remembered = settings_cache().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()).and_then(|mut v| v.get_mut(&args.cwd).map(serde_json::Value::take));
    app.loading = !args.mini && remembered.is_none();
    if let Some(v) = remembered {
        app.on_config(Ok(v));
    }
    app.resume = args.session.clone();
    if let Some(p) = args.prompt.clone().filter(|p| !p.trim().is_empty()) {
        app.queue_first(p);
    }
    app.history = history::History::load(Some(PathBuf::from(&args.cwd).join(".lykos").join("history.json")));
    app.stash = stash::Stash::load(state_dir().map(|d| d.join("prompt-stash.jsonl")));
    app.prefs = prefs::Prefs::load(state_dir().map(|d| d.join("state.json")));
    if let Some(name) = app.prefs.theme.clone() {
        theme::set(&name);
    } else if light_background(std::env::var("COLORFGBG").ok().as_deref()) {
        theme::set(theme::c().pair);
    }
    #[cfg(unix)]
    lykos_term::set_truecolor(matches!(std::env::var("COLORTERM").as_deref(), Ok("truecolor" | "24bit")) || std::env::var("TERM").is_ok_and(|t| ["kitty", "ghostty", "alacritty", "wezterm", "foot", "direct"].iter().any(|k| t.contains(k))));
    app.input_cols = view::input_cols(&app, w);
    if std::env::var_os("BENCH_STREAM").is_some() {
        bench(&mut app, &mut term);
        drop(guard);
        return Ok(());
    }
    if mini.is_some() {
        entry_splash(&mut term, &app.cwd);
    }
    frame(&mut term, &app, &mut mini)?;

    let (tx, rx) = mpsc::channel::<Msg>();
    let input = Arc::new(Input { pause: AtomicBool::new(false), parked: AtomicBool::new(false) });
    let reader = (tx.clone(), input.clone());
    thread::Builder::new().name("lykos-input".into()).spawn(move || {
        let (tx, flags) = reader;
        let send = |evs: Vec<paste::Read>| {
            evs.into_iter().all(|r| {
                tx.send(match r {
                    paste::Read::Event(ev) => Msg::Input(ev),
                    paste::Read::Paste { text, after, full } => Msg::Paste { text, after, full },
                })
                .is_ok()
            })
        };
        let mut reader = paste::Reader::default();
        loop {
            if flags.pause.load(Ordering::SeqCst) {
                flags.parked.store(true, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(20));
                continue;
            }
            flags.parked.store(false, Ordering::SeqCst);
            match crossterm::event::poll(INPUT_POLL) {
                Ok(false) => continue,
                Ok(true) if flags.pause.load(Ordering::SeqCst) => continue,
                Ok(true) => {}
                Err(_) => return,
            }
            let Ok(ev) = crossterm::event::read() else { return };
            let events = if cfg!(windows) { reader.read(ev, Instant::now(), paste::ctrl_shift_held, paste::waiting) } else { Ok(vec![paste::Read::Event(ev)]) };
            let Ok(evs) = events else { return };
            if !send(evs) {
                return;
            }
        }
    })?;
    let (act_tx, act_rx) = mpsc::channel::<Action>();
    let opts = Options::from_env("lykos-tui")?;
    let cancel = Arc::new(AtomicBool::new(false));
    let side = (opts.clone(), tx.clone(), args.cwd.clone());
    let term_tx = std::sync::Mutex::new(tx.clone());
    // Interrupts and answers go on a connection of their own: one slow request on the main worker (a session waking
    // for its options, a job call) must never hold the way out of a turn or the answer to another tab's approval.
    let (urgent_tx, urgent_rx) = mpsc::channel::<Action>();
    {
        let (opts, tx, cancel) = (opts.clone(), tx.clone(), cancel.clone());
        thread::Builder::new().name("lykos-urgent".into()).spawn(move || urgent(opts, urgent_rx, tx, cancel))?;
    }
    {
        let cancel = cancel.clone();
        thread::Builder::new().name("lykos-requests".into()).spawn(move || requests(opts, args, act_rx, tx, cancel))?;
    }

    let sink: terminal::Sink = Arc::new(move |id, data| {
        if let Ok(t) = term_tx.lock() {
            let _ = t.send(Msg::Term(id, data));
        }
    });
    let mut title = String::new();
    let mut last_tick = Instant::now();
    loop {
        // Asleep with nothing to animate, the loop still wakes when a recap falls due.
        let wake = if app.animating() { Some(app.tick_every().saturating_sub(last_tick.elapsed())) } else { app.recap_due().map(|at| at.saturating_duration_since(Instant::now())) };
        let first = if let Some(wait) = wake {
            match rx.recv_timeout(wait) {
                Ok(m) => Some(m),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(m) => Some(m),
                Err(_) => break,
            }
        };
        let mut actions = Vec::new();
        let mut quit = false;
        let mut dirty = false;
        for msg in first.into_iter().chain(std::iter::from_fn(|| rx.try_recv().ok())) {
            if let Msg::Input(TermEvent::Resize(w, h)) = msg {
                term.resize(w, h);
                app.input_cols = view::input_cols(&app, w);
                dirty = true;
                continue;
            }
            app.input_cols = view::input_cols(&app, term.screen().0);
            let (changed, acts) = handle(&mut app, msg, term.size().1 as usize);
            dirty |= changed;
            actions.extend(acts);
        }
        if app.animating() && last_tick.elapsed() >= app.tick_every() {
            actions.extend(app.on_tick(Instant::now()));
            last_tick = Instant::now();
            dirty = true;
        }
        actions.extend(app.poll_recap(Instant::now()));
        if !actions.is_empty() {
            dirty = true;
        }
        for a in actions {
            match a {
                Action::Quit => {
                    cancel.store(true, Ordering::Relaxed);
                    quit = true;
                }
                Action::Copy(text) => copy(&mut term, &text),
                Action::Notify { title, body } => notify(&mut term, &title, &body),
                Action::OpenUrl(url) => open_url(&url),
                Action::PasteImage => {
                    let tx = side.1.clone();
                    let _ = thread::Builder::new().name("lykos-clip".into()).spawn(move || {
                        let _ = tx.send(Msg::ClipboardImage(paste::read_clipboard_image()));
                    });
                }
                Action::ListFiles(dir) => {
                    let tx = side.1.clone();
                    let _ = thread::Builder::new().name("lykos-files".into()).spawn(move || {
                        let files = list_files(&dir);
                        let _ = tx.send(Msg::Files(dir, files));
                    });
                }
                Action::Aside { session, text } => {
                    let (opts, tx) = (side.0.clone(), side.1.clone());
                    let _ = thread::Builder::new().name("lykos-aside".into()).spawn(move || {
                        let answer = Client::connect(opts)
                            .and_then(|mut c| c.request("session.aside", json!({ "session": &session, "text": &text })))
                            .map(|v| v["answer"].as_str().unwrap_or_default().to_string())
                            .map_err(|e| e.to_string());
                        let _ = tx.send(Msg::Aside(session, text, answer));
                    });
                }
                Action::Shell { session, command } => {
                    let (opts, tx) = (side.0.clone(), side.1.clone());
                    let _ = thread::Builder::new().name("lykos-shell".into()).spawn(move || {
                        let result = Client::connect(opts).and_then(|mut c| c.request("session.shell", json!({ "session": &session, "command": &command }))).map(|_| ()).map_err(|e| e.to_string());
                        let _ = tx.send(Msg::Shell(session, result));
                    });
                }
                Action::Recap { session, away } => {
                    let (opts, tx) = (side.0.clone(), side.1.clone());
                    let _ = thread::Builder::new().name("lykos-recap".into()).spawn(move || {
                        let answer = Client::connect(opts)
                            .and_then(|mut c| c.request("session.recap", json!({ "session": &session, "away": away })))
                            .map(|v| v["answer"].as_str().unwrap_or_default().to_string())
                            .map_err(|e| e.to_string());
                        let _ = tx.send(Msg::Recap(session, away, answer));
                    });
                }
                Action::Editor(text) => {
                    let (out, err) = external_editor(&input, &text);
                    app.edited_externally(out, err);
                    term.invalidate();
                }
                Action::OpenFile(path) => {
                    if let Some(err) = open_file_in_editor(&input, &path) {
                        app.toast(app::ToastKind::Error, err);
                    }
                    term.invalidate();
                }
                Action::NewTerminal => {
                    let (w, h) = term.screen();
                    let (cols, rows) = terminal::size_for(w, h);
                    let id = app.terms.next_id();
                    match terminal::Term::spawn(id, &app.work_dir(), cols, rows, sink.clone()) {
                        Ok(t) => {
                            app.terms.add(t);
                            app.side.open = false;
                            app.composer = None;
                        }
                        Err(e) => app.notice = Some(format!("cannot open a terminal: {e}")),
                    }
                }
                Action::Suspend => {
                    suspend(&input);
                    term.invalidate();
                }
                a @ (Action::Interrupt { .. } | Action::StopShell { .. } | Action::CancelCompaction { .. } | Action::Answer { .. }) => {
                    let _ = urgent_tx.send(a);
                }
                a => {
                    let _ = act_tx.send(a);
                }
            }
        }
        if quit {
            break;
        }
        fit_terminals(&mut app, term.screen());
        // `terminal.title` (P5 #48): the session's title, or nothing once turned off.
        let want = if app.prefs.terminal_title && !app.mini { app.window_title() } else { String::new() };
        if want != title {
            set_title(&mut term, &want);
            title = want;
        }
        if !dirty {
            continue;
        }
        frame(&mut term, &app, &mut mini)?;
    }
    if !title.is_empty() {
        set_title(&mut term, "");
    }
    if mini.is_some() {
        frame(&mut term, &app, &mut mini)?;
        term.leave()?;
    }
    drop(guard);
    if let Some(line) = resume_line(&app) {
        print!("{line}");
        let _ = io::stdout().flush();
    }
    if let Some(note) = app.exit_running_notice() {
        let _ = writeln!(io::stderr(), "{note}");
    }
    Ok(())
}

/// A frame: the whole screen, or in mini mode the rows done changing into the scrollback and the footer under them.
fn frame(term: &mut Terminal<io::Stdout>, app: &App, mini: &mut Option<mini::Mini>) -> io::Result<()> {
    let Some(m) = mini else {
        term.draw(|b| view::draw(app, b))?;
        return Ok(());
    };
    let (w, h) = term.screen();
    let pad = view::pad(w);
    let (print, live) = m.take(app, w.saturating_sub(2 * pad) as usize);
    if !print.is_empty() {
        let mut rows = Buffer::new(w, print.len() as u16);
        for (i, row) in print.iter().enumerate() {
            view::paint_row(&mut rows, pad, i as u16, w.saturating_sub(2 * pad), row);
        }
        term.print_above(&rows);
    }
    term.set_footer(view::mini_height(app, w, h, live.len()));
    term.draw(|b| view::draw_mini(app, b, &live, h))?;
    Ok(())
}

/// `mini/splash.ts` `entrySplash`: a blank row, then the name, the version and the directory.
fn entry_splash(term: &mut Terminal<io::Stdout>, cwd: &str) {
    let w = term.screen().0;
    let mut rows = Buffer::new(w, 2);
    let col = rows.text(0, 1, w, "▪ lykos mini", Style::fg(theme::c().accent));
    rows.text(col, 1, w.saturating_sub(col), &format!(" v{} · {cwd}", env!("CARGO_PKG_VERSION")), theme::muted());
    term.print_above(&rows);
}

/// `mini/splash.ts` `buildExit`, in both modes: the session's title and the command that continues it.
fn resume_line(app: &App) -> Option<String> {
    let s = app.current()?;
    let id = s.summary.ledger_session_id.as_ref().filter(|_| !s.items.is_empty())?;
    let title: String = s.summary.title.as_deref().unwrap_or("New session").chars().filter(|c| !c.is_control()).collect();
    Some(format!("\r\n  Session  \x1b[1m{title}\x1b[0m\r\n  Continue \x1b[1mlykos resume {id}\x1b[0m\r\n"))
}

fn handle(app: &mut App, msg: Msg, height: usize) -> (bool, Vec<Action>) {
    match msg {
        Msg::Input(TermEvent::Key(k)) => app.on_key_changed(k, Instant::now(), (height / 2).max(1)),
        Msg::Input(TermEvent::Paste(text)) => (true, app.on_paste(&text)),
        Msg::Paste { text, after, full } => (true, app.on_paste_read(&text, after, full)),
        Msg::ClipboardImage(img) => (true, app.on_clipboard_image(img)),
        Msg::Input(TermEvent::Mouse(m)) => app.on_mouse_changed(m, Instant::now()),
        Msg::Input(TermEvent::FocusGained) => {
            app.focus_changed(true, Instant::now());
            (false, Vec::new())
        }
        Msg::Input(TermEvent::FocusLost) => {
            app.focus_changed(false, Instant::now());
            (false, Vec::new())
        }
        Msg::Input(_) => (false, Vec::new()),
        Msg::Server(Update::Event(e)) => (true, app.on_event(&e)),
        Msg::Server(Update::Malformed(m)) => {
            app.toast(app::ToastKind::Error, m);
            (true, Vec::new())
        }
        Msg::Server(Update::Disconnected(m)) => {
            app.link = Link::Lost(format!("lost the engine server ({m}); reconnecting"));
            (true, Vec::new())
        }
        Msg::Server(Update::Refused(m)) => {
            let link = Link::Lost(format!("the engine server refused this client ({m}); retrying"));
            // Repeated every retry: redraw only when what it says changed.
            let changed = app.link != link;
            app.link = link;
            (changed, Vec::new())
        }
        Msg::Connected => (true, app.connected()),
        Msg::Server(Update::Reconnected { new_server, live_sessions }) => (true, app.reconnected(new_server, &live_sessions)),
        Msg::Stale => {
            app.stale_server();
            (true, Vec::new())
        }
        Msg::ConnectFailed(m) => {
            app.link = Link::Failed(format!("cannot reach the engine server: {m}"));
            (true, Vec::new())
        }
        Msg::Started(id) => (true, app.started(id)),
        Msg::Failed(m) => {
            app.failed(m);
            (true, Vec::new())
        }
        Msg::PromptFailed { session, message, text, images } => {
            app.prompt_failed(&session, message, &text, images);
            (true, Vec::new())
        }
        Msg::StartFailed(m) => {
            app.start_failed(m);
            (true, Vec::new())
        }
        Msg::AnswerFailed(session, request, m) => {
            app.answer_failed(&session, &request, m);
            (true, Vec::new())
        }
        Msg::CancelFailed(session, m) => {
            app.cancel_failed(&session, m);
            (true, Vec::new())
        }
        Msg::Files(dir, files) => (true, app.on_files(dir, files)),
        Msg::Aside(session, question, answer) => {
            app.on_aside(session, question, answer);
            (true, Vec::new())
        }
        Msg::Shell(session, result) => (true, app.on_shell(&session, result)),
        Msg::Recap(session, away, answer) => {
            app.on_recap(session, away, answer);
            (true, Vec::new())
        }
        Msg::Keybinds(result) => {
            if let Ok(v) = &result {
                remember_settings(&app.cwd, v);
            } else if let Err(e) = &result {
                if e.contains("timed out") {
                    app.toast(app::ToastKind::Error, e.clone());
                }
            }
            app.on_config(result);
            (true, Vec::new())
        }
        // The lists of a tab left since are not the shown one's.
        Msg::Options(session, _) if app.session.as_ref() != Some(&session) => (false, Vec::new()),
        Msg::Options(_, result) => {
            if let Err(e) = &result {
                if e.contains("timed out") {
                    app.toast(app::ToastKind::Error, e.clone());
                }
            }
            app.on_options(result);
            (true, Vec::new())
        }
        Msg::Reply(then, result) => {
            if let Err(e) = &result {
                if e.contains("timed out") {
                    app.toast(app::ToastKind::Error, e.clone());
                }
            }
            (true, app.on_reply(then, result))
        }
        Msg::Term(id, Some(bytes)) => {
            app.terms.output(id, &bytes);
            (true, Vec::new())
        }
        Msg::Term(id, None) => {
            app.terms.exited(id);
            (true, Vec::new())
        }
    }
}

/// The shown terminal follows the pane's size.
fn fit_terminals(app: &mut App, (w, h): (u16, u16)) {
    let Some((x, width)) = terminal::pane(app, w) else { return };
    let (cols, rows) = terminal::content_size(x, width, h);
    if let Some(t) = app.terms.shown() {
        t.resize(cols, rows);
    }
}

/// OSC 0, with control characters made spaces (`util/renderer.ts` `setTerminalTitle`).
fn set_title(term: &mut Terminal<io::Stdout>, title: &str) {
    let clean: String = title.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect();
    let w = term.writer();
    let _ = write!(w, "\x1b]0;{clean}\x07");
    let _ = w.flush();
}

/// `terminal.suspend` (`app.tsx`): the terminal as it was, SIGTSTP to the process group, and the TUI again on SIGCONT.
#[cfg(unix)]
fn suspend(input: &Input) {
    input.pause.store(true, Ordering::SeqCst);
    let waited = Instant::now();
    while !input.parked.load(Ordering::SeqCst) && waited.elapsed() < INPUT_POLL * 3 {
        thread::sleep(Duration::from_millis(5));
    }
    lykos_term::suspend();
    // SAFETY: `kill` with pid 0 signals this process group; SIGTSTP stops it until the shell sends SIGCONT.
    unsafe {
        libc::kill(0, libc::SIGTSTP);
    }
    let _ = lykos_term::resume();
    input.pause.store(false, Ordering::SeqCst);
}

#[cfg(not(unix))]
fn suspend(_: &Input) {}

/// The settings (`config.keybinds`) each directory had last, by directory: what the next start there draws with.
fn settings_cache() -> Option<PathBuf> {
    state_dir().map(|d| d.join("settings-cache.json"))
}

/// Keeps `cwd`'s settings for the next start; written only when they changed.
fn remember_settings(cwd: &str, v: &serde_json::Value) {
    let Some(path) = settings_cache() else { return };
    let mut all = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()).filter(serde_json::Value::is_object).unwrap_or_else(|| serde_json::json!({}));
    if all.get(cwd) == Some(v) {
        return;
    }
    all[cwd] = v.clone();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&path, all.to_string());
}

/// Where the TUI keeps what is the user's, not the workspace's: `LYKOS_TUI_DIR`, or `tui` in Lykos's home folder.
fn state_dir() -> Option<PathBuf> {
    lykos_client::address::user_dir("LYKOS_TUI_DIR", "tui")
}

/// A link in the system's browser: the web and mail only, handed over as one argument (no shell reads it).
fn open_url(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return;
    }
    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    let _ = cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
}

/// OSC 52: the terminal puts the text on the system clipboard, over SSH too.
fn copy(term: &mut Terminal<io::Stdout>, text: &str) {
    // Windows' own console drops OSC 52, so a local TUI sets the clipboard itself; over SSH only the terminal can.
    #[cfg(windows)]
    if std::env::var_os("SSH_CONNECTION").is_none() && paste::set_clipboard(text) {
        return;
    }
    let w = term.writer();
    let _ = write!(w, "\x1b]52;c;{}\x07", base64(text.as_bytes()));
    let _ = w.flush();
}

/// Terminal notification sequence: OSC 777 where supported (Ghostty, WezTerm, rxvt, foot, VTE),
/// OSC 9 on iTerm2 / Windows Terminal / Kitty, and BEL otherwise.
fn notify_sequence(title: &str, body: &str, term_program: Option<&str>, term_env: Option<&str>, wt_session: bool, vte: bool) -> String {
    let clean = |s: &str| s.chars().map(|c| if c.is_control() || c == ';' { ' ' } else { c }).collect::<String>();
    let t = clean(title);
    let b = clean(body);
    let tp = term_program.unwrap_or("").to_ascii_lowercase();
    let te = term_env.unwrap_or("").to_ascii_lowercase();
    if tp == "ghostty" || tp == "wezterm" || te.starts_with("rxvt") || te.starts_with("foot") || vte {
        format!("\x1b]777;notify;{t};{b}\x07")
    } else if tp == "iterm.app" || tp == "kitty" || te == "xterm-kitty" || wt_session {
        format!("\x1b]9;{t}: {b}\x07")
    } else {
        "\x07".into()
    }
}

fn notify(term: &mut Terminal<io::Stdout>, title: &str, body: &str) {
    let tp = std::env::var("TERM_PROGRAM").ok();
    let te = std::env::var("TERM").ok();
    let wt = std::env::var_os("WT_SESSION").is_some_and(|v| !v.is_empty());
    let vte = std::env::var_os("VTE_VERSION").is_some_and(|v| !v.is_empty());
    let seq = notify_sequence(title, body, tp.as_deref(), te.as_deref(), wt, vte);
    let w = term.writer();
    let _ = w.write_all(seq.as_bytes());
    let _ = w.flush();
}

fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | (*b as u32) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// The files `@` completes: git's tracked and untracked-but-not-ignored files, as OpenCode lists them through
/// ripgrep's ignore rules; outside a repository, a walk that skips dot directories, capped at 20,000.
/// Whether the terminal says its background is light (`COLORFGBG`, `fg;bg` as ANSI colours).
fn light_background(colorfgbg: Option<&str>) -> bool {
    matches!(colorfgbg.and_then(|v| v.rsplit(';').next()), Some("7" | "15"))
}

/// The most files `@` lists.
const MAX_FILES: usize = 200_000;

fn list_files(cwd: &str) -> Vec<String> {
    let git = std::process::Command::new("git")
        .args(["ls-files", "-coz", "--exclude-standard"])
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn();
    if let Ok(mut child) = git {
        let mut files = Vec::new();
        let lines = child.stdout.take().map(io::BufReader::new).into_iter().flat_map(|r| io::BufRead::split(r, 0));
        for line in lines.map_while(Result::ok).take(MAX_FILES) {
            files.push(String::from_utf8_lossy(&line).into_owned());
        }
        // Past the cap the pipe is closed and git ends by itself.
        if child.wait().is_ok_and(|s| s.success()) || files.len() == MAX_FILES {
            return files;
        }
    }
    let mut out = Vec::new();
    let mut stack = vec![PathBuf::from(cwd)];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            let path = e.path();
            // The entry's own type: a link to a directory is not followed, it may lead back up.
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push(path);
            } else if let Ok(rel) = path.strip_prefix(cwd) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= 20_000 {
                    return out;
                }
            }
        }
    }
    out
}

/// OpenCode `prompt.editor`: the prompt goes to `$VISUAL` or `$EDITOR` in a file, and the file comes back as the
/// prompt. The TUI leaves the screen and stops reading keys while the editor runs.
fn run_editor_on_path(input: &Input, path: &std::path::Path) -> Result<(), String> {
    let Some(cmd) = ["VISUAL", "EDITOR"].iter().find_map(|v| std::env::var(v).ok().filter(|s| !s.trim().is_empty())) else {
        return Err("set $VISUAL or $EDITOR to open in an editor".into());
    };
    input.pause.store(true, Ordering::SeqCst);
    let waited = Instant::now();
    while !input.parked.load(Ordering::SeqCst) && waited.elapsed() < INPUT_POLL * 3 {
        thread::sleep(Duration::from_millis(5));
    }
    lykos_term::suspend();
    let status = match parse_editor_command(&cmd, cfg!(windows)) {
        Some((prog, args)) => std::process::Command::new(resolve_editor_program(prog)).args(args).arg(path).status(),
        None => Err(io::Error::new(io::ErrorKind::InvalidInput, "empty editor command")),
    };
    let _ = lykos_term::resume();
    input.pause.store(false, Ordering::SeqCst);
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("the editor exited with {s}")),
        Err(e) => Err(format!("cannot run {cmd}: {e}")),
    }
}

fn open_file_in_editor(input: &Input, path: &std::path::Path) -> Option<String> {
    run_editor_on_path(input, path).err()
}

fn external_editor(input: &Input, text: &str) -> (Option<String>, Option<String>) {
    // Created exclusively under a random name, so no other user can plant or read it first; removed when dropped.
    let temp = match paste::clip_temp::create_in(&std::env::temp_dir(), || paste::clip_temp::name("lykos-prompt", "md")) {
        Ok(t) => t,
        Err(e) => return (None, Some(format!("cannot create a temp file for the editor: {e}"))),
    };
    let path = &temp.path;
    if let Err(e) = std::fs::write(path, text) {
        return (None, Some(format!("cannot write {}: {e}", path.display())));
    }
    match run_editor_on_path(input, path) {
        Ok(()) => (std::fs::read_to_string(path).ok(), None),
        Err(e) => (None, Some(e)),
    }
}

/// Interrupts and answers, on their own connection, made at the first one (the request thread has started the server
/// by then).
fn urgent(opts: Options, actions: Receiver<Action>, tx: Sender<Msg>, cancel: Arc<AtomicBool>) {
    let timeout = opts.request_timeout;
    let mut client: Option<Client> = None;
    for action in actions {
        let (method, params) = match &action {
            Action::Interrupt { session } => ("session.interrupt", json!({ "session": session })),
            Action::CancelCompaction { session } => ("session.interrupt", json!({ "session": session, "target": "compaction" })),
            Action::StopShell { session } => ("session.interrupt", json!({ "session": session, "target": "shell" })),
            Action::Answer { session, request_id, answer } => ("session.answer", json!({ "session": session, "requestId": request_id, "answer": answer })),
            _ => continue,
        };
        let res = match client.as_mut() {
            Some(c) => c.request_with(method, params, timeout, Some(&cancel)),
            None => Client::connect(opts.clone()).and_then(|mut c| {
                let r = c.request_with(method, params, timeout, Some(&cancel));
                client = Some(c);
                r
            }),
        };
        if let Err(e) = res {
            let msg = match &action {
                Action::CancelCompaction { session } => Msg::CancelFailed(session.clone(), e.to_string()),
                Action::Answer { session, request_id, .. } => Msg::AnswerFailed(session.clone(), request_id.clone(), e.to_string()),
                _ => Msg::Failed(e.to_string()),
            };
            if tx.send(msg).is_err() {
                return;
            }
        }
    }
}

/// The request thread: connects (starting a server when none runs), follows events, then sends each action.
fn requests(opts: Options, args: Args, actions: Receiver<Action>, tx: Sender<Msg>, cancel: Arc<AtomicBool>) {
    let timeout = opts.request_timeout;
    let apart = opts.clone();
    let mut client = loop {
        match Client::connect(opts.clone()) {
            Ok(c) => break c,
            Err(e) => {
                let _ = tx.send(Msg::ConnectFailed(e.to_string()));
                // Until the user asks for another try.
                loop {
                    match actions.recv() {
                        Ok(Action::Retry) => break,
                        Ok(Action::Quit) | Err(_) => return,
                        Ok(_) => {}
                    }
                }
            }
        }
    };
    // The events thread hands each event to the UI's own channel: no forwarding thread in between (Neon's TUI gaps, F5).
    let forward = tx.clone();
    client.subscribe_with(BTreeMap::new(), move |u| forward.send(Msg::Server(u)).is_ok());
    let _ = tx.send(Msg::Connected);
    if client.welcome.stale {
        let _ = tx.send(Msg::Stale);
    }
    let keybinds = client.request_with("config.keybinds", json!({ "cwd": args.cwd }), timeout, Some(&cancel)).map_err(|e| e.to_string());
    let _ = tx.send(Msg::Keybinds(keybinds));
    let mut trust = args.trust;
    // A call with no time limit (a session starting, a worktree made, an export) goes on a connection of its own: the
    // prompts and lists of every other tab must not wait behind it.
    let slow = |method: &'static str, params: Value, answer: Box<dyn FnOnce(Result<Value, String>) -> Msg + Send>| {
        let (opts, tx, cancel) = (apart.clone(), tx.clone(), cancel.clone());
        let _ = thread::Builder::new().name("lykos-slow".into()).spawn(move || {
            let result = Client::connect(opts).and_then(|mut c| c.request_with(method, params, timeout, Some(&cancel))).map_err(|e| e.to_string());
            let _ = tx.send(answer(result));
        });
    };
    for action in actions {
        let reply = match &action {
            Action::Start { model } => {
                let mut p = json!({ "cwd": args.cwd, "origin": "tui" });
                if let Some(m) = model.as_ref().or(args.model.as_ref()) {
                    p["model"] = Value::String(m.clone());
                }
                if trust {
                    p["trust"] = Value::Bool(true);
                }
                slow("session.start", p, Box::new(|r| match r {
                    Ok(v) => Msg::Started(v["id"].as_str().unwrap_or_default().to_string()),
                    Err(e) => Msg::StartFailed(e),
                }));
                continue;
            }
            Action::Prompt { session, text, images } => {
                let mut params = json!({ "session": session, "text": text });
                if !images.is_empty() {
                    params["images"] = json!(images
                        .iter()
                        .map(|i| json!({ "name": i.name, "mimeType": i.mime_type, "data": i.data }))
                        .collect::<Vec<_>>());
                }
                client.request_with("session.prompt", params, timeout, Some(&cancel)).map(|_| Msg::Connected)
            }
            Action::Interrupt { session } => client.request_with("session.interrupt", json!({ "session": session }), timeout, Some(&cancel)).map(|_| Msg::Connected),
            Action::CancelCompaction { session } => Ok(match client.request_with("session.interrupt", json!({ "session": session, "target": "compaction" }), timeout, Some(&cancel)) {
                Ok(_) => Msg::Connected,
                Err(e) => Msg::CancelFailed(session.clone(), e.to_string()),
            }),
            Action::Answer { session, request_id, answer } => client.request_with("session.answer", json!({ "session": session, "requestId": request_id, "answer": answer }), timeout, Some(&cancel)).map(|_| Msg::Connected),
            Action::Options { session, wake: true } => {
                let id = session.clone();
                slow("session.options", json!({ "session": session, "wake": true }), Box::new(|r| Msg::Options(id, r.and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string())))));
                continue;
            }
            Action::Options { session, wake } => Ok(Msg::Options(
                session.clone(),
                client.request_with("session.options", json!({ "session": session, "wake": wake }), timeout, Some(&cancel)).map_err(|e| e.to_string()).and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string())),
            )),
            Action::Call { method, params, then } => {
                let mut params = params.clone();
                if *method == "session.start" && trust {
                    params["trust"] = Value::Bool(true);
                }
                if lykos_client::unbounded(method, &params) {
                    let then = then.clone();
                    slow(method, params, Box::new(|r| Msg::Reply(then, r)));
                    continue;
                }
                let res = client.request_with(method, params, timeout, Some(&cancel)).map_err(|e| e.to_string());
                if *method == "workspace.trust" && res.is_ok() {
                    trust = true;
                }
                Ok(Msg::Reply(then.clone(), res))
            }
            Action::Quit => return,
            Action::Retry => continue,
            // The main loop does these itself.
            Action::Aside { .. } | Action::Recap { .. } | Action::Shell { .. } | Action::StopShell { .. } | Action::ListFiles(_) | Action::Copy(_) | Action::Notify { .. } | Action::OpenUrl(_) | Action::PasteImage | Action::Editor(_) | Action::OpenFile(_) | Action::NewTerminal | Action::Suspend => continue,
        };
        let msg = match reply {
            Ok(Msg::Connected) => continue,
            Ok(m) => m,
            Err(e) => match action {
                Action::Prompt { session, text, images } => Msg::PromptFailed { session, message: e.to_string(), text, images },
                _ => Msg::Failed(e.to_string()),
            },
        };
        if tx.send(msg).is_err() {
            return;
        }
    }
}

/// `BENCH_STREAM=<frames>`: a session's reply streams in, a word per frame, and each frame's paint, diff and
/// write is timed; the times go to `BENCH_OUT` in microseconds, one per line (`scripts/tui/measure.mjs`).
fn bench(app: &mut App, term: &mut Terminal<io::Stdout>) {
    let frames: usize = std::env::var("BENCH_STREAM").ok().and_then(|v| v.parse().ok()).unwrap_or(600);
    app.connected();
    app.started("bench".into());
    let mut seq = 0;
    let mut push = |app: &mut App, data: EventData| {
        seq += 1;
        app.on_event(&Event { event: String::new(), session: "bench".into(), seq, from: None, data });
    };
    let summary = SessionSummary {
        id: "bench".into(),
        cwd: app.cwd.clone(),
        status: SessionStatus::Running,
        model: "bench/model".into(),
        title: Some("Benchmark".into()),
        started_at: String::new(),
        origin: "tui".into(),
        ledger_session_id: None,
        specialist: None,
        effort: None,
    };
    // `BENCH_SCROLL=<messages>`: a finished transcript that long, then each frame scrolls it `BENCH_ROWS` rows (three,
    // a wheel step), up for a hundred frames and down for a hundred (P5 #44, `scripts/tui/scroll-measure.mjs`).
    if let Some(messages) = std::env::var("BENCH_SCROLL").ok().and_then(|v| v.parse::<usize>().ok()) {
        let mut summary = summary;
        summary.status = SessionStatus::Idle;
        push(app, EventData::SessionStatus { session: summary });
        for i in 0..messages / 2 {
            push(app, EventData::MessageUser { text: format!("Question {i}: where does the time go in frame {i}?"), prompt_id: None });
            push(app, EventData::MessageDelta { text: format!("Answer {i}: the frame is drawn into a buffer of cells, diffed against the last one, and written once."), output_tokens: None });
            push(app, EventData::MessageEnd { model: None, duration_ms: None });
        }
        let mut times = Vec::with_capacity(frames);
        let rows = std::env::var("BENCH_ROWS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
        for i in 0..frames {
            app.on_scroll(i % 200 < 100, rows);
            let t = Instant::now();
            let _ = term.draw(|b| view::draw(app, b));
            times.push(t.elapsed().as_micros());
        }
        if let Ok(path) = std::env::var("BENCH_OUT") {
            let text: Vec<String> = times.iter().map(|t| t.to_string()).collect();
            let _ = std::fs::write(path, text.join("\n"));
        }
        return;
    }
    // `BENCH_DIFF=<lines>`: the diff viewer full screen on one file's patch that many lines long, a change on each
    // line; the first frame lays it out, then each frame scrolls it `BENCH_ROWS` rows, down for a hundred frames and
    // up for a hundred (P5 #46, `scripts/tui/scroll-measure.mjs --diff`).
    if let Some(lines) = std::env::var("BENCH_DIFF").ok().and_then(|v| v.parse::<usize>().ok()) {
        let mut patch = format!("diff --git a/big.rs b/big.rs
--- a/big.rs
+++ b/big.rs
@@ -1,{0} +1,{0} @@
", lines / 2);
        for i in 0..lines / 2 {
            patch.push_str(&format!("-    let value_{i} = compute(input, {i}); // the old line
+    let value_{i} = compute(input, {i} + 1); // the new line
"));
        }
        app.open_diff();
        app.on_reply(app::Then::Diff(app.diff_asked), Ok(serde_json::json!({ "base": "HEAD", "branch": "main", "files": [{ "file": "big.rs", "status": "modified", "additions": lines / 2, "deletions": lines / 2, "patch": patch }] })));
        if let Some(v) = app.diff.as_mut() {
            v.fullscreen = true;
        }
        let rows = std::env::var("BENCH_ROWS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
        let mut times = Vec::with_capacity(frames + 1);
        for i in 0..=frames {
            if i > 0 {
                if let Some(v) = app.diff.as_mut() {
                    v.scroll = if (i - 1) % 200 < 100 { v.scroll + rows } else { v.scroll.saturating_sub(rows) };
                }
            }
            let t = Instant::now();
            let _ = term.draw(|b| view::draw(app, b));
            times.push(t.elapsed().as_micros());
        }
        if let Ok(path) = std::env::var("BENCH_OUT") {
            let text: Vec<String> = times.iter().map(|t| t.to_string()).collect();
            let _ = std::fs::write(path, text.join("
"));
        }
        return;
    }
    push(app, EventData::SessionStatus { session: summary });
    push(app, EventData::MessageUser { text: "Explain the renderer and show where each frame's time goes.".into(), prompt_id: None });
    let words = ["the", "frame", "is", "drawn", "into", "a", "buffer", "of", "cells,", "diffed", "against", "the", "last,", "and", "written", "once."];
    let mut times = Vec::with_capacity(frames);
    for i in 0..frames {
        let mut text = format!("{} ", words[i % words.len()]);
        if i % 40 == 39 {
            text.push_str("\n\n");
        }
        push(app, EventData::MessageDelta { text, output_tokens: None });
        app.on_tick(Instant::now());
        let t = Instant::now();
        let _ = term.draw(|b| view::draw(app, b));
        times.push(t.elapsed().as_micros());
        thread::sleep(Duration::from_millis(1));
    }
    if let Ok(path) = std::env::var("BENCH_OUT") {
        let text: Vec<String> = times.iter().map(|t| t.to_string()).collect();
        let _ = std::fs::write(path, text.join("\n"));
    }
}

/// Splits `$VISUAL` / `$EDITOR` into `(program, args)` respecting quotes and platform escaping.
fn parse_editor_command(cmd: &str, windows: bool) -> Option<(String, Vec<String>)> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    if windows && !trimmed.contains(['"', '\'']) && std::path::Path::new(trimmed).is_file() {
        return Some((trimmed.to_string(), Vec::new()));
    }
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = trimmed.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    cur.push(ch);
                }
            }
            Some('"') => {
                if ch == '"' {
                    quote = None;
                } else if ch == '\\' {
                    if windows {
                        // Windows rules: 2n backslashes before `"` -> n backslashes + end quote;
                        // 2n+1 backslashes before `"` -> n backslashes + literal `"`; else literal.
                        let mut slashes = 1usize;
                        while chars.peek() == Some(&'\\') {
                            chars.next();
                            slashes += 1;
                        }
                        if chars.peek() == Some(&'"') {
                            for _ in 0..slashes / 2 {
                                cur.push('\\');
                            }
                            if slashes % 2 == 1 {
                                chars.next();
                                cur.push('"');
                            }
                        } else {
                            for _ in 0..slashes {
                                cur.push('\\');
                            }
                        }
                    } else if let Some(&next) = chars.peek() {
                        if matches!(next, '"' | '\\' | '$' | '`') {
                            cur.push(chars.next().unwrap());
                        } else {
                            cur.push('\\');
                        }
                    } else {
                        cur.push('\\');
                    }
                } else {
                    cur.push(ch);
                }
            }
            Some(_) => unreachable!(),
            None => match ch {
                c if c.is_whitespace() => {
                    if in_token {
                        args.push(std::mem::take(&mut cur));
                        in_token = false;
                    }
                }
                '\'' | '"' => {
                    quote = Some(ch);
                    in_token = true;
                }
                '\\' if !windows => {
                    in_token = true;
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    } else {
                        cur.push('\\');
                    }
                }
                '\\' if windows => {
                    in_token = true;
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        cur.push('"');
                    } else {
                        cur.push('\\');
                    }
                }
                _ => {
                    in_token = true;
                    cur.push(ch);
                }
            },
        }
    }
    if in_token {
        args.push(cur);
    }
    let mut it = args.into_iter();
    let prog = it.next()?;
    Some((prog, it.collect()))
}

/// On Windows, `CreateProcess` does not resolve `.cmd`/`.bat` shims (like VS Code's `code.cmd`) when the
/// extension is omitted. Resolve an extensionless program to `.cmd`/`.bat` when no `.exe` matches.
fn resolve_editor_program(prog: String) -> String {
    #[cfg(windows)]
    {
        let p = std::path::Path::new(&prog);
        if p.extension().is_none() {
            if prog.contains(['\\', '/']) {
                if !std::path::Path::new(&format!("{prog}.exe")).is_file() {
                    for ext in ["cmd", "bat"] {
                        let cand = format!("{prog}.{ext}");
                        if std::path::Path::new(&cand).is_file() {
                            return cand;
                        }
                    }
                }
            } else if let Some(path_var) = std::env::var_os("PATH") {
                for dir in std::env::split_paths(&path_var) {
                    if dir.join(format!("{prog}.exe")).is_file() {
                        return prog;
                    }
                    for ext in ["cmd", "bat"] {
                        let cand = dir.join(format!("{prog}.{ext}"));
                        if cand.is_file() {
                            return cand.to_string_lossy().into_owned();
                        }
                    }
                }
            }
        }
    }
    prog
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_light_terminal_is_told_by_colorfgbg() {
        assert!(light_background(Some("0;15")) && light_background(Some("0;default;7")));
        assert!(!light_background(Some("15;0")) && !light_background(Some("")) && !light_background(None));
    }

    #[test]
    fn the_file_list_follows_no_link_and_ends_past_a_failed_git() {
        let dir = std::env::temp_dir().join(format!("lykos-files-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/a.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&dir, dir.join("sub/up")).unwrap();
        let files = list_files(dir.to_str().unwrap());
        assert!(files.contains(&"sub/a.txt".to_string()) && files.len() <= 2, "{files:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parse_editor_command_respects_quotes_and_windows_paths() {
        assert_eq!(
            parse_editor_command(r#""C:\Program Files\Microsoft VS Code\bin\code.exe" --wait"#, true),
            Some((r"C:\Program Files\Microsoft VS Code\bin\code.exe".into(), vec!["--wait".into()])),
        );
        assert_eq!(
            parse_editor_command("vim -c 'set tw=80'", true),
            Some(("vim".into(), vec!["-c".into(), "set tw=80".into()])),
        );
        assert_eq!(
            parse_editor_command("vim -c 'set tw=80'", false),
            Some(("vim".into(), vec!["-c".into(), "set tw=80".into()])),
        );
        assert_eq!(
            parse_editor_command(r#"code --goto "my file.rs""#, false),
            Some(("code".into(), vec!["--goto".into(), "my file.rs".into()])),
        );
        assert_eq!(
            parse_editor_command(r"my\ editor --wait", false),
            Some(("my editor".into(), vec!["--wait".into()])),
        );
        assert_eq!(
            parse_editor_command(r"C:\tools\vim.exe -u NONE", true),
            Some((r"C:\tools\vim.exe".into(), vec!["-u".into(), "NONE".into()])),
        );
        assert_eq!(parse_editor_command("   ", true), None);
    }

    #[test]
    fn request_timeout_surfaces_as_error_toast() {
        let mut app = App::new("/w".into());
        let (dirty, _) = handle(&mut app, Msg::PromptFailed { session: "s1".into(), message: "request 'session.prompt' timed out after 30s".into(), text: "hello".into(), images: Vec::new() }, 24);
        assert!(dirty);
        assert!(
            app.toasts.iter().any(|t| t.kind == app::ToastKind::Error && t.text.contains("timed out")),
            "timeout must surface as an error toast: {:?}",
            app.toasts
        );
        assert_eq!(app.editor.text(), "hello", "timed-out prompt is restored to the editor");
        assert_eq!(app.editor.inline_images(), Vec::new());
        // And with it the images it was sent with.
        let image = editor::PastedImage { name: "clipboard image 1".into(), mime_type: "image/png".into(), data: "AAAA".into() };
        let mut app = App::new("/w".into());
        handle(&mut app, Msg::PromptFailed { session: "s1".into(), message: "Closed".into(), text: "look".into(), images: vec![image.clone()] }, 24);
        assert!(app.editor.text().starts_with("look"));
        assert_eq!(app.editor.inline_images(), vec![image]);
    }

    #[test]
    fn noop_inputs_do_not_request_a_redraw() {
        use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEvent, MouseEventKind};
        let mut app = App::new("/w".into());
        let mut draws = 0usize;
        // Windows key release changes nothing -> 0 draws.
        draws += usize::from(handle(&mut app, Msg::Input(TermEvent::Key(KeyEvent::new_with_kind(KeyCode::Char('a'), KeyModifiers::NONE, KeyEventKind::Release))), 24).0);
        // Mouse motion across non-link areas changes nothing -> 0 draws.
        for col in 0..30 {
            draws += usize::from(handle(&mut app, Msg::Input(TermEvent::Mouse(MouseEvent { kind: MouseEventKind::Moved, column: col, row: 5, modifiers: KeyModifiers::NONE })), 24).0);
        }
        // Focus events change nothing -> 0 draws.
        draws += usize::from(handle(&mut app, Msg::Input(TermEvent::FocusGained), 24).0);
        draws += usize::from(handle(&mut app, Msg::Input(TermEvent::FocusLost), 24).0);
        assert_eq!(draws, 0, "no-op inputs must not trigger any redraw");

        // A real key press DOES request a redraw.
        draws += usize::from(handle(&mut app, Msg::Input(TermEvent::Key(KeyEvent::new_with_kind(KeyCode::Char('a'), KeyModifiers::NONE, KeyEventKind::Press))), 24).0);
        assert_eq!(draws, 1, "a key press must trigger a redraw");
        assert_eq!(app.editor.text(), "a");
    }

    #[test]
    fn notify_sequence_picks_osc_777_osc_9_or_bel_and_sanitizes() {
        assert_eq!(notify_sequence("Lykos", "Turn finished", Some("ghostty"), None, false, false), "\x1b]777;notify;Lykos;Turn finished\x07");
        assert_eq!(notify_sequence("Lykos", "Approval;needed", Some("iTerm.app"), None, false, false), "\x1b]9;Lykos: Approval needed\x07");
        assert_eq!(notify_sequence("Lykos", "Turn finished", None, None, true, false), "\x1b]9;Lykos: Turn finished\x07");
        assert_eq!(notify_sequence("Lykos", "Turn finished", None, Some("xterm-256color"), false, false), "\x07");
    }
}
