//! What the TUI holds and how keys and server events change it. No terminal and no server here: a key or an
//! event goes in, and out come the requests to make (`Action`), which `main` sends. Behaviour follows OpenCode's
//! TUI at `4332e24` (`packages/tui/src`), read from source; each place says which file.
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::Rc;
use std::time::{Duration, Instant};

use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use lykos_client::{Event, EventData, History as Past, HistoryRow, Item, Session, SessionOptions, SessionStatus, Store, Worktree};
use serde_json::{json, Value};

use crate::editor::{Chip, Editor, PastedImage};
use crate::history::History;
use crate::keymap::{self, Keymap};
use crate::menu::{self, Local, Menu, Pick, Trigger};
use crate::paste::ClipboardImage;
use crate::prefs::Prefs;
use crate::stash::Stash;
use crate::tabs::Tabs;
use crate::theme;
use crate::transcript::{self, Cache, GroupId, Layout, Look};

/// A request for the server, or for the terminal, made by `main`.
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    /// `session.start`; `model` is the one chosen in the model list before any session ran.
    Start { model: Option<String> },
    /// A prompt; while a turn runs, a steer. `images` holds clipboard images attached as chips.
    Prompt { session: String, text: String, images: Vec<PastedImage> },
    /// Reads an image from the system clipboard on a background thread (`prompt.paste`).
    PasteImage,
    Interrupt { session: String },
    /// Esc on a `!` command: stops the command and never reaches the session, which is idle.
    StopShell { session: String },
    /// Cancels the session's running or queued compaction, and nothing else: one that ended already leaves the turn be.
    CancelCompaction { session: String },
    /// Answers the session's oldest waiting request (an approval or a question).
    Answer { session: String, request_id: String, answer: String },
    /// A side question, on a connection of its own so the turn's requests never wait on it.
    Aside { session: String, text: String },
    /// A recap of the session, on a connection of its own. `away`: asked because the terminal was left unfocused;
    /// its answer is dropped if the user is back before it comes.
    Recap { session: String, away: bool },
    /// `!` shell mode: the person's own command, run in the session's folder on a connection of its own.
    Shell { session: String, command: String },
    /// Lists the workspace's files for `@` completion.
    /// List the files under this directory, for `@` completion.
    ListFiles(String),
    /// Puts text on the system clipboard (OSC 52).
    Copy(String),
    /// Sends a terminal notification (OSC 9 / OSC 777 / BEL) when unfocused.
    Notify { title: String, body: String },
    /// Opens a link of the transcript in the system's browser.
    OpenUrl(String),
    /// Opens the prompt in the external editor; its text comes back as `App::edited_externally`.
    Editor(String),
    /// Opens a file (such as `AGENTS.md` for `/memory`) in the external editor.
    OpenFile(std::path::PathBuf),
    /// Asks the session what the lists show (`session.options`); the answer comes back as `App::on_options`.
    Options { session: String, wake: bool },
    /// Any other request; its answer comes back as `App::on_reply` with `then` (P5 #42).
    Call { method: &'static str, params: Value, then: Then },
    /// Opens a terminal in the pane (P5 #48); `main` starts its shell, at the pane's size.
    NewTerminal,
    /// `terminal.suspend`: the TUI stops until the shell brings it back (not on Windows).
    Suspend,
    /// Connects again, after the engine server could not be reached.
    Retry,
    Quit,
}

/// What an answer to `Action::Call` is for.
#[derive(Clone, Debug, PartialEq)]
pub enum Then {
    /// `sessions.history`, for the session list.
    History,
    /// `sessions.history`, to go to the parent or a child of the session shown.
    Navigate(Nav),
    /// `session.start`: the session to show, and the tab of a lost one it resumes.
    Started { replaces: Option<String> },
    /// `session.move` of this session: the one that goes on in its place.
    Moved(String),
    /// A write whose answer is shown as it is.
    Notice(&'static str),
    /// An archive or rename from the session list: the list again.
    Refresh { all: bool },
    /// `session.export`.
    Exported,
    /// `worktree.list`.
    Worktrees,
    /// A worktree created or removed: the list again.
    WorktreesChanged,
    /// `vcs.diff`, for the diff viewer: which call it answers, counted.
    Diff(u32),
    /// A call whose answer shows nothing; a failure is the notice.
    Quiet,
    /// `session.job.logs`, for the output view of this job (P5 #48).
    JobLog(String),
    /// `providers.list`, for `/connect`.
    Providers,
    /// `provider.add`: the provider's name, whose key is asked next.
    ProviderAdded(String),
    /// `credential.add`.
    KeyStored,
    /// `credentials.list`, for a provider's accounts.
    Accounts,
    /// `credential.remove`: the accounts again.
    AccountRemoved(String),
    /// `skills.list`, for the skill list with no session's own.
    Skills,
    /// `provider.models`, for the model picker of this provider.
    ProviderModels(String),
    /// `provider.model.add`: the provider and the model added to its declaration.
    ModelAdded(String, String),
    /// `provider.login`: the provider whose sign-in started.
    LoginStarted(String),
    /// `provider.login.status`, for the sign-in with this id.
    LoginStatus(String),
    /// `session.preview`: what a new session would offer, for the lists before one runs.
    Preview,
    /// `permissions.get` / `permissions.set`: persisted project permissions, of this directory.
    Permissions(String),
    /// `permissions.get` for the footer's mode badge only: a failure shows no toast, the badge just stays as it was.
    Mode(String),
    /// `workspace.trust`: the user confirmed trusting the workspace from the TUI.
    Trusted,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Nav {
    Parent,
    /// The first child; then the next (1) or previous (-1) of the session's siblings.
    Child(isize),
    /// The session of the n-th `agent` call, by start order (the composer's Subagents tab, P5 #48).
    ChildAt(usize),
}

/// What a one-line input dialog is for.
#[derive(Clone, Debug, PartialEq)]
pub enum Purpose {
    Rename { id: String, cwd: String, all: Option<bool> },
    Worktree,
    Cd,
    PermissionDir,
    Export { id: String, cwd: String },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Link {
    Connecting,
    Ready,
    /// The events connection dropped; the client is reconnecting.
    Lost(String),
    Failed(String),
}

/// OpenCode `component/prompt/index.tsx` (`session.interrupt`): the first Esc arms, a second within 5 s interrupts.
pub const INTERRUPT_WINDOW: Duration = Duration::from_secs(5);
/// Esc twice with no turn running counts within this, as in Claude Code.
pub const ESC_TWICE_WINDOW: Duration = Duration::from_millis(800);
/// OpenCode `context/keymap.tsx`: the leader (ctrl+x) waits 2 s for its second key.
pub const LEADER_WINDOW: Duration = Duration::from_secs(2);
/// OpenCode `routes/session/index.tsx` `BACKGROUND_TOOL_HINT_DELAY`.
pub const BACKGROUND_HINT_DELAY: Duration = Duration::from_secs(3);
/// How long the terminal stays unfocused before a recap is asked (`useAwaySummary.ts` `BLUR_DELAY_MS`).
pub const RECAP_AFTER: Duration = Duration::from_secs(5 * 60);
/// Two clicks this close are a double click.
const DOUBLE_CLICK: Duration = Duration::from_millis(400);
/// The provider list's first row: not a provider name (one starts with a letter or digit), so none can clash with it.
pub(crate) const CUSTOM_PROVIDER: &str = "+custom";

/// The command of a queued `!` line; `None` for a prompt.
fn shell_command(text: &str) -> Option<&str> {
    text.strip_prefix('!').map(str::trim).filter(|c| !c.is_empty())
}

#[derive(Clone, Debug, PartialEq)]
pub enum Dialog {
    /// OpenCode `session.queued_prompts`.
    Queue { selected: usize },
    /// OpenCode `prompt.stash.list`, newest first.
    Stash { selected: usize },
    /// OpenCode `dialog-image-preview.tsx`: one image at a time, left and right move.
    Images { index: usize },
    /// OpenCode `feature-plugins/prompt/btw.tsx`'s answer dialog.
    /// A `/btw` answer, or a slash command's report: its title, the text, how far it scrolled.
    Aside { title: String, answer: Result<String, String>, scroll: usize },
    /// `/context`: what fills the context window, part by part; `None` until the session answers.
    Context { data: Option<lykos_client::ContextBreakdown>, scroll: usize },
    /// OpenCode `command.palette.show`: every action, searched as typed.
    Palette { query: String, selected: usize },
    /// The session's skills, two rows each so a description can be read; searched as typed.
    Skills { query: String, selected: usize },
    /// Every key, and the layer that set it.
    Help { scroll: usize },
    /// OpenCode's select dialogs for models, variants, agents, themes and providers.
    List { list: List, query: String, selected: usize },
    /// OpenCode's status, usage, MCP and debug dialogs.
    Info { info: Info },
    /// `dialog-session-list.tsx`: `confirm` is the row a first delete press armed.
    Sessions { query: String, selected: usize, all: bool, confirm: Option<String> },
    /// `dialog-timeline.tsx`: the session's prompts, newest first.
    Timeline { query: String, selected: usize },
    /// `dialog-workspaces.tsx`.
    Worktrees { selected: usize, confirm: Option<String> },
    /// A line typed: a session's new name, a worktree's name, a directory.
    Input { title: String, text: Editor, purpose: Purpose },
    /// `/connect`'s popup: a provider's API key, or a custom provider and its key.
    Provider(crate::form::ProviderForm),
    /// A configured provider's accounts: each credential, and a row to add one. `confirm` is the credential a
    /// first remove press armed.
    Accounts { provider: String, selected: usize, confirm: Option<i64> },
    /// A provider's models, from its endpoint: Enter shows or hides one in the model list, left and right set its
    /// effort, Ctrl+R renames it (`rename` holds the name while it is typed).
    ModelPicker { provider: String, query: String, selected: usize, rename: Option<String> },
    /// `dialog-shell-output.tsx`: a background job's output, its last 64 KiB, following the end while `scroll` is 0
    /// (rows up from the end). `offset` is where the next read starts.
    Output { job: String, command: String, text: String, offset: Option<u64>, scroll: usize, error: Option<String> },
    /// A browser sign-in the engine server runs with no session (`login.rs`).
    Login(crate::login::Login),
    /// OpenCode `dialog-message.tsx`: what to do with prompt `item` of the session (`MESSAGE_ACTIONS`).
    Message { item: usize, selected: usize },
    /// `/permissions`: interactive permission settings for this project.
    Permissions { selected: usize, confirm: Option<String> },
    /// Prompted when `session.start` is refused for an untrusted workspace.
    Trust { cwd: String },
}

/// A `/btw` answer held until its session is shown and no other dialog is open.
#[derive(Clone, Debug, PartialEq)]
struct PendingAside {
    title: String,
    answer: Result<String, String>,
}

/// Persisted permission settings for the current project (`permissions.get` / `permissions.set`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PermissionsState {
    pub mode: String,
    pub outside_read: String,
    pub outside_write: String,
    pub extra_dirs: Vec<String>,
    pub allow: Vec<String>,
}

/// One interactive row in `Dialog::Permissions`.
#[derive(Clone, Debug, PartialEq)]
pub enum PermRow {
    Mode,
    OutsideRead,
    OutsideWrite,
    ExtraDir(String),
    AddDir,
    Allow(String),
    RevokeAll,
}

/// The message actions, in the order the dialog lists them: a title and what it does.
pub const MESSAGE_ACTIONS: [(&str, &str); 3] =
    [("Revert", "undo this message, what came after and their file changes"), ("Copy", "the message text to the clipboard"), ("Fork", "continue in a copy of the session from before this message")];

#[derive(Clone, Debug, PartialEq)]
pub enum List {
    /// `dialog-model.tsx`.
    Models,
    /// `dialog-variant.tsx`: Lykos's thinking effort.
    Efforts,
    /// `dialog-agent.tsx`: Lykos's primary specialists.
    Agents,
    /// `dialog-theme-list.tsx`: one row per theme family, `←`/`→` cycles variants; the theme open when the list
    /// opened comes back on Esc.
    Themes { initial: &'static str, variants: Vec<usize> },
    /// `dialog-integration.tsx`: each provider and whether Lykos can reach it.
    Providers,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Info {
    Status,
    Usage,
    Mcp,
    Debug,
}

/// One row of a list.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    /// What choosing it sends or sets.
    pub value: String,
    pub title: String,
    pub detail: String,
    /// The heading it shows under; empty for none.
    pub group: String,
    /// In use now.
    pub current: bool,
    pub favorite: bool,
}

/// `model-options.tsx` `tokens`: 1M, 200K.
pub fn tokens(v: f64) -> String {
    if v >= 1_000_000.0 {
        let m = (v / 100_000.0).round() / 10.0;
        if m.fract() == 0.0 { format!("{m:.0}M") } else { format!("{m:.1}M") }
    } else if v >= 1000.0 {
        format!("{}K", (v / 1000.0).round())
    } else {
        format!("{v}")
    }
}

/// The old TUI's ctrl+r (`lykos/tui/screen/raw-line-source.ts`): entries starting with what was typed, newest first.
#[derive(Clone, Debug, PartialEq)]
pub struct Search {
    /// What was typed: what the matches start with.
    pub query: String,
    pub matches: Vec<String>,
    pub index: usize,
}

/// Where the transcript was last drawn: its area, and the layout row at its top.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frame {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    pub top: usize,
}

/// A transcript selection: the layout row and column pressed, and where the mouse is now.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Selection {
    pub anchor: (usize, usize),
    pub head: (usize, usize),
    pub dragged: bool,
}

impl Selection {
    pub fn ordered(&self) -> ((usize, usize), (usize, usize)) {
        if self.anchor <= self.head {
            (self.anchor, self.head)
        } else {
            (self.head, self.anchor)
        }
    }
}

/// `text` without the `[Image 1]` labels of clipboard images.
fn without_image_labels(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("[Image ") {
        let (before, from) = rest.split_at(at);
        out.push_str(before);
        let digits = from[7..].bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && from[7 + digits..].starts_with(']') {
            rest = from[8 + digits..].strip_prefix(' ').unwrap_or(&from[8 + digits..]);
        } else {
            out.push_str(&from[..7]);
            rest = &from[7..];
        }
    }
    out + rest
}

/// OpenCode's `terminal.copy` default: a selection is copied as the mouse lets go, except on Windows, where a right
/// click or ctrl+c copies it (`app.tsx`).
const COPY_ON_SELECT: bool = !cfg!(windows);

/// Per-session live turn clock and streamed output-token counter (LIVE-1).
#[derive(Clone, Copy, Debug)]
struct TurnLive {
    started: Instant,
    /// True once `session.status: idle` arrived without an active compaction; kept until `turn.end` so post-run
    /// compaction inherits the turn's clock, while a new `running` turn without `turn.end` starts a fresh one.
    settled: bool,
    /// Characters streamed across `message.delta` and `thinking.delta` in this turn, for the `~` fallback estimate.
    stream_chars: u64,
    /// Provider-reported cumulative output tokens for this turn, when the provider sends them mid-stream.
    real_output_tokens: Option<u64>,
    /// Characters streamed since `real_output_tokens` last changed: a later call that reports no count yet still moves
    /// the footer, by the estimate added to the last real count.
    chars_since_real: u64,
}

/// Where the input was last drawn, so the mouse can find a character.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct InputArea {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    /// The first visual row shown.
    pub first: usize,
}

/// Prompts waiting for a session that is not shown.
struct ParkedQueue {
    owner: Option<String>,
    queue: Vec<String>,
    images: Vec<Vec<PastedImage>>,
}

/// A tab not shown: the prompt being typed in it, or the answer with the prompt under it, and its place in the
/// transcript.
#[derive(Default)]
struct Parked {
    editor: Editor,
    req: crate::request::Ui,
    scroll: usize,
}

impl Parked {
    /// The prompt's own box, whatever is typed in its place now.
    fn prompt(&mut self) -> &mut Editor {
        self.req.draft.as_deref_mut().unwrap_or(&mut self.editor)
    }
}

/// Prompts with images whose images are kept, at most.
const KEPT_IMAGES: usize = 20;

pub struct App {
    pub cwd: String,
    pub store: Store,
    pub session: Option<String>,
    pub editor: Editor,
    pub keymap: Keymap,
    /// What the lists last showed for the session.
    pub options: Option<SessionOptions>,
    pub prefs: Prefs,
    pub history: History,
    pub stash: Stash,
    pub menu: Option<Menu>,
    /// The trigger Esc dismissed: the menu stays shut until the cursor leaves it.
    dismissed: Option<usize>,
    pub dialog: Option<Dialog>,
    pub search: Option<Search>,
    /// Prompts waiting for the turn to end (OpenCode `prompt.queue`), or for the connection or a session.
    pub queue: Vec<String>,
    /// Clipboard images attached to each entry of `queue`, kept in lockstep with `queue`.
    queue_images: Vec<Vec<PastedImage>>,
    /// The session the queue was typed for; None while it waits for a session to start. Switching tabs never moves a
    /// queued prompt to another conversation: it goes to this one when it is idle.
    pub queue_owner: Option<String>,
    /// The queues of the sessions not shown, each with its owner: one session's prompts never join another's.
    parked_queues: Vec<ParkedQueue>,
    /// The clipboard images of prompts sent, cleared or stashed in this run, by the prompt's text, newest last: the
    /// history and the stash keep text only.
    kept_images: VecDeque<(String, Vec<PastedImage>)>,
    /// The session last asked for from the list, to open once its folder is trusted.
    opening_session: Option<(String, Option<String>)>,
    /// The session and draft a clipboard read was asked for: an image that comes back after the draft was sent or
    /// the tab changed is not attached to whatever prompt is there now.
    paste_for: Option<(Option<String>, u64)>,
    /// What each tab left keeps until it is shown again.
    parked: BTreeMap<String, Parked>,
    /// Answers sent and not yet confirmed, by request id: one that fails to arrive puts its request back.
    answered: BTreeMap<(String, String), lykos_client::RequestData>,
    /// When a key was last typed, and since when a request that came in the middle of typing takes none (`TYPING_GRACE`).
    typed_at: Option<Instant>,
    pub(crate) grace: Option<Instant>,
    /// Counts sent drafts, so a draft can be told apart from the next one in the same session.
    draft_gen: u64,
    /// Tabs opened on an existing session (reopened, watched, moved): the next session's picks are not theirs.
    existing: BTreeSet<String>,
    /// Sessions that have run (been idle, running or waiting): one that ends while it starts again, as a fork or a
    /// rewind's successor does, keeps its tab and the reason it shows. Only one that never ran closes into a toast.
    ran: BTreeSet<String>,
    pub link: Link,
    /// The last thing that went wrong, shown until the next prompt.
    pub notice: Option<String>,
    /// Rows scrolled up from the bottom of the transcript; 0 follows the newest.
    pub scroll: usize,
    /// The furthest the transcript can scroll on the last drawn frame (`total - view_h`).
    pub max_scroll: Cell<Option<usize>>,
    pub armed: Option<Instant>,
    pub leader: Option<Instant>,
    /// Side questions waiting on an answer.
    pub asides: usize,
    /// The session a `!` command is running in, until it ends: one at a time.
    pub shell_running: Option<String>,
    /// `/btw` answers held until their session is shown and no other dialog is open, per session (FIFO).
    pending_asides: BTreeMap<String, VecDeque<PendingAside>>,
    /// The workspace's files, once listed; `Some(empty)` while listing.
    pub files: Option<Vec<String>>,
    /// The directory `files` lists: the shown session's, which a switch to another project or worktree changes.
    pub files_dir: Option<String>,
    /// The input's width in columns, as last drawn: what up and down move through.
    pub input_cols: usize,
    pub input_area: Cell<Option<InputArea>>,
    /// Whether the terminal window currently has OS focus (tracked via FocusGained/FocusLost).
    pub terminal_focused: bool,
    /// When the terminal lost focus, while it has not got it back.
    blurred_since: Option<Instant>,
    /// This time away has asked for its recap.
    recap_asked: bool,
    pub tick: u64,
    starting: bool,
    /// The start under way opens a session of the list (the footer says "Opening..."), not a new one.
    opening: bool,
    clicks: Option<(Instant, u16, u16, u8)>,
    /// The prompt in the transcript last clicked, and when: a second click opens its message actions.
    prompt_click: Option<(Instant, usize)>,
    /// The open session tabs (P5 #42).
    pub tabs: Tabs,
    /// The session list's rows, once `sessions.history` answered.
    pub past: Option<Past>,
    /// The worktrees dialog's rows, once `worktree.list` answered.
    pub worktrees: Option<Vec<Worktree>>,
    /// The transcript item the timeline jumps to, and the scroll the view found for it.
    pub jump: Cell<Option<usize>>,
    pub jumped: Cell<Option<usize>>,
    /// The transcript's rows in the last frame, for which session and width: what a scrolled-up view is held by.
    pub last_total: Cell<Option<((String, u16), usize)>>,
    /// The transcript's kept blocks (P5 #44), the layout the last frame drew, and where.
    pub layout_cache: RefCell<Cache>,
    /// The approval or question prompt (P5 #46), and the diff an approval shows.
    pub req: crate::request::Ui,
    pub req_diff: RefCell<crate::request::Laid>,
    /// The diff viewer, while open.
    pub diff: Option<crate::diffview::Viewer>,
    /// The session sidebar's state (P5 #46).
    pub side: crate::sidebar::Side,
    pub laid: RefCell<Option<Rc<Layout>>>,
    pub frame: Cell<Option<Frame>>,
    /// Groups a click opened or closed, per session.
    pub opened: BTreeMap<String, BTreeMap<GroupId, bool>>,
    /// The message the message keys last went to.
    nav: Option<usize>,
    pub selection: Option<Selection>,
    /// The link under the mouse, drawn highlighted.
    pub hover: Option<String>,
    /// The calls `vcs.diff` had.
    pub diff_asked: u32,
    /// `--mini`: the transcript goes into the terminal's scrollback (`mini.rs`).
    pub mini: bool,
    /// `-s`: the ledger session to resume once connected.
    pub resume: Option<String>,
    /// What the session has running, in the prompt box's place (P5 #48).
    pub composer: Option<crate::composer::Composer>,
    /// The terminal pane's terminals.
    pub terms: crate::terminal::Terms,
    /// The output view's last read: when, and whether its answer is still to come.
    pub poll: Option<(Instant, bool)>,
    /// Since when a shell call has held the turn, and whether the ctrl+b hint shows (after 3 s).
    fg_since: Option<Instant>,
    pub bg_hint: bool,
    /// `session.todos.toggle` hid the todo panel while the latest list was this item; a new list shows it again
    /// (`TaskUpdateTool.ts` sets `expandedView: 'tasks'`).
    /// The session and item, so another tab whose list sits at the same index still shows its panel.
    pub todos_hidden_at: Option<(String, usize)>,
    /// What a new session starts with (`config.keybinds`' `defaults`), shown before one runs (#58 item 10).
    pub defaults: Option<Defaults>,
    /// Short messages over the top left corner, each until its time is up (#58 item 5).
    pub toasts: Vec<Toast>,
    /// When ctrl+c (`app.exit`) was last pressed: a second press within `EXIT_WINDOW` quits.
    pub exit_armed: Option<Instant>,
    /// The slash command this TUI last sent, and when: what a `report` event answers.
    reporting: Option<Reporting>,
    /// From the start until the engine server's settings arrive: the loading screen shows instead of the TUI.
    pub loading: bool,
    /// A question the TUI asks for itself (`form.rs`), shown in the request dialog before a session's.
    /// `providers.list`'s answer: every provider `/connect` offers, with or without a session.
    pub providers: Option<Vec<lykos_client::ProviderEntry>>,
    /// The accounts dialog's credentials; `None` until the server answers.
    pub accounts: Option<Vec<lykos_client::CredentialEntry>>,
    /// The skills the server finds for this directory, for the skill list when no session has listed its own.
    pub skill_list: Option<Vec<lykos_client::CommandInfo>>,
    /// The model chosen in the model list: a session started from here starts on it.
    pub next_model: Option<String>,
    /// The effort set for `next_model` in the picker, sent when the next session starts.
    pub next_effort: Option<String>,
    /// The specialist chosen with no session open, set when the next session starts.
    pub next_specialist: Option<String>,
    /// What a new session would offer (`session.preview`): the effort and specialist lists before one runs.
    pub preview: Option<SessionOptions>,
    /// The model picker's models; `None` until the server answers.
    pub picker: Option<Result<Vec<lykos_client::ProviderModel>, String>>,
    /// The project's persisted permissions; `None` until `permissions.get` answers.
    pub permissions: Option<PermissionsState>,
    /// Why the last `permissions.get`/`permissions.set` failed: shown in the popup over what it last read, which then
    /// may no longer be what the project has.
    pub permissions_error: Option<String>,
    /// The permission mode of a project, `(directory, mode)`: the badge at the right of the prompt's last line.
    pub mode: Option<(String, String)>,
    /// The directory whose mode is being asked, so a change of tab or session asks it once.
    mode_asked: Option<String>,
    /// The session tabs as last drawn: each one's columns on the top row, and its session.
    pub tab_hits: RefCell<Vec<(u16, u16, String)>>,
    /// Where the last frame drew the popups, the completion and a request, for the mouse (`mouse.rs`).
    pub hits: RefCell<crate::mouse::Hits>,
    /// The dialog's first line while the mouse selects in it, so the rows stay put under the cursor.
    pub mouse_skip: Option<usize>,
    /// The last `(column, row)` seen by `popup_mouse`, so duplicate `Moved` events at the same cell do not hijack scroll.
    pub last_mouse: Option<(u16, u16)>,
    /// What a starting session said before it closed: the toast its failed start shows.
    start_error: Option<String>,
    /// Session id for which a compaction cancel (running or queued) is in flight, so rapid Esc does not double-send.
    cancelling_compaction: Option<String>,
    /// Current clock for live turn timers; updated on ticks, events and input so view drawing stays pure and testable.
    now: Instant,
    /// Per-session turn clock and streamed token count (LIVE-1), keyed by session id so background tabs keep their own.
    turn_live: BTreeMap<String, TurnLive>,
    /// Per-session start instant of the active retry backoff countdown (LIVE-3).
    retry_started: BTreeMap<String, Instant>,
    /// Sessions lost to an engine server restart that can be resumed with a single Enter keypress.
    lost_sessions: BTreeSet<String>,
    /// LIVE-6: monotonic start instant for each running top-level tool `(session_id, tool_id)`.
    tool_starts: BTreeMap<(String, String), Instant>,
}

/// One palette row: an action (`id`), or a slash command (`slash`, with `id` empty).
#[derive(Clone, Debug, PartialEq)]
pub struct PaletteRow {
    pub id: &'static str,
    pub title: String,
    pub group: &'static str,
    /// The keys that run it, or the command as typed.
    pub keys: String,
    /// The config layer that set its keys.
    pub source: String,
    pub slash: Option<menu::Entry>,
    /// A setting's value, shown after its name in its own colour: Enter and the arrows change it in place.
    pub value: Option<String>,
    /// What a search matches beyond the title.
    search: String,
}

/// The palette's one row for every skill: it opens their own list.
pub const SKILLS_ROW: &str = "palette.skills";

/// The top section of the command palette when no query is typed, as in OpenCode.
pub const SUGGESTED_GROUP: &str = "Suggested";
/// Actions pinned in the Suggested section, in display order: `(action_id, label)`.
const SUGGESTED: [(&str, &str); 7] = [
    ("session.list", "Switch session"),
    ("session.new", "New session"),
    ("model.list", "Switch model"),
    ("variant.list", "Switch effort"),
    ("agent.list", "Switch specialist"),
    ("provider.connect", "Connect provider"),
    ("theme.switch", "Switch theme"),
];

/// The slash commands' group in the palette, and the groups' order.
pub const SLASH_GROUP: &str = "Commands";
/// A slash command sent, when, and to which session (`None`: the one about to start).
#[derive(Clone, Debug)]
struct Reporting {
    command: String,
    at: Instant,
    session: Option<String>,
}

/// A request that comes while a sentence is being typed takes no key until the typing pauses this long.
pub(crate) const TYPING_GRACE: Duration = Duration::from_millis(500);

/// How long after a slash command its report still opens a popup.
const REPORT_WINDOW: Duration = Duration::from_secs(60);

pub const PALETTE_GROUPS: [&str; 8] = [SUGGESTED_GROUP, "App", "Session", SLASH_GROUP, "Agent", "System", "Prompt", "Input"];

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Defaults {
    pub model: String,
    pub effort: String,
    pub specialist: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ToastKind {
    Info,
    Success,
    Warning,
    Error,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Toast {
    pub kind: ToastKind,
    pub text: String,
    pub until: Instant,
}

/// How long a toast shows, and how many show at once (the oldest goes first).
pub const TOAST_TIME: Duration = Duration::from_millis(2500);
const TOASTS_SHOWN: usize = 3;
/// `app.exit` asks twice: the second press within this quits.
pub const EXIT_WINDOW: Duration = Duration::from_secs(2);

impl App {
    pub fn new(cwd: String) -> App {
        App {
            cwd,
            store: Store::default(),
            session: None,
            editor: Editor::default(),
            keymap: Keymap::default(),
            options: None,
            prefs: Prefs::default(),
            history: History::default(),
            stash: Stash::default(),
            menu: None,
            dismissed: None,
            dialog: None,
            search: None,
            queue: Vec::new(),
            queue_images: Vec::new(),
            queue_owner: None,
            parked_queues: Vec::new(),
            kept_images: VecDeque::new(),
            opening_session: None,
            paste_for: None,
            draft_gen: 0,
            existing: BTreeSet::new(),
            ran: BTreeSet::new(),
            link: Link::Connecting,
            notice: None,
            scroll: 0,
            max_scroll: Cell::new(None),
            armed: None,
            leader: None,
            asides: 0,
            shell_running: None,
            pending_asides: BTreeMap::new(),
            parked: BTreeMap::new(),
            answered: BTreeMap::new(),
            typed_at: None,
            grace: None,
            files: None,
            files_dir: None,
            input_cols: 80,
            input_area: Cell::new(None),
            terminal_focused: true,
            blurred_since: None,
            recap_asked: false,
            tick: 0,
            starting: false,
            opening: false,
            clicks: None,
            prompt_click: None,
            tabs: Tabs::default(),
            past: None,
            worktrees: None,
            jump: Cell::new(None),
            jumped: Cell::new(None),
            last_total: Cell::new(None),
            layout_cache: RefCell::new(Cache::default()),
            req: crate::request::Ui::default(),
            req_diff: RefCell::new(None),
            diff: None,
            side: crate::sidebar::Side::default(),
            laid: RefCell::new(None),
            frame: Cell::new(None),
            opened: BTreeMap::new(),
            nav: None,
            selection: None,
            hover: None,
            diff_asked: 0,
            mini: false,
            resume: None,
            composer: None,
            terms: crate::terminal::Terms::default(),
            poll: None,
            fg_since: None,
            bg_hint: false,
            todos_hidden_at: None,
            defaults: None,
            toasts: Vec::new(),
            exit_armed: None,
            reporting: None,
            loading: false,
            providers: None,
            accounts: None,
            skill_list: None,
            next_model: None,
            next_effort: None,
            next_specialist: None,
            preview: None,
            picker: None,
            permissions: None,
            permissions_error: None,
            mode: None,
            mode_asked: None,
            tab_hits: RefCell::new(Vec::new()),
            hits: RefCell::new(crate::mouse::Hits::default()),
            mouse_skip: None,
            last_mouse: None,
            start_error: None,
            cancelling_compaction: None,
            now: Instant::now(),
            turn_live: BTreeMap::new(),
            retry_started: BTreeMap::new(),
            lost_sessions: BTreeSet::new(),
            tool_starts: BTreeMap::new(),
        }
    }

    /// What the transcript toggles set.
    pub fn look(&self) -> Look {
        let p = &self.prefs;
        Look { show_thinking: p.show_thinking, grouping: p.grouping, verbosity: p.verbosity, animations: p.animations }
    }

    /// A palette title, where OpenCode's says what the action will do (`routes/session/index.tsx`, `app.tsx`).
    pub fn title(&self, d: &keymap::Def) -> String {
        let p = &self.prefs;
        let pick = |on: bool, yes: &str, no: &str| if on { yes.to_string() } else { no.to_string() };
        match d.id {
            "session.toggle.thinking" => pick(p.show_thinking, "Collapse thinking", "Expand thinking"),
            "session.toggle.exploration_grouping" => pick(p.grouping, "Show tool calls individually", "Group related tool calls"),
            "session.verbosity.cycle" => {
                let name = p.verbosity.name();
                format!("Verbosity: {}{}", name[..1].to_uppercase(), &name[1..])
            }
            "app.toggle.animations" => pick(p.animations, "Disable animations", "Enable animations"),
            "app.toggle.diffwrap" => pick(p.diff_wrap, "Disable diff wrapping", "Enable diff wrapping"),
            "session.sidebar.toggle" => pick(crate::sidebar::place(self, self.side.width.get()).is_some(), "Hide sidebar", "Show sidebar"),
            "session.todos.toggle" => pick(self.todo_panel_open(), "Hide todos", "Show todos"),
            "terminal.toggle" => pick(self.terminal_shown(), "Hide terminal pane", "Show terminal pane"),
            "terminal.title.toggle" => pick(p.terminal_title, "Disable terminal title", "Enable terminal title"),
            "terminal.notifications.toggle" => pick(p.notifications, "Disable notifications", "Enable notifications"),
            "app.toggle.recap" => pick(p.recap, "Disable recap", "Enable recap"),
            _ => d.title.to_string(),
        }
    }

    /// The prompts and answers the message keys move between, and the layout row each starts on.
    fn messages(&self, user_only: bool) -> Vec<(usize, usize)> {
        let (Some(s), Some(lay)) = (self.current(), self.laid.borrow().clone()) else { return Vec::new() };
        lay.blocks()
            .filter(|(_, b)| b.leaf)
            .filter_map(|(y, b)| match s.items.get(b.first)? {
                Item::User(t) | Item::Followup(t) if !t.trim().is_empty() => Some((b.first, y)),
                Item::Assistant(t) if !user_only && !t.trim().is_empty() => Some((b.first, y)),
                _ => None,
            })
            .collect()
    }

    /// `findMessageBoundary`: from the message last gone to, else from the top of the view.
    fn goto_message(&mut self, next: bool, user_only: bool) -> Vec<Action> {
        let msgs = self.messages(user_only);
        let top = self.frame.get().map_or(0, |f| f.top);
        let target = match self.nav.and_then(|n| msgs.iter().position(|(i, _)| *i == n)) {
            Some(k) if next => msgs.get(k + 1),
            Some(k) => k.checked_sub(1).and_then(|k| msgs.get(k)),
            None if next => msgs.iter().find(|(_, y)| *y > top),
            None => msgs.iter().rev().find(|(_, y)| *y < top),
        };
        if let Some(&(i, _)) = target {
            self.nav = Some(i);
            self.jump.set(Some(i));
        }
        Vec::new()
    }

    /// The transcript's own actions (P5 #44), as OpenCode's `routes/session/index.tsx` and `app.tsx` run them.
    fn run_view(&mut self, id: &str) -> Option<Vec<Action>> {
        let p = &mut self.prefs;
        match id {
            "session.message.next" => return Some(self.goto_message(true, false)),
            "session.message.previous" => return Some(self.goto_message(false, false)),
            "session.message.user.next" => return Some(self.goto_message(true, true)),
            "session.message.user.previous" => return Some(self.goto_message(false, true)),
            "session.messages_last_user" => {
                let last = self.current()?.items.iter().rposition(|it| matches!(it, Item::User(t) | Item::Followup(t) if !t.trim().is_empty()));
                if let Some(i) = last {
                    self.nav = Some(i);
                    self.jump.set(Some(i));
                }
                return Some(Vec::new());
            }
            "messages.copy" => {
                let last = self.current().and_then(|s| s.items.iter().rev().find_map(|it| if let Item::Assistant(t) = it { Some(t.trim().to_string()) } else { None }));
                return Some(match last {
                    None => {
                        self.toast(ToastKind::Warning, "No assistant messages found".into());
                        Vec::new()
                    }
                    Some(t) if t.is_empty() => {
                        self.toast(ToastKind::Warning, "No text content found in last assistant message".into());
                        Vec::new()
                    }
                    Some(t) => {
                        self.toast(ToastKind::Success, "Message copied to clipboard!".into());
                        vec![Action::Copy(t)]
                    }
                });
            }
            "session.toggle.thinking" => p.show_thinking = !p.show_thinking,
            "session.toggle.scrollbar" => p.scrollbar = !p.scrollbar,
            "session.toggle.exploration_grouping" => p.grouping = !p.grouping,
            "session.verbosity.cycle" => p.verbosity = p.verbosity.next(),
            "app.toggle.animations" => p.animations = !p.animations,
            "app.toggle.diffwrap" => p.diff_wrap = !p.diff_wrap,
            "terminal.title.toggle" => p.terminal_title = !p.terminal_title,
            "terminal.notifications.toggle" => p.notifications = !p.notifications,
            "app.toggle.recap" => p.recap = !p.recap,
            _ => return None,
        }
        self.prefs.save();
        Some(Vec::new())
    }

    /// The selected transcript text, by columns, each row's trailing spaces left off.
    fn selected_text(&self) -> String {
        let (Some(sel), Some(lay)) = (self.selection, self.laid.borrow().clone()) else { return String::new() };
        let ((r0, c0), (r1, c1)) = sel.ordered();
        use crate::markdown::copy;
        let mut out = String::new();
        for r in r0..=r1 {
            let Some(row) = lay.row(r) else { continue };
            // A code block's language is a label, not its text.
            if row.copy & copy::LABEL != 0 && r0 != r1 {
                continue;
            }
            let (from, to) = (if r == r0 { c0 } else { 0 }, if r == r1 { c1 + 1 } else { usize::MAX });
            let mut line = String::new();
            let mut col = row.indent as usize;
            for g in unicode_segmentation::UnicodeSegmentation::graphemes(row.text.as_str(), true) {
                let w = lykos_term::grapheme_width(g);
                if w > 0 && col + w > from && col < to {
                    line.push_str(g);
                }
                col += w;
            }
            // Code is drawn a column in, for its background.
            let line = if row.copy & copy::CODE != 0 && from <= row.indent as usize { line.strip_prefix(' ').unwrap_or(&line) } else { &line };
            // A line the window wrapped is copied as the one line it is.
            if r > r0 {
                out.push_str(match row.copy {
                    m if m & copy::SPACE != 0 => " ",
                    m if m & copy::WORD != 0 => "",
                    _ => "\n",
                });
            }
            out.push_str(line.trim_end());
        }
        out
    }

    /// A short message over the top left corner for `TOAST_TIME` (#58 item 5): what every passing message uses. The
    /// same text twice in a row restarts its time rather than stacking.
    pub fn toast(&mut self, kind: ToastKind, text: String) {
        let until = Instant::now() + TOAST_TIME;
        self.toasts.retain(|t| t.text != text);
        self.toasts.push(Toast { kind, text, until });
        if self.toasts.len() > TOASTS_SHOWN {
            self.toasts.remove(0);
        }
    }

    /// `Selection.copy`: the text to the clipboard; the selection stays.
    fn copy_selection(&mut self) -> Vec<Action> {
        let text = self.selected_text();
        if text.is_empty() {
            return Vec::new();
        }
        self.toast(ToastKind::Success, "Copied to clipboard".into());
        vec![Action::Copy(text)]
    }

    /// `handleSelectionKey`: with a selection, ctrl+c copies it where a release did not; esc clears it, as does any
    /// other key, which then goes on. Returns the key's actions when the selection took it.
    fn selection_key(&mut self, key: &KeyEvent) -> Option<Vec<Action>> {
        self.selection?;
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            if !COPY_ON_SELECT {
                let out = self.copy_selection();
                if !out.is_empty() {
                    return Some(out);
                }
            }
            self.selection = None;
            return None;
        }
        let had = !self.selected_text().is_empty();
        self.selection = None;
        (key.code == KeyCode::Esc && had).then(Vec::new)
    }

    /// The transcript under the mouse: a click on a group's line opens or closes it, a drag selects.
    fn transcript_mouse(&mut self, m: &MouseEvent, now: Instant) -> Option<Vec<Action>> {
        let f = self.frame.get()?;
        let inside = m.column >= f.x && m.column < f.x + f.width && m.row >= f.y && m.row < f.y + f.height;
        let at = |m: &MouseEvent| (f.top + m.row.clamp(f.y, f.y + f.height.saturating_sub(1)).saturating_sub(f.y) as usize, m.column.saturating_sub(f.x).min(f.width.saturating_sub(1)) as usize);
        if m.kind == MouseEventKind::Moved {
            let (row, col) = at(m);
            self.hover = inside.then(|| self.laid.borrow().as_ref().and_then(|l| l.row(row)).and_then(|r| r.link_at(col)).map(str::to_string)).flatten();
            return None;
        }
        match m.kind {
            MouseEventKind::Down(MouseButton::Left) if inside => {
                // OpenCode: a double click, or a ctrl+click, on a prompt opens its message actions.
                let item = self.laid.borrow().as_ref().and_then(|l| l.item_at(at(m).0));
                let prompt = item.filter(|i| matches!(self.current().and_then(|s| s.items.get(*i)), Some(Item::User(_))));
                if let Some(i) = prompt {
                    let again = self.prompt_click.is_some_and(|(t, j)| j == i && now.duration_since(t) < DOUBLE_CLICK);
                    if again || m.modifiers.contains(KeyModifiers::CONTROL) {
                        self.prompt_click = None;
                        self.selection = None;
                        self.dialog = Some(Dialog::Message { item: i, selected: 0 });
                        return Some(Vec::new());
                    }
                }
                self.prompt_click = prompt.map(|i| (now, i));
                self.selection = Some(Selection { anchor: at(m), head: at(m), dragged: false });
                self.clicks = None;
                Some(Vec::new())
            }
            MouseEventKind::Drag(MouseButton::Left) => {
                let sel = self.selection.as_mut()?;
                sel.head = at(m);
                sel.dragged = true;
                Some(Vec::new())
            }
            MouseEventKind::Up(MouseButton::Left) => {
                let sel = self.selection?;
                if !sel.dragged {
                    self.selection = None;
                    // A click on a link opens it.
                    let url = self.laid.borrow().as_ref().and_then(|l| l.row(sel.anchor.0)).and_then(|r| r.link_at(sel.anchor.1)).map(str::to_string);
                    if let Some(url) = url {
                        return Some(self.open_link(url));
                    }
                    let head = self.laid.borrow().as_ref().and_then(|l| l.head_at(sel.anchor.0));
                    if let (Some(id), Some(sid)) = (head, self.session.clone()) {
                        let open = self.opened.get(&sid).and_then(|o| o.get(&id).copied()).unwrap_or_else(|| transcript::default_open(self.look(), id.1));
                        self.opened.entry(sid).or_default().insert(id, !open);
                    }
                    return Some(Vec::new());
                }
                Some(if COPY_ON_SELECT { self.copy_selection() } else { Vec::new() })
            }
            MouseEventKind::Down(MouseButton::Right) if !COPY_ON_SELECT && self.selection.is_some() => Some(self.copy_selection()),
            _ => None,
        }
    }

    pub fn current(&self) -> Option<&Session> {
        self.session.as_ref().and_then(|id| self.store.sessions.get(id))
    }

    pub fn status(&self) -> Option<SessionStatus> {
        self.current().map(|s| s.summary.status)
    }

    pub fn compacting(&self) -> bool {
        self.current().is_some_and(Session::is_compacting)
    }

    pub fn compaction_queued(&self) -> bool {
        self.current().is_some_and(|s| s.compaction_queued)
    }

    pub fn running(&self) -> bool {
        matches!(self.status(), Some(SessionStatus::Running | SessionStatus::Waiting))
            || self.compacting()
            || self.starting
            || (!self.queue_here().is_empty() && self.session.is_some())
    }

    /// Whether the screen changes with time alone: a spinner, or an armed key that will lapse.
    /// A session of the list is being opened.
    pub fn opening(&self) -> bool {
        self.starting && self.opening
    }

    pub fn animating(&self) -> bool {
        self.running() || self.status() == Some(SessionStatus::Starting) || matches!(self.dialog, Some(Dialog::Login(_))) || self.armed.is_some() || self.leader.is_some() || self.exit_armed.is_some() || !self.toasts.is_empty() || self.asides > 0 || self.shell_running.is_some() || self.link == Link::Connecting || matches!(self.dialog, Some(Dialog::Output { .. }))
            || self.current().is_some_and(|s| !s.foreground.is_empty() || s.retry.is_some())
            // A held answer opens once the pause after the last key is over.
            || (self.dialog.is_none() && self.editor.is_empty() && self.request().is_none() && self.session.as_deref().is_some_and(|s| self.has_pending_aside(s)))
    }

    /// How often an animating screen draws: its timers alone need once a second when animations are off.
    pub fn tick_every(&self) -> Duration {
        let short = !self.toasts.is_empty() || self.armed.is_some() || self.leader.is_some() || self.exit_armed.is_some();
        if self.prefs.animations || short { crate::TICK } else { Duration::from_secs(1) }
    }

    /// Live retry backoff label for the footer (LIVE-3 / GAP-15), counting down seconds from `delay_ms`.
    pub fn retry_label(&self) -> Option<String> {
        let id = self.session.as_deref()?;
        let retry = self.store.sessions.get(id)?.retry.as_ref()?;
        let elapsed_ms = self.retry_started.get(id).map_or(0, |t| self.now.saturating_duration_since(*t).as_millis() as u64);
        let rem_secs = retry.delay_ms.saturating_sub(elapsed_ms).div_ceil(1000);
        if retry.reason.is_empty() {
            Some(format!("retrying in {rem_secs}s (attempt {}/{})", retry.attempt, retry.max_attempts))
        } else {
            Some(format!("retrying in {rem_secs}s (attempt {}/{}): {}", retry.attempt, retry.max_attempts, retry.reason))
        }
    }

    /// Elapsed time of the current session's active turn (or compaction), from the injected/frame clock.
    pub fn turn_elapsed(&self) -> Option<Duration> {
        let id = self.session.as_deref()?;
        let live = self.turn_live.get(id).filter(|t| !t.settled)?;
        Some(self.now.saturating_duration_since(live.started))
    }

    /// LIVE-6: elapsed time of a running top-level tool (e.g. an `agent` subagent) in the given session.
    pub fn tool_elapsed(&self, session_id: &str, tool_id: &str) -> Option<Duration> {
        let started = self.tool_starts.get(&(session_id.to_string(), tool_id.to_string()))?;
        Some(self.now.saturating_duration_since(*started))
    }

    /// Streamed output tokens of the current turn so far: `(tokens, estimated)`.
    /// Uses provider-reported tokens when present mid-stream, else a 4-characters-per-token ceiling estimate.
    pub fn turn_stream_tokens(&self) -> Option<(u64, bool)> {
        let id = self.session.as_deref()?;
        let live = self.turn_live.get(id).filter(|t| !t.settled)?;
        if let Some(real) = live.real_output_tokens.filter(|n| *n > 0) {
            return Some((real + live.chars_since_real.div_ceil(4), live.chars_since_real > 0));
        }
        (live.stream_chars > 0).then(|| (live.stream_chars.div_ceil(4), true))
    }

    /// Time passed: the spinner moves, an armed interrupt or leader lapses, the ctrl+b hint comes up and the output
    /// view reads more.
    pub fn on_tick(&mut self, now: Instant) -> Vec<Action> {
        self.now = now;
        self.tick = self.tick.wrapping_add(1);
        // `BackgroundToolHint`: 3 s after a shell call began holding the turn.
        let holding = self.current().is_some_and(|s| !s.foreground.is_empty());
        self.fg_since = if holding { Some(self.fg_since.unwrap_or(now)) } else { None };
        self.bg_hint = self.fg_since.is_some_and(|at| now.duration_since(at) >= BACKGROUND_HINT_DELAY);
        if self.armed.is_some_and(|at| now.duration_since(at) >= INTERRUPT_WINDOW) {
            self.armed = None;
        }
        if self.exit_armed.is_some_and(|at| now.duration_since(at) >= EXIT_WINDOW) {
            self.exit_armed = None;
        }
        self.toasts.retain(|t| t.until > now);
        if self.leader.is_some_and(|at| now.duration_since(at) >= LEADER_WINDOW) {
            self.leader = None;
        }
        self.flush_pending_aside();
        let mut out = self.poll_output(now);
        out.extend(self.poll_login(now));
        out
    }

    /// `--prompt`: a first prompt, sent once there is a session to send it to.
    pub fn queue_first(&mut self, text: String) {
        self.enqueue(text, Vec::new());
    }

    /// Another try at a server that could not be reached.
    fn retry_link(&mut self) -> Vec<Action> {
        self.link = Link::Connecting;
        vec![Action::Retry]
    }

    /// The request connection works. It does not end a loss the events thread reported: only a resubscription
    /// (`reconnected`) does, so a refused or dropped events connection is never shown as ready.
    pub fn connected(&mut self) -> Vec<Action> {
        if !matches!(self.link, Link::Lost(_)) {
            self.link = Link::Ready;
        }
        // The session asked for first: a prompt given with it (`--session x --prompt y`) waits for it, not for a new one.
        let mut out = match self.resume.take() {
            Some(id) => self.open_session(&id, None),
            None => Vec::new(),
        };
        out.extend(self.flush());
        out.push(self.mode_call());
        out
    }

    /// When the active tab was lost to an engine server restart and has a ledger session id, returns `(tab_id, ledger_id, cwd)`.
    pub fn resumable_lost(&self) -> Option<(String, String, String)> {
        let id = self.session.as_ref()?;
        if !self.lost_sessions.contains(id) {
            return None;
        }
        let s = self.store.sessions.get(id)?;
        if s.summary.status != SessionStatus::Closed {
            return None;
        }
        let ledger_id = s.summary.ledger_session_id.clone()?;
        Some((id.clone(), ledger_id, s.summary.cwd.clone()))
    }

    /// Reconnected to the engine server. When `new_server` is true (the server died and restarted), every
    /// previously live session absent from `live_sessions` is marked closed, any lost running turn is reported,
    /// and resumable tabs can be resumed in one keypress (`Enter`).
    pub fn reconnected(&mut self, new_server: bool, live_sessions: &[String]) -> Vec<Action> {
        if new_server {
            self.starting = false;
        }
        // A session the server no longer holds ended while this client was away: after a restart, or on the same
        // server while the events connection was down or refused. Its closing event is not replayed to a new
        // connection, so it is reconciled here, or its tab and queue would wait on it for good.
        {
            let dead: Vec<String> = self
                .store
                .sessions
                .iter()
                .filter(|(id, s)| s.summary.status != SessionStatus::Closed && !live_sessions.iter().any(|live| live == *id))
                .map(|(id, _)| id.clone())
                .collect();
            let mut lost_running = 0usize;
            let mut lost_any = 0usize;
            for id in dead {
                let Some(s) = self.store.sessions.get_mut(&id) else { continue };
                let was_running = matches!(s.summary.status, SessionStatus::Running | SessionStatus::Waiting) || s.is_compacting();
                let resumable = s.summary.ledger_session_id.is_some();
                let notice = match (new_server, was_running, resumable) {
                    (true, true, true) => "The engine server restarted; the running turn was lost. Press Enter to resume this session.",
                    (true, true, false) => "The engine server restarted; the running turn was lost. Send a message to start a new session.",
                    (true, false, true) => "The engine server restarted; this session ended. Press Enter to resume it.",
                    (true, false, false) => "The engine server restarted; this session ended. Send a message to start a new session.",
                    (false, _, true) => "This session ended while the engine server was out of reach. Press Enter to resume it.",
                    (false, _, false) => "This session ended while the engine server was out of reach. Send a message to start a new session.",
                };
                s.mark_lost(notice.into());
                self.turn_live.remove(&id);
                self.ran.remove(&id);
                if self.cancelling_compaction.as_deref() == Some(id.as_str()) {
                    self.cancelling_compaction = None;
                }
                if resumable {
                    self.lost_sessions.insert(id.clone());
                }
                if self.tabs.open.contains(&id) || self.session.as_ref() == Some(&id) {
                    lost_any += 1;
                    if was_running {
                        lost_running += 1;
                    }
                }
            }
            if !new_server && lost_any > 0 {
                self.toast(ToastKind::Warning, "A session ended while the engine server was out of reach; press Enter to resume.".into());
            } else if lost_running > 0 {
                let msg = if lost_running == 1 {
                    "Engine server restarted: running turn was lost. Press Enter to resume."
                } else {
                    "Engine server restarted: running turns were lost. Press Enter to resume."
                };
                self.toast(ToastKind::Error, msg.into());
            } else if lost_any > 0 {
                self.toast(ToastKind::Warning, "Engine server restarted; press Enter to resume.".into());
            }
            self.prune();
        }
        self.link = Link::Ready;
        self.connected()
    }

    /// `session.start` answered: this is the session the prompt goes to once it is idle.
    pub fn started(&mut self, id: String) -> Vec<Action> {
        self.show_started(id, true)
    }

    /// A tab on a session that already exists (reopened from history, watched, moved): it keeps its own effort and
    /// specialist, and the ones picked for the next new session wait for that one (PR 88 finding 58).
    fn opened_existing(&mut self, id: String) -> Vec<Action> {
        self.existing.insert(id.clone());
        self.show_started(id, false)
    }

    /// A session moved to another folder goes on under a new id: its queue and its prompt go with it.
    fn moved(&mut self, old: &str, id: String) -> Vec<Action> {
        self.tabs.close(old);
        if let Some(parked) = self.parked.remove(old) {
            self.parked.insert(id.clone(), parked);
        }
        for owner in std::iter::once(&mut self.queue_owner).chain(self.parked_queues.iter_mut().map(|q| &mut q.owner)) {
            if owner.as_deref() == Some(old) {
                *owner = Some(id.clone());
            }
        }
        self.existing.insert(id.clone());
        self.show_session(id)
    }

    fn show_started(&mut self, id: String, fresh: bool) -> Vec<Action> {
        self.starting = false;
        // What waited for a session to start is this one's. A session that only moved takes none of it.
        for owner in std::iter::once(&mut self.queue_owner).chain(self.parked_queues.iter_mut().map(|q| &mut q.owner)) {
            owner.get_or_insert_with(|| id.clone());
        }
        let mut first = Vec::new();
        // The effort the model list set for the model this session started on goes first.
        if fresh {
            first.extend(self.next_specialist.take().map(|name| format!("/specialist {name}")));
            first.extend(self.next_effort.take().map(|e| format!("/effort {e}")));
        }
        if !first.is_empty() {
            self.queue_for(Some(id.clone()));
            for text in first.into_iter().rev() {
                self.queue_insert_front(text, Vec::new());
            }
        }
        self.show_session(id)
    }

    fn show_session(&mut self, id: String) -> Vec<Action> {
        // The tab left keeps its own text and place. A tab this one replaces (a move, a resume) hands them over.
        let keep = self.session.as_ref().is_some_and(|left| *left != id && self.tabs.open.contains(left));
        self.tabs.open(&id);
        self.queue_for(Some(id.clone()));
        if keep {
            self.swap_editor(&id);
        }
        self.session = Some(id);
        self.scroll = 0;
        self.sync_request();
        let mut out = self.flush();
        out.extend(self.mode_refresh());
        out
    }

    /// Keeps the shown session's prompt with it, before another screen shows.
    fn park(&mut self) {
        self.settle();
        let Some(left) = self.session.clone() else { return };
        let register = self.editor.register.clone();
        let parked = Parked { editor: std::mem::take(&mut self.editor), req: std::mem::take(&mut self.req), scroll: self.scroll };
        self.parked.insert(left, parked);
        self.editor.register = register;
        self.scroll = 0;
    }

    /// The prompt box of `session`, whichever tab shows; the one on screen when it has none of its own. An answer
    /// being typed in the box's place is never it.
    fn prompt_of(&mut self, session: Option<&str>) -> &mut Editor {
        if let Some(id) = session.filter(|id| self.session.as_deref() != Some(id) && self.tabs.open.iter().any(|t| t == id)) {
            return self.parked.entry(id.to_string()).or_default().prompt();
        }
        self.req.draft.as_deref_mut().unwrap_or(&mut self.editor)
    }

    /// No session is shown: what a new one starts with is what the lists and the footer name.
    fn leave(&mut self) {
        self.session = None;
        self.options = None;
    }

    /// The prompt box of the session about to show, and its place in the transcript; those of the one left are kept
    /// with it. `session` still names the one left.
    fn swap_editor(&mut self, id: &str) {
        self.park();
        let mut own = self.parked.remove(id).unwrap_or_default();
        // From the home screen the text typed there comes along, after the tab's own.
        let typed = std::mem::take(&mut self.editor);
        let register = typed.register.clone();
        if own.prompt().is_empty() {
            *own.prompt() = typed;
        } else {
            own.prompt().append(typed);
        }
        self.editor = own.editor;
        self.req = own.req;
        self.editor.register = register;
        self.menu = None;
        self.search = None;
        self.selection = None;
        self.scroll = own.scroll;
    }

    /// Shows another open session: its tab, its transcript from the newest row, and its lists.
    fn activate(&mut self, id: String) -> Vec<Action> {
        if self.session.as_ref() == Some(&id) {
            return Vec::new();
        }
        self.tabs.open(&id);
        self.queue_for(Some(id.clone()));
        self.swap_editor(&id);
        self.session = Some(id);
        self.options = None;
        self.armed = None;
        self.sync_request();
        self.flush_pending_aside();
        let mut out: Vec<Action> = self.live().map(|session| vec![Action::Options { session, wake: false }]).unwrap_or_default();
        // A tab on another project shows that project's mode.
        out.extend(self.mode_refresh());
        out
    }

    /// Asks the shown project's permission mode, for the badge.
    fn mode_call(&mut self) -> Action {
        let dir = self.work_dir();
        self.mode_asked = Some(dir.clone());
        Action::Call { method: "permissions.get", params: json!({ "cwd": dir }), then: Then::Mode(dir) }
    }

    /// Asks the shown project's mode when the badge does not know it and has not asked: after the shown session,
    /// its directory, or the tab changed. Comparing two short strings, so it runs on every such change.
    fn mode_refresh(&mut self) -> Vec<Action> {
        let here = self.current().map_or(self.cwd.as_str(), |s| s.summary.cwd.as_str());
        let known = self.mode.as_ref().is_some_and(|(dir, _)| same_dir(dir, here));
        let asked = self.mode_asked.as_deref().is_some_and(|dir| same_dir(dir, here));
        if known || asked || self.link != Link::Ready {
            return Vec::new();
        }
        vec![self.mode_call()]
    }

    /// The permission mode of the project shown, once read: what the badge names.
    pub fn mode_now(&self) -> Option<&str> {
        let here = self.current().map_or(self.cwd.as_str(), |s| s.summary.cwd.as_str());
        self.mode.as_ref().filter(|(dir, _)| same_dir(dir, here)).map(|(_, m)| m.as_str())
    }

    fn show(&mut self, id: Option<String>) -> Vec<Action> {
        match id {
            Some(id) => self.activate(id),
            None => Vec::new(),
        }
    }

    /// The scroll in effect: where the timeline jumped, until a key or the wheel moves it.
    pub fn scroll_now(&self) -> usize {
        self.jumped.get().unwrap_or(self.scroll)
    }

    fn settle(&mut self) {
        if let Some(s) = self.jumped.take() {
            self.scroll = s;
        }
    }

    /// Whether the terminal pane shows (P5 #48).
    pub fn terminal_shown(&self) -> bool {
        crate::terminal::pane(self, self.side.width.get()).is_some()
    }

    /// `terminal.toggle`: hides the pane when it shows; else shows the last terminal, or opens one.
    fn toggle_terminal(&mut self) -> Vec<Action> {
        if self.terminal_shown() {
            self.terms.visible = None;
            self.terms.focused = false;
            return Vec::new();
        }
        if self.terms.is_empty() {
            return self.open_terminal();
        }
        self.select_terminal(self.terms.list.len() - 1)
    }

    /// `session.terminal`: a new terminal, shown and focused once its shell starts.
    pub(crate) fn open_terminal(&mut self) -> Vec<Action> {
        vec![Action::NewTerminal]
    }

    /// Shows the i-th terminal and gives it the keys. A sidebar opened by hand gives the right pane up.
    pub(crate) fn select_terminal(&mut self, i: usize) -> Vec<Action> {
        if i < self.terms.list.len() {
            self.terms.visible = Some(i);
            self.terms.focused = true;
            self.side.open = false;
            self.composer = None;
        }
        Vec::new()
    }

    /// The terminal title (`app.tsx`): `Lykos` on the home screen and for an untitled session, else
    /// `Lykos | <title>`, cut to 37 characters and `…` past 40.
    pub fn window_title(&self) -> String {
        match self.current().and_then(|s| s.summary.title.clone()).filter(|t| !t.trim().is_empty()) {
            None => "Lykos".into(),
            Some(t) if t.chars().count() > 40 => format!("Lykos | {}…", t.chars().take(37).collect::<String>()),
            Some(t) => format!("Lykos | {t}"),
        }
    }

    pub(crate) fn ledger_id(&self) -> Option<String> {
        self.current().and_then(|s| s.summary.ledger_session_id.clone())
    }

    /// A request failed. `prompt` is the text of a `session.prompt` that did not go through.
    /// A compaction's cancel never reached the session: Esc can send it again.
    pub fn cancel_failed(&mut self, session: &str, message: String) {
        if self.cancelling_compaction.as_deref() == Some(session) {
            self.cancelling_compaction = None;
        }
        self.failed(message);
    }

    /// The session under way could not start: what waited for it comes back to the prompt.
    pub fn start_failed(&mut self, message: String) {
        self.starting = false;
        self.queue_back(None, None);
        self.opening_session = None;
        self.failed(message);
    }

    /// The prompts queued for `owner` (None: for a session to start) go back into the box of `to`, joined. False when
    /// there were none. What is queued for the others stays queued.
    fn queue_back(&mut self, owner: Option<String>, to: Option<&str>) -> bool {
        let shown = self.queue_owner.clone();
        self.queue_for(owner);
        let had = !self.queue.is_empty();
        if had {
            let (text, images) = self.queue_take_all();
            self.prompt_of(to).put_back(&text, images);
        }
        self.queue_for(shown);
        had
    }

    /// A prompt that did not go through: back in its session's box, ahead of anything typed since.
    pub fn prompt_failed(&mut self, session: &str, message: String, text: &str, images: Vec<PastedImage>) {
        self.prompt_of(Some(session)).put_back(text, images);
        self.failed(message);
    }

    /// An answer that never reached the session: its request shows again.
    pub fn answer_failed(&mut self, session: &str, request_id: &str, message: String) {
        if let Some(request) = self.answered.remove(&(session.to_string(), request_id.to_string())) {
            if let Some(s) = self.store.sessions.get_mut(session) {
                s.requests.insert(0, request);
            }
        }
        self.sync_request();
        self.failed(message);
    }

    /// The request answered goes at once; it comes back if the answer cannot be sent.
    pub(crate) fn take_request(&mut self, session: &str, request_id: &str) {
        let Some(s) = self.store.sessions.get_mut(session) else { return };
        if let Some(at) = s.requests.iter().position(|r| r.request_id == request_id) {
            let request = s.requests.remove(at);
            self.answered.insert((session.to_string(), request_id.to_string()), request);
        }
    }

    pub fn failed(&mut self, message: String) {
        // The question says it all: the server's own words name an option only a program has.
        if message.contains("untrusted workspace") {
            self.ask_trust(self.cwd.clone());
            return;
        }
        self.toast(ToastKind::Error, message.clone());
        self.notice = Some(message);
    }

    /// Asks whether to trust a folder. Keys of the sentence being typed when it opens do not answer it.
    fn ask_trust(&mut self, cwd: String) {
        self.dialog = Some(Dialog::Trust { cwd });
        self.grace = self.typed_at.filter(|t| self.now.saturating_duration_since(*t) < TYPING_GRACE);
        self.notice = Some("This folder is not trusted yet".into());
    }

    pub fn on_event(&mut self, event: &Event) -> Vec<Action> {
        self.on_event_at(event, Instant::now())
    }

    pub fn on_event_at(&mut self, event: &Event, now: Instant) -> Vec<Action> {
        self.now = now;
        let out = self.handle_event(event, now);
        if matches!(event.data, EventData::SessionStatus { .. }) {
            self.prune();
        }
        out
    }

    /// Forgets the sessions that ended and have no tab, open or to reopen: their transcripts, drafts and opened
    /// groups (PR 88 audit finding 51). A session that runs keeps its data, tab or not: it can be shown again.
    fn prune(&mut self) {
        let gone: Vec<String> = self
            .store
            .sessions
            .iter()
            .filter(|(id, s)| s.summary.status == SessionStatus::Closed && !self.tabs.open.contains(id) && !self.tabs.reopenable(id) && self.session.as_ref() != Some(id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            self.store.sessions.remove(&id);
            self.pending_asides.remove(&id);
            self.parked.remove(&id);
            self.opened.remove(&id);
            self.existing.remove(&id);
            self.turn_live.remove(&id);
            self.retry_started.remove(&id);
            self.lost_sessions.remove(&id);
            self.tool_starts.retain(|(sid, _), _| sid != &id);
        }
    }

    fn handle_event(&mut self, event: &Event, now: Instant) -> Vec<Action> {
        let replaying = self.store.sessions.get(&event.session).is_some_and(|s| s.replaying);
        let mut out = self.apply_event(event, now);
        // The shown session said where it works (the server's spelling of it, a worktree): the badge is that project's.
        if matches!(event.data, EventData::SessionStatus { .. }) && self.session.as_ref() == Some(&event.session) {
            out.extend(self.mode_refresh());
        }
        // `/mode`, `/permissions mode` or a plan's exit switched the mode, and saved it for the project: the badge reads it.
        if let EventData::System { text, .. } = &event.data {
            if text.starts_with("mode: ") || text.starts_with("permission mode is now ") {
                out.push(self.mode_call());
            }
        }
        let owned = self.tabs.open.contains(&event.session) || self.session.as_ref() == Some(&event.session);
        if !replaying && owned && self.prefs.notifications && !self.terminal_focused {
            match &event.data {
                EventData::TurnEnd => {
                    let body = self
                        .store
                        .sessions
                        .get(&event.session)
                        .and_then(|s| s.summary.title.as_deref())
                        .filter(|t| !t.is_empty())
                        .map_or_else(|| "Turn finished".into(), |t| format!("Turn finished — {t}"));
                    out.push(Action::Notify { title: "Lykos".into(), body });
                }
                EventData::Request { request } => {
                    let prefix = if request.kind == "approval" { "Approval needed" } else { "Question" };
                    let body = if request.title.is_empty() { prefix.into() } else { format!("{prefix}: {}", request.title) };
                    out.push(Action::Notify { title: "Lykos".into(), body });
                }
                _ => {}
            }
        }
        out
    }

    fn update_turn_live(&mut self, session_id: &str, data: &EventData, now: Instant) {
        let replaying = self.store.sessions.get(session_id).is_some_and(|s| s.replaying);
        let compacting = self.store.sessions.get(session_id).is_some_and(Session::is_compacting);
        let status = self.store.sessions.get(session_id).map(|s| s.summary.status);
        match data {
            EventData::TranscriptReset => {
                self.turn_live.remove(session_id);
                self.retry_started.remove(session_id);
            }
            EventData::Retry { phase, .. } if !replaying => {
                if phase == "start" {
                    self.retry_started.insert(session_id.to_string(), now);
                } else {
                    self.retry_started.remove(session_id);
                }
            }
            EventData::SessionStatus { session } => match session.status {
                SessionStatus::Running | SessionStatus::Waiting => {
                    let fresh = self.turn_live.get(session_id).is_none_or(|t| t.settled);
                    if fresh {
                        self.turn_live.insert(session_id.to_string(), TurnLive { started: now, settled: false, stream_chars: 0, real_output_tokens: None, chars_since_real: 0 });
                    }
                }
                SessionStatus::Idle => {
                    if let Some(t) = self.turn_live.get_mut(session_id) {
                        if !compacting {
                            t.settled = true;
                        }
                    }
                }
                SessionStatus::Starting | SessionStatus::Closed => {
                    self.turn_live.remove(session_id);
                    self.retry_started.remove(session_id);
                }
            },
            EventData::Compaction { phase, .. } if !replaying => {
                if phase == "start" {
                    match self.turn_live.get_mut(session_id) {
                        Some(t) => t.settled = false,
                        None => {
                            self.turn_live.insert(session_id.to_string(), TurnLive { started: now, settled: false, stream_chars: 0, real_output_tokens: None, chars_since_real: 0 });
                        }
                    }
                } else if phase == "end" && !matches!(status, Some(SessionStatus::Running | SessionStatus::Waiting)) {
                    self.turn_live.remove(session_id);
                }
            }
            EventData::MessageDelta { text, output_tokens } | EventData::ThinkingDelta { text, output_tokens } if !replaying => {
                self.retry_started.remove(session_id);
                if let Some(t) = self.turn_live.get_mut(session_id) {
                    if !t.settled {
                        let chars = text.chars().count() as u64;
                        t.stream_chars = t.stream_chars.saturating_add(chars);
                        t.chars_since_real = t.chars_since_real.saturating_add(chars);
                        if let Some(n) = output_tokens.filter(|n| *n > 0) {
                            t.real_output_tokens = Some(t.real_output_tokens.map_or(n, |prev| prev.max(n)));
                            t.chars_since_real = 0;
                        }
                    }
                }
            }
            EventData::TurnEnd => {
                self.retry_started.remove(session_id);
                if !compacting {
                    self.turn_live.remove(session_id);
                }
            }
            EventData::ToolStart { tool_id, parent_id, .. } => {
                self.retry_started.remove(session_id);
                if !replaying && parent_id.is_none() {
                    self.tool_starts.insert((session_id.to_string(), tool_id.clone()), now);
                }
            }
            EventData::ToolEnd { tool_id, parent_id, .. } => {
                if parent_id.is_none() {
                    self.tool_starts.remove(&(session_id.to_string(), tool_id.clone()));
                }
            }
            _ => {}
        }
    }

    fn apply_event(&mut self, event: &Event, now: Instant) -> Vec<Action> {
        let was_starting = self.store.sessions.get(&event.session).is_some_and(|s| s.summary.status == SessionStatus::Starting);
        let mine = self.session.as_ref() == Some(&event.session);
        let blocks = |app: &Self| if mine { app.current().map_or(0, |s| s.items.len()) } else { 0 };
        let before = blocks(self);
        let applied = self.store.apply(event);
        if mine {
            self.sync_request();
        }
        if applied {
            self.update_turn_live(&event.session, &event.data, now);
        }
        // Something new on the open session (a message, a tool call, a line, a question) brings a scrolled-up transcript
        // back to its end, as Claude Code's terminal does. More text for the block already open does not, so the
        // transcript can still be read further up while a reply streams; nor does anything while text is selected.
        if mine && (blocks(self) > before || matches!(event.data, EventData::Request { .. })) && self.scroll_now() > 0 && self.selected_text().is_empty() {
            self.scroll = 0;
            self.jumped.set(None);
            self.jump.set(None);
            self.nav = None;
            self.selection = None;
        }
        if let (EventData::Request { request }, true) = (&event.data, applied) {
            if mine {
                self.grace = self.typed_at.filter(|t| now.saturating_duration_since(*t) < TYPING_GRACE);
            } else if self.tabs.open.contains(&event.session) {
                let title = self.store.sessions.get(&event.session).and_then(|s| s.summary.title.clone()).unwrap_or_else(|| "Another tab".into());
                let what = if request.kind == "approval" { "needs an approval" } else { "asks a question" };
                self.toast(ToastKind::Warning, format!("{} {what}", first_line(&title)));
            }
        }
        if let EventData::RequestResolved { request_id, .. } = &event.data {
            self.answered.remove(&(event.session.clone(), request_id.clone()));
        }
        // A session that ends before it ever ran leaves no tab behind: why it could not start is a toast.
        let never_ran = was_starting && !self.ran.contains(&event.session);
        if let EventData::System { text, .. } = &event.data {
            if never_ran {
                self.start_error = Some(text.clone());
            }
        }
        // A fork replaced the transcript: what was opened in the old one is not in the new one.
        if matches!(event.data, EventData::TranscriptReset) {
            self.opened.remove(&event.session);
            if mine {
                self.scroll = 0;
                self.jumped.set(None);
                self.jump.set(None);
                self.selection = None;
                self.nav = None;
            }
        }
        if let EventData::SessionStatus { session } = &event.data {
            // Idle after starting is a booted process; idle at first is a session opened from the list, not yet run.
            match session.status {
                SessionStatus::Running | SessionStatus::Waiting | SessionStatus::Idle if was_starting || session.status != SessionStatus::Idle => {
                    if !self.ran.contains(&event.session) {
                        self.ran.insert(event.session.clone());
                    }
                }
                SessionStatus::Closed => {
                    self.ran.remove(&event.session);
                }
                _ => {}
            }
            if never_ran && session.status == SessionStatus::Closed {
                let why = self.start_error.take().unwrap_or_else(|| "The session could not start".into());
                self.toast(ToastKind::Error, why);
                // What was typed for it goes back into the box: its own when it shows, and with its tab gone the one on
                // screen (BFR-12), never lost with it.
                if let (false, Some(mut parked)) = (mine, self.parked.remove(&event.session)) {
                    let own = std::mem::take(parked.prompt());
                    self.prompt_of(None).append(own);
                }
                let next = self.tabs.close(&event.session);
                self.tabs.forget_closed(&event.session);
                self.queue_back(Some(event.session.clone()), None);
                if mine {
                    let typed = !self.editor.is_empty();
                    self.leave();
                    // Text for a session that never was is no other tab's: it stays on the home screen, to send again.
                    return if typed { self.mode_refresh() } else { self.show(next) };
                }
                return Vec::new();
            }
        }
        if matches!(event.data, EventData::TurnEnd) {
            self.tabs.finished(&event.session, self.session.as_deref());
            // A turn's tools may have added, moved or removed files: the next `@` lists them again.
            self.files = None;
        }
        if let EventData::PromptSet { text } = &event.data {
            if Some(&event.session) != self.session.as_ref() && !text.is_empty() {
                self.parked.entry(event.session.clone()).or_default().prompt().put_back(text, Vec::new());
                return Vec::new();
            }
        }
        if matches!(event.data, EventData::Compaction { .. })
            || matches!(&event.data, EventData::SessionStatus { session } if session.status == SessionStatus::Closed)
        {
            if self.cancelling_compaction.as_deref() == Some(event.session.as_str()) {
                self.cancelling_compaction = None;
            }
        }
        if Some(&event.session) != self.session.as_ref()
            && (self.queue_owner.as_ref() == Some(&event.session) || self.parked_queues.iter().any(|q| q.owner.as_ref() == Some(&event.session)))
            && matches!(event.data, EventData::SessionStatus { .. } | EventData::Compaction { .. })
        {
            return self.flush();
        }
        if let (EventData::Report { text, .. }, false) = (&event.data, mine) {
            // Asked in a tab left since: held for it.
            if self.reporting.as_ref().is_some_and(|r| r.session.as_deref() == Some(event.session.as_str())) {
                self.on_report(&event.session, text);
            }
            return Vec::new();
        }
        if Some(&event.session) == self.session.as_ref() {
            if let EventData::Report { text, context, .. } = &event.data {
                if let (Some(data), Some(Dialog::Context { scroll, .. })) = (context, &self.dialog) {
                    self.dialog = Some(Dialog::Context { data: Some(data.clone()), scroll: *scroll });
                    self.reporting = None;
                } else {
                    self.on_report(&event.session, text);
                }
                return Vec::new();
            }
            // An undone prompt comes back to be edited (P5 #42).
            // An undone prompt comes back ahead of anything typed since; an empty one (a redo) leaves the box alone.
            if let EventData::PromptSet { text } = &event.data {
                if text.is_empty() {
                    return Vec::new();
                }
                self.prompt_of(None).put_back(text, Vec::new());
                return self.refresh_menu();
            }
            if let EventData::SessionStatus { session } = &event.data {
                if session.status != SessionStatus::Running && session.status != SessionStatus::Waiting {
                    self.armed = None;
                }
            }
            let mut out = self.flush();
            // `/context` opened during a turn: the session is idle now, so it is asked.
            if matches!(self.dialog, Some(Dialog::Context { data: None, .. })) && matches!(event.data, EventData::SessionStatus { .. }) && self.status() == Some(SessionStatus::Idle) && out.is_empty() {
                out.extend(self.open_context());
            }
            if matches!(event.data, EventData::Commands { .. }) {
                if self.menu.as_ref().is_some_and(|m| m.trigger == Trigger::Slash) {
                    out.extend(self.refresh_menu());
                }
                out.push(Action::Options { session: event.session.clone(), wake: true });
            }
            return out;
        }
        Vec::new()
    }

    pub fn on_files(&mut self, dir: String, files: Vec<String>) -> Vec<Action> {
        // A list for a directory no longer shown is dropped: the next `@` lists the right one.
        if self.files_dir.as_deref() != Some(dir.as_str()) {
            return Vec::new();
        }
        self.files = Some(files);
        self.refresh_menu()
    }

    /// The directory the shown session works in (a worktree, another project), or the launch directory with none.
    pub fn work_dir(&self) -> String {
        self.current().map_or_else(|| self.cwd.clone(), |s| s.summary.cwd.clone())
    }

    /// The config layers' key bindings (`config.keybinds`). What cannot be read is shown, and the rest applies.
    pub fn on_config(&mut self, result: Result<serde_json::Value, String>) {
        let problems = match result {
            Ok(v) => {
                // What the last run's settings set is undone first: a binding taken out of the config since is gone.
                self.keymap = Keymap::default();
                let mut p = self.keymap.apply(&v["keybinds"]);
                p.extend(theme::set_colors(&v["colors"]));
                let d = &v["defaults"];
                let field = |k: &str| d[k].as_str().map(str::to_string);
                self.defaults = match (field("model"), field("effort"), field("specialist")) {
                    (Some(model), Some(effort), Some(specialist)) => Some(Defaults { model, effort, specialist }),
                    _ => None,
                };
                p
            }
            Err(e) => vec![format!("key bindings: {e}")],
        };
        self.loading = false;
        if !problems.is_empty() {
            self.notice = Some(problems.join("; "));
        }
    }

    pub fn on_aside(&mut self, session: String, question: String, answer: Result<String, String>) {
        self.asides = self.asides.saturating_sub(1);
        self.popup(&session, format!("/btw {}", first_line(&question)), answer);
    }

    /// A prompt is being typed or a request waits: a popup now would take the keys meant for it.
    fn busy_box(&self) -> bool {
        !self.editor.is_empty() || self.request().is_some() || self.typed_at.is_some_and(|t| self.now.saturating_duration_since(t) < TYPING_GRACE)
    }

    /// Opens the next held `/btw` answer for the active session, if no dialog is open and nothing is being typed.
    pub(crate) fn flush_pending_aside(&mut self) {
        if self.dialog.is_some() || self.busy_box() {
            return;
        }
        let Some(session) = self.session.as_deref() else { return };
        let next = self.pending_asides.get_mut(session).and_then(VecDeque::pop_front);
        if self.pending_asides.get(session).is_some_and(VecDeque::is_empty) {
            self.pending_asides.remove(session);
        }
        if let Some(PendingAside { title, answer }) = next {
            self.dialog = Some(Dialog::Aside { title, answer, scroll: 0 });
        }
    }

    /// Whether `session` has a `/btw` answer waiting to be shown.
    pub fn has_pending_aside(&self, session: &str) -> bool {
        self.pending_asides.get(session).is_some_and(|q| !q.is_empty())
    }

    fn expect_report(&mut self, text: &str) {
        let session = self.session.clone();
        self.reporting = text.starts_with('/').then(|| Reporting { command: text.split_whitespace().next().unwrap_or("").to_string(), at: Instant::now(), session });
    }

    /// Opens a popup, or holds it until the dialog open now closes and its session is the one shown.
    fn popup(&mut self, session: &str, title: String, answer: Result<String, String>) {
        let shown = self.session.as_deref() == Some(session);
        if shown && self.dialog.is_none() && !self.busy_box() {
            self.dialog = Some(Dialog::Aside { title, answer, scroll: 0 });
            return;
        }
        let ready = format!("{} answer ready{}", title.split_whitespace().next().unwrap_or("The"), if self.dialog.is_none() { ": it opens when the prompt is empty" } else { "" });
        self.pending_asides.entry(session.to_string()).or_default().push_back(PendingAside { title, answer });
        if shown {
            self.toast(ToastKind::Info, ready);
        } else {
            self.tabs.finished(session, self.session.as_deref());
        }
    }

    /// A slash command this TUI sent answered: one line is a toast, more a popup; a second answer to the same command
    /// joins the popup. An answer nobody here asked for (a replay, another client's command) is left out.
    fn on_report(&mut self, session: &str, text: &str) {
        let Some(Reporting { command, at, session: asked }) = &self.reporting else { return };
        if asked.as_deref().is_some_and(|s| s != session) {
            return;
        }
        if at.elapsed() > REPORT_WINDOW {
            self.reporting = None;
            return;
        }
        // The message actions' commands are internal: their popup is named for the action.
        let title = match command.as_str() {
            "/__rewind" => "Revert".to_string(),
            "/__fork" => "Fork".to_string(),
            c => c.to_string(),
        };
        let text = text.trim_end_matches('\n');
        if let Some(Dialog::Aside { title: t, answer: Ok(a), .. }) = &mut self.dialog {
            if *t == title {
                a.push('\n');
                a.push_str(text);
                return;
            }
        }
        if !text.contains('\n') && text.chars().count() <= 100 {
            let kind = if text.starts_with("lykos:") { ToastKind::Error } else { ToastKind::Info };
            self.toast(kind, text.trim_start_matches("lykos: ").to_string());
            return;
        }
        let text = text.to_string();
        self.popup(session, title, Ok(text));
    }

    /// `session.options`' answer: what the lists show.
    pub fn on_options(&mut self, result: Result<SessionOptions, String>) {
        match result {
            Ok(o) => self.options = Some(o),
            // An old session only opened runs once it is sent something; until then its lists are a new session's.
            Err(e) if e.contains("not running yet") => {}
            Err(e) => self.notice = Some(format!("the lists: {e}")),
        }
    }

    /// The model in use: the status line's, else what the lists last said.
    pub fn model_now(&self) -> Option<String> {
        let usage = self.current().and_then(|s| s.usage.as_ref()).and_then(|u| u.model.clone());
        usage
            .or_else(|| self.options.as_ref().map(|o| o.model.clone()))
            .filter(|m| !m.is_empty())
            // An open tab that has not answered yet (an archived one reopened) names its own model, not a new session's.
            .or_else(|| self.current().map(|s| s.summary.model.clone()).filter(|m| !m.is_empty()))
            .or_else(|| self.next_model.clone())
            .or_else(|| self.defaults.as_ref().map(|d| d.model.clone()).filter(|m| !m.is_empty()))
    }

    pub fn effort_now(&self) -> Option<String> {
        let usage = self.current().and_then(|s| s.usage.as_ref()).and_then(|u| u.effort.clone());
        let live = usage.or_else(|| self.options.as_ref().and_then(|o| o.effort.clone())).filter(|e| !e.is_empty());
        // #58 item 10: before a session answers, the effort a new one would start with. A tab on an existing session
        // is not a new one: until it says, its effort is the one its archive says the resume goes on with, else
        // unknown (PR 88 finding 59).
        if live.is_some() || self.options.is_some() {
            return live;
        }
        if self.on_existing() {
            return self.current().and_then(|s| s.summary.effort.clone()).filter(|e| !e.is_empty());
        }
        self.next_effort.clone().or_else(|| self.defaults.as_ref().map(|d| d.effort.clone()).filter(|e| !e.is_empty()))
    }

    /// Whether the tab shown is on a session that existed before this TUI opened it.
    fn on_existing(&self) -> bool {
        self.session.as_ref().is_some_and(|id| self.existing.contains(id))
    }

    /// The specialist in use, else the one a new session starts as.
    pub fn specialist_now(&self) -> Option<String> {
        let live = self.options.as_ref().map(|o| o.specialist.clone()).filter(|s| !s.is_empty());
        if live.is_some() {
            return live;
        }
        // An existing session's, as its archive says its resume goes on with: never a new session's.
        if self.on_existing() {
            return self.current().and_then(|s| s.summary.specialist.clone()).filter(|s| !s.is_empty());
        }
        live.or_else(|| self.next_specialist.clone())
            .or_else(|| self.defaults.as_ref().map(|d| d.specialist.clone()).filter(|s| !s.is_empty()))
    }

    /// What the effort and specialist lists offer: the session's, else what a new one would.
    pub fn offered(&self) -> Option<&SessionOptions> {
        self.options.as_ref().or(self.preview.as_ref())
    }

    /// Asks what a new session on the next model would offer.
    pub(crate) fn preview_call(&self) -> Action {
        Action::Call { method: "session.preview", params: json!({ "cwd": self.cwd, "model": self.next_model.clone().unwrap_or_default() }), then: Then::Preview }
    }

    /// A live session to send a command to, and a refresh of the lists for it.
    pub(crate) fn live(&self) -> Option<String> {
        self.session.clone().filter(|_| self.link == Link::Ready && matches!(self.status(), Some(s) if s != SessionStatus::Starting && s != SessionStatus::Closed))
    }

    /// Opens `/themes` with one row per theme family, preserving the active palette's variant for its family.
    fn open_themes(&mut self) -> Vec<Action> {
        let cur = theme::c();
        let variants: Vec<usize> = theme::FAMILIES
            .iter()
            .map(|&f| {
                if f == cur.family {
                    theme::family_variants(f).iter().position(|p| p.name == cur.name).unwrap_or(0)
                } else {
                    theme::default_variant(f)
                }
            })
            .collect();
        self.open_list(List::Themes { initial: cur.name, variants })
    }

    /// Opens a list on the row in use, and asks the session for fresh lists.
    fn open_list(&mut self, list: List) -> Vec<Action> {
        // The provider list opens on its first row, "Add a custom provider…"; its marks are the configured ones.
        let providers = matches!(list, List::Providers);
        let selected = if providers { 0 } else { self.list_rows(&list, "").iter().position(|r| r.current).unwrap_or(0) };
        let refresh = !matches!(list, List::Themes { .. });
        let offered = matches!(list, List::Efforts | List::Agents);
        self.dialog = Some(Dialog::List { list, query: String::new(), selected });
        if providers {
            return vec![self.providers_call()];
        }
        // The model list has a section for each connected provider: it needs the provider list, session or none.
        let mut out = if matches!(self.dialog, Some(Dialog::List { list: List::Models, .. })) { vec![self.providers_call()] } else { Vec::new() };
        match self.live() {
            Some(session) if refresh => out.push(Action::Options { session, wake: true }),
            None if offered => out.push(self.preview_call()),
            _ => {}
        }
        out
    }

    /// The engine server runs an older build than the one on disk: what it serves misses what was built since.
    pub fn stale_server(&mut self) {
        self.notice = Some("The engine server runs an older build: ctrl+p, Restart the engine server".into());
    }

    /// Stops the engine server; the next request starts the one on disk, and this tab's session is resumed there.
    /// Every session the server ran is closed, archived and resumable.
    fn restart_server(&mut self) -> Vec<Action> {
        self.resume = self.ledger_id();
        if let Some(id) = self.session.take() {
            self.tabs.close(&id);
        }
        self.notice = None;
        self.providers = None;
        self.toast(ToastKind::Info, "Restarting the engine server".into());
        vec![Action::Call { method: "server.shutdown", params: json!({}), then: Then::Quiet }]
    }

    /// A session command a list runs, sent as if typed: it takes effect on the next request.
    pub(crate) fn command(&mut self, text: String) -> Vec<Action> {
        match self.live() {
            Some(session) => {
                if (text == "/compact" || text.starts_with("/compact ")) && self.compacting() {
                    self.toast(ToastKind::Info, "Compaction is already running".into());
                    return Vec::new();
                }
                self.expect_report(&text);
                vec![Action::Prompt { session, text, images: Vec::new() }]
            }
            None => self.without_session(&text),
        }
    }

    /// A command with no session open never starts one: what a new session starts with is set here, a sign-in opens
    /// its popup, and the rest wait for a conversation.
    pub(crate) fn without_session(&mut self, text: &str) -> Vec<Action> {
        let (command, arg) = text.split_once(char::is_whitespace).map_or((text, ""), |(c, a)| (c, a.trim()));
        match (command, arg.is_empty()) {
            ("/model", false) => {
                self.preview = None;
                self.switch_model(arg)
            }
            ("/effort", false) => {
                self.next_effort = Some(arg.to_string());
                self.toast(ToastKind::Info, format!("The next session starts with {arg} effort"));
                Vec::new()
            }
            ("/specialist", false) => {
                self.next_specialist = Some(arg.to_string());
                self.toast(ToastKind::Info, format!("The next session starts as {arg}"));
                Vec::new()
            }
            ("/login", false) => self.login_command(arg),
            _ => {
                let cmds = self.current().map_or(&[][..], |s| &s.commands);
                if !menu::is_known_command(command, cmds) {
                    let word = command.trim_start_matches('/');
                    let matches = menu::closest_commands(word, cmds, 3);
                    let msg = if matches.is_empty() {
                        format!("Unknown command {command}")
                    } else {
                        format!("Unknown command {command} — did you mean {}?", matches.join(", "))
                    };
                    self.toast(ToastKind::Warning, msg);
                } else {
                    self.toast(ToastKind::Info, format!("{command} needs a conversation: send a message first"));
                }
                Vec::new()
            }
        }
    }

    /// The rows of a list for its query, in the order shown.
    pub fn list_rows(&self, list: &List, query: &str) -> Vec<Row> {
        let row = |value: String, title: String, detail: String, group: &str, current: bool, favorite: bool| Row { value, title, detail, group: group.to_string(), current, favorite };
        let o = self.offered();
        let rows: Vec<Row> = match list {
            // `dialog-model.tsx`: Favorites, then Recent, then each connected provider's shown models (`models.rs`).
            List::Models => return self.model_rows(query),
            List::Efforts => {
                let now = self.effort_now();
                o.map(|o| o.efforts.clone()).unwrap_or_default().into_iter().map(|e| row(e.clone(), e.clone(), String::new(), "", now.as_deref() == Some(e.as_str()), false)).collect()
            }
            List::Agents => {
                let now = self.specialist_now();
                o.map(|o| o.specialists.iter().map(|s| row(s.name.clone(), s.name.clone(), s.description.clone(), "", now.as_deref() == Some(s.name.as_str()), false)).collect())
                    .unwrap_or_default()
            }
            List::Themes { initial, variants } => {
                let init_family = theme::index(initial).map(|i| theme::PALETTES[i].family);
                if query.is_empty() {
                    return theme::FAMILIES
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &family)| {
                            let vs = theme::family_variants(family);
                            let v = variants.get(i).copied().unwrap_or(0).min(vs.len().saturating_sub(1));
                            let p = vs.get(v)?;
                            let detail = if vs.len() > 1 { format!("← {} →", p.variant) } else { p.variant.to_string() };
                            Some(row(p.name.into(), family.into(), detail, "", init_family == Some(family), false))
                        })
                        .collect();
                }
                let mut scored: Vec<(u32, Row)> = theme::PALETTES
                    .iter()
                    .filter_map(|p| {
                        let s = menu::score(query, p.name)
                            .or_else(|| menu::score(query, p.family))
                            .or_else(|| menu::score(query, p.variant))?;
                        let r = row(p.name.into(), p.family.into(), p.variant.into(), "", p.name == *initial, false);
                        Some((s, r))
                    })
                    .collect();
                scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
                return scored.into_iter().map(|(_, r)| r).collect();
            }
            List::Providers => {
                // "Add a custom provider…" asks for an endpoint of one's own, then its key. The rest come from the
                // server, so the list is whole before any session opens; a configured provider is marked.
                let custom = row(CUSTOM_PROVIDER.into(), "Add a custom provider…".into(), "your own endpoint".into(), "", false, false);
                let rest = self.providers.iter().flatten().map(|p| {
                    let how = match (p.signs_in_with_browser(), p.takes_api_key()) {
                        (true, true) => "browser · API key",
                        (true, false) => "browser",
                        _ => "API key",
                    };
                    row(p.name.clone(), p.name.clone(), how.into(), "", p.configured, false)
                });
                std::iter::once(custom).chain(rest).collect()
            }
        };
        if query.is_empty() || matches!(list, List::Models) {
            return rows;
        }
        let mut scored: Vec<(u32, Row)> = rows.into_iter().filter_map(|r| Some((menu::score(query, &r.title)? * 2 + menu::score(query, &r.detail).unwrap_or(0), r))).collect();
        scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        scored.into_iter().map(|(_, r)| r).collect()
    }

    fn list_key(&mut self, key: &KeyEvent, ids: &[&str], list: List, mut query: String, mut selected: usize, page: usize) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let rows = self.list_rows(&list, &query);
        let n = rows.len();
        let chosen = rows.get(selected).cloned();
        if has("dialog.close") {
            if let List::Themes { initial, .. } = list {
                theme::set(initial);
            }
            self.dialog = None;
            return Vec::new();
        }
        if has("dialog.select.submit") {
            let Some(r) = chosen else { return Vec::new() };
            self.dialog = None;
            return match list {
                List::Models => match r.value.strip_prefix(crate::models::MORE) {
                    Some(provider) => self.open_picker(provider),
                    None => self.switch_model(&r.value),
                },
                List::Efforts => self.command(format!("/effort {}", r.value)),
                List::Agents => self.switch_specialist(r.value),
                List::Themes { .. } => {
                    theme::set(&r.value);
                    self.prefs.set_theme(&r.value);
                    Vec::new()
                }
                List::Providers => self.connect(&r.value),
            };
        }
        if let List::Models = list {
            if has("model.dialog.favorite") {
                if let Some(r) = chosen {
                    self.prefs.toggle_favorite(&r.value);
                }
                return Vec::new();
            }
            if has("model.dialog.provider") {
                return self.open_list(List::Providers);
            }
            if has("model.dialog.usage") {
                self.dialog = Some(Dialog::Info { info: Info::Usage });
                return Vec::new();
            }
        }
        if let List::Themes { initial, mut variants } = list {
            if query.is_empty() && matches!(key.code, KeyCode::Left | KeyCode::Right) {
                if let Some(&family) = theme::FAMILIES.get(selected) {
                    let vs = theme::family_variants(family);
                    if !vs.is_empty() {
                        if variants.len() <= selected {
                            variants.resize(theme::FAMILIES.len(), 0);
                        }
                        let cur = variants[selected].min(vs.len() - 1);
                        let next = if key.code == KeyCode::Left { (cur + vs.len() - 1) % vs.len() } else { (cur + 1) % vs.len() };
                        variants[selected] = next;
                        theme::set(vs[next].name);
                    }
                }
                self.dialog = Some(Dialog::List { list: List::Themes { initial, variants }, query, selected });
                return Vec::new();
            }
            let list = List::Themes { initial, variants };
            let before = (query.clone(), selected);
            select(key, ids, Some(&mut query), &mut selected, n, page);
            // `dialog-theme-list.tsx`: the theme under the cursor shows at once; with an empty query, the first again.
            if (query.clone(), selected) != before {
                let rows = self.list_rows(&list, &query);
                theme::set(rows.get(selected).map_or(initial, |r| r.value.as_str()));
            }
            self.dialog = Some(Dialog::List { list, query, selected });
            return Vec::new();
        }
        select(key, ids, Some(&mut query), &mut selected, n, page);
        self.dialog = Some(Dialog::List { list, query, selected });
        Vec::new()
    }

    /// `dialog-session-list.tsx`: root sessions; Pinned, then by day ("Today", else the date), newest first, then
    /// the archived ones, to reopen. A search ranks the titles, archived ones too. Lykos groups by the UTC day the
    /// session started.
    pub fn session_rows(&self, query: &str, confirm: Option<&str>) -> Vec<Row> {
        let Some(past) = &self.past else { return Vec::new() };
        let me = self.ledger_id();
        let now = crate::clock::now();
        let delete = self.keymap.first("session.delete");
        let make = |r: &HistoryRow, group: String| {
            let title = if confirm == Some(r.id.as_str()) { format!("Press {delete} again to confirm") } else { r.title.clone().unwrap_or_else(|| "Untitled session".into()) };
            let time = crate::clock::local(&r.started_utc).map_or_else(String::new, |(_, t)| t);
            let mut detail = match &r.project_name {
                Some(p) => format!("{p} · {time}"),
                None => time,
            };
            // P5 #51: an MCP or `lykos run` session that runs now, named by its owner.
            if let Some(d) = past.delegated.get(&r.id) {
                detail = format!("{} {} · {detail}", owner_label(&d.owner).unwrap_or(d.owner.as_str()), d.state);
            }
            if r.archived {
                detail = format!("archived · {detail}");
            }
            Row { value: r.id.clone(), title, detail, group, current: me.as_deref() == Some(r.id.as_str()), favorite: self.prefs.pinned.contains(&r.id) }
        };
        let roots = past.rows.iter().filter(|r| r.parent_session_id.is_none());
        if !query.is_empty() {
            let mut scored: Vec<(u32, Row)> = roots.filter_map(|r| Some((menu::score(query, r.title.as_deref().unwrap_or_default())?, make(r, String::new())))).collect();
            scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
            return scored.into_iter().map(|(_, r)| r).collect();
        }
        let (archived, roots): (Vec<&HistoryRow>, Vec<&HistoryRow>) = roots.partition(|r| r.archived);
        let mut out: Vec<Row> = self.prefs.pinned.iter().filter_map(|p| roots.iter().find(|r| &r.id == p)).map(|r| make(r, "Pinned".into())).collect();
        for r in roots.iter().filter(|r| !self.prefs.pinned.contains(&r.id)) {
            let day = crate::clock::local(&r.started_utc).map_or_else(String::new, |(d, _)| d);
            out.push(make(r, crate::clock::day_label(&day, now)));
        }
        out.extend(archived.iter().map(|r| make(r, "Archived".into())));
        out
    }

    /// `dialog-timeline.tsx`: the session's prompts, newest first; the value is the transcript item.
    pub fn timeline_rows(&self, query: &str) -> Vec<Row> {
        let Some(s) = self.current() else { return Vec::new() };
        let rows = s.items.iter().enumerate().rev().filter_map(|(i, it)| match it {
            Item::User(t) => Some(Row { value: i.to_string(), title: t.lines().next().unwrap_or_default().to_string(), detail: String::new(), group: String::new(), current: false, favorite: false }),
            _ => None,
        });
        if query.is_empty() {
            return rows.collect();
        }
        let mut scored: Vec<(u32, Row)> = rows.filter_map(|r| Some((menu::score(query, &r.title)?, r))).collect();
        scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        scored.into_iter().map(|(_, r)| r).collect()
    }

    /// `dialog-workspaces.tsx`: the project's worktrees, the one the session runs in marked.
    pub fn worktree_rows(&self) -> Vec<Row> {
        let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
        let cwd = norm(self.current().map_or(self.cwd.as_str(), |s| s.summary.cwd.as_str()));
        self.worktrees
            .iter()
            .flatten()
            .map(|w| {
                let mut detail = w.branch.clone().unwrap_or_else(|| "detached".into());
                if w.main {
                    detail.push_str(" · main checkout");
                }
                if w.sessions {
                    detail.push_str(" · in use");
                }
                Row { value: w.path.clone(), title: w.path.clone(), detail, group: String::new(), current: norm(&w.path) == cwd, favorite: false }
            })
            .collect()
    }

    /// The session list asks for archived sessions too: they are listed last, to reopen (PR 88 audit finding 46).
    pub(crate) fn history_call(&self, all: bool, then: Then) -> Action {
        let params = if matches!(then, Then::History) { json!({ "cwd": self.cwd, "all": all, "archived": true }) } else { json!({ "cwd": self.cwd, "all": all }) };
        Action::Call { method: "sessions.history", params, then }
    }

    fn worktrees_call(&self) -> Action {
        Action::Call { method: "worktree.list", params: json!({ "cwd": self.cwd }), then: Then::Worktrees }
    }

    fn open_sessions(&mut self, all: bool) -> Vec<Action> {
        self.past = None;
        self.dialog = Some(Dialog::Sessions { query: String::new(), selected: 0, all, confirm: None });
        vec![self.history_call(all, Then::History)]
    }

    fn open_worktrees(&mut self) -> Vec<Action> {
        self.worktrees = None;
        self.dialog = Some(Dialog::Worktrees { selected: 0, confirm: None });
        vec![self.worktrees_call()]
    }

    /// A session of the list: its tab when it runs here, watched when an MCP server or `lykos run` runs it (P5
    /// #51), else resumed (`session.start` with `resume`).
    fn open_session(&mut self, id: &str, cwd: Option<String>) -> Vec<Action> {
        // One start at a time: a second press before the first answers would resume the session twice.
        if self.starting {
            return Vec::new();
        }
        // Open here already, running or still starting: its tab, never a second one.
        let open = |sid: &String| self.store.sessions.get(sid).is_some_and(|s| s.summary.status != SessionStatus::Closed);
        let live = self.past.as_ref().and_then(|p| p.live.get(id)).cloned().filter(|sid| open(sid)).or_else(|| {
            self.store.sessions.iter().find(|(sid, s)| (sid.as_str() == id || s.summary.ledger_session_id.as_deref() == Some(id)) && open(sid)).map(|(sid, _)| sid.clone())
        });
        if let Some(sid) = live {
            return self.activate(sid);
        }
        self.starting = true;
        self.opening = true;
        self.opening_session = Some((id.to_string(), cwd.clone()));
        let cwd = cwd.unwrap_or_else(|| self.cwd.clone());
        if self.past.as_ref().is_some_and(|p| p.delegated.contains_key(id)) {
            return vec![Action::Call { method: "session.watch", params: json!({ "cwd": cwd, "id": id }), then: Then::Started { replaces: None } }];
        }
        vec![Action::Call { method: "session.start", params: json!({ "cwd": cwd, "origin": "tui", "resume": id }), then: Then::Started { replaces: None } }]
    }

    /// An answer to `Action::Call`.
    pub fn on_reply(&mut self, then: Then, result: Result<Value, String>) -> Vec<Action> {
        let had_dialog = self.dialog.is_some();
        let out = self.handle_reply(then, result);
        if had_dialog && self.dialog.is_none() {
            self.flush_pending_aside();
        }
        out
    }

    fn handle_reply(&mut self, then: Then, result: Result<Value, String>) -> Vec<Action> {
        let v = match result {
            Ok(v) => v,
            Err(e) => {
                if let Then::Diff(asked) = then {
                    self.on_diff(asked, Err(e));
                    return Vec::new();
                }
                if let Then::JobLog(id) = &then {
                    self.on_job_log(id, Err(e));
                    return Vec::new();
                }
                if let Then::LoginStarted(provider) = &then {
                    if e.contains("unknown method") {
                        self.stale_server();
                    }
                    self.on_login_started(provider, Err(e));
                    return Vec::new();
                }
                if let Then::LoginStatus(id) = &then {
                    return self.on_login_status(id, Err(e));
                }
                if matches!(then, Then::Started { .. }) {
                    self.starting = false;
                    // A prompt given with the session (`--session x --prompt y`) is not one for a new session.
                    self.queue_back(None, None);
                    if e.contains("untrusted workspace") {
                        let cwd = self.opening_session.as_ref().and_then(|(_, cwd)| cwd.clone()).unwrap_or_else(|| self.cwd.clone());
                        self.ask_trust(cwd);
                        return Vec::new();
                    }
                }
                self.settle_failed(&then, &e);
                // A server older than this TUI does not know what was added since.
                if e.contains("unknown method") {
                    self.stale_server();
                    if matches!(self.dialog, Some(Dialog::Provider(_))) {
                        self.dialog = None;
                    }
                    return Vec::new();
                }
                if matches!(then, Then::ProviderAdded(_) | Then::KeyStored) {
                    self.on_provider_error(e);
                    return Vec::new();
                }
                if matches!(then, Then::Accounts | Then::AccountRemoved(_)) {
                    self.toast(ToastKind::Error, e);
                    return Vec::new();
                }
                if then == Then::Skills {
                    self.toast(ToastKind::Error, format!("the skill list: {e}"));
                    return Vec::new();
                }
                // The picker shows its error in place.
                if matches!(then, Then::ProviderModels(_)) {
                    return Vec::new();
                }
                if matches!(then, Then::ModelAdded(..) | Then::Providers | Then::Preview) {
                    self.toast(ToastKind::Error, e);
                    return Vec::new();
                }
                self.notice = Some(e);
                // The list already left out what was archived: a failure shows it again.
                if let Then::Refresh { all } = then {
                    return vec![self.history_call(all, Then::History)];
                }
                return Vec::new();
            }
        };
        match then {
            Then::History => match serde_json::from_value::<Past>(v) {
                Ok(p) => self.past = Some(p),
                Err(e) => {
                    self.past.get_or_insert_with(Past::default);
                    self.notice = Some(format!("the session list: {e}"));
                }
            },
            Then::Navigate(nav) => {
                self.past = serde_json::from_value(v).ok();
                return self.navigate(nav);
            }
            Then::Moved(old) => return self.moved(&old, v["id"].as_str().unwrap_or_default().to_string()),
            Then::Started { replaces } => {
                self.opening_session = None;
                if let Some(old) = replaces {
                    self.lost_sessions.remove(&old);
                    self.tabs.close(&old);
                }
                return self.opened_existing(v["id"].as_str().unwrap_or_default().to_string());
            }
            Then::Notice(text) => self.toast(ToastKind::Info, text.into()),
            Then::Providers => match serde_json::from_value::<lykos_client::ProvidersResult>(v) {
                Ok(p) => self.providers = Some(p.providers),
                Err(e) => {
                    self.providers.get_or_insert_with(Vec::new);
                    self.notice = Some(format!("the provider list: {e}"));
                }
            },
            Then::ProviderModels(provider) => {
                // An answer for a picker since closed, or opened on another provider, is dropped.
                if matches!(&self.dialog, Some(Dialog::ModelPicker { provider: p, .. }) if *p == provider) {
                    self.picker = Some(serde_json::from_value::<lykos_client::ProviderModelsResult>(v).map(|r| r.models).map_err(|e| format!("the model list: {e}")));
                }
            }
            Then::ModelAdded(provider, id) => self.on_model_added(&provider, &id, v["path"].as_str().unwrap_or_default()),
            Then::LoginStarted(provider) => self.on_login_started(&provider, Ok(v)),
            Then::LoginStatus(id) => return self.on_login_status(&id, Ok(v)),
            Then::Preview => {
                let efforts: Vec<String> = serde_json::from_value(v["efforts"].clone()).unwrap_or_default();
                let specialists: Vec<lykos_client::SpecialistOption> = serde_json::from_value(v["specialists"].clone()).unwrap_or_default();
                self.preview = Some(SessionOptions {
                    model: self.model_now().unwrap_or_default(),
                    models: Vec::new(),
                    effort: self.effort_now(),
                    efforts,
                    specialist: self.specialist_now().unwrap_or_default(),
                    specialists,
                    providers: Vec::new(),
                });
            }
            Then::ProviderAdded(id) => return self.on_provider_added(&id, v["path"].as_str().unwrap_or_default()),
            Then::KeyStored => return self.on_key_stored(v["message"].as_str().unwrap_or_default()),
            Then::Accounts => match serde_json::from_value::<lykos_client::CredentialsResult>(v) {
                Ok(r) => self.accounts = Some(r.credentials),
                Err(e) => {
                    self.accounts.get_or_insert_with(Vec::new);
                    self.toast(ToastKind::Error, format!("the accounts: {e}"));
                }
            },
            Then::AccountRemoved(provider) => {
                self.toast(ToastKind::Success, v["message"].as_str().unwrap_or_default().to_string());
                return vec![self.accounts_call(&provider), self.providers_call()];
            }
            Then::Skills => match serde_json::from_value::<lykos_client::SkillsResult>(v) {
                Ok(r) => {
                    self.skill_list = Some(r.skills.into_iter().map(|s| lykos_client::CommandInfo { name: s.name, description: s.description, source: "skill".into() }).collect());
                }
                Err(e) => {
                    self.skill_list.get_or_insert_with(Vec::new);
                    self.toast(ToastKind::Error, format!("the skill list: {e}"));
                }
            },
            Then::Refresh { all } => return vec![self.history_call(all, Then::History)],
            Then::Exported => self.toast(ToastKind::Success, format!("Exported to {}", v["path"].as_str().unwrap_or_default())),
            Then::Worktrees => match serde_json::from_value(v) {
                Ok(w) => self.worktrees = Some(w),
                Err(e) => {
                    self.worktrees.get_or_insert_with(Vec::new);
                    self.notice = Some(format!("the worktrees: {e}"));
                }
            },
            Then::WorktreesChanged => return vec![self.worktrees_call()],
            Then::Diff(asked) => self.on_diff(asked, Ok(v)),
            Then::Quiet => {}
            Then::JobLog(id) => self.on_job_log(&id, Ok(v)),
            Then::Mode(dir) => {
                if self.mode_asked.as_deref() == Some(dir.as_str()) {
                    self.mode_asked = None;
                }
                // A late answer for a project no longer shown is not this one's badge: that one is asked when shown again.
                if let Some(mode) = v["mode"].as_str().filter(|_| same_dir(&dir, &self.work_dir())) {
                    self.mode = Some((dir, mode.to_string()));
                }
            }
            Then::Permissions(dir) => {
                let state = PermissionsState {
                    mode: v["mode"].as_str().unwrap_or("manual").to_string(),
                    outside_read: v["outside"]["read"].as_str().unwrap_or("ask").to_string(),
                    outside_write: v["outside"]["write"].as_str().unwrap_or("ask").to_string(),
                    extra_dirs: serde_json::from_value(v["extraDirs"].clone()).unwrap_or_default(),
                    allow: serde_json::from_value(v["allow"].clone()).unwrap_or_default(),
                };
                // Another project's settings, for a tab no longer shown: the badge and the popup are this one's.
                if !same_dir(&dir, &self.work_dir()) {
                    return Vec::new();
                }
                self.mode = Some((dir, state.mode.clone()));
                self.permissions = Some(state);
                self.permissions_error = None;
                let n = self.permission_rows().len();
                if let Some(Dialog::Permissions { selected, confirm }) = &mut self.dialog {
                    *selected = (*selected).min(n.saturating_sub(1));
                    *confirm = None;
                }
            }
            Then::Trusted => {
                self.notice = None;
                self.toast(ToastKind::Success, "Workspace trusted".into());
                if let Some((id, cwd)) = self.opening_session.take() {
                    return self.open_session(&id, cwd);
                }
                if self.session.is_none() && !self.editor.is_empty() {
                    return self.submit();
                }
            }
        }
        Vec::new()
    }

    /// A call failed: the list waiting on it is empty, so it says so instead of loading for ever. What it showed
    /// before stays.
    fn settle_failed(&mut self, then: &Then, e: &str) {
        match then {
            Then::Providers => {
                self.providers.get_or_insert_with(Vec::new);
            }
            Then::Accounts => {
                self.accounts.get_or_insert_with(Vec::new);
            }
            Then::Skills => {
                self.skill_list.get_or_insert_with(Vec::new);
            }
            Then::Mode(dir) => {
                // Asked again the next time that project is shown.
                if self.mode_asked.as_deref() == Some(dir.as_str()) {
                    self.mode_asked = None;
                }
            }
            // Never a made-up Manual with empty lists: the popup says the settings could not be read or saved.
            Then::Permissions(dir) => {
                self.permissions_error = Some(e.to_string());
                if self.mode.as_ref().is_some_and(|(d, _)| same_dir(d, dir)) {
                    self.mode = self.permissions.as_ref().map(|p| (dir.clone(), p.mode.clone()));
                }
                self.toast(ToastKind::Error, format!("Permissions: {e}"));
            }
            Then::History | Then::Navigate(_) => {
                self.past.get_or_insert_with(Past::default);
            }
            Then::Worktrees => {
                self.worktrees.get_or_insert_with(Vec::new);
            }
            Then::ProviderModels(provider) => {
                if matches!(&self.dialog, Some(Dialog::ModelPicker { provider: p, .. }) if p == provider) {
                    self.picker = Some(Err(e.to_string()));
                }
            }
            _ => {}
        }
    }

    /// `session.parent` and `session.child.*`: the ledger's parent and child sessions.
    fn navigate(&mut self, nav: Nav) -> Vec<Action> {
        let (Some(me), Some(past)) = (self.ledger_id(), self.past.clone()) else { return Vec::new() };
        let row = |id: &str| past.rows.iter().find(|r| r.id == id).cloned();
        let target = match nav {
            Nav::Parent => row(&me).and_then(|r| r.parent_session_id),
            Nav::Child(0) => past.rows.iter().find(|r| r.parent_session_id.as_deref() == Some(me.as_str())).map(|r| r.id.clone()),
            Nav::ChildAt(n) => {
                let mut children: Vec<&HistoryRow> = past.rows.iter().filter(|r| r.parent_session_id.as_deref() == Some(me.as_str())).collect();
                children.sort_by(|a, b| a.started_utc.cmp(&b.started_utc));
                children.get(n).map(|r| r.id.clone())
            }
            Nav::Child(step) => {
                let parent = row(&me).and_then(|r| r.parent_session_id);
                let siblings: Vec<&HistoryRow> = past.rows.iter().filter(|r| parent.is_some() && r.parent_session_id == parent).collect();
                siblings.iter().position(|r| r.id == me).map(|i| siblings[(i as isize + step).rem_euclid(siblings.len() as isize) as usize].id.clone())
            }
        };
        match target {
            Some(id) => {
                let cwd = row(&id).and_then(|r| r.project_path);
                self.open_session(&id, cwd)
            }
            None => {
                self.toast(ToastKind::Info, if nav == Nav::Parent { "This session has no parent" } else { "No child sessions" }.into());
                Vec::new()
            }
        }
    }

    /// `session.copy`: the transcript as Markdown.
    fn transcript_text(&self) -> String {
        let Some(s) = self.current() else { return String::new() };
        let mut out = Vec::new();
        for it in &s.items {
            match it {
                Item::User(t) | Item::Followup(t) => out.push(format!("## User\n\n{t}")),
                Item::Assistant(t) => out.push(format!("## Assistant\n\n{}", t.trim_end())),
                Item::Tool { name, summary, .. } => out.push(format!("**Tool: {name}** {summary}")),
                Item::Thinking(..) | Item::System(_) | Item::Error(_) | Item::Retry { .. } | Item::ReplyEnd { .. } | Item::Compaction { .. } | Item::Recap(_) => {}
            }
        }
        out.join("\n\n") + "\n"
    }

    /// The session actions (P5 #42), as OpenCode's `app.tsx` and `routes/session/index.tsx` run them.
    fn run_session(&mut self, id: &str) -> Option<Vec<Action>> {
        if let Some(out) = self.run_view(id) {
            return Some(out);
        }
        if id == "diff.open" {
            return Some(self.open_diff());
        }
        if id == "session.sidebar.toggle" {
            self.toggle_sidebar();
            return Some(Vec::new());
        }
        if id == "session.todos.toggle" {
            self.toggle_todos();
            return Some(Vec::new());
        }
        let current = self.session.clone();
        let out = match id {
            // OpenCode opens the home screen; the next prompt starts the session.
            "session.new" => {
                self.park();
                self.leave();
                self.mode_refresh()
            }
            "session.list" => self.open_sessions(false),
            "open.menu" => self.open_sessions(true),
            "session.tab.next" => self.show(self.tabs.cycle(current.as_deref(), 1, false)),
            "session.tab.previous" => self.show(self.tabs.cycle(current.as_deref(), -1, false)),
            "session.tab.next_unread" => self.show(self.tabs.cycle(current.as_deref(), 1, true)),
            "session.tab.previous_unread" => self.show(self.tabs.cycle(current.as_deref(), -1, true)),
            "session.tab.history.back" => {
                let back = self.tabs.step_history(true);
                self.show(back)
            }
            "session.tab.history.forward" => {
                let forward = self.tabs.step_history(false);
                self.show(forward)
            }
            "session.tab.close" => {
                let Some(id) = current else { return Some(Vec::new()) };
                let next = self.tabs.close(&id);
                // Its draft stays with it, for when the tab is opened again.
                self.park();
                self.leave();
                self.prune();
                let mut out = self.show(next);
                // The last tab closed shows the launch directory's mode.
                out.extend(self.mode_refresh());
                out
            }
            "session.tab.reopen" => {
                let next = self.tabs.reopen();
                self.show(next)
            }
            "session.timeline" => {
                if self.timeline_rows("").is_empty() {
                    self.toast(ToastKind::Info, "No messages yet".into());
                } else {
                    self.dialog = Some(Dialog::Timeline { query: String::new(), selected: 0 });
                }
                Vec::new()
            }
            "session.rename" => match self.ledger_id() {
                Some(id) => {
                    let text = self.current().and_then(|s| s.summary.title.clone()).unwrap_or_default();
                    self.dialog = Some(Dialog::Input { title: "Rename session".into(), text: field(&text), purpose: Purpose::Rename { id, cwd: self.work_dir(), all: None } });
                    Vec::new()
                }
                None => self.need_session(),
            },
            "session.fork" => self.command("/fork".into()),
            "session.compact" => self.command("/compact".into()),
            "session.undo" => self.command("/undo".into()),
            "session.redo" => self.command("/redo".into()),
            "session.copy" => {
                if self.current().is_none() {
                    return Some(self.need_session());
                }
                self.toast(ToastKind::Success, "Copied to clipboard".into());
                vec![Action::Copy(self.transcript_text())]
            }
            "session.copy.id" => match self.ledger_id() {
                Some(id) => {
                    self.toast(ToastKind::Success, "Session ID copied to clipboard!".into());
                    vec![Action::Copy(id)]
                }
                None => self.need_session(),
            },
            // P22's Markdown, as `lykos export` writes it, to a file in the workspace named after the session.
            "session.export" => match self.ledger_id() {
                Some(id) => {
                    self.dialog = Some(Dialog::Input { title: "Export to".into(), text: field(&format!("session-{id}.md")), purpose: Purpose::Export { id, cwd: self.work_dir() } });
                    Vec::new()
                }
                None => self.need_session(),
            },
            "session.move" => self.open_worktrees(),
            "session.cd" => match self.live() {
                Some(_) => {
                    let text = self.current().map(|s| s.summary.cwd.clone()).unwrap_or_default();
                    self.dialog = Some(Dialog::Input { title: "Change working directory".into(), text: field(&text), purpose: Purpose::Cd });
                    Vec::new()
                }
                None => self.need_session(),
            },
            // OpenCode's `down`: the composer, from the end of the prompt and outside a history browse; elsewhere the
            // key moves in the prompt.
            "session.child.first" => {
                let at_end = self.editor.cursor() == self.editor.text().len();
                if self.composer.is_none() && (!at_end || self.history.browsing() || self.current().is_none()) {
                    return None;
                }
                self.toggle_composer(None)
            }
            // `session.background`: only while a shell call holds the turn; else ctrl+b moves left in the prompt.
            "session.background" => {
                let session = current.clone()?;
                if self.current().is_none_or(|s| s.foreground.is_empty()) {
                    return None;
                }
                vec![Action::Call { method: "session.background", params: json!({ "session": session }), then: Then::Quiet }]
            }
            "session.terminal" => vec![Action::NewTerminal],
            "session.parent" | "session.child.next" | "session.child.previous" => {
                if self.ledger_id().is_none() {
                    return Some(self.need_session());
                }
                let nav = match id {
                    "session.parent" => Nav::Parent,
                    "session.child.next" => Nav::Child(1),
                    _ => Nav::Child(-1),
                };
                vec![self.history_call(false, Then::Navigate(nav))]
            }
            _ => {
                let n: usize = id.strip_prefix("session.tab.select.")?.parse().ok()?;
                let tab = self.tabs.open.get(n.checked_sub(1)?).cloned();
                self.show(tab)
            }
        };
        Some(out)
    }

    fn need_session(&mut self) -> Vec<Action> {
        self.toast(ToastKind::Info, "No conversation yet: send a message first".into());
        Vec::new()
    }

    /// The session list's keys: open, delete (archive) on a second press, rename, pin, every project. The dialog's
    /// four fields come in as they are.
    #[allow(clippy::too_many_arguments)]
    fn sessions_key(&mut self, key: &KeyEvent, ids: &[&str], mut query: String, mut selected: usize, mut all: bool, confirm: Option<String>, page: usize) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let rows = self.session_rows(&query, confirm.as_deref());
        let chosen = rows.get(selected).cloned();
        let cwd_of = |app: &App, id: &str| app.past.as_ref().and_then(|p| p.rows.iter().find(|r| r.id == id)).and_then(|r| r.project_path.clone());
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        }
        if has("dialog.select.submit") {
            let Some(r) = chosen else { return Vec::new() };
            self.dialog = None;
            let cwd = cwd_of(self, &r.value);
            return self.open_session(&r.value, cwd);
        }
        if has("session.delete") {
            let Some(r) = chosen else { return Vec::new() };
            let already = self.past.as_ref().and_then(|p| p.rows.iter().find(|x| x.id == r.value)).is_some_and(|x| x.archived);
            if already {
                self.toast(ToastKind::Info, "Already archived".into());
                self.dialog = Some(Dialog::Sessions { query, selected, all, confirm: None });
                return Vec::new();
            }
            if confirm.as_deref() != Some(r.value.as_str()) {
                self.dialog = Some(Dialog::Sessions { query, selected, all, confirm: Some(r.value) });
                return Vec::new();
            }
            // Nothing is deleted: the session is archived, and moves to the list's Archived group.
            let cwd = cwd_of(self, &r.value).unwrap_or_else(|| self.cwd.clone());
            if let Some(x) = self.past.as_mut().and_then(|p| p.rows.iter_mut().find(|x| x.id == r.value)) {
                x.archived = true;
            }
            self.dialog = Some(Dialog::Sessions { query, selected: selected.min(rows.len().saturating_sub(1)), all, confirm: None });
            return vec![Action::Call { method: "session.archive", params: json!({ "cwd": cwd, "ledgerSessionId": r.value }), then: Then::Refresh { all } }];
        }
        if has("session.list.rename") {
            let Some(r) = chosen else { return Vec::new() };
            let cwd = cwd_of(self, &r.value).unwrap_or_else(|| self.cwd.clone());
            let text = self.past.as_ref().and_then(|p| p.rows.iter().find(|x| x.id == r.value)).and_then(|x| x.title.clone()).unwrap_or_default();
            self.dialog = Some(Dialog::Input { title: "Rename session".into(), text: field(&text), purpose: Purpose::Rename { id: r.value, cwd, all: Some(all) } });
            return Vec::new();
        }
        if has("session.pin.toggle") {
            if let Some(r) = chosen {
                self.prefs.toggle_pin(&r.value);
            }
            self.dialog = Some(Dialog::Sessions { query, selected, all, confirm: None });
            return Vec::new();
        }
        if has("session.list.all") {
            all = !all;
            self.past = None;
            self.dialog = Some(Dialog::Sessions { query, selected: 0, all, confirm: None });
            return vec![self.history_call(all, Then::History)];
        }
        select(key, ids, Some(&mut query), &mut selected, rows.len(), page);
        self.dialog = Some(Dialog::Sessions { query, selected, all, confirm: None });
        Vec::new()
    }

    fn timeline_key(&mut self, key: &KeyEvent, ids: &[&str], mut query: String, mut selected: usize, page: usize) -> Vec<Action> {
        let rows = self.timeline_rows(&query);
        if ids.contains(&"dialog.close") {
            self.dialog = None;
        } else if ids.contains(&"dialog.select.submit") {
            self.dialog = None;
            if let Some(i) = rows.get(selected).and_then(|r| r.value.parse().ok()) {
                self.jumped.set(None);
                self.jump.set(Some(i));
            }
        } else {
            select(key, ids, Some(&mut query), &mut selected, rows.len(), page);
            self.dialog = Some(Dialog::Timeline { query, selected });
        }
        Vec::new()
    }

    /// The worktrees dialog's keys: move the session (enter too), new, delete on a second press, refresh.
    fn worktrees_key(&mut self, key: &KeyEvent, ids: &[&str], mut selected: usize, confirm: Option<String>, page: usize) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let rows = self.worktree_rows();
        let chosen = rows.get(selected).cloned();
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        }
        if has("dialog.select.submit") || has("dialog.move_session.move") {
            let Some(r) = chosen else { return Vec::new() };
            let Some(session) = self.live() else { return self.need_session() };
            self.dialog = None;
            if r.current {
                return Vec::new();
            }
            return vec![Action::Call { method: "session.move", params: json!({ "session": session, "cwd": r.value }), then: Then::Moved(session) }];
        }
        if has("dialog.move_session.new") {
            self.dialog = Some(Dialog::Input { title: "New worktree".into(), text: Editor::default(), purpose: Purpose::Worktree });
            return Vec::new();
        }
        if has("dialog.move_session.delete") {
            let Some(r) = chosen else { return Vec::new() };
            if r.detail.contains("main checkout") {
                self.toast(ToastKind::Warning, "The project's own checkout is not removed from here".into());
                return Vec::new();
            }
            if confirm.as_deref() != Some(r.value.as_str()) {
                self.toast(ToastKind::Warning, format!("Press {} again to remove {}; its branch and commits stay", self.keymap.first("dialog.move_session.delete"), r.value));
                self.dialog = Some(Dialog::Worktrees { selected, confirm: Some(r.value) });
                return Vec::new();
            }
            self.dialog = Some(Dialog::Worktrees { selected: 0, confirm: None });
            return vec![Action::Call { method: "worktree.remove", params: json!({ "cwd": self.cwd, "path": r.value }), then: Then::WorktreesChanged }];
        }
        if has("dialog.move_session.refresh") {
            self.dialog = Some(Dialog::Worktrees { selected, confirm: None });
            return vec![self.worktrees_call()];
        }
        select(key, ids, None, &mut selected, rows.len(), page);
        self.dialog = Some(Dialog::Worktrees { selected, confirm: None });
        Vec::new()
    }

    fn input_key(&mut self, key: &KeyEvent, ids: &[&str], title: String, text: Editor, purpose: Purpose) -> Vec<Action> {
        if ids.contains(&"dialog.close") {
            self.dialog = match purpose {
                Purpose::Worktree => Some(Dialog::Worktrees { selected: 0, confirm: None }),
                Purpose::PermissionDir => Some(Dialog::Permissions { selected: 0, confirm: None }),
                _ => None,
            };
            return Vec::new();
        }
        if ids.contains(&"dialog.select.submit") {
            let value = text.text().trim().to_string();
            if value.is_empty() {
                return Vec::new();
            }
            self.dialog = None;
            return match purpose {
                Purpose::Rename { id, cwd, all } => {
                    let then = match all {
                        Some(all) => {
                            self.dialog = Some(Dialog::Sessions { query: String::new(), selected: 0, all, confirm: None });
                            Then::Refresh { all }
                        }
                        None => Then::Notice("Session renamed"),
                    };
                    vec![Action::Call { method: "session.rename", params: json!({ "cwd": cwd, "ledgerSessionId": id, "title": value }), then }]
                }
                Purpose::Worktree => {
                    self.dialog = Some(Dialog::Worktrees { selected: 0, confirm: None });
                    vec![Action::Call { method: "worktree.create", params: json!({ "cwd": self.cwd, "name": value }), then: Then::WorktreesChanged }]
                }
                Purpose::Cd => match self.live() {
                    Some(session) => vec![Action::Call { method: "session.move", params: json!({ "session": session, "cwd": value }), then: Then::Moved(session) }],
                    None => self.need_session(),
                },
                Purpose::Export { id, cwd } => vec![Action::Call { method: "session.export", params: json!({ "cwd": cwd, "ledgerSessionId": id, "file": value }), then: Then::Exported }],
                Purpose::PermissionDir => {
                    self.dialog = Some(Dialog::Permissions { selected: 0, confirm: None });
                    self.set_permission(format!("dir add {value}"))
                }
            };
        }
        let mut text = text;
        let word = key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Backspace if word => text.delete_word_backward(),
            KeyCode::Backspace => text.backspace(),
            KeyCode::Delete if word => text.delete_word_forward(),
            KeyCode::Delete => text.delete(),
            KeyCode::Left if word => text.word_backward(false),
            KeyCode::Left => text.left(false),
            KeyCode::Right if word => text.word_forward(false),
            KeyCode::Right => text.right(false),
            KeyCode::Home => text.buffer_home(false),
            KeyCode::End => text.buffer_end(false),
            KeyCode::Char(c) if key.modifiers.contains(KeyModifiers::CONTROL) => match c {
                'a' => text.buffer_home(false),
                'e' => text.buffer_end(false),
                'k' => text.delete_to_line_end(),
                'u' => text.delete_to_line_start(),
                'w' => text.delete_word_backward(),
                _ => {}
            },
            KeyCode::Char(c) if !word && !key.modifiers.contains(KeyModifiers::SUPER) => text.insert_char(c),
            _ => {}
        }
        self.dialog = Some(Dialog::Input { title, text, purpose });
        Vec::new()
    }

    fn switch_specialist(&mut self, name: String) -> Vec<Action> {
        let out = self.command(format!("/specialist {name}"));
        if let (false, Some(o)) = (out.is_empty(), self.options.as_mut()) {
            o.specialist = name;
        }
        out
    }

    /// `/login` signs in to an OAuth provider, or asks for an API key in a request whose answer is masked.
    fn connect(&mut self, name: &str) -> Vec<Action> {
        self.dialog = None;
        if name == CUSTOM_PROVIDER {
            self.ask_custom();
            return Vec::new();
        }
        let entry = self.providers.iter().flatten().find(|p| p.name == name);
        if entry.is_some_and(|p| p.configured) {
            // Configured already: its accounts, to see, remove or add to.
            self.accounts = None;
            self.dialog = Some(Dialog::Accounts { provider: name.into(), selected: 0, confirm: None });
            return vec![self.accounts_call(name)];
        }
        self.add_account(name)
    }

    /// How `provider` takes a credential, in the accounts dialog's order: a browser sign-in (`true`), an API key.
    pub fn account_adds(&self, provider: &str) -> Vec<bool> {
        let entry = self.providers.iter().flatten().find(|p| p.name == provider);
        let (browser, key) = entry.map_or((false, true), |p| (p.signs_in_with_browser(), p.takes_api_key()));
        let mut out = Vec::new();
        if browser {
            out.push(true);
        }
        if key || !browser {
            out.push(false);
        }
        out
    }

    /// Adds a credential to `name`. One that takes both a browser sign-in and an API key asks which, in its accounts
    /// dialog.
    fn add_account(&mut self, name: &str) -> Vec<Action> {
        let adds = self.account_adds(name);
        if adds.len() > 1 {
            if !matches!(self.dialog, Some(Dialog::Accounts { .. })) {
                self.accounts = Some(Vec::new());
                self.dialog = Some(Dialog::Accounts { provider: name.into(), selected: 0, confirm: None });
            }
            return Vec::new();
        }
        self.add_with(name, adds.first().copied().unwrap_or(false))
    }

    /// A browser sign-in to `name` when `browser`, else its API key, asked here.
    fn add_with(&mut self, name: &str, browser: bool) -> Vec<Action> {
        self.dialog = None;
        if !browser {
            // Asked here, masked, and stored by the server: no session needed.
            self.ask_key(name);
            return Vec::new();
        }
        // A browser sign-in in a popup of its own, run by the engine server: no session starts or hears of it.
        self.open_login(name)
    }

    /// `local.tsx` `model.cycle` and `cycleFavorite`: the next model of the list after the one in use, wrapping.
    fn cycle_model(&mut self, favorites: bool, direction: isize) -> Vec<Action> {
        let known: Vec<String> = self.options.as_ref().map(|o| o.models.iter().map(|m| format!("{}/{}", m.provider, m.id)).collect()).unwrap_or_default();
        let list: Vec<String> = if favorites { &self.prefs.favorite } else { &self.prefs.recent }.iter().filter(|m| known.contains(m)).cloned().collect();
        if list.is_empty() {
            if favorites {
                self.toast(ToastKind::Info, "Add a favorite model to use this shortcut".into());
            }
            return Vec::new();
        }
        let n = list.len() as isize;
        let next = match self.model_now().and_then(|m| list.iter().position(|x| *x == m)) {
            Some(i) => (i as isize + direction).rem_euclid(n),
            None if direction > 0 => 0,
            None => n - 1,
        };
        let model = list[next as usize].clone();
        if favorites {
            self.prefs.used(&model);
        }
        self.command(format!("/model {model}"))
    }

    /// `variant.cycle`: the next effort level, wrapping (Lykos has no "default" level to return to).
    fn cycle_effort(&mut self) -> Vec<Action> {
        let efforts = self.offered().map(|o| o.efforts.clone()).unwrap_or_default();
        if efforts.is_empty() {
            // Before a session, what a new one offers is asked first.
            if self.offered().is_none() {
                return vec![self.preview_call()];
            }
            self.toast(ToastKind::Warning, "this model has no effort levels".into());
            return Vec::new();
        }
        let next = match self.effort_now().and_then(|e| efforts.iter().position(|x| *x == e)) {
            Some(i) => (i + 1) % efforts.len(),
            None => 0,
        };
        if let Some(o) = self.options.as_mut() {
            o.effort = Some(efforts[next].clone());
        }
        self.command(format!("/effort {}", efforts[next]))
    }

    /// `agent.cycle`: `F3` / `Shift+F3`, through the primary specialists.
    fn cycle_specialist(&mut self, direction: isize) -> Vec<Action> {
        let Some(o) = self.offered() else { return vec![self.preview_call()] };
        let names: Vec<String> = o.specialists.iter().map(|s| s.name.clone()).collect();
        if names.is_empty() {
            return Vec::new();
        }
        let n = names.len() as isize;
        let now = self.specialist_now();
        let next = match names.iter().position(|x| Some(x) == now.as_ref()) {
            Some(i) => (i as isize + direction).rem_euclid(n),
            None => 0,
        };
        self.switch_specialist(names[next as usize].clone())
    }

    /// `lykos.mode.cycle`: `Shift+Tab`, cycling the project's permission mode (`manual -> accept-edits -> auto`).
    /// Full access is never reached by a key: as in Claude Code, where the cycle includes the bypass mode only when
    /// the session was started with it, it takes `/permissions`. From full access the cycle goes back to manual.
    fn cycle_mode(&mut self) -> Vec<Action> {
        const MODES: [&str; 3] = ["manual", "accept-edits", "auto"];
        let Some(cur) = self.mode_now() else {
            return if self.link == Link::Ready { vec![self.mode_call()] } else { Vec::new() };
        };
        let next = match MODES.iter().position(|m| *m == cur) {
            Some(i) => MODES[(i + 1) % MODES.len()],
            None => MODES[0],
        };
        let dir = self.work_dir();
        self.mode = Some((dir, next.to_string()));
        self.set_permission(format!("mode {next}"))
    }

    /// `theme.switch_mode`: the light or dark palette paired with this one.
    fn switch_mode(&mut self) {
        let pair = theme::c().pair;
        if theme::set(pair) {
            self.prefs.set_theme(pair);
        }
    }

    /// The debug dialog's rows (`dialog-debug.tsx`), as copied.
    pub fn debug_rows(&self) -> Vec<(&'static str, String)> {
        let terminal = ["TERM_PROGRAM", "WT_SESSION", "TERM"].iter().find_map(|v| std::env::var(v).ok().filter(|s| !s.is_empty()).map(|s| if *v == "WT_SESSION" { "Windows Terminal".to_string() } else { s }));
        vec![
            ("Version", format!("lykos-tui {}", env!("CARGO_PKG_VERSION"))),
            ("OS", format!("{} {}", std::env::consts::OS, std::env::consts::ARCH)),
            ("Terminal", terminal.unwrap_or_else(|| "unknown".into())),
            ("Session ID", self.current().and_then(|s| s.summary.ledger_session_id.clone()).unwrap_or_else(|| "n/a".into())),
            ("Model", self.model_now().unwrap_or_else(|| "n/a".into())),
        ]
    }

    /// The external editor closed; `None` when it failed.
    pub fn edited_externally(&mut self, text: Option<String>, error: Option<String>) {
        if let Some(t) = text {
            let t = t.trim_end_matches(['\n', '\r']).to_string();
            if t != self.editor.expanded() {
                self.editor.set(&t);
            }
        }
        if let Some(e) = error {
            self.toast(ToastKind::Error, e);
        }
    }

    /// Sends each session's first queued prompt once there is a connection and the session is idle, starting one for
    /// prompts that have none.
    fn flush(&mut self) -> Vec<Action> {
        // Something waits to be sent and the server never answered: Enter tries it again.
        if matches!(self.link, Link::Failed(_)) && !(self.queue.is_empty() && self.parked_queues.is_empty()) {
            return self.retry_link();
        }
        let mut out = self.flush_queue();
        let ready: Vec<Option<String>> = self
            .parked_queues
            .iter()
            .map(|q| q.owner.clone())
            // One with no owner waits for a session to start: typed on the home screen, left since.
            .filter(|o| o.as_ref().map_or(!self.starting, |id| self.store.sessions.get(id).is_some_and(|s| matches!(s.summary.status, SessionStatus::Idle | SessionStatus::Closed))))
            .collect();
        for owner in ready {
            let shown = self.queue_owner.clone();
            // The dialog on the shown queue stays where it is.
            let dialog = if matches!(self.dialog, Some(Dialog::Queue { .. })) { self.dialog.take() } else { None };
            self.queue_for(owner);
            out.extend(self.flush_queue());
            self.queue_for(shown);
            if dialog.is_some() {
                self.dialog = dialog;
            }
        }
        out
    }

    /// Makes `queue` the one of `owner` (None: the prompts waiting for a session to start); the one it was is kept.
    fn queue_for(&mut self, owner: Option<String>) {
        if self.queue_owner == owner && !self.queue.is_empty() {
            return;
        }
        if matches!(self.dialog, Some(Dialog::Queue { .. })) {
            self.dialog = None;
        }
        let queue = std::mem::take(&mut self.queue);
        let images = std::mem::take(&mut self.queue_images);
        if !queue.is_empty() {
            self.parked_queues.push(ParkedQueue { owner: self.queue_owner.take(), queue, images });
        }
        if let Some(at) = self.parked_queues.iter().position(|q| q.owner == owner) {
            let own = self.parked_queues.swap_remove(at);
            self.queue = own.queue;
            self.queue_images = own.images;
        }
        self.queue_owner = owner;
    }

    fn flush_queue(&mut self) -> Vec<Action> {
        if self.queue.is_empty() {
            self.queue_owner = None;
            return Vec::new();
        }
        if self.link != Link::Ready {
            return Vec::new();
        }
        // The queue goes to the session it was typed for, whichever tab is shown.
        if let Some(owner) = self.queue_owner.clone() {
            match self.store.sessions.get(&owner).map(|s| (s.summary.status, s.is_compacting())) {
                // One `!` command at a time, in whichever tab: `on_shell` flushes again when it ends.
                Some((SessionStatus::Idle, false)) if self.shell_running.is_some() && shell_command(&self.queue[0]).is_some() => return Vec::new(),
                Some((SessionStatus::Idle, false)) if self.shell_running.as_deref() != Some(owner.as_str()) => {
                    let (text, images) = self.pop_queue(0);
                    if self.queue.is_empty() {
                        self.queue_owner = None;
                    }
                    return self.send_queued(owner, text, images);
                }
                // Closed: what was queued for it comes back to the prompt rather than going to another session.
                Some((SessionStatus::Closed, _)) => {
                    let (text, images) = self.queue_take_all();
                    self.queue_owner = None;
                    self.prompt_of(Some(&owner)).put_back(&text, images);
                    let here = self.session.as_deref() == Some(owner.as_str()) || !self.tabs.open.contains(&owner);
                    self.toast(ToastKind::Info, format!("The session these prompts were queued for closed: they are back in {}", if here { "the prompt" } else { "its tab's prompt" }));
                    return if here { self.refresh_menu() } else { Vec::new() };
                }
                _ => return Vec::new(),
            }
        }
        // No session yet: one starts for them, whichever tab is shown.
        if self.starting {
            return Vec::new();
        }
        self.starting = true;
        self.opening = false;
        vec![Action::Start { model: self.next_model.clone() }]
    }

    /// Sends one entry of the queue: a `!` line runs as the person's command, anything else is a prompt.
    fn send_queued(&mut self, session: String, text: String, images: Vec<PastedImage>) -> Vec<Action> {
        match shell_command(&text) {
            Some(command) => {
                let command = command.to_string();
                self.shell_running = Some(session.clone());
                vec![Action::Shell { session, command }]
            }
            None => vec![Action::Prompt { session, text, images }],
        }
    }

    /// The queued prompts of the session shown: another tab's show in their own.
    pub fn queue_here(&self) -> &[String] {
        match &self.queue_owner {
            Some(owner) if self.session.as_ref() != Some(owner) => &[],
            _ => &self.queue,
        }
    }

    /// Removes and returns the queued prompt at `index` along with its attached clipboard images. Every change to the
    /// queue goes through this, `queue_insert_front` and `queue_take_all`, so an open queue dialog keeps its selection
    /// on the same prompt and closes when the queue empties (TC-2): a stale index removed past the end and panicked.
    fn pop_queue(&mut self, index: usize) -> (String, Vec<PastedImage>) {
        let text = self.queue.remove(index);
        let images = if index < self.queue_images.len() { self.queue_images.remove(index) } else { Vec::new() };
        let left = self.queue.len();
        if let Some(Dialog::Queue { selected }) = &mut self.dialog {
            if left == 0 {
                self.dialog = None;
            } else {
                *selected = if index < *selected { *selected - 1 } else { (*selected).min(left - 1) };
            }
        }
        (text, images)
    }

    /// Queues a prompt ahead of the others.
    fn queue_insert_front(&mut self, text: String, images: Vec<PastedImage>) {
        self.queue.insert(0, text);
        self.queue_images.insert(0, images);
        if let Some(Dialog::Queue { selected }) = &mut self.dialog {
            *selected += 1;
        }
    }

    /// Empties the queue: its prompts joined by newlines, and their images in order.
    fn queue_take_all(&mut self) -> (String, Vec<PastedImage>) {
        if matches!(self.dialog, Some(Dialog::Queue { .. })) {
            self.dialog = None;
        }
        let images = self.queue_images.drain(..).flatten().collect();
        // Prompts first: text that starts with `!` is run by the shell, all of it.
        let (commands, mut lines): (Vec<_>, Vec<_>) = self.queue.drain(..).partition(|t| shell_command(t).is_some());
        lines.extend(commands);
        (lines.join("\n"), images)
    }

    /// Keeps a prompt's clipboard images for when its text comes back from the history or the stash.
    fn keep_images(&mut self, text: &str) {
        let images = self.editor.inline_images();
        if images.is_empty() {
            return;
        }
        self.kept_images.retain(|(t, _)| t != text);
        self.kept_images.push_back((text.to_string(), images));
        if self.kept_images.len() > KEPT_IMAGES {
            self.kept_images.pop_front();
        }
    }

    /// Puts a prompt from the history or the stash in the box, with the images it was typed with. Those of an earlier
    /// run are gone: their labels go too, and that is said, so no prompt looks as if it carried them.
    fn restore(&mut self, text: &str) {
        self.editor.set("");
        if let Some((_, images)) = self.kept_images.iter().find(|(t, _)| t == text) {
            return self.editor.put_back(text, images.clone());
        }
        let clean = without_image_labels(text);
        if clean != text {
            self.toast(ToastKind::Warning, "Its pasted image is no longer here: paste it again".into());
        }
        self.editor.put_back(&clean, Vec::new());
    }

    /// Attaches an image read from the system clipboard on `prompt.paste`, or falls back to the kill register.
    pub fn on_clipboard_image(&mut self, img: Option<ClipboardImage>) -> Vec<Action> {
        if self.paste_for != Some((self.session.clone(), self.draft_gen)) {
            if img.is_some() {
                self.toast(ToastKind::Info, "Image not attached: the prompt it was pasted into was sent or left".into());
            }
            return Vec::new();
        }
        if let Some(img) = img {
            self.editor.attach_pasted_image(&img.mime_type, img.data);
            return self.refresh_menu();
        }
        let r = self.editor.register.clone();
        if !r.is_empty() {
            self.editor.insert_str(&r);
            return self.refresh_menu();
        }
        self.toast(ToastKind::Info, "No image in clipboard".into());
        Vec::new()
    }

    /// A paste read on Windows (`paste.rs`): the key typed just before that was its first character comes out of the
    /// prompt and back into it, and Ctrl+Shift+V pastes the text itself, never a chip.
    pub fn on_paste_read(&mut self, text: &str, after: Option<char>, full: bool) -> Vec<Action> {
        let mut text = std::borrow::Cow::Borrowed(text);
        let prompt = self.dialog.is_none() && !(self.terms.focused && self.terminal_shown());
        if let Some(c) = after.filter(|c| prompt && self.editor.take_before(*c)) {
            text = std::borrow::Cow::Owned(format!("{c}{text}"));
        }
        if full && prompt {
            self.search = None;
            self.editor.paste_text(&text);
            return self.refresh_menu();
        }
        self.on_paste(&text)
    }

    pub fn on_paste(&mut self, text: &str) -> Vec<Action> {
        if let Some(dialog) = &mut self.dialog {
            // A paste into a dialog's search or text field types its text there, on one line. A dialog that answers
            // keys (a prompt, a confirmation) takes none of it, so a paste never answers one. On Windows, keys that
            // arrive together are read as a paste (`paste.rs`), so this is also fast typing into a search.
            let line: String = text.chars().map(|c| if c.is_whitespace() { ' ' } else { c }).filter(|c| !c.is_control()).collect();
            match dialog {
                Dialog::Palette { query, selected }
                | Dialog::Skills { query, selected }
                | Dialog::List { query, selected, .. }
                | Dialog::Timeline { query, selected }
                | Dialog::Sessions { query, selected, confirm: None, .. } => {
                    query.push_str(&line);
                    *selected = 0;
                }
                Dialog::Input { text, .. } => text.insert_str(&line),
                Dialog::ModelPicker { rename: Some(text), .. } => text.push_str(&line),
                Dialog::ModelPicker { query, selected, rename: None, .. } => {
                    query.push_str(&line);
                    *selected = 0;
                }
                Dialog::Provider(f) => f.paste(&line),
                Dialog::Login(l) if l.ask.is_some() => l.input.push_str(line.trim()),
                _ => {}
            }
            return Vec::new();
        }
        if self.terms.focused && self.terminal_shown() {
            if let Some(t) = self.terms.shown() {
                t.paste(text);
            }
            return Vec::new();
        }
        self.search = None;
        self.editor.paste(text);
        self.refresh_menu()
    }

    pub fn on_scroll(&mut self, up: bool, rows: usize) {
        self.settle();
        let dialog_max = self.hits.borrow().dialog_max_scroll;
        if let Some(Dialog::Aside { scroll, .. } | Dialog::Context { scroll, .. }) = &mut self.dialog {
            let max = dialog_max.unwrap_or(200);
            let cur = (*scroll).min(max);
            *scroll = if up { cur.saturating_sub(rows) } else { cur.saturating_add(rows).min(max) };
            return;
        }
        if matches!(self.dialog, Some(Dialog::Help { .. })) {
            let max = dialog_max.unwrap_or_else(|| self.help_rows().saturating_sub(1));
            if let Some(Dialog::Help { scroll }) = &mut self.dialog {
                let cur = (*scroll).min(max);
                *scroll = if up { cur.saturating_sub(rows) } else { cur.saturating_add(rows).min(max) };
            }
            return;
        }
        // The output view counts from its end.
        if let Some(Dialog::Output { scroll, .. }) = &mut self.dialog {
            let cur = dialog_max.map_or(*scroll, |m| (*scroll).min(m));
            *scroll = if up {
                let next = cur.saturating_add(rows);
                dialog_max.map_or(next, |m| next.min(m))
            } else {
                cur.saturating_sub(rows)
            };
            return;
        }
        self.scroll_chat(up, rows);
    }

    /// Scrolls the transcript, whatever is open over it, clamped to the last drawn scroll range.
    pub fn scroll_chat(&mut self, up: bool, rows: usize) {
        self.settle();
        let max = self.max_scroll.get();
        let cur = max.map_or(self.scroll, |m| self.scroll.min(m));
        self.scroll = if up {
            let next = cur.saturating_add(rows);
            max.map_or(next, |m| next.min(m))
        } else {
            cur.saturating_sub(rows)
        };
        self.nav = None;
    }

    /// The old TUI's mouse in the prompt box: a click puts the cursor, a drag selects, a double click selects a
    /// word and a triple click the whole prompt. The wheel scrolls the transcript.
    pub fn on_mouse(&mut self, m: MouseEvent, now: Instant) -> Vec<Action> {
        self.now = now;
        if m.kind == MouseEventKind::Moved {
            self.hover = None;
        }
        // A click in the terminal pane gives it the keys; a click elsewhere gives them back.
        if let (MouseEventKind::Down(_), None) = (m.kind, &self.dialog) {
            if let Some((x, y, w, h)) = self.terms.area.get() {
                let inside = m.column >= x && m.column < x + w && m.row >= y && m.row < y + h;
                self.terms.focused = inside;
                if inside {
                    self.composer = None;
                    return Vec::new();
                }
            }
        }
        if self.terms.area.get().is_some_and(|(x, y, w, h)| m.column >= x && m.column < x + w && m.row >= y && m.row < y + h) {
            return Vec::new();
        }
        if let Some(out) = self.popup_mouse(&m, now) {
            return out;
        }
        match m.kind {
            MouseEventKind::ScrollUp | MouseEventKind::ScrollDown if self.diff_mouse(&m) => return Vec::new(),
            _ if self.dialog.is_none() && self.sidebar_mouse(&m) => return Vec::new(),
            MouseEventKind::ScrollUp => {
                self.scroll_chat(true, 3);
                return Vec::new();
            }
            MouseEventKind::ScrollDown => {
                self.scroll_chat(false, 3);
                return Vec::new();
            }
            _ => {}
        }
        // A click on a session's tab shows it.
        if let (MouseEventKind::Down(MouseButton::Left), None, 0) = (m.kind, &self.dialog, m.row) {
            let hit = self.tab_hits.borrow().iter().find(|(x0, x1, _)| (*x0..*x1).contains(&m.column)).map(|t| t.2.clone());
            if hit.is_some() {
                return self.show(hit);
            }
        }
        if self.dialog.is_none() {
            if let Some(out) = self.transcript_mouse(&m, now) {
                return out;
            }
        }
        let Some(area) = self.input_area.get() else { return Vec::new() };
        let inside = m.column >= area.x && m.column < area.x + area.width && m.row >= area.y && m.row < area.y + area.height;
        let rows = self.editor.layout(area.width as usize);
        let row = area.first + m.row.saturating_sub(area.y).min(area.height.saturating_sub(1)) as usize;
        let at = self.editor.offset_at(&rows, row, m.column.saturating_sub(area.x) as usize);
        match m.kind {
            MouseEventKind::Down(MouseButton::Left) if inside => {
                let n = match self.clicks {
                    Some((t, x, y, n)) if now.duration_since(t) < DOUBLE_CLICK && x == m.column && y == m.row => n % 3 + 1,
                    _ => 1,
                };
                self.clicks = Some((now, m.column, m.row, n));
                match n {
                    2 => self.editor.select_word(at),
                    3 => self.editor.select_all(),
                    _ => {
                        self.editor.click(at, false);
                        // OpenCode: a click on a pasted chip expands it.
                        let under = self.editor.text()[self.editor.cursor()..].chars().next();
                        if under.and_then(|c| self.editor.chip(c)).is_some_and(|c| matches!(c, Chip::Pasted { .. })) {
                            self.editor.expand_chip_at_cursor();
                        }
                    }
                }
                self.search = None;
                self.menu = None;
            }
            MouseEventKind::Drag(MouseButton::Left) if self.clicks.is_some() => self.editor.click(at, true),
            _ => {}
        }
        Vec::new()
    }

    /// Mouse event handler that also reports whether any visible state changed (TUI-7).
    pub fn on_mouse_changed(&mut self, m: MouseEvent, now: Instant) -> (bool, Vec<Action>) {
        match m.kind {
            crossterm::event::MouseEventKind::Moved => {
                let old_hover = self.hover.clone();
                let old_dialog = self.dialog.as_ref().and_then(dialog_selected);
                let old_menu = self.menu.as_ref().map(|m| (m.selected, m.pinned));
                let old_req = self.req.selected;
                let old_skip = self.mouse_skip;
                let actions = self.on_mouse(m, now);
                let changed = !actions.is_empty()
                    || self.hover != old_hover
                    || self.dialog.as_ref().and_then(dialog_selected) != old_dialog
                    || self.menu.as_ref().map(|m| (m.selected, m.pinned)) != old_menu
                    || self.req.selected != old_req
                    || self.mouse_skip != old_skip;
                (changed, actions)
            }
            crossterm::event::MouseEventKind::Drag(_) | crossterm::event::MouseEventKind::Up(_)
                if self.selection.is_none() && self.clicks.is_none() && self.dialog.is_none() =>
            {
                let actions = self.on_mouse(m, now);
                let changed = !actions.is_empty() || self.selection.is_some() || self.clicks.is_some();
                (changed, actions)
            }
            _ => (true, self.on_mouse(m, now)),
        }
    }

    /// Key event handler that also reports whether any visible state changed (TUI-7).
    pub fn on_key_changed(&mut self, key: KeyEvent, now: Instant, page: usize) -> (bool, Vec<Action>) {
        if key.kind == KeyEventKind::Release {
            return (false, Vec::new());
        }
        (true, self.on_key(key, now, page))
    }

    /// Keys, as OpenCode binds them by default (`config/keybind.ts`), then the old TUI's that do not collide.
    pub fn on_key(&mut self, key: KeyEvent, now: Instant, page: usize) -> Vec<Action> {
        self.now = now;
        if key.kind == KeyEventKind::Release {
            return Vec::new();
        }
        if self.loading && matches!(self.link, Link::Failed(_)) && key.code == KeyCode::Char('r') && key.modifiers.is_empty() {
            return self.retry_link();
        }
        self.settle();
        if !matches!(key.code, KeyCode::Up | KeyCode::Down | KeyCode::PageUp | KeyCode::PageDown) {
            self.mouse_skip = None;
            if let Some(m) = self.menu.as_mut() {
                m.pinned = None;
            }
        }
        if let Some(out) = self.selection_key(&key) {
            return out;
        }
        if let Some(at) = self.leader.take() {
            if now.duration_since(at) < LEADER_WINDOW {
                for id in self.keymap.matches(&key, true) {
                    if let Some(out) = self.run(id, now, page) {
                        return out;
                    }
                }
                return Vec::new();
            }
        }
        if self.dialog.is_some() {
            let out = self.dialog_key(&key, now, page);
            if self.dialog.is_none() {
                self.flush_pending_aside();
            }
            return out;
        }
        // A focused terminal takes every key but the leader (`terminal-pane.tsx`).
        if self.terms.focused && self.terminal_shown() {
            if self.keymap.is_leader(&key) {
                self.leader = Some(now);
            } else if let Some(t) = self.terms.shown() {
                t.key(&key);
            }
            return Vec::new();
        }
        if self.search.is_some() {
            if let Some(out) = self.search_key(&key) {
                return out;
            }
        }
        let m = key.modifiers;
        let (ctrl, alt, sup) = (m.contains(KeyModifiers::CONTROL), m.contains(KeyModifiers::ALT), m.contains(KeyModifiers::SUPER));
        if key.code == KeyCode::Esc && self.sidebar_esc() {
            return Vec::new();
        }
        if self.typing_grace(&key, now) {
            return Vec::new();
        }
        if let Some(answer) = self.request_key(&key) {
            return answer;
        }
        if matches!(key.code, KeyCode::Char(_)) && !(ctrl || alt || sup) {
            self.typed_at = Some(now);
        } else if key.code == KeyCode::Enter {
            // Sent: what comes next interrupts no sentence.
            self.typed_at = None;
        }
        if self.composer.is_some() {
            if let Some(out) = self.composer_key(&key) {
                return out;
            }
        }
        if self.diff.is_some() {
            if let Some(out) = self.diff_key(&key) {
                return out;
            }
        }
        if self.menu.is_some() {
            if let Some(out) = self.menu_key(&key) {
                return out;
            }
        }
        for id in self.keymap.matches(&key, false) {
            if id == "session.interrupt" && key.code == KeyCode::Esc && key.modifiers.is_empty() {
                return self.escape(now);
            }
            if let Some(out) = self.run(id, now, page) {
                return out;
            }
        }
        if self.keymap.is_leader(&key) {
            self.leader = Some(now);
            return Vec::new();
        }
        // A character no binding took is typed; AltGr arrives as ctrl+alt.
        if let KeyCode::Char(ch) = key.code {
            // Claude Code: `?` in an empty prompt shows the shortcuts.
            if ch == '?' && !sup && !ctrl && !alt && self.editor.is_empty() && self.dialog.is_none() && self.request().is_none() {
                self.dialog = Some(Dialog::Help { scroll: 0 });
                return Vec::new();
            }
            if !sup && ctrl == alt {
                self.editor.insert_char(ch);
            }
        }
        self.refresh_menu()
    }

    /// Runs an action (`keymap::DEFS`) where it applies; `None` where it does not, so the key's next action is tried.
    /// The comments name OpenCode's actions where Lykos's differ.
    pub(crate) fn run(&mut self, id: &str, now: Instant, page: usize) -> Option<Vec<Action>> {
        if let Some(out) = self.run_view(id) {
            return Some(out);
        }
        if id.starts_with("session.") || id == "open.menu" || id == "diff.open" {
            if let Some(out) = self.run_session(id) {
                return Some(out);
            }
        }
        let w = self.input_cols.max(1);
        let e = &mut self.editor;
        match id {
            "terminal.toggle" => return Some(self.toggle_terminal()),
            // `terminal.select`: the composer's Terminals tab.
            "terminal.select" => return Some(self.toggle_composer(Some(crate::composer::Tab::Terminals))),
            "terminal.close" => {
                if !self.terminal_shown() {
                    return None;
                }
                self.terms.visible = None;
                self.terms.focused = false;
                return Some(Vec::new());
            }
            // `pane.focus.left` is off while the pane covers the screen.
            "pane.focus.left" => {
                let (x, _) = crate::terminal::pane(self, self.side.width.get())?;
                if x == 0 {
                    return None;
                }
                self.terms.focused = false;
                return Some(Vec::new());
            }
            "pane.focus.right" => {
                crate::terminal::pane(self, self.side.width.get())?;
                self.terms.focused = true;
                self.composer = None;
                return Some(Vec::new());
            }
            // `app.tsx`: off where the platform cannot suspend (`config/index.tsx` unbinds it on Windows).
            "terminal.suspend" => return (!cfg!(windows)).then(|| vec![Action::Suspend]),
            // OpenCode `command-palette.tsx`.
            "command.palette.show" => {
                self.dialog = Some(Dialog::Palette { query: String::new(), selected: 0 });
                return Some(Vec::new());
            }
            "help.show" => {
                self.dialog = Some(Dialog::Help { scroll: 0 });
                return Some(Vec::new());
            }
            // The old TUI's copy and cut, with a selection.
            "prompt.copy" => {
                let text = e.copy()?;
                let at = e.cursor();
                e.click(at, false);
                self.toast(ToastKind::Success, "Copied to clipboard".into());
                return Some(vec![Action::Copy(text)]);
            }
            "prompt.cut" => {
                e.selection()?;
                let text = e.cut()?;
                let mut out = vec![Action::Copy(text)];
                self.toast(ToastKind::Success, "Copied to clipboard".into());
                out.extend(self.refresh_menu());
                return Some(out);
            }
            // `prompt.clear` wins while there is text; `app.exit` only on an empty prompt.
            "prompt.clear" => {
                if e.is_empty() {
                    return None;
                }
                e.set("");
                self.history.reset();
            }
            // #58 item 5: the first press only asks; a second within `EXIT_WINDOW` quits.
            "app.exit" => {
                if !e.is_empty() {
                    return None;
                }
                if self.exit_armed.is_some_and(|at| now.duration_since(at) < EXIT_WINDOW) {
                    return Some(vec![Action::Quit]);
                }
                self.exit_armed = Some(now);
                let key = self.keymap.first("app.exit");
                let msg = if self.running_sessions() > 0 {
                    format!("Turn still running — press {key} again to exit (turn keeps running on server)")
                } else {
                    format!("Press {key} again to exit")
                };
                self.toast(ToastKind::Warning, msg);
                return Some(Vec::new());
            }
            "session.interrupt" => return self.interrupt_now(),
            "session.page.up" => self.on_scroll(true, page),
            "session.page.down" => self.on_scroll(false, page),
            "session.line.up" => self.on_scroll(true, 1),
            "session.line.down" => self.on_scroll(false, 1),
            "session.half.page.up" => self.on_scroll(true, (page / 2).max(1)),
            "session.half.page.down" => self.on_scroll(false, (page / 2).max(1)),
            "session.first" => {
                self.scroll = self.max_scroll.get().unwrap_or(usize::MAX / 2);
                self.nav = None;
            }
            "session.last" => {
                self.scroll = 0;
                self.nav = None;
            }
            "session.queued_prompts" => return Some(self.run_local(Local::Queue)),
            // The question is typed after it.
            "session.aside" => {
                if !e.text().starts_with("/btw ") {
                    e.replace(0, 0, "/btw ");
                }
            }
            "model.list" => return Some(self.open_list(List::Models)),
            "model.cycle_recent" => return Some(self.cycle_model(false, 1)),
            "model.cycle_recent_reverse" => return Some(self.cycle_model(false, -1)),
            "model.cycle_favorite" => return Some(self.cycle_model(true, 1)),
            "model.cycle_favorite_reverse" => return Some(self.cycle_model(true, -1)),
            "variant.cycle" => return Some(self.cycle_effort()),
            "variant.list" => return Some(self.open_list(List::Efforts)),
            "agent.list" => return Some(self.open_list(List::Agents)),
            "agent.cycle" => return Some(self.cycle_specialist(1)),
            "agent.cycle.reverse" => return Some(self.cycle_specialist(-1)),
            "provider.connect" => return Some(self.open_list(List::Providers)),
            "app.server.restart" => return Some(self.restart_server()),
            "lykos.mode" => return Some(self.command("/mode".into())),
            "lykos.mode.cycle" => return Some(self.cycle_mode()),
            "lykos.permissions" => return Some(self.open_permissions()),
            "lykos.output_style" => return Some(self.command("/output-style".into())),
            "lykos.codemode" => return Some(self.command("/codemode".into())),
            "lykos.credential" => return Some(self.command("/credential".into())),
            "theme.switch" => return Some(self.open_themes()),
            "theme.switch_mode" => self.switch_mode(),
            "usage.show" => self.dialog = Some(Dialog::Info { info: Info::Usage }),
            "mcp.list" => self.dialog = Some(Dialog::Info { info: Info::Mcp }),
            "lykos.status" => self.dialog = Some(Dialog::Info { info: Info::Status }),
            "lykos.debug" => self.dialog = Some(Dialog::Info { info: Info::Debug }),
            "prompt.queue" => return Some(self.submit_queued()),
            "prompt.editor" => return Some(self.run_local(Local::Editor)),
            "prompt.images.view" => return Some(self.run_local(Local::Images)),
            "prompt.stash" => return Some(self.run_local(Local::Stash)),
            "prompt.stash.pop" => return Some(self.run_local(Local::StashPop)),
            "prompt.stash.list" => return Some(self.run_local(Local::StashList)),
            // Read an image from the system clipboard off the UI thread; falls back to the kill register if none.
            "prompt.paste" => {
                self.paste_for = Some((self.session.clone(), self.draft_gen));
                return Some(vec![Action::PasteImage]);
            }
            // The old TUI's history keys: from anywhere in the prompt.
            "prompt.history.previous" => self.recall(-1),
            "prompt.history.next" => self.recall(1),
            "prompt.history.search" => self.start_search(),
            "input.submit" => return Some(self.submit()),
            "input.newline" => e.newline(),
            "input.move.left" => e.left(false),
            "input.move.right" => e.right(false),
            // Up and down move through the rows, then recall history (OpenCode's `prompt.history.*` share them).
            "input.move.up" => self.history_move(-1),
            "input.move.down" => self.history_move(1),
            "input.select.left" => e.left(true),
            "input.select.right" => e.right(true),
            "input.select.up" => {
                e.up(w, true);
            }
            "input.select.down" => {
                e.down(w, true);
            }
            "input.line.home" => e.line_home(false),
            "input.line.end" => e.line_end_(false),
            "input.select.line.home" => e.line_home(true),
            "input.select.line.end" => e.line_end_(true),
            "input.visual.line.home" => e.visual_home(w, false),
            "input.visual.line.end" => e.visual_end(w, false),
            "input.select.visual.line.home" => e.visual_home(w, true),
            "input.select.visual.line.end" => e.visual_end(w, true),
            "input.buffer.home" => e.buffer_home(false),
            "input.buffer.end" => e.buffer_end(false),
            "input.select.buffer.home" => e.buffer_home(true),
            "input.select.buffer.end" => e.buffer_end(true),
            "input.delete.line" => e.delete_line(),
            "input.delete.to.line.end" => e.delete_to_line_end(),
            "input.delete.to.line.start" => e.delete_to_line_start(),
            "input.backspace" => e.backspace(),
            "input.delete" => e.delete(),
            "input.undo" => {
                e.undo();
            }
            "input.redo" => {
                e.redo();
            }
            "input.word.forward" => e.word_forward(false),
            "input.word.backward" => e.word_backward(false),
            "input.select.word.forward" => e.word_forward(true),
            "input.select.word.backward" => e.word_backward(true),
            "input.delete.word.forward" => e.delete_word_forward(),
            "input.delete.word.backward" => e.delete_word_backward(),
            "input.select.all" => e.select_all(),
            // A list's or a dialog's own: not here.
            _ => return None,
        }
        Some(self.refresh_menu())
    }

    fn dialog_key(&mut self, key: &KeyEvent, now: Instant, page: usize) -> Vec<Action> {
        let Some(dialog) = self.dialog.clone() else { return Vec::new() };
        let ids = self.keymap.matches(key, false);
        let has = |id: &str| ids.contains(&id);
        if let Dialog::Palette { query, selected } = dialog {
            return self.palette_key(key, &ids, query, selected, now, page);
        }
        if let Dialog::Skills { query, selected } = dialog {
            return self.skills_key(key, &ids, query, selected, page);
        }
        if let Dialog::Provider(f) = dialog {
            return self.provider_form_key(key, &ids, f);
        }
        if let Dialog::Login(l) = dialog {
            return self.login_key(key, &ids, l);
        }
        if let Dialog::Accounts { provider, selected, confirm } = dialog {
            return self.accounts_key(key, &ids, provider, selected, confirm);
        }
        if let Dialog::ModelPicker { provider, query, selected, rename } = dialog {
            return self.picker_key(key, &ids, provider, query, selected, rename, page);
        }
        match dialog {
            Dialog::List { list, query, selected } => return self.list_key(key, &ids, list, query, selected, page),
            Dialog::Sessions { query, selected, all, confirm } => return self.sessions_key(key, &ids, query, selected, all, confirm, page),
            Dialog::Timeline { query, selected } => return self.timeline_key(key, &ids, query, selected, page),
            Dialog::Worktrees { selected, confirm } => return self.worktrees_key(key, &ids, selected, confirm, page),
            Dialog::Permissions { selected, confirm } => return self.permissions_key(key, &ids, selected, confirm),
            Dialog::Trust { cwd } => {
                if self.dialog_grace(key, now) {
                    return Vec::new();
                }
                if has("dialog.close") || matches!(key.code, KeyCode::Char('n' | 'N')) {
                    self.dialog = None;
                    return Vec::new();
                }
                if has("dialog.select.submit") || matches!(key.code, KeyCode::Char('y' | 'Y')) {
                    self.dialog = None;
                    return vec![Action::Call { method: "workspace.trust", params: json!({ "cwd": cwd }), then: Then::Trusted }];
                }
                self.dialog = Some(Dialog::Trust { cwd });
                return Vec::new();
            }
            Dialog::Input { title, text, purpose } => return self.input_key(key, &ids, title, text, purpose),
            _ => {}
        }
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        }
        let step = |sel: usize, n: usize, up: bool| if n == 0 { 0 } else if up { (sel + n - 1) % n } else { (sel + 1) % n };
        let (prev, next) = (has("dialog.select.prev"), has("dialog.select.next"));
        match dialog {
            Dialog::Message { item, selected } => {
                if prev || next {
                    self.dialog = Some(Dialog::Message { item, selected: step(selected, MESSAGE_ACTIONS.len(), prev) });
                } else if has("dialog.select.submit") {
                    self.dialog = None;
                    return self.message_action(item, selected);
                }
            }
            Dialog::Palette { .. } | Dialog::Skills { .. } | Dialog::Provider(_) | Dialog::Login(_) | Dialog::Accounts { .. } | Dialog::ModelPicker { .. } | Dialog::List { .. } | Dialog::Sessions { .. } | Dialog::Timeline { .. } | Dialog::Worktrees { .. } | Dialog::Permissions { .. } | Dialog::Trust { .. } | Dialog::Input { .. } => {}
            Dialog::Output { .. } => {
                if has("dialog.select.submit") {
                    self.dialog = None;
                } else if prev {
                    self.on_scroll(true, 1);
                } else if next {
                    self.on_scroll(false, 1);
                } else if has("dialog.select.page_up") {
                    self.on_scroll(true, page);
                } else if has("dialog.select.page_down") {
                    self.on_scroll(false, page);
                } else if has("dialog.select.end") {
                    self.on_scroll(false, usize::MAX);
                }
            }
            Dialog::Info { info } => {
                if info == Info::Debug && has("debug.copy") {
                    let text = self.debug_rows().iter().map(|(k, v)| format!("{k}: {v}")).collect::<Vec<_>>().join("\n");
                    self.toast(ToastKind::Success, "Debug info copied to clipboard".into());
                    return vec![Action::Copy(text)];
                }
                if has("dialog.select.submit") {
                    self.dialog = None;
                }
            }
            Dialog::Context { .. } => {
                if has("dialog.select.submit") {
                    self.dialog = None;
                } else if prev || has("dialog.select.page_up") {
                    self.on_scroll(true, if prev { 1 } else { page });
                } else if next || has("dialog.select.page_down") {
                    self.on_scroll(false, if next { 1 } else { page });
                }
            }
            Dialog::Help { scroll } => {
                let scroll = if prev {
                    scroll.saturating_sub(1)
                } else if next {
                    scroll + 1
                } else if has("dialog.select.page_up") {
                    scroll.saturating_sub(page)
                } else if has("dialog.select.page_down") {
                    scroll + page
                } else if has("dialog.select.home") {
                    0
                } else if has("dialog.select.submit") {
                    self.dialog = None;
                    return Vec::new();
                } else {
                    scroll
                };
                self.dialog = Some(Dialog::Help { scroll: scroll.min(self.help_rows().saturating_sub(1)) });
            }
            Dialog::Queue { selected } => {
                let n = self.queue.len();
                // The queue may have changed since the dialog drew: act on what is there now.
                if n == 0 {
                    self.dialog = None;
                    return Vec::new();
                }
                let selected = selected.min(n - 1);
                self.dialog = Some(Dialog::Queue { selected });
                if prev || next {
                    self.dialog = Some(Dialog::Queue { selected: step(selected, n, prev) });
                } else if has("dialog.select.submit") {
                    // Steers the turn with it now; with nowhere to send it, it stays where it is.
                    let Some(session) = self.queue_owner.clone().or_else(|| self.session.clone()).filter(|_| self.link == Link::Ready) else {
                        return Vec::new();
                    };
                    // A `!` command cannot steer a turn: it stays queued until the turn ends.
                    let idle = self.store.sessions.get(&session).is_some_and(|s| s.summary.status == SessionStatus::Idle && !s.is_compacting());
                    if shell_command(&self.queue[selected]).is_some() && (!idle || self.shell_running.is_some()) {
                        self.toast(ToastKind::Info, "The command runs when the turn ends".into());
                        return Vec::new();
                    }
                    if self.shell_running.as_deref() == Some(session.as_str()) {
                        self.toast(ToastKind::Info, "It goes when the command ends, with its output".into());
                        return Vec::new();
                    }
                    let (text, images) = self.pop_queue(selected);
                    return self.send_queued(session, text, images);
                } else if has("queued_prompt.undo") {
                    // Back into the prompt box.
                    let (text, images) = self.pop_queue(selected);
                    self.editor.put_back(&text, images);
                    self.dialog = None;
                } else if has("queued_prompt.delete") {
                    self.pop_queue(selected);
                }
            }
            Dialog::Stash { selected } => {
                let n = self.stash.entries.len();
                // Shown newest first.
                let index = n.saturating_sub(1 + selected);
                if prev || next {
                    self.dialog = Some(Dialog::Stash { selected: step(selected, n, prev) });
                } else if has("dialog.select.submit") {
                    if let Some(e) = self.stash.take(index) {
                        self.restore(&e.text);
                    }
                    self.dialog = None;
                } else if has("stash.delete") {
                    self.stash.take(index);
                    self.close_if_empty(n - 1, selected);
                }
            }
            Dialog::Images { index } => {
                let n = self.editor.images().len();
                // `dialog-image-preview.tsx`: left and right too.
                if prev || key.code == KeyCode::Left {
                    self.dialog = Some(Dialog::Images { index: step(index, n, true) });
                } else if next || key.code == KeyCode::Right {
                    self.dialog = Some(Dialog::Images { index: step(index, n, false) });
                } else if has("dialog.select.submit") {
                    self.dialog = None;
                }
            }
            Dialog::Aside { answer, .. } => {
                if has("aside.copy") {
                    // btw.tsx: `c` copies the answer.
                    if let Ok(text) = answer {
                        self.toast(ToastKind::Success, "copied the answer".into());
                        return vec![Action::Copy(text)];
                    }
                } else if has("dialog.select.submit") {
                    self.dialog = None;
                } else if prev {
                    self.on_scroll(true, 1);
                } else if next {
                    self.on_scroll(false, 1);
                } else if has("dialog.select.page_up") {
                    self.on_scroll(true, page);
                } else if has("dialog.select.page_down") {
                    self.on_scroll(false, page);
                }
            }
        }
        Vec::new()
    }

    /// The palette's rows for its query: every action that runs from anywhere, ranked as OpenCode's
    /// `dialog-select.tsx` does (the title counts twice the group and the name).
    /// The palette's rows (#58 item 11): every action run from anywhere, and every slash command, grouped in
    /// `PALETTE_GROUPS` order; a search ranks them all.
    pub fn palette(&self, query: &str) -> Vec<PaletteRow> {
        // `command-palette.tsx` leaves the palette's own action out.
        let mut actions: Vec<PaletteRow> = keymap::DEFS
            .iter()
            // The session's own `/mcp` shows its servers; `/mcps` only points there, so the palette does not list it.
            .filter(|d| keymap::in_palette(d.group) && d.id != "command.palette.show" && d.id != "mcp.list")
            .map(|d| {
                let (title, value) = match self.setting(d.id) {
                    Some((name, value)) => (name.to_string(), Some(value)),
                    None => (self.title(d), None),
                };
                PaletteRow { id: d.id, title, group: d.group, keys: self.keymap.keys(d.id), source: self.keymap.source(d.id).to_string(), slash: None, value, search: format!("{} {}", d.group, d.id) }
            })
            .collect();
        // Skills are one row: they have a list and a search of their own.
        let session = self.current().map_or(&[][..], |s| &s.commands);
        let not_skills: Vec<lykos_client::CommandInfo> = session.iter().filter(|c| c.source != "skill").cloned().collect();
        let skills = self.skill_source().map_or(0, |s| s.len());
        let skills_row = PaletteRow {
            id: SKILLS_ROW,
            title: "Skills".into(),
            group: SLASH_GROUP,
            keys: if skills > 0 { skills.to_string() } else { String::new() },
            source: "default".into(),
            slash: None,
            value: None,
            search: "skills".into(),
        };
        // A slash command that does what an action does is that action's row: its name shows there when no key does.
        let mut commands = Vec::new();
        for e in menu::all_commands(&not_skills).into_iter().filter(|e| e.label != "/mcps") {
            let title = first_line(&e.detail).to_string();
            if let Some(a) = actions.iter_mut().find(|a| a.title == title) {
                if a.keys.is_empty() {
                    a.keys = e.label.clone();
                }
                a.search.push(' ');
                a.search.push_str(&e.label);
                continue;
            }
            commands.push(PaletteRow { id: "", title, group: SLASH_GROUP, keys: e.label.clone(), source: "default".into(), search: e.label.clone(), value: None, slash: Some(e) });
        }
        let rows = actions.into_iter().chain(std::iter::once(skills_row)).chain(commands);
        if query.is_empty() {
            let mut all: Vec<PaletteRow> = rows.collect();
            let suggested: Vec<PaletteRow> = SUGGESTED
                .iter()
                .filter_map(|&(id, title)| {
                    all.iter().find(|r| r.id == id).map(|r| PaletteRow {
                        title: title.to_string(),
                        group: SUGGESTED_GROUP,
                        ..r.clone()
                    })
                })
                .collect();
            // A suggested row is listed once, at the top: not again in its own group.
            all.retain(|r| !SUGGESTED.iter().any(|&(id, _)| id == r.id));
            all.sort_by_key(|r| PALETTE_GROUPS.iter().position(|g| *g == r.group));
            return suggested.into_iter().chain(all).collect();
        }
        let mut scored: Vec<(u32, PaletteRow)> = rows
            .filter_map(|r| {
                let parts = [menu::score(query, &r.title).map(|s| s * 2), menu::score(query, r.slash.as_ref().map_or(r.group, |e| e.label.trim_start_matches('/'))).map(|s| s * 2), menu::score(query, &r.search)];
                parts.iter().any(Option::is_some).then(|| (parts.iter().flatten().sum(), r))
            })
            .collect();
        scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        scored.into_iter().map(|(_, r)| r).collect()
    }

    fn palette_key(&mut self, key: &KeyEvent, ids: &[&str], mut query: String, selected: usize, now: Instant, page: usize) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let n = self.palette(&query).len();
        let mut selected = selected;
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        } else if has("dialog.select.submit") || matches!(key.code, KeyCode::Left | KeyCode::Right) {
            let Some(row) = self.palette(&query).into_iter().nth(selected) else { return Vec::new() };
            // A setting changes in place and the palette stays: Enter and right go to the next value, left back.
            if row.value.is_some() {
                if key.code == KeyCode::Left && row.id == "session.verbosity.cycle" {
                    self.prefs.verbosity = self.prefs.verbosity.prev();
                    self.prefs.save();
                } else {
                    self.run(row.id, now, page);
                }
                self.dialog = Some(Dialog::Palette { query, selected });
                return Vec::new();
            }
            if !has("dialog.select.submit") {
                self.dialog = Some(Dialog::Palette { query, selected });
                return Vec::new();
            }
            self.dialog = None;
            if row.id == SKILLS_ROW {
                return self.open_skills();
            }
            if let Some(e) = row.slash {
                return self.run_command(e);
            }
            let id = row.id;
            // From the palette an action runs whatever the prompt holds.
            return match id {
                "app.exit" => vec![Action::Quit],
                _ => self.run(id, now, page).unwrap_or_default(),
            };
        } else if has("dialog.select.home") {
            selected = 0;
        } else if has("dialog.select.end") {
            selected = n.saturating_sub(1);
        } else if has("dialog.select.prev") {
            selected = if n == 0 { 0 } else { (selected + n - 1) % n };
        } else if has("dialog.select.next") {
            selected = if n == 0 { 0 } else { (selected + 1) % n };
        } else if has("dialog.select.page_up") {
            selected = selected.saturating_sub(page);
        } else if has("dialog.select.page_down") {
            selected = (selected + page).min(n.saturating_sub(1));
        } else if key.code == KeyCode::Backspace {
            query.pop();
            selected = 0;
        } else if let KeyCode::Char(c) = key.code {
            if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) {
                query.push(c);
                selected = 0;
            }
        }
        self.dialog = Some(Dialog::Palette { query, selected });
        Vec::new()
    }

    /// A setting the palette shows as `Name: value`, and its value now.
    pub fn setting(&self, id: &str) -> Option<(&'static str, String)> {
        let p = &self.prefs;
        let on = |b: bool| if b { "on" } else { "off" }.to_string();
        let shown = |b: bool| if b { "shown" } else { "hidden" }.to_string();
        Some(match id {
            "session.verbosity.cycle" => ("Verbosity", p.verbosity.name().to_string()),
            "session.toggle.thinking" => ("Thinking", if p.show_thinking { "expanded" } else { "collapsed" }.to_string()),
            "session.toggle.exploration_grouping" => ("Tool calls", if p.grouping { "grouped" } else { "one by one" }.to_string()),
            "session.toggle.scrollbar" => ("Scrollbar", shown(p.scrollbar)),
            "app.toggle.animations" => ("Animations", on(p.animations)),
            "app.toggle.diffwrap" => ("Diff wrapping", on(p.diff_wrap)),
            "session.sidebar.toggle" => ("Sidebar", shown(crate::sidebar::place(self, self.side.width.get()).is_some())),
            "terminal.toggle" => ("Terminal pane", shown(self.terminal_shown())),
            "terminal.title.toggle" => ("Terminal title", on(p.terminal_title)),
            "terminal.notifications.toggle" => ("Notifications", on(p.notifications)),
            "app.toggle.recap" => ("Recap", on(p.recap)),
            _ => return None,
        })
    }

    /// The skills to list: the session's own once it has listed them, else what the server finds for this
    /// directory; `None` while that is asked.
    fn skill_source(&self) -> Option<Vec<lykos_client::CommandInfo>> {
        let own: Vec<lykos_client::CommandInfo> = self.current().map_or(&[][..], |s| &s.commands).iter().filter(|c| c.source == "skill").cloned().collect();
        if !own.is_empty() {
            return Some(own);
        }
        self.skill_list.clone()
    }

    /// Whether the skill list waits on the server.
    pub fn skills_loading(&self) -> bool {
        self.skill_source().is_none()
    }

    fn open_skills(&mut self) -> Vec<Action> {
        self.dialog = Some(Dialog::Skills { query: String::new(), selected: 0 });
        let own = self.current().is_some_and(|s| s.commands.iter().any(|c| c.source == "skill"));
        if own {
            return Vec::new();
        }
        self.skill_list = None;
        vec![Action::Call { method: "skills.list", params: json!({ "cwd": self.cwd }), then: Then::Skills }]
    }

    fn accounts_call(&self, provider: &str) -> Action {
        Action::Call { method: "credentials.list", params: json!({ "provider": provider }), then: Then::Accounts }
    }

    /// The accounts dialog's rows: each credential, then a row for each way to add one.
    pub fn account_rows(&self, provider: &str) -> usize {
        self.accounts.as_ref().map_or(0, |a| a.len()) + self.account_adds(provider).len()
    }

    fn accounts_key(&mut self, key: &KeyEvent, ids: &[&str], provider: String, mut selected: usize, mut confirm: Option<i64>) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let n = self.account_rows(&provider);
        let credential = self.accounts.as_ref().and_then(|a| a.get(selected)).cloned();
        if has("dialog.close") {
            // Back to the provider list it came from.
            self.dialog = Some(Dialog::List { list: List::Providers, query: String::new(), selected: 0 });
            return vec![self.providers_call()];
        } else if has("dialog.select.submit") {
            if let (None, Some(accounts)) = (&credential, &self.accounts) {
                let way = self.account_adds(&provider).get(selected.saturating_sub(accounts.len())).copied().unwrap_or(false);
                return self.add_with(&provider, way);
            }
        } else if matches!(key.code, KeyCode::Char('d') | KeyCode::Delete) {
            if let Some(c) = credential {
                if confirm == Some(c.id) {
                    self.dialog = Some(Dialog::Accounts { provider: provider.clone(), selected: 0, confirm: None });
                    return vec![Action::Call { method: "credential.remove", params: json!({ "provider": provider, "id": c.id }), then: Then::AccountRemoved(provider) }];
                }
                confirm = Some(c.id);
            }
        } else if has("dialog.select.prev") {
            selected = (selected + n - 1) % n;
            confirm = None;
        } else if has("dialog.select.next") {
            selected = (selected + 1) % n;
            confirm = None;
        }
        self.dialog = Some(Dialog::Accounts { provider, selected, confirm });
        Vec::new()
    }

    /// The skills for a query, by name then description.
    pub fn skills(&self, query: &str) -> Vec<lykos_client::CommandInfo> {
        let all = self.skill_source().unwrap_or_default().into_iter();
        if query.is_empty() {
            return all.collect();
        }
        let mut scored: Vec<(u32, lykos_client::CommandInfo)> = all
            .filter_map(|c| {
                let s = [menu::score(query, c.name.trim_start_matches('/')).map(|s| s * 2), menu::score(query, &c.description)];
                s.iter().any(Option::is_some).then(|| (s.iter().flatten().sum(), c))
            })
            .collect();
        scored.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        scored.into_iter().map(|(_, c)| c).collect()
    }

    fn skills_key(&mut self, key: &KeyEvent, ids: &[&str], mut query: String, mut selected: usize, page: usize) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let rows = self.skills(&query);
        let n = rows.len();
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        } else if has("dialog.select.submit") {
            let Some(c) = rows.into_iter().nth(selected) else { return Vec::new() };
            self.dialog = None;
            // A skill takes what follows it, so it goes to the prompt to be finished there.
            return self.run_command(menu::Entry { label: c.name.clone(), detail: c.description, pick: Pick::Command(c.name), bare: false });
        } else if has("dialog.select.home") {
            selected = 0;
        } else if has("dialog.select.end") {
            selected = n.saturating_sub(1);
        } else if has("dialog.select.prev") {
            selected = if n == 0 { 0 } else { (selected + n - 1) % n };
        } else if has("dialog.select.next") {
            selected = if n == 0 { 0 } else { (selected + 1) % n };
        } else if has("dialog.select.page_up") {
            selected = selected.saturating_sub(page / 2);
        } else if has("dialog.select.page_down") {
            selected = (selected + page / 2).min(n.saturating_sub(1));
        } else if key.code == KeyCode::Backspace {
            query.pop();
            selected = 0;
        } else if let KeyCode::Char(c) = key.code {
            if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) {
                query.push(c);
                selected = 0;
            }
        }
        self.dialog = Some(Dialog::Skills { query, selected });
        Vec::new()
    }

    /// How many rows the help lists: a heading per group and a row per action, the leader first.
    pub fn help_rows(&self) -> usize {
        1 + keymap::GROUPS.len() + keymap::DEFS.len()
    }

    /// Message action `action` on prompt `item`: Revert and Fork target the prompt by its stable `prompt_id`
    /// (`/__rewind id:<id>`, `/__fork id:<id>`, BFR-15) so steers and automatic job-wake turns never shift the target.
    fn message_action(&mut self, item: usize, action: usize) -> Vec<Action> {
        let Some(s) = self.current() else { return Vec::new() };
        let Some(Item::User(text)) = s.items.get(item) else { return Vec::new() };
        let text = text.clone();
        let prompt_id = s.prompt_id(item).map(str::to_string);
        match MESSAGE_ACTIONS.get(action).map(|a| a.0) {
            Some("Revert") => match prompt_id {
                Some(id) => self.command(format!("/__rewind id:{id}")),
                None => {
                    self.toast(ToastKind::Error, "Only user prompts can be reverted".into());
                    Vec::new()
                }
            },
            Some("Copy") => {
                self.toast(ToastKind::Success, "Copied to clipboard".into());
                vec![Action::Copy(text)]
            }
            Some("Fork") => match prompt_id {
                Some(id) => self.command(format!("/__fork id:{id}")),
                None => {
                    self.toast(ToastKind::Error, "Only user prompts can be forked".into());
                    Vec::new()
                }
            },
            _ => Vec::new(),
        }
    }

    /// After removing item `removed` from a list now `n` long: close the dialog when empty, else keep the
    /// selection in range.
    fn close_if_empty(&mut self, n: usize, removed: usize) {
        if n == 0 {
            self.dialog = None;
            return;
        }
        let sel = removed.min(n - 1);
        match &mut self.dialog {
            Some(Dialog::Queue { selected }) | Some(Dialog::Stash { selected }) => *selected = sel,
            _ => {}
        }
    }

    fn start_search(&mut self) {
        self.search_for(self.editor.text().to_string());
    }

    /// Shows the newest prompt that starts with `query`; none leaves what was typed.
    fn search_for(&mut self, query: String) {
        let matches = self.history.search(&query);
        match matches.first().cloned() {
            Some(first) => self.restore(&first),
            None => self.editor.set(&query),
        }
        self.search = Some(Search { query, matches, index: 0 });
    }

    /// Typing narrows the search, and backspace widens it. Any other key ends it on what it found, and `None` passes
    /// the key on to do what it does.
    fn search_key(&mut self, key: &KeyEvent) -> Option<Vec<Action>> {
        let ids = self.keymap.matches(key, false);
        let s = self.search.as_mut()?;
        if ids.contains(&"prompt.history.search") {
            if !s.matches.is_empty() {
                s.index = (s.index + 1) % s.matches.len();
                let text = s.matches[s.index].clone();
                self.restore(&text);
            }
            return Some(Vec::new());
        }
        let mut query = s.query.clone();
        match key.code {
            KeyCode::Char(ch) if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) => query.push(ch),
            KeyCode::Backspace if key.modifiers.is_empty() && !query.is_empty() => {
                query.pop();
            }
            KeyCode::Esc => {
                self.search = None;
                return Some(Vec::new());
            }
            _ => {
                self.search = None;
                return None;
            }
        }
        self.search_for(query);
        Some(Vec::new())
    }

    fn menu_key(&mut self, key: &KeyEvent) -> Option<Vec<Action>> {
        let ids = self.keymap.matches(key, false);
        let m = self.menu.as_mut()?;
        let n = m.entries.len().max(1);
        let id = ids.into_iter().find(|id| id.starts_with("prompt.autocomplete."))?;
        match id {
            "prompt.autocomplete.prev" => m.selected = (m.selected + n - 1) % n,
            "prompt.autocomplete.next" => m.selected = (m.selected + 1) % n,
            "prompt.autocomplete.hide" => {
                self.dismissed = Some(m.at);
                self.menu = None;
            }
            // Both run a command that takes no argument (#58 item 15) and insert anything else.
            _ => return Some(self.pick()),
        }
        Some(Vec::new())
    }

    pub(crate) fn pick(&mut self) -> Vec<Action> {
        let Some(m) = self.menu.take() else { return Vec::new() };
        let Some(entry) = m.entries.get(m.selected).cloned() else { return Vec::new() };
        let cursor = self.editor.cursor();
        match entry.pick {
            Pick::Local(local) if entry.bare => {
                self.editor.replace(m.at, cursor, "");
                return self.run_local(local);
            }
            // The command alone is the prompt: it goes as typed.
            Pick::Command(_) if entry.bare => {
                self.editor.replace(m.at, self.editor.text().len(), &entry.label);
                return self.submit();
            }
            Pick::Local(_) | Pick::Command(_) => self.editor.replace(m.at, cursor, &format!("{} ", entry.label)),
            // OpenCode `autocomplete.tsx` `insertPart`: `@path` and a space; an image becomes an attachment.
            Pick::File(path) => {
                if menu::is_image(&path) {
                    self.editor.replace(m.at, cursor, "");
                    self.editor.attach_image(&path);
                } else {
                    self.editor.replace(m.at, cursor, &format!("@{path} "));
                }
            }
        }
        self.refresh_menu()
    }

    /// A command picked from the palette: one that runs bare runs; one that takes an argument goes into the prompt,
    /// ready for it.
    fn run_command(&mut self, e: menu::Entry) -> Vec<Action> {
        match e.pick {
            Pick::Local(local) if e.bare => self.run_local(local),
            Pick::Command(_) if e.bare => {
                // What was being typed stays for after, its pastes and images with it.
                let typed = std::mem::take(&mut self.editor);
                self.editor.set(&e.label);
                let out = self.submit();
                let left = std::mem::replace(&mut self.editor, typed);
                self.editor.append(left);
                out
            }
            _ => {
                self.editor.set(&format!("{} ", e.label));
                self.refresh_menu()
            }
        }
    }

    /// Opens, moves or shuts the completion menu for where the cursor is now.
    fn refresh_menu(&mut self) -> Vec<Action> {
        let Some((trigger, at, query)) = menu::trigger(self.editor.text(), self.editor.cursor()).map(|(t, a, q)| (t, a, q.to_string())) else {
            self.menu = None;
            self.dismissed = None;
            return Vec::new();
        };
        if self.dismissed == Some(at) {
            self.menu = None;
            return Vec::new();
        }
        self.dismissed = None;
        let mut out = Vec::new();
        let entries = match trigger {
            Trigger::Slash => menu::commands(&query, self.current().map_or(&[][..], |s| &s.commands)),
            Trigger::At => {
                let dir = self.work_dir();
                if self.files.is_none() || self.files_dir.as_deref() != Some(dir.as_str()) {
                    self.files = Some(Vec::new());
                    self.files_dir = Some(dir.clone());
                    out.push(Action::ListFiles(dir));
                }
                menu::files(&query, self.files.as_deref().unwrap_or(&[]))
            }
        };
        self.menu = (!entries.is_empty()).then_some(Menu { trigger, at, entries, selected: 0, pinned: None });
        out
    }

    fn run_local(&mut self, local: Local) -> Vec<Action> {
        match local {
            // `prompt.stash`.
            // An open question's answer box is not a prompt: a secret typed there must never reach the stash's file.
            Local::Stash | Local::StashPop | Local::StashList if self.request().is_some() => {
                self.toast(ToastKind::Info, "The stash is for prompts: answer the question first".into());
            }
            Local::Stash => {
                let text = self.editor.expanded().trim().to_string();
                if text.is_empty() {
                    self.toast(ToastKind::Info, "nothing to stash".into());
                } else {
                    self.keep_images(&text);
                    self.stash.push(&text);
                    self.editor.reset();
                    self.history.reset();
                    self.menu = None;
                }
            }
            Local::StashPop => match self.stash.pop() {
                Some(e) => self.restore(&e.text),
                None => self.toast(ToastKind::Info, "no stashed prompts".into()),
            },
            Local::StashList => {
                self.stash.refresh();
                if self.stash.entries.is_empty() {
                    self.toast(ToastKind::Info, "no stashed prompts".into());
                } else {
                    self.dialog = Some(Dialog::Stash { selected: 0 });
                }
            }
            Local::Queue if self.queue_here().is_empty() => self.toast(ToastKind::Info, "no queued prompts".into()),
            Local::Queue => self.dialog = Some(Dialog::Queue { selected: 0 }),
            Local::Images if self.editor.images().is_empty() => self.toast(ToastKind::Info, "no images attached".into()),
            Local::Images => self.dialog = Some(Dialog::Images { index: 0 }),
            Local::Editor => return vec![Action::Editor(self.editor.expanded())],
            Local::Memory => return vec![Action::OpenFile(self.memory_file())],
            Local::Btw => self.toast(ToastKind::Info, "/btw needs a question".into()),
            Local::Recap => return self.ask_recap(),
            Local::Help => self.dialog = Some(Dialog::Help { scroll: 0 }),
            Local::Models => return self.open_list(List::Models),
            Local::Effort => return self.open_list(List::Efforts),
            Local::Agents => return self.open_list(List::Agents),
            Local::Themes => return self.open_themes(),
            Local::Connect => return self.open_list(List::Providers),
            Local::Status => self.dialog = Some(Dialog::Info { info: Info::Status }),
            Local::Context => return self.open_context(),
            Local::Usage => self.dialog = Some(Dialog::Info { info: Info::Usage }),
            Local::Mcps => self.dialog = Some(Dialog::Info { info: Info::Mcp }),
            Local::Permissions => return self.open_permissions(),
            Local::Debug => self.dialog = Some(Dialog::Info { info: Info::Debug }),
            Local::Exit => return vec![Action::Quit],
            Local::Run(id) => return self.run_session(id).unwrap_or_default(),
        }
        Vec::new()
    }

    /// `/context`: the window opens at once and fills when the idle session answers.
    fn open_context(&mut self) -> Vec<Action> {
        self.dialog = Some(Dialog::Context { data: None, scroll: 0 });
        match (self.session.clone(), self.status()) {
            (Some(session), Some(SessionStatus::Idle)) if self.link == Link::Ready => vec![Action::Prompt { session, text: "/context".into(), images: Vec::new() }],
            _ => Vec::new(),
        }
    }

    /// `/permissions`: opens the interactive permissions popup and fetches the project's persisted settings.
    pub fn open_permissions(&mut self) -> Vec<Action> {
        self.dialog = Some(Dialog::Permissions { selected: 0, confirm: None });
        // What another project's popup read is not this one's.
        self.permissions = None;
        self.permissions_error = None;
        let dir = self.work_dir();
        vec![Action::Call { method: "permissions.get", params: json!({ "cwd": dir }), then: Then::Permissions(dir) }]
    }

    /// The interactive rows of `Dialog::Permissions`, in display order.
    pub fn permission_rows(&self) -> Vec<PermRow> {
        let Some(p) = &self.permissions else { return Vec::new() };
        let mut rows = vec![PermRow::Mode, PermRow::OutsideRead, PermRow::OutsideWrite];
        for dir in &p.extra_dirs {
            rows.push(PermRow::ExtraDir(dir.clone()));
        }
        rows.push(PermRow::AddDir);
        for pat in &p.allow {
            rows.push(PermRow::Allow(pat.clone()));
        }
        if !p.allow.is_empty() {
            rows.push(PermRow::RevokeAll);
        }
        rows
    }

    /// Persists a `/permissions <args>` change through the server, which hands it to every running session of the
    /// project at once (never as a prompt, which would wait behind a turn).
    fn set_permission(&mut self, args: String) -> Vec<Action> {
        let dir = self.work_dir();
        vec![Action::Call { method: "permissions.set", params: json!({ "cwd": dir, "args": args }), then: Then::Permissions(dir) }]
    }

    fn permissions_key(&mut self, key: &KeyEvent, ids: &[&str], mut selected: usize, mut confirm: Option<String>) -> Vec<Action> {
        let has = |id: &str| ids.contains(&id);
        let rows = self.permission_rows();
        let n = rows.len();
        if has("dialog.close") {
            self.dialog = None;
            return Vec::new();
        }
        let cycle = |cur: &str, vals: &[&str], back: bool| -> String {
            let i = vals.iter().position(|v| *v == cur).unwrap_or(0);
            let next = if back { (i + vals.len() - 1) % vals.len() } else { (i + 1) % vals.len() };
            vals[next].to_string()
        };
        if has("dialog.select.submit") || matches!(key.code, KeyCode::Left | KeyCode::Right) {
            let back = key.code == KeyCode::Left;
            let enter = has("dialog.select.submit");
            if let (Some(row), Some(p)) = (rows.get(selected), self.permissions.clone()) {
                match row {
                    PermRow::Mode => {
                        // Full access is one more Enter away, and never what an arrow wraps round to.
                        let modes = ["manual", "accept-edits", "auto", "full-access"];
                        let at = modes.iter().position(|m| *m == p.mode).unwrap_or(0);
                        let next = match (back, at) {
                            (true, at) => modes[at.saturating_sub(1)],
                            (false, 3) if enter => modes[0],
                            (false, at) => modes[(at + 1).min(3)],
                        };
                        let asked = enter && confirm.as_deref() == Some("full-access");
                        self.dialog = Some(Dialog::Permissions { selected, confirm: None });
                        if next == p.mode {
                            return Vec::new();
                        }
                        if next == "full-access" && !asked {
                            self.dialog = Some(Dialog::Permissions { selected, confirm: Some(next.into()) });
                            return Vec::new();
                        }
                        return self.set_permission(format!("mode {next}"));
                    }
                    PermRow::OutsideRead => {
                        let next = cycle(&p.outside_read, &["allow", "ask", "deny"], back);
                        self.dialog = Some(Dialog::Permissions { selected, confirm: None });
                        return self.set_permission(format!("outside read {next}"));
                    }
                    PermRow::OutsideWrite => {
                        let next = cycle(&p.outside_write, &["allow", "ask", "deny"], back);
                        self.dialog = Some(Dialog::Permissions { selected, confirm: None });
                        return self.set_permission(format!("outside write {next}"));
                    }
                    PermRow::AddDir if has("dialog.select.submit") => {
                        self.dialog = Some(Dialog::Input { title: "Add extra directory".into(), text: Editor::default(), purpose: Purpose::PermissionDir });
                        return Vec::new();
                    }
                    PermRow::RevokeAll if has("dialog.select.submit") => {
                        if confirm.as_deref() == Some("all") {
                            self.dialog = Some(Dialog::Permissions { selected: 0, confirm: None });
                            return self.set_permission("revoke all".into());
                        }
                        self.dialog = Some(Dialog::Permissions { selected, confirm: Some("all".into()) });
                        return Vec::new();
                    }
                    _ => {}
                }
            }
            self.dialog = Some(Dialog::Permissions { selected, confirm });
            return Vec::new();
        }
        if matches!(key.code, KeyCode::Char('d') | KeyCode::Delete) {
            if let Some(row) = rows.get(selected) {
                match row {
                    PermRow::ExtraDir(path) => {
                        let path = path.clone();
                        self.dialog = Some(Dialog::Permissions { selected, confirm: None });
                        return self.set_permission(format!("dir remove {path}"));
                    }
                    PermRow::Allow(pat) => {
                        let pat = pat.clone();
                        self.dialog = Some(Dialog::Permissions { selected, confirm: None });
                        return self.set_permission(format!("revoke {pat}"));
                    }
                    PermRow::RevokeAll => {
                        if confirm.as_deref() == Some("all") {
                            self.dialog = Some(Dialog::Permissions { selected: 0, confirm: None });
                            return self.set_permission("revoke all".into());
                        }
                        confirm = Some("all".into());
                    }
                    _ => {}
                }
            }
        } else if has("dialog.select.prev") && n > 0 {
            selected = (selected + n - 1) % n;
            confirm = None;
        } else if has("dialog.select.next") && n > 0 {
            selected = (selected + 1) % n;
            confirm = None;
        } else if has("dialog.select.home") {
            selected = 0;
            confirm = None;
        } else if has("dialog.select.end") {
            selected = n.saturating_sub(1);
            confirm = None;
        }
        self.dialog = Some(Dialog::Permissions { selected, confirm });
        Vec::new()
    }

    /// OpenCode `component/prompt/index.tsx`: up first moves through the input's rows; on the top row it goes to
    /// the start; only from the start does it recall the previous prompt. Down mirrors it at the end.
    fn history_move(&mut self, direction: isize) {
        let w = self.input_cols.max(1);
        let moved = if direction < 0 { self.editor.up(w, false) } else { self.editor.down(w, false) };
        if moved {
            return;
        }
        let edge = if direction < 0 { 0 } else { self.editor.text().len() };
        if self.editor.cursor() != edge {
            if direction < 0 {
                self.editor.buffer_home(false);
            } else {
                self.editor.buffer_end(false);
            }
            return;
        }
        self.recall(direction);
    }

    fn recall(&mut self, direction: isize) {
        if let Some((text, recalled)) = self.history.step(direction, self.editor.text()) {
            if recalled {
                self.restore(&text);
            } else {
                self.editor.set(&text);
            }
            self.history.shown(self.editor.text());
            if direction < 0 {
                self.editor.buffer_home(false);
            }
        }
    }

    /// Immediate interrupt (Ctrl+C or command palette): interrupts a running turn or cancels compaction on one press.
    /// Returns `None` when nothing is running so shared keys (Ctrl+C) fall through to `prompt.clear` / `app.exit`.
    fn interrupt_now(&mut self) -> Option<Vec<Action>> {
        let id = self.session.clone()?;
        // A `!` command: Esc stops it.
        if self.shell_running.as_deref() == Some(id.as_str()) {
            self.armed = None;
            self.exit_armed = None;
            return Some(vec![Action::StopShell { session: id }]);
        }
        if self.compacting() || self.compaction_queued() {
            if self.cancelling_compaction.as_deref() == Some(id.as_str()) {
                return Some(Vec::new());
            }
            self.cancelling_compaction = Some(id.clone());
            self.armed = None;
            self.exit_armed = None;
            // The compaction's own cancel, as Esc sends it: it never stops the turn, and a failure clears the flag.
            return Some(vec![Action::CancelCompaction { session: id }]);
        }
        if !matches!(self.status(), Some(SessionStatus::Running | SessionStatus::Waiting)) {
            return None;
        }
        self.armed = None;
        self.exit_armed = None;
        Some(vec![Action::Interrupt { session: id }])
    }

    /// Open sessions in this TUI that still have a turn or compaction running.
    pub fn running_sessions(&self) -> usize {
        self.store
            .sessions
            .iter()
            .filter(|(id, s)| {
                (self.tabs.open.contains(id) || self.session.as_deref() == Some(id.as_str()))
                    && (matches!(s.summary.status, SessionStatus::Running | SessionStatus::Waiting)
                        || s.is_compacting()
                        || s.compaction_queued)
            })
            .count()
    }

    /// Plain-text notice printed after leaving the terminal when quitting while a turn still runs on the server.
    pub fn exit_running_notice(&self) -> Option<String> {
        let n = self.running_sessions();
        if n == 0 {
            return None;
        }
        if n == 1 {
            Some("Note: 1 turn is still running on the engine server (reopen `lykos` to watch or stop it).".into())
        } else {
            Some(format!("Note: {n} turns are still running on the engine server (reopen `lykos` to watch or stop them)."))
        }
    }

    fn escape(&mut self, now: Instant) -> Vec<Action> {
        let Some(id) = self.session.clone() else { return self.escape_idle(now) };
        if self.compacting() || self.compaction_queued() {
            if self.cancelling_compaction.as_deref() == Some(id.as_str()) {
                return Vec::new();
            }
            self.cancelling_compaction = Some(id.clone());
            self.armed = None;
            return vec![Action::CancelCompaction { session: id }];
        }
        // A `!` command: one Esc stops it.
        if self.shell_running.as_deref() == Some(id.as_str()) {
            self.armed = None;
            return vec![Action::StopShell { session: id }];
        }
        if !matches!(self.status(), Some(SessionStatus::Running | SessionStatus::Waiting)) {
            return self.escape_idle(now);
        }
        if self.armed.is_some_and(|at| now.duration_since(at) < INTERRUPT_WINDOW) {
            self.armed = None;
            return vec![Action::Interrupt { session: id }];
        }
        self.armed = Some(now);
        Vec::new()
    }

    /// Claude Code's Esc twice with no turn running: a typed prompt is cleared (kept in history, so `up` brings it
    /// back), and an empty one opens `/rewind` on a session that has a prompt to go back to.
    fn escape_idle(&mut self, now: Instant) -> Vec<Action> {
        let typed = !self.editor.is_empty();
        let rewindable = self.status() == Some(SessionStatus::Idle) && self.current().is_some_and(|s| s.items.iter().any(|it| matches!(it, Item::User(_))));
        if !typed && !rewindable {
            self.armed = None;
            return Vec::new();
        }
        if self.armed.is_some_and(|at| now.duration_since(at) < ESC_TWICE_WINDOW) {
            self.armed = None;
            if typed {
                let text = self.editor.expanded();
                self.keep_images(text.trim());
                self.history.append(text.trim());
                self.editor.reset();
                self.menu = None;
                return Vec::new();
            }
            return self.command("/rewind".into());
        }
        self.armed = Some(now);
        self.toast(ToastKind::Info, if typed { "Esc again to clear" } else { "Esc again to rewind" }.into());
        Vec::new()
    }

    /// Takes the prompt out of the box, recording it in history, together with any clipboard images still in it.
    fn take_prompt(&mut self) -> Option<(String, Vec<PastedImage>)> {
        let images = self.editor.inline_images();
        let text = self.editor.expanded().trim().to_string();
        if text.is_empty() {
            return None;
        }
        self.keep_images(&text);
        self.history.append(&text);
        self.editor.reset();
        self.menu = None;
        self.notice = None;
        self.scroll = 0;
        Some((text, images))
    }

    /// Enter: a command of the prompt's own runs; otherwise the prompt goes now, steering a running turn.
    fn submit(&mut self) -> Vec<Action> {
        self.draft_gen += 1;
        let typed = self.editor.expanded();
        let trimmed = typed.trim();
        if let Some(local) = menu::local(trimmed).filter(|l| *l != Local::Btw).or_else(|| menu::bare(trimmed)) {
            self.editor.reset();
            return self.run_local(local);
        }
        if trimmed == "/btw" || trimmed.starts_with("/btw ") || trimmed.starts_with("/btw\n") {
            return self.ask_aside();
        }
        if self.shell_mode() {
            return self.run_shell();
        }
        let Some((text, images)) = self.take_prompt() else {
            if let Some((old_id, ledger_id, cwd)) = self.resumable_lost() {
                if !self.starting && self.link == Link::Ready {
                    self.starting = true;
                    self.opening = true;
                    return vec![Action::Call {
                        method: "session.start",
                        params: json!({ "cwd": cwd, "origin": "tui", "resume": ledger_id }),
                        then: Then::Started { replaces: Some(old_id) },
                    }];
                }
            }
            return Vec::new();
        };
        if self.status() == Some(SessionStatus::Closed) {
            self.leave();
        }
        if let Some(out) = self.slash_here(&text) {
            return out;
        }
        // A command's answer comes back as a report: it shows here only while this is what was asked.
        self.expect_report(&text);
        if let (Some(id), Some(SessionStatus::Idle | SessionStatus::Running | SessionStatus::Waiting)) = (self.session.clone(), self.status()) {
            // A `!` command still running holds the prompt, so the command's output goes with it.
            // With no turn to steer, a queued `!` command goes first: it may wait for another tab's.
            let behind = self.status() == Some(SessionStatus::Idle) && self.queue_here().iter().any(|q| shell_command(q).is_some());
            if self.link == Link::Ready && !self.compacting() && !behind && self.shell_running.as_deref() != Some(id.as_str()) {
                return vec![Action::Prompt { session: id, text, images }];
            }
        }
        self.enqueue(text, images);
        self.flush()
    }

    /// Queues a prompt for the session shown now (or for the one about to start).
    fn enqueue(&mut self, text: String, images: Vec<PastedImage>) {
        self.queue_for(self.session.clone().filter(|_| self.status() != Some(SessionStatus::Closed)));
        self.queue.push(text);
        self.queue_images.push(images);
    }

    /// <leader>return: the prompt waits for the turn to end, then goes as the next one.
    fn submit_queued(&mut self) -> Vec<Action> {
        let Some((text, images)) = self.take_prompt() else {
            if let Some((old_id, ledger_id, cwd)) = self.resumable_lost() {
                if !self.starting && self.link == Link::Ready {
                    self.starting = true;
                    self.opening = true;
                    return vec![Action::Call {
                        method: "session.start",
                        params: json!({ "cwd": cwd, "origin": "tui", "resume": ledger_id }),
                        then: Then::Started { replaces: Some(old_id) },
                    }];
                }
            }
            return Vec::new();
        };
        // As Enter does: a session that closed takes no more prompts, and the next one starts a new session.
        if self.status() == Some(SessionStatus::Closed) {
            self.leave();
        }
        if let Some(out) = self.slash_here(&text) {
            return out;
        }
        self.enqueue(text, images);
        self.flush()
    }

    /// The project memory file `/memory` opens: existing `AGENTS.md` or `CLAUDE.md`, defaulting to `AGENTS.md`.
    /// A link in a reply: the web and mail in the browser, a file of the workspace in the editor. Any other is named.
    fn open_link(&mut self, url: String) -> Vec<Action> {
        let lower = url.to_ascii_lowercase();
        if ["https://", "http://", "mailto:"].iter().any(|s| lower.starts_with(s)) {
            return vec![Action::OpenUrl(url)];
        }
        match self.linked_file(&url) {
            Some(path) => vec![Action::OpenFile(path)],
            None => {
                self.toast(ToastKind::Info, format!("Not a file of this workspace: {url}"));
                Vec::new()
            }
        }
    }

    /// The workspace's file `link` names, whatever line it adds (`src/a.rs:12`, `src/a.rs#L12`).
    fn linked_file(&self, link: &str) -> Option<std::path::PathBuf> {
        let link = link.strip_prefix("file://").unwrap_or(link);
        // `file:///C:/x` has a slash before the drive.
        let link = link.strip_prefix('/').filter(|l| l.as_bytes().get(1) == Some(&b':')).unwrap_or(link);
        let link = link.split('#').next().unwrap_or(link).replace("%20", " ");
        let named = link.trim_end_matches(|c: char| c.is_ascii_digit() || c == ':');
        let dir = std::path::PathBuf::from(self.work_dir());
        let root = dir.canonicalize().ok()?;
        let inside = |l: &str| Some(dir.join(l)).filter(|p| p.canonicalize().is_ok_and(|p| p.is_file() && p.starts_with(&root)));
        inside(&link).or_else(|| inside(named))
    }

    fn memory_file(&self) -> std::path::PathBuf {
        let dir = std::path::PathBuf::from(self.work_dir());
        for name in ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] {
            let p = dir.join(name);
            if p.is_file() {
                return p;
            }
        }
        dir.join("AGENTS.md")
    }

    /// A slash command that runs here and never goes to a session: `/login` opens its popup, and with no session open
    /// none starts for a command. A skill, `/init`, or a filesystem path like `/usr/bin` is a prompt and goes as one.
    fn slash_here(&mut self, text: &str) -> Option<Vec<Action>> {
        // As OpenCode's prompt takes them.
        if matches!(text, "/exit" | "/quit" | "exit" | "quit" | ":q") {
            return Some(vec![Action::Quit]);
        }
        if !text.starts_with('/') {
            return None;
        }
        let first = text.split_whitespace().next().unwrap_or(text);
        let word = &first[1..];
        if !menu::is_command_word(word) {
            return None;
        }
        if text.starts_with("/skill:") || first.eq_ignore_ascii_case("/init") {
            return None;
        }
        if let Some(provider) = text.strip_prefix("/login ").map(str::trim).filter(|p| !p.is_empty() && !p.contains(char::is_whitespace)) {
            return Some(self.login_command(provider));
        }
        self.session.is_none().then(|| self.without_session(text))
    }

    /// `!` shell mode (Claude Code's bash mode, OpenCode's shell mode): the prompt starts with `!`.
    pub fn shell_mode(&self) -> bool {
        self.editor.text().starts_with('!')
    }

    /// Runs the `!` line in the open session, once it is idle; its output shows as a shell call and goes with the next message.
    fn run_shell(&mut self) -> Vec<Action> {
        let typed = self.editor.expanded();
        let command = typed.trim()[1..].trim().to_string();
        if command.is_empty() {
            self.toast(ToastKind::Info, "Type a command after !".into());
            return Vec::new();
        }
        let Some(session) = self.session.clone().filter(|_| matches!(self.status(), Some(s) if s != SessionStatus::Starting && s != SessionStatus::Closed)) else {
            self.toast(ToastKind::Info, "No conversation yet: send a message first".into());
            return Vec::new();
        };
        let line = format!("!{command}");
        self.history.append(&line);
        self.editor.reset();
        self.menu = None;
        self.scroll = 0;
        // Claude Code: typed while the session works, it waits for the turn to end, in order with the queued prompts.
        if self.link != Link::Ready || self.status() != Some(SessionStatus::Idle) || self.compacting() || self.shell_running.is_some() || !self.queue_here().is_empty() {
            self.enqueue(line, Vec::new());
            return self.flush();
        }
        self.shell_running = Some(session.clone());
        vec![Action::Shell { session, command }]
    }

    /// A `!` command ended. Its output came as the shell call's own events; only a failure to run it is said here.
    /// A prompt typed while it ran was queued; it goes now, with the command's output.
    pub fn on_shell(&mut self, session: &str, result: Result<(), String>) -> Vec<Action> {
        if self.shell_running.as_deref() == Some(session) {
            self.shell_running = None;
        }
        if let Err(e) = result {
            self.toast(ToastKind::Error, format!("! failed: {e}"));
        }
        self.flush()
    }

    /// `/recap`: a recap of the open session now, focused or not.
    fn ask_recap(&mut self) -> Vec<Action> {
        let Some(session) = self.session.clone().filter(|_| matches!(self.status(), Some(s) if s != SessionStatus::Starting && s != SessionStatus::Closed)) else {
            self.toast(ToastKind::Info, "No conversation yet: send a message first".into());
            return Vec::new();
        };
        if !self.current().is_some_and(|s| s.items.iter().any(|it| matches!(it, Item::User(_) | Item::Followup(_)))) {
            self.toast(ToastKind::Info, "Nothing to recap yet".into());
            return Vec::new();
        }
        self.toast(ToastKind::Info, "Writing a recap…".into());
        vec![Action::Recap { session, away: false }]
    }

    /// The terminal gained or lost focus. Losing it starts the 5 minutes a recap waits for; coming back drops a recap
    /// still on its way (`useAwaySummary.ts`).
    pub fn focus_changed(&mut self, focused: bool, now: Instant) {
        self.terminal_focused = focused;
        if focused {
            self.blurred_since = None;
        } else if self.blurred_since.is_none() {
            self.blurred_since = Some(now);
            self.recap_asked = false;
        }
    }

    /// When the main loop must wake to ask for a recap, if one may be asked this time away.
    /// When the away recap is due, or `None` while there is nothing to recap: the main loop sleeps until this, so a
    /// time already past must always lead `poll_recap` to ask, or the loop would wake again at once.
    pub fn recap_due(&self) -> Option<Instant> {
        let away = self.blurred_since?;
        if !self.prefs.recap || self.recap_asked {
            return None;
        }
        let s = self.current()?;
        if s.summary.status != SessionStatus::Idle || s.replaying {
            return None;
        }
        if !s.items.iter().any(|it| matches!(it, Item::User(_) | Item::Followup(_))) || s.recapped_since_user() {
            return None;
        }
        Some(away + RECAP_AFTER)
    }

    /// The away recap: 5 minutes unfocused, the session idle, written to, and not recapped since the user last wrote.
    /// A running turn holds it until the turn ends, while the user is still away.
    pub fn poll_recap(&mut self, now: Instant) -> Vec<Action> {
        if self.recap_due().is_none_or(|due| now < due) {
            return Vec::new();
        }
        let Some(id) = self.session.clone() else { return Vec::new() };
        self.recap_asked = true;
        vec![Action::Recap { session: id, away: true }]
    }

    /// A recap came back: to the session's transcript, unless it was an away recap and the user is already back.
    pub fn on_recap(&mut self, session: String, away: bool, answer: Result<String, String>) {
        match answer {
            Ok(text) if !text.trim().is_empty() => {
                if away && self.terminal_focused {
                    return;
                }
                if let Some(s) = self.store.sessions.get_mut(&session) {
                    s.push_recap(text);
                }
            }
            Ok(_) => {}
            Err(e) if !away => self.toast(ToastKind::Error, format!("Recap failed: {e}")),
            Err(_) => {}
        }
    }

    /// btw.tsx: a session must be open; the question is what follows `/btw`.
    fn ask_aside(&mut self) -> Vec<Action> {
        let question = self.editor.expanded().trim()["/btw".len()..].trim().to_string();
        if question.is_empty() {
            return self.run_local(Local::Btw);
        }
        let Some(session) = self.session.clone().filter(|_| matches!(self.status(), Some(s) if s != SessionStatus::Starting && s != SessionStatus::Closed)) else {
            self.toast(ToastKind::Info, "No conversation yet: send a message first".into());
            return Vec::new();
        };
        self.history.append(&format!("/btw {question}"));
        self.editor.reset();
        self.menu = None;
        self.asides += 1;
        vec![Action::Aside { session, text: question }]
    }
}

/// A list dialog's movement and search keys: up and down wrap, pages stop at the ends, and typing (with `query`)
/// searches from the top.
pub(crate) fn select(key: &KeyEvent, ids: &[&str], query: Option<&mut String>, selected: &mut usize, n: usize, page: usize) {
    let has = |id: &str| ids.contains(&id);
    if has("dialog.select.prev") {
        *selected = if n == 0 { 0 } else { (*selected + n - 1) % n };
    } else if has("dialog.select.next") {
        *selected = if n == 0 { 0 } else { (*selected + 1) % n };
    } else if has("dialog.select.page_up") {
        *selected = selected.saturating_sub(page);
    } else if has("dialog.select.page_down") {
        *selected = (*selected + page).min(n.saturating_sub(1));
    } else if let Some(query) = query {
        if key.code == KeyCode::Backspace {
            query.pop();
            *selected = 0;
        } else if let KeyCode::Char(c) = key.code {
            if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) {
                query.push(c);
                *selected = 0;
            }
        }
    }
}

/// Today's UTC date as `YYYY-MM-DD` (Howard Hinnant's `civil_from_days`).
/// How the session list and the tab name a delegated session's owner (P5 #51): `MCP` or `lykos run`.
pub(crate) fn owner_label(origin: &str) -> Option<&'static str> {
    match origin {
        "mcp" => Some("MCP"),
        "run" => Some("lykos run"),
        _ => None,
    }
}

/// Two spellings of one directory: `\\` and `/` alike, a trailing separator or none, and on Windows any case. The
/// server resolves a session's directory, so it may not be spelled as the TUI was given it. Allocates nothing.
pub fn same_dir(a: &str, b: &str) -> bool {
    // A backslash separates only on Windows: elsewhere it is a character a directory's name may hold.
    let seps: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    let trim = |s: &str| s.trim_end_matches(seps).len();
    let (a, b) = (&a[..trim(a)], &b[..trim(b)]);
    let norm = |c: char| {
        if cfg!(windows) {
            (if c == '\\' { '/' } else { c }).to_ascii_lowercase()
        } else {
            c
        }
    };
    a.chars().map(norm).eq(b.chars().map(norm))
}

/// A dialog's text field holding `text`, the cursor at its end.
fn field(text: &str) -> Editor {
    let mut e = Editor::default();
    e.set(text);
    e
}

fn dialog_selected(d: &Dialog) -> Option<usize> {
    match d {
        Dialog::Queue { selected }
        | Dialog::Stash { selected }
        | Dialog::Message { selected, .. }
        | Dialog::Palette { selected, .. }
        | Dialog::Skills { selected, .. }
        | Dialog::Sessions { selected, .. }
        | Dialog::Timeline { selected, .. }
        | Dialog::Worktrees { selected, .. }
        | Dialog::Permissions { selected, .. }
        | Dialog::Accounts { selected, .. }
        | Dialog::ModelPicker { selected, .. }
        | Dialog::List { selected, .. } => Some(*selected),
        Dialog::Provider(f) => Some(f.focus),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lykos_client::{CommandInfo, SessionSummary};

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    /// The newest toast's text.
    fn said(app: &App) -> Option<&str> {
        app.toasts.last().map(|t| t.text.as_str())
    }

    fn ctrl(ch: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(ch), KeyModifiers::CONTROL)
    }

    fn press(app: &mut App, k: KeyEvent) -> Vec<Action> {
        app.on_key(k, Instant::now(), 10)
    }

    fn status(app: &mut App, seq: u64, status: SessionStatus) -> Vec<Action> {
        let summary = SessionSummary {
            id: "s1".into(),
            cwd: "/w".into(),
            status,
            model: "m1".into(),
            title: None,
            started_at: "2026-11-23T00:00:00Z".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        app.on_event(&Event { event: "session.status".into(), session: "s1".into(), seq, from: None, data: EventData::SessionStatus { session: summary } })
    }

    fn typed(app: &mut App, text: &str) {
        for ch in text.chars() {
            press(app, key(KeyCode::Char(ch)));
        }
    }

    fn idle() -> App {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        status(&mut app, 1, SessionStatus::Idle);
        app
    }

    #[test]
    fn the_first_prompt_starts_a_session_and_waits_for_it_to_be_idle() {
        let mut app = App::new("/w".into());
        typed(&mut app, "hello");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "not connected yet: queued");
        // The project's permission mode is read for the badge.
        let mode = Action::Call { method: "permissions.get", params: json!({ "cwd": "/w" }), then: Then::Mode("/w".into()) };
        assert_eq!(app.connected(), vec![Action::Start { model: None }, mode]);
        assert_eq!(app.started("s1".into()), vec![], "starting: still queued");
        assert_eq!(status(&mut app, 1, SessionStatus::Starting), vec![]);
        // OpenCode: the prompt shows as sent at once, not a word that the session is starting.
        let s: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(s.contains("hello") && !s.contains("starting the session") && !s.contains("queued:"), "{s}");
        assert!(app.running(), "the footer's spinner says it is starting");
        assert_eq!(status(&mut app, 2, SessionStatus::Idle), vec![Action::Prompt { session: "s1".into(), text: "hello".into(), images: Vec::new() }]);
        assert!(app.queue.is_empty());
    }

    #[test]
    fn esc_twice_within_the_window_interrupts_and_once_only_arms() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        let t = Instant::now();
        assert_eq!(app.on_key(key(KeyCode::Esc), t, 10), vec![]);
        assert!(app.armed.is_some());
        app.on_tick(t + INTERRUPT_WINDOW);
        assert!(app.armed.is_none(), "the arm lapses after 5 s");
        app.on_key(key(KeyCode::Esc), t + INTERRUPT_WINDOW, 10);
        let again = app.on_key(key(KeyCode::Esc), t + INTERRUPT_WINDOW + Duration::from_secs(1), 10);
        assert_eq!(again, vec![Action::Interrupt { session: "s1".into() }]);
    }

    #[test]
    fn esc_does_nothing_when_nothing_runs() {
        let mut app = idle();
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![]);
        assert!(app.armed.is_none());
    }

    #[test]
    fn ctrl_c_copies_a_selection_clears_the_prompt_then_quits() {
        let mut app = App::new("/w".into());
        typed(&mut app, "abc");
        press(&mut app, KeyEvent::new(KeyCode::Left, KeyModifiers::SHIFT));
        assert_eq!(press(&mut app, ctrl('c')), vec![Action::Copy("c".into())]);
        assert_eq!(app.toasts.last().map(|t| (t.kind, t.text.as_str())), Some((ToastKind::Success, "Copied to clipboard")));
        assert_eq!(press(&mut app, ctrl('c')), vec![]);
        assert_eq!(app.editor.text(), "");
        assert_eq!(press(&mut app, ctrl('c')), vec![], "the first press on an empty prompt only asks");
        assert_eq!(app.toasts.last().map(|t| t.text.as_str()), Some("Press ctrl+c again to exit"));
        assert_eq!(press(&mut app, ctrl('c')), vec![Action::Quit]);
        // Past the window the question is asked again.
        let mut app = App::new("/w".into());
        let t0 = Instant::now();
        assert!(app.on_key(ctrl('c'), t0, 10).is_empty());
        app.on_tick(t0 + EXIT_WINDOW);
        assert!(app.on_key(ctrl('c'), t0 + EXIT_WINDOW, 10).is_empty());
        app.on_tick(t0 + TOAST_TIME + EXIT_WINDOW);
        assert!(app.toasts.is_empty(), "a toast goes when its time is up");
    }

    #[cfg(windows)]
    #[test]
    fn ctrl_a_selects_the_whole_input_on_windows() {
        let mut app = App::new("/w".into());
        typed(&mut app, "one two");
        press(&mut app, ctrl('a'));
        press(&mut app, key(KeyCode::Backspace));
        assert_eq!(app.editor.text(), "");
    }

    #[test]
    fn editing_keys_follow_opencode() {
        let mut app = App::new("/w".into());
        typed(&mut app, "aé漢");
        press(&mut app, key(KeyCode::Left));
        press(&mut app, key(KeyCode::Backspace));
        assert_eq!(app.editor.text(), "a漢");
        press(&mut app, KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT));
        assert_eq!(app.editor.text(), "a\n漢");
        // On Windows ctrl+a selects all (#58 item 7), so home is the line's start there.
        press(&mut app, if cfg!(windows) { key(KeyCode::Home) } else { ctrl('a') });
        press(&mut app, ctrl('k'));
        assert_eq!(app.editor.text(), "a\n", "the line's start, then ctrl+k deletes to its end");
        // The old TUI's ctrl+z undoes on Windows; elsewhere it suspends, as OpenCode's does.
        press(&mut app, if cfg!(windows) { ctrl('z') } else { ctrl('-') });
        assert_eq!(app.editor.text(), "a\n漢", "undo");
        press(&mut app, ctrl('y'));
        assert_eq!(app.editor.text(), "a\n");
        typed(&mut app, "one two");
        press(&mut app, ctrl('w'));
        assert_eq!(app.editor.text(), "a\none ");
        press(&mut app, KeyEvent::new(KeyCode::Char('A'), KeyModifiers::CONTROL | KeyModifiers::SHIFT));
        assert_eq!(app.editor.copy().as_deref(), Some("one "), "ctrl+shift+a selects to the line's start");
    }

    #[test]
    fn altgr_types() {
        let mut app = App::new("/w".into());
        press(&mut app, KeyEvent::new(KeyCode::Char('@'), KeyModifiers::CONTROL | KeyModifiers::ALT));
        assert_eq!(app.editor.text(), "@");
    }

    #[test]
    fn a_failed_start_puts_the_prompt_back() {
        let mut app = App::new("/w".into());
        app.connected();
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Start { model: None }]);
        app.start_failed("untrusted workspace: /w".into());
        assert_eq!(app.editor.text(), "hi");
        assert!(app.queue.is_empty());
        assert!(matches!(&app.dialog, Some(Dialog::Trust { cwd }) if cwd == "/w"));
        assert!(app.toasts.is_empty(), "the question says it, not the server's own words");
    }

    #[test]
    fn a_failed_prompt_puts_its_text_back_ahead_of_what_was_typed_since() {
        let mut app = idle();
        typed(&mut app, "first");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Prompt { session: "s1".into(), text: "first".into(), images: Vec::new() }]);
        typed(&mut app, "second");
        app.prompt_failed("s1", "Closed".into(), "first", Vec::new());
        assert_eq!(app.editor.text(), "first\nsecond");
    }

    #[test]
    fn a_prompt_after_the_session_closed_starts_a_new_one() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Closed);
        typed(&mut app, "again");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Start { model: None }]);
        assert!(app.session.is_none());
        assert_eq!(app.started("s2".into()), vec![]);
    }

    fn request(app: &mut App, seq: u64, kind: &str, title: &str, options: &[(&str, &str)]) {
        let options = options.iter().map(|(v, l)| lykos_client::RequestOption { value: (*v).into(), label: (*l).into(), note: None }).collect();
        let request = lykos_client::RequestData { request_id: format!("r{seq}"), kind: kind.into(), title: title.into(), detail: "ls".into(), body: None, patch: None, options, assumption: None, secret: false };
        app.on_event(&Event { event: "request".into(), session: "s1".into(), seq, from: None, data: EventData::Request { request } });
    }

    fn answer(id: &str, a: &str) -> Vec<Action> {
        vec![Action::Answer { session: "s1".into(), request_id: id.into(), answer: a.into() }]
    }

    /// A key that answers, then the request back as if the answer had not arrived.
    fn press_back(app: &mut App, k: KeyEvent) -> Vec<Action> {
        let out = press(app, k);
        app.answer_failed("s1", "r3", "lost".into());
        out
    }

    #[test]
    fn an_answered_request_goes_at_once_and_comes_back_if_the_answer_is_lost() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        request(&mut app, 3, "approval", "bash: run ls", &[("y", "Allow once"), ("n", "Deny")]);
        request(&mut app, 4, "approval", "bash: run pwd", &[("y", "Allow once"), ("n", "Deny")]);
        assert_eq!(press(&mut app, key(KeyCode::Char('y'))), answer("r3", "y"));
        assert_eq!(app.request().map(|r| r.request_id.as_str()), Some("r4"), "the next one shows without waiting for the server");
        app.answer_failed("s1", "r3", "the pipe closed".into());
        assert_eq!(app.request().map(|r| r.request_id.as_str()), Some("r3"));
        assert_eq!(said(&app), Some("the pipe closed"));
    }

    #[test]
    fn a_request_that_comes_mid_sentence_takes_no_key_until_the_typing_pauses() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        let t = Instant::now();
        app.on_key(key(KeyCode::Char('o')), t, 10);
        app.on_event_at(
            &Event {
                event: "request".into(),
                session: "s1".into(),
                seq: 3,
                from: None,
                data: EventData::Request {
                    request: lykos_client::RequestData { request_id: "r3".into(), kind: "approval".into(), title: "bash: rm".into(), detail: "rm".into(), body: None, patch: None, options: vec![lykos_client::RequestOption { value: "y".into(), label: "Allow".into(), note: None }], assumption: None, secret: false },
                },
            },
            t + Duration::from_millis(100),
        );
        assert_eq!(app.on_key(key(KeyCode::Char('y')), t + Duration::from_millis(300), 10), vec![]);
        assert_eq!(app.on_key(key(KeyCode::Enter), t + Duration::from_millis(700), 10), vec![], "each key holds it on");
        assert_eq!(app.editor.text(), "oy", "the letters go where they were meant");
        assert_eq!(app.on_key(key(KeyCode::Char('y')), t + Duration::from_millis(1300), 10), answer("r3", "y"));
    }

    #[test]
    fn each_tab_keeps_its_own_unsent_prompt() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Idle);
        app.started("s2".into());
        status_of(&mut app, "s2", 1, SessionStatus::Idle);
        typed(&mut app, "for s2");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "");
        typed(&mut app, "for s1");
        app.activate("s2".into());
        assert_eq!(app.editor.text(), "for s2");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "for s1");
    }

    #[test]
    fn a_background_tab_that_waits_says_so() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        app.started("s2".into());
        status_of(&mut app, "s2", 1, SessionStatus::Idle);
        request(&mut app, 3, "approval", "bash: run ls", &[("y", "Allow once")]);
        assert_eq!(said(&app), Some("Another tab needs an approval"));
    }

    #[test]
    fn a_question_answers_by_number_by_row_or_by_typing() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        typed(&mut app, "draft");
        request(&mut app, 3, "question", "which?", &[("1", "a"), ("2", "b")]);
        app.grace = None;
        assert_eq!(press_back(&mut app, key(KeyCode::Char('2'))), answer("r3", "2"));
        assert_eq!(press(&mut app, key(KeyCode::Char('x'))), vec![], "a letter on an option row does nothing");
        press(&mut app, key(KeyCode::Down));
        assert_eq!(press_back(&mut app, key(KeyCode::Enter)), answer("r3", "2"), "enter picks the row moved to");
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.req.selected, 2, "up from the first row wraps to \"Type your own answer\"");
        typed(&mut app, "mine");
        assert!(app.req.editing);
        assert_eq!(app.editor.text(), "mine", "the draft prompt steps aside while the answer is typed");
        assert_eq!(press_back(&mut app, key(KeyCode::Enter)), answer("r3", "mine"));
        assert_eq!(app.editor.text(), "draft", "and comes back once it is sent");
        press(&mut app, key(KeyCode::Char('3')));
        assert!(app.req.editing, "the custom row's number starts typing");
        press(&mut app, key(KeyCode::Esc));
        assert!(!app.req.editing);
        assert_eq!(app.editor.text(), "draft");
        assert_eq!(press_back(&mut app, key(KeyCode::Esc)), answer("r3", ""), "dismissed: the question's assumption");
    }

    #[test]
    fn a_free_text_question_takes_what_is_typed() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        request(&mut app, 3, "question", "why?", &[]);
        typed(&mut app, "because");
        assert_eq!(press_back(&mut app, key(KeyCode::Enter)), answer("r3", "because"));
        assert_eq!(press_back(&mut app, key(KeyCode::Esc)), answer("r3", ""));
    }

    #[test]
    fn an_approval_moves_confirms_rejects_and_goes_full_screen() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        request(&mut app, 3, "approval", "bash: run ls", &[("y", "Allow once"), ("a", "Always"), ("f", "Folder"), ("n", "Deny")]);
        assert_eq!(press_back(&mut app, key(KeyCode::Enter)), answer("r3", "y"));
        press(&mut app, key(KeyCode::Right));
        press(&mut app, key(KeyCode::Char('l')));
        assert_eq!(press_back(&mut app, key(KeyCode::Enter)), answer("r3", "f"));
        press(&mut app, key(KeyCode::Left));
        assert_eq!(app.req.selected, 3, "left from the first option wraps");
        assert_eq!(press_back(&mut app, key(KeyCode::Char('a'))), answer("r3", "a"), "the gate's letters answer directly");
        assert_eq!(press(&mut app, key(KeyCode::Char('z'))), vec![], "any other letter does nothing");
        assert_eq!(app.editor.text(), "");
        press(&mut app, ctrl('f'));
        assert!(app.req.expanded);
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![], "esc leaves full screen first");
        assert!(!app.req.expanded);
        assert_eq!(press_back(&mut app, key(KeyCode::Esc)), answer("r3", "n"));
    }

    #[test]
    fn the_prompt_starts_over_for_the_next_request() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        request(&mut app, 3, "approval", "bash: run ls", &[("y", "Allow once"), ("n", "Deny")]);
        press(&mut app, key(KeyCode::Right));
        assert_eq!(app.request_ui().selected, 1);
        app.store.sessions.get_mut("s1").unwrap().requests.clear();
        request(&mut app, 4, "approval", "bash: run pwd", &[("y", "Allow once"), ("n", "Deny")]);
        assert_eq!(app.request_ui().selected, 0);
    }

    fn status_of(app: &mut App, id: &str, seq: u64, status: SessionStatus) -> Vec<Action> {
        let summary = SessionSummary {
            id: id.into(),
            cwd: "/w".into(),
            status,
            model: "m1".into(),
            title: None,
            started_at: "2026-11-23T00:00:00Z".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        app.on_event(&Event { event: "session.status".into(), session: id.into(), seq, from: None, data: EventData::SessionStatus { session: summary } })
    }

    #[test]
    fn a_prompt_queued_in_one_tab_goes_to_that_session_after_switching_tabs() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "for s1");
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.queue, ["for s1"]);
        app.started("s2".into());
        assert_eq!(status_of(&mut app, "s2", 1, SessionStatus::Idle), vec![], "the shown tab never takes another's queue");
        assert_eq!(status_of(&mut app, "s1", 3, SessionStatus::Idle), vec![Action::Prompt { session: "s1".into(), text: "for s1".into(), images: Vec::new() }]);
        assert!(app.queue.is_empty() && app.queue_owner.is_none());
    }

    /// Queues `text` in the shown tab, as <leader>return does.
    fn queue(app: &mut App, text: &str) {
        typed(app, text);
        press(app, ctrl('x'));
        press(app, key(KeyCode::Enter));
    }

    #[test]
    fn each_tab_has_a_queue_of_its_own() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        queue(&mut app, "for s1");
        app.started("s2".into());
        status_of(&mut app, "s2", 1, SessionStatus::Running);
        assert!(!app.running() || app.status() == Some(SessionStatus::Running));
        queue(&mut app, "for s2");
        assert_eq!(app.queue_here(), ["for s2"]);
        let sent = |s: &str, t: &str| vec![Action::Prompt { session: s.into(), text: t.into(), images: Vec::new() }];
        assert_eq!(status_of(&mut app, "s1", 3, SessionStatus::Idle), sent("s1", "for s1"));
        assert_eq!(app.queue_here(), ["for s2"], "another tab's prompt goes, this one's waits");
        assert_eq!(status_of(&mut app, "s2", 2, SessionStatus::Idle), sent("s2", "for s2"));
        assert!(app.queue.is_empty() && app.parked_queues.is_empty());
    }

    #[test]
    fn a_session_opened_from_the_list_leaves_the_draft_in_its_own_tab() {
        let mut app = idle();
        typed(&mut app, "for s1");
        app.opened_existing("s2".into());
        assert_eq!(app.editor.text(), "");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "for s1");
    }

    #[test]
    fn a_prompt_given_with_a_session_that_will_not_open_comes_back_to_the_box() {
        let mut app = App::new("/w".into());
        app.resume = Some("L1".into());
        app.queue_first("go on".into());
        app.connected();
        app.on_reply(Then::Started { replaces: None }, Err("session L1 is already open".into()));
        assert_eq!(app.editor.text(), "go on");
        assert!(app.queue.is_empty());
    }

    #[test]
    fn a_prompt_waiting_for_a_new_session_is_never_sent_to_another() {
        let mut app = idle();
        app.run_session("session.new");
        app.link = Link::Connecting;
        typed(&mut app, "new work");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        app.activate("s1".into());
        let out = app.connected();
        assert!(out.iter().any(|a| matches!(a, Action::Start { .. })), "a session of its own starts for it: {out:?}");
        app.on_reply(Then::Moved("s1".into()), Ok(json!({ "id": "s1b" })));
        assert!(app.queue_here().is_empty(), "a session that moved takes none of it");
        app.started("s2".into());
        assert_eq!(status_of(&mut app, "s2", 1, SessionStatus::Idle), vec![Action::Prompt { session: "s2".into(), text: "new work".into(), images: Vec::new() }]);
    }

    #[test]
    fn a_session_that_never_ran_gives_its_first_prompt_back() {
        let mut app = App::new("/w".into());
        app.connected();
        typed(&mut app, "hi");
        press(&mut app, key(KeyCode::Enter));
        app.started("s1".into());
        status_of(&mut app, "s1", 1, SessionStatus::Starting);
        status_of(&mut app, "s1", 2, SessionStatus::Closed);
        assert_eq!((app.editor.text(), app.session.as_deref()), ("hi", None));
        assert!(app.queue.is_empty() && app.parked_queues.is_empty());
    }

    #[test]
    fn a_closed_background_sessions_queue_goes_to_its_own_tab() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        queue(&mut app, "for s1");
        app.opened_existing("s2".into());
        typed(&mut app, "draft s2");
        status_of(&mut app, "s1", 3, SessionStatus::Closed);
        assert_eq!(app.editor.text(), "draft s2");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "for s1");
        app.activate("s2".into());
        app.prompt_failed("s1", "Closed".into(), "again", Vec::new());
        assert_eq!(app.editor.text(), "draft s2");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "again\nfor s1");
    }

    #[test]
    fn closing_a_tab_leaves_its_draft_with_it() {
        let mut app = idle();
        app.opened_existing("s2".into());
        typed(&mut app, "draft s2");
        app.activate("s1".into());
        typed(&mut app, "draft s1");
        app.run_session("session.tab.close");
        assert_eq!((app.session.as_deref(), app.editor.text()), (Some("s2"), "draft s2"));
        app.run_session("session.new");
        assert_eq!(app.editor.text(), "");
    }

    #[test]
    fn a_question_takes_neither_the_prompt_nor_its_paste() {
        let mut app = idle();
        app.on_paste(&"line\n".repeat(30));
        let draft = app.editor.expanded();
        request(&mut app, 2, "question", "Which name?", &[]);
        assert!(app.editor.is_empty(), "the answer starts empty");
        app.grace = None;
        typed(&mut app, "bob");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), answer("r2", "bob"));
        assert_eq!(app.editor.expanded(), draft);
    }

    #[test]
    fn a_half_typed_answer_waits_in_its_tab() {
        let mut app = idle();
        typed(&mut app, "draft");
        request(&mut app, 2, "question", "Which name?", &[]);
        app.grace = None;
        typed(&mut app, "bo");
        app.opened_existing("s2".into());
        assert_eq!(app.editor.text(), "");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "bo");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), answer("r2", "bo"));
        assert_eq!(app.editor.text(), "draft");
    }

    #[test]
    fn a_question_answered_elsewhere_gives_the_prompt_back() {
        let mut app = idle();
        typed(&mut app, "draft");
        request(&mut app, 2, "question", "Which name?", &[]);
        app.on_event(&Event { event: "request.resolved".into(), session: "s1".into(), seq: 3, from: None, data: EventData::RequestResolved { request_id: "r2".into(), answer: "x".into() } });
        assert_eq!(app.editor.text(), "draft");
    }

    #[test]
    fn a_moved_background_session_keeps_its_draft_and_queue() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        queue(&mut app, "later");
        typed(&mut app, "draft s1");
        app.opened_existing("s2".into());
        app.on_reply(Then::Moved("s1".into()), Ok(json!({ "id": "s1b" })));
        assert_eq!((app.session.as_deref(), app.editor.text()), (Some("s1b"), "draft s1"));
        assert_eq!(app.queue_here(), ["later"]);
    }

    #[test]
    fn a_stashed_or_recalled_prompt_keeps_its_image() {
        let mut app = idle();
        typed(&mut app, "look ");
        app.editor.attach_pasted_image("image/png", "AAAA".into());
        let images = app.editor.inline_images();
        press(&mut app, ctrl('s'));
        assert!(app.editor.is_empty());
        app.run_local(Local::StashPop);
        assert_eq!(app.editor.inline_images(), images);
        press(&mut app, key(KeyCode::Enter));
        assert!(app.editor.is_empty());
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.editor.inline_images(), images);
        // One from an earlier run is gone, and its label with it.
        app.kept_images.clear();
        app.editor.reset();
        app.restore("look [Image 1] here");
        assert_eq!(app.editor.text(), "look here");
        assert!(app.toasts.iter().any(|t| t.text.contains("no longer here")));
    }

    #[test]
    fn an_aside_waits_until_the_prompt_is_sent() {
        let mut app = idle();
        let t0 = Instant::now();
        app.on_key(key(KeyCode::Char('n')), t0, 10);
        app.on_aside("s1".into(), "why".into(), Ok("because".into()));
        assert!(app.dialog.is_none(), "it would take the keys being typed");
        app.on_tick(t0 + TYPING_GRACE * 4);
        assert!(app.dialog.is_none(), "the prompt still has text");
        app.editor.reset();
        assert!(app.animating());
        app.on_tick(t0 + TYPING_GRACE * 4);
        assert!(matches!(app.dialog, Some(Dialog::Aside { .. })));
    }

    #[test]
    fn exit_words_leave_the_client() {
        for word in ["/exit", "/quit", "exit", "quit", ":q"] {
            for mut app in [App::new("/w".into()), idle()] {
                app.editor.insert_str(word);
                assert_eq!(app.submit(), vec![Action::Quit], "{word}");
            }
        }
    }

    #[test]
    fn full_access_takes_a_second_enter_and_no_arrow_wraps_to_it() {
        let mut app = idle();
        let at = |app: &mut App, mode: &str| {
            app.permissions = Some(PermissionsState { mode: mode.into(), ..Default::default() });
            app.dialog = Some(Dialog::Permissions { selected: 0, confirm: None });
        };
        at(&mut app, "manual");
        assert_eq!(press(&mut app, key(KeyCode::Left)), vec![]);
        at(&mut app, "auto");
        assert_eq!(press(&mut app, key(KeyCode::Right)), vec![]);
        assert_eq!(press(&mut app, key(KeyCode::Right)), vec![], "an arrow only asks");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(format!("{out:?}").contains("full-access"), "{out:?}");
        at(&mut app, "full-access");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(format!("{out:?}").contains("manual"), "{out:?}");
    }

    #[test]
    fn a_letter_typed_as_the_trust_question_opens_does_not_answer_it() {
        let mut app = App::new("/w".into());
        app.connected();
        let t0 = Instant::now();
        app.on_key(key(KeyCode::Char('m')), t0, 10);
        app.start_failed("untrusted workspace: /w".into());
        assert_eq!(app.on_key(key(KeyCode::Char('y')), t0, 10), vec![]);
        assert_eq!(app.editor.text(), "my");
        assert_eq!(app.on_key(key(KeyCode::Char('y')), t0 + TYPING_GRACE * 2, 10).len(), 1);
    }

    #[test]
    fn an_old_session_in_an_untrusted_folder_asks_and_then_opens() {
        let mut app = App::new("/w".into());
        app.connected();
        app.open_session("L1", Some("/other".into()));
        app.on_reply(Then::Started { replaces: None }, Err("untrusted workspace: /other".into()));
        assert!(matches!(&app.dialog, Some(Dialog::Trust { cwd }) if cwd == "/other"));
        let out = app.on_reply(Then::Trusted, Ok(json!({})));
        assert!(matches!(&out[..], [Action::Call { method: "session.start", .. }]), "{out:?}");
    }

    #[test]
    fn context_opened_during_a_turn_is_asked_when_it_ends() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        app.open_context();
        let out = status(&mut app, 3, SessionStatus::Idle);
        assert!(matches!(&out[..], [Action::Prompt { text, .. }] if text == "/context"), "{out:?}");
    }

    #[test]
    fn a_link_to_a_workspace_file_opens_it_and_any_other_is_named() {
        let dir = std::env::temp_dir().join(format!("lykos-link-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.rs"), "").unwrap();
        let mut app = App::new(dir.to_string_lossy().into_owned());
        for link in ["src/a.rs", "src/a.rs:12", "src/a.rs#L12", "src/a.rs:12:3"] {
            assert!(matches!(&app.open_link(link.into())[..], [Action::OpenFile(p)] if p.ends_with("a.rs")), "{link}");
        }
        assert_eq!(app.open_link("../outside.txt".into()), vec![]);
        assert!(app.toasts.last().unwrap().text.contains("../outside.txt"));
        assert_eq!(app.open_link("https://x.y".into()), vec![Action::OpenUrl("https://x.y".into())]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_server_that_did_not_start_is_tried_again_on_a_key() {
        let mut app = App::new("/w".into());
        app.loading = true;
        app.link = Link::Failed("no".into());
        assert_eq!(press(&mut app, key(KeyCode::Char('r'))), vec![Action::Retry]);
        app.loading = false;
        app.link = Link::Failed("no".into());
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Retry]);
        assert!(matches!(&app.connected()[0], Action::Start { .. }), "the prompt starts its session then");
    }

    #[test]
    fn typing_narrows_a_history_search() {
        let mut app = idle();
        app.history.append("deploy now");
        app.history.append("parser fix");
        app.history.append("deploy later");
        press(&mut app, ctrl('r'));
        assert_eq!(app.editor.text(), "deploy later");
        typed(&mut app, "pa");
        assert_eq!(app.editor.text(), "parser fix");
        press(&mut app, key(KeyCode::Backspace));
        press(&mut app, key(KeyCode::Backspace));
        assert_eq!(app.editor.text(), "deploy later");
        press(&mut app, key(KeyCode::Esc));
        assert!(app.search.is_none());
    }

    #[test]
    fn a_prompt_given_with_a_session_waits_for_that_session() {
        let mut app = App::new("/w".into());
        app.resume = Some("L1".into());
        app.queue_first("go on".into());
        let out = app.connected();
        assert!(!out.iter().any(|a| matches!(a, Action::Start { .. })), "no new session: {out:?}");
        assert_eq!(app.on_reply(Then::Started { replaces: None }, Ok(json!({ "id": "s1" }))).len(), 0);
        assert_eq!(status(&mut app, 1, SessionStatus::Idle), vec![Action::Prompt { session: "s1".into(), text: "go on".into(), images: Vec::new() }]);
    }

    #[test]
    fn an_answer_lost_in_one_tab_is_not_settled_by_another_tabs_request_of_the_same_id() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        request(&mut app, 3, "approval", "bash: run ls", &[("y", "Allow once"), ("n", "Deny")]);
        assert_eq!(press(&mut app, key(KeyCode::Char('y'))), answer("r3", "y"));
        app.on_event(&Event { event: "request.resolved".into(), session: "s2".into(), seq: 1, from: None, data: EventData::RequestResolved { request_id: "r3".into(), answer: "y".into() } });
        app.answer_failed("s1", "r3", "lost".into());
        assert_eq!(app.request().map(|r| r.request_id.as_str()), Some("r3"));
    }

    #[test]
    fn a_prompt_queued_for_a_session_that_closes_comes_back_to_the_prompt() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "lost?");
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(status(&mut app, 3, SessionStatus::Closed), vec![]);
        assert!(app.queue.is_empty() && !app.starting, "no fresh session takes it");
        assert_eq!(app.editor.text(), "lost?");
    }

    #[test]
    fn enter_steers_and_leader_return_queues_until_the_turn_ends() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "steer");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Prompt { session: "s1".into(), text: "steer".into(), images: Vec::new() }]);
        typed(&mut app, "later");
        press(&mut app, ctrl('x'));
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        typed(&mut app, "after");
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.queue, ["later", "after"]);
        assert_eq!(status(&mut app, 3, SessionStatus::Idle), vec![Action::Prompt { session: "s1".into(), text: "later".into(), images: Vec::new() }]);
        // The queue dialog: ctrl+u puts one back in the box.
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('q')));
        assert_eq!(app.dialog, Some(Dialog::Queue { selected: 0 }));
        press(&mut app, ctrl('u'));
        assert_eq!(app.editor.text(), "after");
        assert!(app.queue.is_empty() && app.dialog.is_none());
    }

    /// TC-2: a turn that ends while the queue dialog is open sends (or drains) the queue under it. The dialog's
    /// selection used to stay where it was, and the next key removed an index past the end: a panic, which the
    /// release build turns into an abort that loses every queued prompt.
    #[test]
    fn the_queue_dialog_follows_its_prompt_when_a_turn_ending_sends_the_first() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two", "three"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('q')));
        press(&mut app, key(KeyCode::Down));
        press(&mut app, key(KeyCode::Down));
        assert_eq!(app.dialog, Some(Dialog::Queue { selected: 2 }));
        assert_eq!(status(&mut app, 3, SessionStatus::Idle), vec![Action::Prompt { session: "s1".into(), text: "one".into(), images: Vec::new() }]);
        assert_eq!(app.dialog, Some(Dialog::Queue { selected: 1 }), "the selection stays on \"three\"");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Prompt { session: "s1".into(), text: "three".into(), images: Vec::new() }]);
        assert_eq!(app.queue, ["two"]);
    }

    #[test]
    fn a_queue_dialog_key_never_removes_past_the_end() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        // A selection left past the end, however it got there, is clamped before the key acts on it.
        app.queue.truncate(1);
        app.dialog = Some(Dialog::Queue { selected: 1 });
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Prompt { session: "s1".into(), text: "one".into(), images: Vec::new() }]);
        app.dialog = Some(Dialog::Queue { selected: 0 });
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.dialog, None);
    }

    #[test]
    fn the_queue_dialog_closes_when_a_closing_session_takes_its_prompts_back() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('q')));
        press(&mut app, key(KeyCode::Down));
        status(&mut app, 3, SessionStatus::Closed);
        assert!(app.queue.is_empty());
        assert_eq!(app.dialog, None, "an empty queue has no dialog");
        assert_eq!(app.editor.text(), "one\ntwo", "the prompts are back in the prompt box");
    }

    #[test]
    fn a_queue_dialog_enter_with_no_engine_leaves_the_prompt_where_it_is() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two", "three"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('q')));
        press(&mut app, key(KeyCode::Down));
        app.link = Link::Lost("gone".into());
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue, ["one", "two", "three"]);
        assert_eq!(app.dialog, Some(Dialog::Queue { selected: 1 }));
    }

    #[test]
    fn the_queue_dialog_keeps_its_prompt_and_images_when_a_new_session_puts_commands_first() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        let image = PastedImage { name: "a.png".into(), mime_type: "image/png".into(), data: "AA".into() };
        app.queue_images[1] = vec![image.clone()];
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('q')));
        press(&mut app, key(KeyCode::Down));
        app.next_effort = Some("high".into());
        app.next_specialist = Some("scout".into());
        app.show_started("s1".into(), true);
        let Some(Dialog::Queue { selected }) = app.dialog.clone() else { panic!("the queue dialog closed: {:?}", app.dialog) };
        assert_eq!(app.queue[selected], "two");
        assert_eq!(app.queue_images[selected], vec![image.clone()]);
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Prompt { session: "s1".into(), text: "two".into(), images: vec![image] }]);
    }

    #[test]
    fn a_turn_end_leaves_another_dialogs_selection_alone() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        for text in ["one", "two"] {
            typed(&mut app, text);
            press(&mut app, ctrl('x'));
            press(&mut app, key(KeyCode::Enter));
        }
        app.dialog = Some(Dialog::Stash { selected: 1 });
        status(&mut app, 3, SessionStatus::Idle);
        assert_eq!(app.queue, ["two"]);
        assert_eq!(app.dialog, Some(Dialog::Stash { selected: 1 }));
    }

    #[test]
    fn undoing_a_queued_prompt_brings_its_images_back_with_it() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "look");
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Enter));
        let image = PastedImage { name: "clipboard image 1".into(), mime_type: "image/png".into(), data: "AAAA".into() };
        app.queue_images[0] = vec![image.clone()];
        app.dialog = Some(Dialog::Queue { selected: 0 });
        press(&mut app, ctrl('u'));
        assert!(app.queue.is_empty());
        assert!(app.editor.text().starts_with("look"));
        assert_eq!(app.editor.inline_images(), vec![image]);
    }

    #[test]
    fn a_request_answered_while_the_events_connection_is_lost_does_not_show_ready() {
        let mut app = idle();
        app.link = Link::Lost("refused".into());
        app.connected();
        assert_eq!(app.link, Link::Lost("refused".into()), "only a resubscription ends the loss");
        app.reconnected(false, &["s1".into()]);
        assert_eq!(app.link, Link::Ready);
    }

    #[test]
    fn a_session_that_ended_while_the_events_connection_was_down_is_reconciled() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        app.link = Link::Lost("dropped".into());
        app.reconnected(false, &[]);
        assert_eq!(app.store.sessions["s1"].summary.status, SessionStatus::Closed, "not left running");
        assert_eq!(app.link, Link::Ready);
    }

    #[test]
    fn a_paste_into_a_dialog_types_into_its_search_and_never_answers_a_prompt() {
        let mut app = idle();
        press(&mut app, ctrl('p'));
        app.on_paste("sel\nall");
        assert!(matches!(&app.dialog, Some(Dialog::Palette { query, selected: 0 }) if query == "sel all"));
        app.dialog = Some(Dialog::Worktrees { selected: 0, confirm: Some("w".into()) });
        app.on_paste("y");
        assert_eq!(app.dialog, Some(Dialog::Worktrees { selected: 0, confirm: Some("w".into()) }), "a confirmation takes no paste");
        app.dialog = Some(Dialog::Sessions { query: String::new(), selected: 0, all: false, confirm: Some("s".into()) });
        app.on_paste("y");
        assert!(matches!(&app.dialog, Some(Dialog::Sessions { query, .. }) if query.is_empty()));
    }

    #[test]
    fn ctrl_p_lists_every_action_search_narrows_and_enter_runs_it() {
        let mut app = idle();
        typed(&mut app, "hello");
        press(&mut app, ctrl('p'));
        assert_eq!(app.dialog, Some(Dialog::Palette { query: String::new(), selected: 0 }));
        let all = app.palette("");
        assert!(all.iter().any(|d| d.id == "input.select.all") && all.iter().all(|d| d.id != "command.palette.show" && (keymap::in_palette(d.group) || d.group == SLASH_GROUP || d.group == SUGGESTED_GROUP)));
        let suggested: Vec<&str> = all.iter().take_while(|d| d.group == SUGGESTED_GROUP).map(|d| d.title.as_str()).collect();
        assert_eq!(suggested[..4], ["Switch session", "New session", "Switch model", "Switch effort"], "suggested actions come first");
        assert!(all.iter().any(|d| d.slash.as_ref().is_some_and(|e| e.label == "/model")), "the slash commands are listed too");
        let groups: Vec<&str> = all.iter().map(|d| d.group).fold(Vec::new(), |mut g, x| {
            if g.last() != Some(&x) {
                g.push(x);
            }
            g
        });
        assert_eq!(groups, PALETTE_GROUPS, "each group once, in order");
        // PR 88 audit finding 44: no row twice, and no static MCP row.
        let ids: Vec<&str> = all.iter().map(|d| d.id).filter(|id| !id.is_empty()).collect();
        assert_eq!(ids.len(), ids.iter().collect::<std::collections::BTreeSet<_>>().len(), "a suggested action is not listed again");
        assert!(all.iter().all(|d| d.id != "mcp.list" && d.slash.as_ref().is_none_or(|e| e.label != "/mcps")));
        typed(&mut app, "selall");
        let Some(Dialog::Palette { query, .. }) = &app.dialog else { panic!("still open") };
        assert_eq!(app.palette(query)[0].id, "input.select.all");
        assert!(app.palette(query).len() < all.len());
        press(&mut app, key(KeyCode::Backspace));
        assert!(matches!(&app.dialog, Some(Dialog::Palette { query, .. }) if query == "selal"));
        press(&mut app, key(KeyCode::Char('l')));
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.dialog, None);
        assert_eq!(app.editor.selection(), Some((0, 5)), "select all ran");
        assert_eq!(app.editor.text(), "hello", "what was typed in the palette stayed out of the prompt");
    }

    #[test]
    fn the_palette_runs_exit_whatever_the_prompt_holds() {
        let mut app = idle();
        typed(&mut app, "draft");
        press(&mut app, ctrl('p'));
        typed(&mut app, "exit the");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Quit]);
    }

    #[test]
    fn ctrl_s_stashes_the_prompt_unless_a_config_layer_gave_the_key_away() {
        let mut app = idle();
        typed(&mut app, "keep this");
        assert_eq!(press(&mut app, ctrl('s')), vec![]);
        assert!(app.editor.is_empty());
        assert_eq!(app.stash.pop().map(|e| e.text).as_deref(), Some("keep this"));
    }

    #[test]
    fn a_config_layer_rebinds_unbinds_and_the_help_says_where() {
        let mut app = idle();
        app.on_config(Ok(serde_json::json!({ "keybinds": {
            "input.submit": { "value": "ctrl+s", "source": "project (C:/w/.lykos/config.yaml)" },
            "app.exit": { "value": false, "source": "global (C:/u/.lykos/config.yaml)" },
            "leader": { "value": "ctrl+q", "source": "global (C:/u/.lykos/config.yaml)" },
            "prompt.editor": { "value": ["<leader>e", "f4"], "source": "project (C:/w/.lykos/config.yaml)" },
        }})));
        assert_eq!(app.notice, None);
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "return no longer submits");
        assert_eq!(press(&mut app, ctrl('s')), vec![Action::Prompt { session: "s1".into(), text: "hi".into(), images: Vec::new() }]);
        assert_eq!(press(&mut app, ctrl('c')), vec![], "exit unbound: ctrl+c on an empty prompt does nothing");
        assert_eq!(press(&mut app, key(KeyCode::F(4))), vec![Action::Editor(String::new())]);
        press(&mut app, ctrl('q'));
        assert_eq!(press(&mut app, key(KeyCode::Char('e'))), vec![Action::Editor(String::new())], "the new leader");
        press(&mut app, ctrl('x'));
        assert_eq!(press(&mut app, key(KeyCode::Char('e'))), vec![], "ctrl+x is no longer the leader");
        assert_eq!(app.keymap.keys("prompt.editor"), "ctrl+q e, f4");
        assert_eq!(app.keymap.source("input.submit"), "project (C:/w/.lykos/config.yaml)");
        app.on_config(Ok(serde_json::json!({ "keybinds": { "nope": { "value": "ctrl+q", "source": "project (p)" } } })));
        assert_eq!(app.notice.as_deref(), Some("unknown keybind nope (project (p))"));
        app.run_local(Local::Help);
        assert_eq!(app.dialog, Some(Dialog::Help { scroll: 0 }));
    }

    #[test]
    fn the_leader_lapses() {
        let mut app = App::new("/w".into());
        let t = Instant::now();
        app.on_key(ctrl('x'), t, 10);
        app.on_key(key(KeyCode::Char('e')), t + LEADER_WINDOW, 10);
        assert_eq!(app.editor.text(), "e", "past 2 s the key types");
    }

    #[test]
    fn up_moves_rows_then_to_the_start_then_recalls() {
        let mut app = idle();
        for p in ["one", "two"] {
            typed(&mut app, p);
            press(&mut app, key(KeyCode::Enter));
        }
        typed(&mut app, "ab");
        press(&mut app, KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT));
        typed(&mut app, "cd");
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.editor.cursor(), 2, "first up: the row above");
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.editor.cursor(), 0, "then the start");
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.editor.text(), "two");
        press(&mut app, key(KeyCode::Up));
        assert_eq!(app.editor.text(), "one");
        press(&mut app, key(KeyCode::Down));
        press(&mut app, key(KeyCode::Down));
        assert_eq!(app.editor.text(), "two");
        press(&mut app, key(KeyCode::Down));
        assert_eq!(app.editor.text(), "ab\ncd", "the draft comes back");
        // ctrl+r: prefix search, newest first; ctrl+r again cycles; another key ends it.
        app.editor.set("o");
        press(&mut app, ctrl('r'));
        assert_eq!(app.editor.text(), "one");
        press(&mut app, key(KeyCode::Right));
        assert!(app.search.is_none());
    }

    #[test]
    fn slash_completes_commands_and_runs_the_prompts_own() {
        let mut app = idle();
        let commands = vec![CommandInfo { name: "/skill:tdd".into(), description: "tests first".into(), source: "skill".into() }];
        app.on_event(&Event { event: "commands".into(), session: "s1".into(), seq: 2, from: None, data: EventData::Commands { commands } });
        typed(&mut app, "/tdd");
        let m = app.menu.as_ref().expect("the menu opens");
        assert_eq!(m.entries[0].label, "/skill:tdd");
        press(&mut app, key(KeyCode::Tab));
        assert_eq!(app.editor.text(), "/skill:tdd ");
        assert!(app.menu.is_none());
        app.editor.reset();
        typed(&mut app, "keep me");
        press(&mut app, key(KeyCode::Home));
        typed(&mut app, "/stash");
        assert_eq!(app.menu.as_ref().unwrap().entries[0].label, "/stash");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.stash.entries[0].text, "keep me");
        assert!(app.editor.is_empty());
        typed(&mut app, "/stash pop");
        press(&mut app, key(KeyCode::Esc));
        assert!(app.menu.is_none(), "esc hides it");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.editor.text(), "keep me", "a typed /stash pop runs on enter");
    }

    #[test]
    fn at_lists_the_shown_sessions_directory_again_after_a_turn_or_a_switch() {
        let mut app = idle();
        typed(&mut app, "@");
        assert_eq!(app.files_dir.as_deref(), Some("/w"));
        app.on_files("/w".into(), vec!["a.rs".into()]);
        press(&mut app, key(KeyCode::Esc));
        app.on_event(&Event { event: "turn.end".into(), session: "s1".into(), seq: 9, from: None, data: EventData::TurnEnd });
        assert!(app.files.is_none(), "a turn may have changed the tree");
        app.on_files("/elsewhere".into(), vec!["stale".into()]);
        assert!(app.files.is_none(), "a list for another directory is dropped");
    }

    #[test]
    fn at_lists_files_once_and_an_image_becomes_an_attachment() {
        let mut app = idle();
        typed(&mut app, "see @");
        assert_eq!(press(&mut app, key(KeyCode::Char('s'))), vec![], "listed once");
        assert_eq!(app.files, Some(vec![]));
        app.on_files("/w".into(), vec!["src/main.rs".into(), "shot.png".into()]);
        assert_eq!(app.menu.as_ref().unwrap().entries.len(), 2);
        typed(&mut app, "rc");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.editor.expanded(), "see @src/main.rs ");
        typed(&mut app, "@shot");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.editor.images().len(), 1);
        assert_eq!(app.editor.expanded(), "see @src/main.rs @shot.png ");
    }

    #[test]
    fn btw_asks_aside_and_shows_the_answer() {
        let mut app = App::new("/w".into());
        typed(&mut app, "/btw why?");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(said(&app), Some("No conversation yet: send a message first"));
        let mut app = idle();
        typed(&mut app, "/btw why?");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Aside { session: "s1".into(), text: "why?".into() }]);
        assert_eq!(app.asides, 1);
        assert!(app.animating(), "the footer spins while it waits");
        app.on_aside("s1".into(), "why?".into(), Ok("because".into()));
        assert_eq!(press(&mut app, key(KeyCode::Char('c'))), vec![Action::Copy("because".into())]);
        press(&mut app, key(KeyCode::Esc));
        assert!(app.dialog.is_none());
    }

    #[test]
    fn btw_answer_does_not_replace_open_dialog_and_shows_when_it_closes() {
        let mut app = idle();
        typed(&mut app, "/btw why?");
        press(&mut app, key(KeyCode::Enter));
        let purpose = Purpose::Rename { id: "s1".into(), cwd: "/w".into(), all: None };
        app.dialog = Some(Dialog::Input { title: "Rename session".into(), text: field("half-typed"), purpose: purpose.clone() });
        app.on_aside("s1".into(), "why?".into(), Ok("because".into()));
        assert_eq!(
            app.dialog,
            Some(Dialog::Input { title: "Rename session".into(), text: field("half-typed"), purpose }),
            "open form dialog and typed text must stay intact"
        );
        assert_eq!(said(&app), Some("/btw answer ready"));
        press(&mut app, key(KeyCode::Esc));
        assert_eq!(
            app.dialog,
            Some(Dialog::Aside { title: "/btw why?".into(), answer: Ok("because".into()), scroll: 0 }),
            "held aside answer opens once the dialog closes"
        );
    }

    #[test]
    fn btw_answer_for_background_session_waits_for_tab_switch() {
        let mut app = idle();
        typed(&mut app, "/btw from s1?");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Aside { session: "s1".into(), text: "from s1?".into() }]);
        // Open and switch to a second tab s2.
        app.started("s2".into());
        assert_eq!(app.session.as_deref(), Some("s2"));
        // Answer for s1 arrives while viewing s2.
        app.on_aside("s1".into(), "from s1?".into(), Ok("for s1".into()));
        assert!(app.dialog.is_none(), "background aside must not pop over current tab");
        assert!(app.tabs.unread.contains("s1"), "background tab must be marked unread");
        // Switch back to s1 (Alt+Up cycles to previous tab).
        press(&mut app, KeyEvent::new(KeyCode::Up, KeyModifiers::ALT));
        assert_eq!(app.session.as_deref(), Some("s1"));
        assert_eq!(
            app.dialog,
            Some(Dialog::Aside { title: "/btw from s1?".into(), answer: Ok("for s1".into()), scroll: 0 }),
            "held aside opens when switching to its tab"
        );
    }

    #[test]
    fn a_click_places_the_cursor_and_a_double_click_selects_a_word() {
        let mut app = App::new("/w".into());
        typed(&mut app, "foo bar");
        app.input_area.set(Some(InputArea { x: 10, y: 5, width: 40, height: 1, first: 0 }));
        let t = Instant::now();
        let click = |col| MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: col, row: 5, modifiers: KeyModifiers::NONE };
        app.on_mouse(click(11), t);
        assert_eq!(app.editor.cursor(), 1);
        app.on_mouse(click(15), t + Duration::from_secs(1));
        app.on_mouse(click(15), t + Duration::from_millis(1100));
        assert_eq!(app.editor.copy().as_deref(), Some("bar"));
    }

    fn with_options() -> App {
        let mut app = idle();
        let out = app.on_event(&Event { event: "commands".into(), session: "s1".into(), seq: 2, from: None, data: EventData::Commands { commands: Vec::new() } });
        assert!(out.contains(&Action::Options { session: "s1".into(), wake: true }), "a booted session's lists are asked for");
        let o: SessionOptions = serde_json::from_value(serde_json::json!({
            "model": "p/a",
            "models": [
                { "provider": "p", "id": "a", "name": "Alpha", "contextWindow": 200000, "reasoning": true },
                { "provider": "p", "id": "b", "name": "Beta", "contextWindow": null, "reasoning": false },
                { "provider": "q", "id": "c", "name": "Gamma", "contextWindow": 1000000, "reasoning": false }
            ],
            "effort": "medium",
            "efforts": ["off", "low", "medium", "high"],
            "specialist": "build",
            "specialists": [{ "name": "build", "description": "writes" }, { "name": "plan", "description": "reads" }],
            "providers": [{ "name": "anthropic", "auth": "oauth_subscription", "reach": "reachable", "reason": "a stored credential" }, { "name": "openai", "auth": "api_key", "reach": "unreachable", "reason": "no key" }]
        }))
        .unwrap();
        app.on_options(Ok(o));
        app
    }

    fn sent(out: &[Action]) -> Vec<String> {
        out.iter().filter_map(|a| if let Action::Prompt { text, .. } = a { Some(text.clone()) } else { None }).collect()
    }

    fn provider(name: &str, oauth: bool, key: bool, configured: bool) -> lykos_client::ProviderEntry {
        let login = if oauth { "oauth" } else { "api_key" };
        lykos_client::ProviderEntry { name: name.into(), login: login.into(), oauth: Some(oauth), api_key: Some(key), configured, reason: String::new() }
    }

    /// `p` and `q` connected, `p/b` and `q/c` shown in the model list.
    fn with_shown(app: &mut App) {
        app.providers = Some(vec![provider("p", false, true, true), provider("q", false, true, true), provider("r", false, true, false)]);
        app.prefs.model_entry("p/b", "Beta", None, false).shown = true;
        app.prefs.model_entry("q/c", "Gamma", Some(1_000_000.0), false).shown = true;
    }

    #[test]
    fn the_model_list_groups_favorites_and_recent_searches_and_sends_the_choice() {
        let mut app = with_options();
        with_shown(&mut app);
        app.prefs.recent = vec!["q/c".into()];
        app.prefs.favorite = vec!["p/b".into()];
        press(&mut app, ctrl('x'));
        let out = press(&mut app, key(KeyCode::Char('m')));
        assert!(matches!(&out[..], [Action::Call { method: "providers.list", .. }, Action::Options { .. }]), "opening it refreshes the providers and the lists");
        let rows = app.list_rows(&List::Models, "");
        // Shown models only, each connected provider's section ending in its picker; `p/a` is in use, so it shows.
        assert_eq!(
            rows.iter().map(|r| (r.value.as_str(), r.group.as_str())).collect::<Vec<_>>(),
            [("p/b", "Favorites"), ("q/c", "Recent"), ("p/a", "p"), ("select-models:p", "p"), ("select-models:q", "q")]
        );
        assert!(matches!(app.dialog, Some(Dialog::List { selected: 2, .. })), "on the model in use");
        assert_eq!(rows[1].detail, "1M");
        typed(&mut app, "gam");
        assert_eq!(app.list_rows(&List::Models, "gam")[0].value, "q/c");
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(sent(&out), ["/model q/c"]);
        assert_eq!(app.prefs.recent[0], "q/c");
        assert!(app.dialog.is_none());
        // ctrl+f in the list: the favorite goes.
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('m')));
        press(&mut app, key(KeyCode::Home));
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: 0 });
        press(&mut app, ctrl('f'));
        assert!(app.prefs.favorite.is_empty());
    }

    #[test]
    fn ctrl_t_cycles_effort_f3_the_specialist_and_f2_the_recent_models() {
        let mut app = with_options();
        assert_eq!(sent(&press(&mut app, ctrl('t'))), ["/effort high"]);
        assert_eq!(sent(&press(&mut app, ctrl('t'))), ["/effort off"], "past the last, the first");
        assert_eq!(sent(&press(&mut app, key(KeyCode::F(3)))), ["/specialist plan"]);
        assert_eq!(sent(&press(&mut app, key(KeyCode::F(3)))), ["/specialist build"]);
        assert!(press(&mut app, key(KeyCode::F(2))).is_empty(), "no recent models, nothing to cycle");
        app.prefs.recent = vec!["p/a".into(), "q/c".into(), "gone/x".into()];
        assert_eq!(sent(&press(&mut app, key(KeyCode::F(2)))), ["/model q/c"], "a model no longer listed is skipped");
        app.run("model.cycle_favorite", Instant::now(), 10);
        assert_eq!(said(&app), Some("Add a favorite model to use this shortcut"));
    }

    #[test]
    fn bare_session_commands_open_their_list_and_with_an_argument_go_to_the_session() {
        let mut app = with_options();
        typed(&mut app, "/effort");
        app.menu = None;
        press(&mut app, key(KeyCode::Enter));
        assert!(matches!(app.dialog, Some(Dialog::List { list: List::Efforts, selected: 2, .. })));
        press(&mut app, key(KeyCode::Esc));
        typed(&mut app, "/effort low");
        app.menu = None;
        assert_eq!(sent(&press(&mut app, key(KeyCode::Enter))), ["/effort low"]);
        // A provider with a browser sign-in signs in from the session; an API key is asked for by the TUI, masked.
        let entry = |name: &str, login: &str, configured: bool| lykos_client::ProviderEntry { name: name.into(), login: login.into(), oauth: None, api_key: None, configured, reason: String::new() };
        app.providers = Some(vec![entry("anthropic", "oauth", true), entry("openai", "api_key", false)]);
        // A configured one opens its accounts: each credential, one to remove with d twice, and a row to add one.
        let out = app.connect("anthropic");
        assert!(matches!(&out[..], [Action::Call { method: "credentials.list", .. }]));
        assert!(matches!(&app.dialog, Some(Dialog::Accounts { provider, .. }) if provider == "anthropic"));
        app.on_reply(Then::Accounts, Ok(json!({ "credentials": [{ "id": 7, "type": "oauth", "label": "me@x.com", "createdAt": 1.7e12 }] })));
        assert_eq!(app.account_rows("anthropic"), 2);
        assert!(press(&mut app, key(KeyCode::Char('d'))).is_empty(), "the first press arms");
        let out = press(&mut app, key(KeyCode::Char('d')));
        assert!(matches!(&out[..], [Action::Call { method: "credential.remove", params, .. }] if params["id"] == 7));
        let out = app.on_reply(Then::AccountRemoved("anthropic".into()), Ok(json!({ "message": "logged out me@x.com from anthropic" })));
        assert_eq!(out.len(), 2, "the accounts and the providers again");
        press(&mut app, key(KeyCode::Down));
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.login", params, .. }] if params["provider"] == "anthropic"), "the add row signs in again");
        assert!(app.connect("openai").is_empty());
        assert!(matches!(&app.dialog, Some(Dialog::Provider(f)) if f.provider.as_deref() == Some("openai")));
        // The list opens on "Add a custom provider…"; a configured provider is marked current.
        let rows = app.list_rows(&List::Providers, "");
        assert_eq!(rows[0].value, CUSTOM_PROVIDER);
        assert!(rows.iter().any(|r| r.value == "anthropic" && r.current));
        assert!(rows.iter().any(|r| r.value == "openai" && !r.current));
        assert!(app.connect(CUSTOM_PROVIDER).is_empty());
        assert!(matches!(&app.dialog, Some(Dialog::Provider(f)) if f.provider.is_none()));
    }

    #[test]
    fn a_provider_with_a_browser_sign_in_and_an_api_key_offers_both() {
        let mut app = App::new("/w".into());
        app.connected();
        app.providers = Some(vec![provider("anthropic", true, true, false), provider("google-antigravity", true, false, false)]);
        assert!(app.connect("anthropic").is_empty());
        assert!(matches!(&app.dialog, Some(Dialog::Accounts { provider, .. }) if provider == "anthropic"), "it asks which");
        assert_eq!(app.account_adds("anthropic"), [true, false]);
        press(&mut app, key(KeyCode::Down));
        press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&app.dialog, Some(Dialog::Provider(f)) if f.provider.as_deref() == Some("anthropic")), "the second row asks for a key");
        app.dialog = None;
        app.connect("anthropic");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.login", .. }]), "a browser sign-in opens its popup");
        assert!(app.queue.is_empty());
        // Browser only: no question.
        let mut app = App::new("/w".into());
        app.connected();
        app.providers = Some(vec![provider("google-antigravity", true, false, false)]);
        assert!(matches!(&app.connect("google-antigravity")[..], [Action::Call { method: "provider.login", .. }]));
        let rows = app.list_rows(&List::Providers, "");
        assert_eq!(rows[1].detail, "browser");
    }

    #[test]
    fn the_model_picker_shows_renames_and_sets_the_effort_of_a_providers_models() {
        let mut app = with_options();
        with_shown(&mut app);
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: 2 });
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.models", params, then: Then::ProviderModels(p) }] if params["provider"] == "p" && p == "p"));
        assert!(matches!(&app.dialog, Some(Dialog::ModelPicker { provider, .. }) if provider == "p"));
        assert!(app.picker.is_none(), "loading");
        app.on_reply(
            Then::ProviderModels("p".into()),
            Ok(json!({ "models": [
                { "id": "a", "name": "Alpha", "reasoning": true, "contextWindow": 200000, "efforts": ["off", "low", "high"], "listed": true },
                { "id": "z", "name": "z", "reasoning": false, "contextWindow": null, "efforts": ["off"], "listed": false }
            ] })),
        );
        assert_eq!(app.picker_rows("p", "").len(), 2);
        // Right sets the effort a switch to it sets: auto, then each level.
        press(&mut app, key(KeyCode::Right));
        assert_eq!(app.picker_effort("p", &app.picker_rows("p", "")[0]).as_deref(), Some("off"));
        press(&mut app, key(KeyCode::Right));
        press(&mut app, key(KeyCode::Left));
        press(&mut app, key(KeyCode::Left));
        assert_eq!(app.picker_effort("p", &app.picker_rows("p", "")[0]).as_deref(), Some("auto"));
        press(&mut app, key(KeyCode::Left));
        assert_eq!(app.prefs.model("p/a").and_then(|m| m.effort.as_deref()), Some("high"), "left wraps to the last");
        assert_eq!(app.picker_effort("p", &app.picker_rows("p", "")[1]), None, "a model that does not reason has none");
        // Enter shows it; a rename keeps its id.
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert!(app.prefs.model("p/a").is_some_and(|m| m.shown));
        press(&mut app, ctrl('r'));
        for _ in 0..5 {
            press(&mut app, key(KeyCode::Backspace));
        }
        typed(&mut app, "Fast");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.prefs.model("p/a").map(|m| m.name()), Some("Fast"));
        // A model only the endpoint lists is added to the declaration when shown.
        press(&mut app, key(KeyCode::Down));
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.model.add", params, .. }] if params["model"] == "z"));
        app.on_reply(Then::ModelAdded("p".into(), "z".into()), Ok(json!({ "path": "/h/.lykos/config.yaml" })));
        assert!(matches!(&app.picker, Some(Ok(m)) if m[1].listed));
        // A search that matches nothing is empty; Esc goes back to the list, on this provider's picker row.
        typed(&mut app, "qqq");
        assert!(app.picker_rows("p", "qqq").is_empty());
        press(&mut app, key(KeyCode::Esc));
        let rows = app.list_rows(&List::Models, "");
        assert!(matches!(&app.dialog, Some(Dialog::List { list: List::Models, selected, .. }) if rows[*selected].value == "select-models:p"));
        assert!(rows.iter().any(|r| r.value == "p/a" && r.title == "Fast" && r.detail == "high · 200K"));
        // Picking it switches the session, then sets its effort.
        let at = rows.iter().position(|r| r.value == "p/a").unwrap();
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: at });
        assert_eq!(sent(&press(&mut app, key(KeyCode::Enter))), ["/model p/a", "/effort high"]);
    }

    #[test]
    fn a_model_chosen_with_no_session_is_the_one_the_next_session_starts_on() {
        let mut app = App::new("/w".into());
        app.connected();
        with_shown(&mut app);
        app.prefs.model_entry("q/c", "Gamma", None, true).effort = Some("low".into());
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: 0 });
        let at = app.list_rows(&List::Models, "").iter().position(|r| r.value == "q/c").unwrap();
        app.dialog = Some(Dialog::List { list: List::Models, query: String::new(), selected: at });
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert_eq!(said(&app), Some("The next session starts on Gamma"));
        assert_eq!(app.model_now().as_deref(), Some("q/c"));
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), [Action::Start { model: Some("q/c".into()) }]);
        let out = app.started("s1".into());
        assert!(out.is_empty(), "the session is not idle yet");
        assert_eq!(app.queue, ["/effort low", "hi"], "its effort goes first");
    }

    #[test]
    fn a_failed_list_says_it_is_empty_instead_of_loading() {
        let mut app = App::new("/w".into());
        app.connected();
        app.on_reply(Then::Providers, Err("boom".into()));
        assert_eq!(app.providers, Some(Vec::new()));
        app.on_reply(Then::Accounts, Err("unknown method credentials.list".into()));
        assert_eq!(app.accounts, Some(Vec::new()));
        app.on_reply(Then::History, Err("boom".into()));
        assert!(app.past.is_some());
        app.on_reply(Then::Worktrees, Err("boom".into()));
        assert_eq!(app.worktrees, Some(Vec::new()));
        app.on_reply(Then::Skills, Err("boom".into()));
        assert!(!app.skills_loading());
        // The picker shows its error, and Enter on it does nothing.
        app.dialog = Some(Dialog::ModelPicker { provider: "p".into(), query: String::new(), selected: 0, rename: None });
        app.on_reply(Then::ProviderModels("p".into()), Err("boom".into()));
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert!(matches!(app.dialog, Some(Dialog::ModelPicker { .. })));
    }

    #[test]
    fn a_browser_sign_in_opens_its_popup_at_once_and_never_starts_a_session() {
        let mut app = App::new("/w".into());
        app.connected();
        app.providers = Some(vec![provider("google-antigravity", true, false, false)]);
        let out = app.connect("google-antigravity");
        assert!(matches!(&out[..], [Action::Call { method: "provider.login", params, then: Then::LoginStarted(p) }] if params["provider"] == "google-antigravity" && p == "google-antigravity"));
        assert!(app.queue.is_empty() && app.session.is_none());
        assert!(matches!(&app.dialog, Some(Dialog::Login(l)) if l.provider == "google-antigravity"));
        app.on_reply(Then::LoginStarted("google-antigravity".into()), Ok(json!({ "login": "L1" })));
        let now = Instant::now();
        let out = app.on_tick(now);
        assert!(matches!(&out[..], [Action::Call { method: "provider.login.status", params, then: Then::LoginStatus(id) }] if params["login"] == "L1" && id == "L1"));
        assert!(app.on_tick(now).is_empty(), "one read at a time");
        // It asks for a code: typing answers, masked when secret, and Enter sends it.
        app.on_reply(Then::LoginStatus("L1".into()), Ok(json!({ "lines": ["open this URL to sign in:", "  https://x"], "ask": { "prompt": "Paste the code", "secret": false } })));
        typed(&mut app, "abc");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.login.answer", params, .. }] if params["answer"] == "abc"));
        // Done: the popup closes with a toast, and the lists are read again.
        let out = app.on_reply(Then::LoginStatus("L1".into()), Ok(json!({ "lines": ["logged in to google-antigravity as a@b"], "done": { "ok": true } })));
        assert!(app.dialog.is_none());
        assert_eq!(said(&app), Some("logged in to google-antigravity as a@b"));
        assert!(matches!(&out[..], [Action::Call { method: "providers.list", .. }]));
        // Esc ends a sign-in that runs.
        app.open_login("google-antigravity");
        app.on_reply(Then::LoginStarted("google-antigravity".into()), Ok(json!({ "login": "L2" })));
        let out = press(&mut app, key(KeyCode::Esc));
        assert!(matches!(&out[..], [Action::Call { method: "provider.login.cancel", params, .. }] if params["login"] == "L2"));
        assert!(app.dialog.is_none());
        // A failure stays on screen.
        app.open_login("google-antigravity");
        app.on_reply(Then::LoginStarted("google-antigravity".into()), Ok(json!({ "login": "L3" })));
        app.on_reply(Then::LoginStatus("L3".into()), Ok(json!({ "lines": ["lykos login: denied"], "done": { "ok": false } })));
        assert!(matches!(&app.dialog, Some(Dialog::Login(l)) if l.failed));
    }

    #[test]
    fn a_command_with_no_session_never_starts_one() {
        let mut app = App::new("/w".into());
        app.connected();
        app.providers = Some(vec![provider("anthropic", true, true, false)]);
        // `/login name` typed opens the popup.
        typed(&mut app, "/login anthropic");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.login", .. }]));
        app.dialog = None;
        // `/effort` and `/specialist` set what the next session starts with.
        typed(&mut app, "/effort high");
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        typed(&mut app, "/specialist plan");
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert_eq!((app.effort_now().as_deref(), app.specialist_now().as_deref()), (Some("high"), Some("plan")));
        // One that needs a conversation says so.
        typed(&mut app, "/compact");
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert_eq!(said(&app), Some("/compact needs a conversation: send a message first"));
        assert!(app.session.is_none() && app.queue.is_empty() && !app.starting);
        // The first message starts the session, which is told the effort and the specialist first.
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), [Action::Start { model: None }]);
        app.started("s1".into());
        assert_eq!(app.queue, ["/specialist plan", "/effort high", "hi"]);
    }

    #[test]
    fn the_effort_and_specialist_lists_open_with_no_session_from_the_server() {
        let mut app = App::new("/w".into());
        app.connected();
        let out = app.open_list(List::Agents);
        assert!(matches!(&out[..], [Action::Call { method: "session.preview", .. }]));
        app.on_reply(Then::Preview, Ok(json!({ "efforts": ["low", "high"], "specialists": [{ "name": "build", "description": "" }, { "name": "plan", "description": "" }] })));
        assert_eq!(app.list_rows(&List::Agents, "").len(), 2);
        app.dialog = Some(Dialog::List { list: List::Agents, query: String::new(), selected: 1 });
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert_eq!(app.specialist_now().as_deref(), Some("plan"));
        assert_eq!(app.list_rows(&List::Efforts, "").iter().map(|r| r.value.as_str()).collect::<Vec<_>>(), ["low", "high"]);
    }

    #[test]
    fn the_mouse_selects_what_it_is_over_clicks_it_and_scrolls_what_is_under_it() {
        use crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
        let mouse = |kind, column, row| MouseEvent { kind, column, row, modifiers: KeyModifiers::NONE };
        let mut app = App::new("/w".into());
        app.connected();
        app.dialog = Some(Dialog::List { list: List::Efforts, query: String::new(), selected: 0 });
        app.preview = Some(SessionOptions { model: String::new(), models: vec![], effort: None, efforts: vec!["low".into(), "medium".into(), "high".into()], specialist: String::new(), specialists: vec![], providers: vec![] });
        {
            let mut h = app.hits.borrow_mut();
            h.dialog = Some((10, 5, 40, 10));
            h.dialog_rows = vec![(7, 0), (8, 1), (9, 2)];
        }
        let now = Instant::now();
        app.on_mouse(mouse(MouseEventKind::Moved, 20, 9), now);
        assert!(matches!(app.dialog, Some(Dialog::List { selected: 2, .. })), "moving over a row selects it");
        app.on_mouse(mouse(MouseEventKind::ScrollUp, 20, 9), now);
        assert!(matches!(app.dialog, Some(Dialog::List { selected: 1, .. })), "the wheel inside moves the selection");
        let before = app.scroll;
        app.on_mouse(mouse(MouseEventKind::ScrollUp, 1, 1), now);
        assert_eq!(app.scroll, before + 3, "the wheel outside scrolls the chat");
        app.on_mouse(mouse(MouseEventKind::Down(MouseButton::Left), 20, 9), now);
        assert!(app.dialog.is_none(), "a click is Enter");
        assert_eq!(app.effort_now().as_deref(), Some("high"));
        // A click outside a list closes it.
        app.dialog = Some(Dialog::Help { scroll: 0 });
        app.on_mouse(mouse(MouseEventKind::ScrollDown, 20, 9), now);
        assert!(matches!(app.dialog, Some(Dialog::Help { scroll: 3 })), "a page scrolls under the wheel");
        app.on_mouse(mouse(MouseEventKind::Down(MouseButton::Left), 1, 1), now);
        assert!(app.dialog.is_none());
    }

    #[test]
    fn the_skill_list_asks_the_server_when_no_session_has_listed_skills() {
        let mut app = App::new("/w".into());
        app.connected();
        let out = app.open_skills();
        assert!(matches!(&out[..], [Action::Call { method: "skills.list", .. }]));
        assert!(app.skills_loading());
        app.on_reply(Then::Skills, Ok(json!({ "skills": [{ "name": "/skill:tdd", "description": "tests first" }] })));
        assert_eq!(app.skills("").iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["/skill:tdd"]);
        assert_eq!(app.palette("").iter().find(|r| r.id == SKILLS_ROW).map(|r| r.keys.as_str()), Some("1"));
    }

    #[test]
    fn connect_asks_for_a_key_and_a_custom_provider_with_no_session_open() {
        let mut app = App::new("/w".into());
        app.connected();
        assert!(app.live().is_none());
        let form = |app: &App| match &app.dialog {
            Some(Dialog::Provider(f)) => f.clone(),
            other => panic!("no provider popup: {other:?}"),
        };
        app.ask_key("openai");
        assert!(press(&mut app, key(KeyCode::Enter)).is_empty());
        assert_eq!(form(&app).error.as_deref(), Some("API key is empty"));
        typed(&mut app, "sk-test");
        assert_eq!(form(&app).shown(crate::form::Field::Key), "•••••••", "masked");
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "credential.add", params, .. }] if params["key"] == "sk-test"));
        app.on_key_stored("logged in");
        assert!(app.dialog.is_none());
        // A custom provider: every field in one popup, the key with it.
        app.ask_custom();
        typed(&mut app, "local");
        press(&mut app, key(KeyCode::Tab));
        press(&mut app, key(KeyCode::Right));
        assert_eq!(form(&app).api, 1, "right picks the next API");
        press(&mut app, key(KeyCode::Left));
        press(&mut app, key(KeyCode::Enter));
        typed(&mut app, "http://localhost:11434/v1");
        press(&mut app, key(KeyCode::Down));
        app.on_paste("a, b");
        press(&mut app, key(KeyCode::Enter));
        typed(&mut app, "k1");
        press(&mut app, key(KeyCode::Enter));
        let out = press(&mut app, key(KeyCode::Enter));
        assert!(matches!(&out[..], [Action::Call { method: "provider.add", params, .. }] if params["id"] == "local" && params["models"] == "a, b" && params["api"] == "openai-completions" && params["scope"] == "global"));
        assert!(press(&mut app, key(KeyCode::Char('x'))).is_empty() && form(&app).models == "a, b", "busy: keys wait");
        app.on_reply(Then::ProviderAdded("local".into()), Err("provider local is declared already".into()));
        assert_eq!(form(&app).error.as_deref(), Some("provider local is declared already"), "the popup stays with the reason");
        let out = press(&mut app, key(KeyCode::Enter));
        let out = match &out[..] {
            [Action::Call { then, .. }] => app.on_reply(then.clone(), Ok(json!({ "path": "/c/config.yaml" }))),
            _ => panic!("{out:?}"),
        };
        assert!(matches!(&out[..], [Action::Call { method: "credential.add", params, .. }] if params["provider"] == "local" && params["key"] == "k1"));
        // A server that does not know the method is older than this TUI.
        app.on_reply(Then::KeyStored, Err("unknown method credential.add".into()));
        assert!(app.dialog.is_none() && app.notice.as_deref().is_some_and(|n| n.contains("Restart the engine server")));
    }

    #[test]
    fn the_palette_changes_a_setting_in_place_and_keeps_skills_in_their_own_list() {
        let mut app = idle();
        let commands = vec![CommandInfo { name: "/skill:tdd".into(), description: "tests first".into(), source: "skill".into() }];
        app.on_event(&Event { event: "commands".into(), session: "s1".into(), seq: 2, from: None, data: EventData::Commands { commands } });
        let rows = app.palette("");
        let at = rows.iter().position(|r| r.id == "session.verbosity.cycle").unwrap();
        assert_eq!(rows[at].value.as_deref(), Some(app.prefs.verbosity.name()));
        let before = app.prefs.verbosity;
        app.dialog = Some(Dialog::Palette { query: String::new(), selected: at });
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.prefs.verbosity, before.next());
        assert!(matches!(app.dialog, Some(Dialog::Palette { selected, .. }) if selected == at), "the palette stays");
        press(&mut app, key(KeyCode::Left));
        assert_eq!(app.prefs.verbosity, before);
        press(&mut app, key(KeyCode::Right));
        assert_eq!(app.prefs.verbosity, before.next());
        app.prefs.verbosity = before;
        // A slash command that does what an action does is one row: /connect shows on the provider.connect row.
        let all = app.palette("");
        assert_eq!(all.iter().filter(|r| r.id == "provider.connect" || r.slash.as_ref().is_some_and(|e| e.label == "/connect")).count(), 1);
        assert!(all.iter().any(|r| r.id == "provider.connect" && r.keys == "/connect"));
        // Skills are one row, and a search finds commands only.
        assert!(app.palette("tdd").iter().all(|r| r.slash.as_ref().is_none_or(|e| e.label != "/skill:tdd")));
        let at = app.palette("").iter().position(|r| r.id == SKILLS_ROW).unwrap();
        assert_eq!(app.palette("")[at].keys, "1");
        app.dialog = Some(Dialog::Palette { query: String::new(), selected: at });
        press(&mut app, key(KeyCode::Enter));
        assert!(matches!(app.dialog, Some(Dialog::Skills { .. })));
        typed(&mut app, "first");
        assert_eq!(app.skills("first").len(), 1, "the description is searched");
        press(&mut app, key(KeyCode::Enter));
        assert!(app.dialog.is_none());
        assert!(app.editor.text().starts_with("/skill:tdd"));
    }

    #[test]
    fn the_theme_list_previews_restores_on_escape_and_mode_switches_to_the_pair() {
        let mut app = idle();
        theme::set("sky");
        app.run("theme.switch", Instant::now(), 10);
        // Right/Left cycle variants of the highlighted family with live preview.
        press(&mut app, key(KeyCode::Right));
        assert_eq!(theme::c().name, "sky-high", "right cycles sky to high contrast");
        press(&mut app, key(KeyCode::Left));
        assert_eq!(theme::c().name, "sky", "left cycles back to medium contrast");
        press(&mut app, key(KeyCode::Up));
        assert_ne!(theme::c().name, "sky", "the theme under the cursor shows");
        press(&mut app, key(KeyCode::Esc));
        assert_eq!(theme::c().name, "sky", "esc puts it back");
        app.run("theme.switch", Instant::now(), 10);
        typed(&mut app, "latte");
        assert_eq!(theme::c().name, "catppuccin-latte");
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.prefs.theme.as_deref(), Some("catppuccin-latte"));
        app.run("theme.switch_mode", Instant::now(), 10);
        assert_eq!(theme::c().name, "catppuccin-mocha");
    }

    fn session_event(app: &mut App, id: &str, seq: u64, status: SessionStatus, ledger: &str, title: &str) -> Vec<Action> {
        let summary = SessionSummary {
            id: id.into(),
            cwd: "/w".into(),
            status,
            model: "m1".into(),
            title: Some(title.into()),
            started_at: "2026-11-23T00:00:00Z".into(),
            origin: "tui".into(),
            ledger_session_id: Some(ledger.into()),
            specialist: None,
            effort: None,
        };
        app.on_event(&Event { event: "session.status".into(), session: id.into(), seq, from: None, data: EventData::SessionStatus { session: summary } })
    }

    fn event(app: &mut App, id: &str, seq: u64, data: EventData) -> Vec<Action> {
        app.on_event(&Event { event: String::new(), session: id.into(), seq, from: None, data })
    }

    fn summary(id: &str, ledger: Option<&str>, status: SessionStatus) -> EventData {
        EventData::SessionStatus {
            session: SessionSummary {
                id: id.into(),
                cwd: "/w".into(),
                status,
                model: String::new(),
                title: None,
                started_at: "2026-11-25T00:00:00Z".into(),
                origin: "tui".into(),
                ledger_session_id: ledger.map(Into::into),
                specialist: None,
                effort: None,
            },
        }
    }

    #[test]
    fn a_session_open_here_is_shown_in_its_tab_even_while_it_starts_never_resumed_again() {
        let mut app = App::new("/w".into());
        app.connected();
        event(&mut app, "live-1", 1, summary("live-1", Some("ledger-1"), SessionStatus::Starting));
        app.started("live-1".into());
        event(&mut app, "live-2", 1, summary("live-2", None, SessionStatus::Idle));
        app.started("live-2".into());
        assert!(!app.animating());
        let out = app.open_session("ledger-1", None);
        assert!(calls(&out).is_empty(), "{out:?}");
        assert_eq!(app.session.as_deref(), Some("live-1"));
        assert!(app.animating(), "the spinner of a starting session turns");
        assert_eq!(app.tabs.open.len(), 2);
    }

    #[test]
    fn a_session_that_cannot_start_leaves_no_tab_and_says_why() {
        let mut app = App::new("/w".into());
        app.connected();
        event(&mut app, "live-1", 1, summary("live-1", Some("ledger-1"), SessionStatus::Starting));
        app.started("live-1".into());
        event(&mut app, "live-1", 2, EventData::System { text: "the session could not start: unknown model".into(), level: None });
        event(&mut app, "live-1", 3, summary("live-1", Some("ledger-1"), SessionStatus::Closed));
        assert!(app.tabs.open.is_empty());
        assert_eq!(app.session, None);
        assert!(app.toasts.iter().any(|t| t.text.contains("unknown model")));
    }

    #[test]
    fn a_refused_resume_returns_the_typed_prompt_to_the_composer_with_the_reason() {
        // Active tab case: opened from the list (Idle), prompt triggers Starting, refusal sends System + PromptSet + Closed.
        let mut app = App::new("/w".into());
        app.connected();
        event(&mut app, "s1", 1, summary("s1", Some("L1"), SessionStatus::Idle));
        app.started("s1".into());
        event(&mut app, "s1", 2, summary("s1", Some("L1"), SessionStatus::Starting));
        event(&mut app, "s1", 3, EventData::System { text: "the session could not start: claimed elsewhere".into(), level: None });
        event(&mut app, "s1", 4, EventData::PromptSet { text: "keep this long prompt".into() });
        event(&mut app, "s1", 5, summary("s1", Some("L1"), SessionStatus::Closed));
        assert_eq!(app.editor.text(), "keep this long prompt");
        assert!(app.toasts.iter().any(|t| t.text.contains("claimed elsewhere")));

        // Background tab case: user switched to s2 while s1 was starting; s1's refused prompt still lands in the composer.
        let mut bg = App::new("/w".into());
        bg.connected();
        event(&mut bg, "s1", 1, summary("s1", Some("L1"), SessionStatus::Idle));
        bg.started("s1".into());
        event(&mut bg, "s2", 1, summary("s2", Some("L2"), SessionStatus::Idle));
        bg.started("s2".into());
        event(&mut bg, "s1", 2, summary("s1", Some("L1"), SessionStatus::Starting));
        event(&mut bg, "s1", 3, EventData::System { text: "the session could not start: claimed elsewhere".into(), level: None });
        event(&mut bg, "s1", 4, EventData::PromptSet { text: "background prompt".into() });
        event(&mut bg, "s1", 5, summary("s1", Some("L1"), SessionStatus::Closed));
        assert_eq!(bg.editor.text(), "background prompt");
        assert!(bg.toasts.iter().any(|t| t.text.contains("claimed elsewhere")));
    }

    /// A session's status as the server sends it: in `cwd`, as the server spelled it.
    fn status_in(app: &mut App, id: &str, seq: u64, status: SessionStatus, cwd: &str) -> Vec<Action> {
        let mut data = summary(id, Some("L1"), status);
        if let EventData::SessionStatus { session } = &mut data {
            session.cwd = cwd.into();
        }
        event(app, id, seq, data)
    }

    #[test]
    fn a_fork_that_cannot_start_keeps_its_tab_and_says_why_in_it() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        status(&mut app, 3, SessionStatus::Idle);
        // The parent ended into its fork, and the fork was refused.
        status(&mut app, 4, SessionStatus::Starting);
        event(&mut app, "s1", 5, EventData::System { text: "the session could not start: snapshot-captured".into(), level: None });
        status(&mut app, 6, SessionStatus::Closed);
        assert_eq!(app.tabs.open, ["s1"]);
        assert_eq!(app.session.as_deref(), Some("s1"));
        assert!(app.current().unwrap().items.iter().any(|i| matches!(i, Item::System(t) if t.contains("snapshot-captured"))));
        assert!(!app.toasts.iter().any(|t| t.text.contains("snapshot-captured")), "no toast for a tab that stays");
    }

    #[test]
    fn a_reset_drops_where_the_timeline_jumped() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "first prompt".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::MessageDelta { text: "answer".into(), output_tokens: None });
        app.jumped.set(Some(7));
        app.jump.set(Some(0));
        event(&mut app, "s1", 4, EventData::TranscriptReset);
        assert_eq!(app.jumped.get(), None);
        assert_eq!(app.jump.get(), None);
        assert_eq!(app.scroll_now(), 0);
    }

    #[test]
    fn the_mode_badge_follows_the_shown_project_whatever_its_spelling() {
        let mut app = App::new("C:/w/".into());
        let asked = calls(&app.connected());
        assert_eq!(asked, [("permissions.get", json!({ "cwd": "C:/w/" }))]);
        app.on_reply(Then::Mode("C:/w/".into()), Ok(json!({ "mode": "auto" })));
        app.started("s1".into());
        // The server resolved the directory: another spelling of the same one asks nothing and keeps the badge.
        let out = status_in(&mut app, "s1", 1, SessionStatus::Idle, if cfg!(windows) { "c:\\w" } else { "C:/w" });
        assert!(calls(&out).is_empty(), "{out:?}");
        assert_eq!(app.mode_now(), Some("auto"));
        // A session in another directory asks for that one's, once.
        app.started("s2".into());
        let out = status_in(&mut app, "s2", 1, SessionStatus::Idle, "/t/one");
        assert_eq!(calls(&out), [("permissions.get", json!({ "cwd": "/t/one" }))]);
        assert_eq!(app.mode_now(), None, "not known yet");
        assert!(calls(&status_in(&mut app, "s2", 2, SessionStatus::Running, "/t/one")).is_empty(), "asked already");
        app.on_reply(Then::Mode("/t/one".into()), Ok(json!({ "mode": "manual" })));
        assert_eq!(app.mode_now(), Some("manual"));
        // Back on the first tab, the badge reads its project again.
        let out = app.run("session.tab.previous", Instant::now(), 10).unwrap();
        assert_eq!(calls(&out).iter().filter(|(m, _)| *m == "permissions.get").count(), 1, "{out:?}");
        app.on_reply(Then::Mode(app.work_dir()), Ok(json!({ "mode": "auto" })));
        assert_eq!(app.mode_now(), Some("auto"));
        // A new session shows the launch directory's mode: asked again when it is not the one known.
        app.run("session.tab.next", Instant::now(), 10).unwrap();
        app.on_reply(Then::Mode("/t/one".into()), Ok(json!({ "mode": "manual" })));
        let out = app.run("session.new", Instant::now(), 10).unwrap();
        assert_eq!(calls(&out), [("permissions.get", json!({ "cwd": "C:/w/" }))]);
    }

    #[test]
    fn a_backslash_separates_directories_only_on_windows() {
        assert!(same_dir("/tmp/a/b/", "/tmp/a/b"));
        assert_eq!(same_dir("/tmp/a\\b", "/tmp/a/b"), cfg!(windows), "elsewhere a backslash is part of a name");
        assert_eq!(same_dir("C:\\W\\", "c:/w"), cfg!(windows));
    }

    #[test]
    fn a_late_mode_answer_for_a_project_no_longer_shown_leaves_the_badge() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s2".into());
        status_in(&mut app, "s2", 1, SessionStatus::Idle, "/t/one");
        app.on_reply(Then::Mode("/t/one".into()), Ok(json!({ "mode": "auto" })));
        assert_eq!(app.mode_now(), Some("auto"));
        // The launch directory's answer, asked before the tab moved, arrives last.
        app.on_reply(Then::Mode("/w".into()), Ok(json!({ "mode": "manual" })));
        assert_eq!(app.mode_now(), Some("auto"));
    }

    #[test]
    fn a_failed_mode_read_is_asked_again_when_the_project_is_shown_again() {
        let mut app = App::new("/w".into());
        app.connected();
        app.on_reply(Then::Mode("/w".into()), Err("no server".into()));
        assert_eq!(app.mode_now(), None);
        let out = app.run("session.new", Instant::now(), 10).unwrap();
        assert_eq!(calls(&out), [("permissions.get", json!({ "cwd": "/w" }))]);
    }

    #[test]
    fn a_permissions_reply_is_filed_under_the_project_it_was_asked_for() {
        let mut app = App::new("/w".into());
        app.connected();
        app.on_reply(Then::Mode("/w".into()), Ok(json!({ "mode": "manual" })));
        app.on_reply(Then::Permissions("/elsewhere".into()), Ok(json!({ "mode": "auto", "outside": { "read": "ask", "write": "ask" }, "extraDirs": [], "allow": [] })));
        assert_eq!(app.mode_now(), Some("manual"), "the other project's mode is not this one's");
    }

    #[test]
    fn rename_and_export_name_the_shown_sessions_directory() {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        status_in(&mut app, "s1", 1, SessionStatus::Idle, "/t/one");
        app.run("session.export", Instant::now(), 10).unwrap();
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.export", json!({ "cwd": "/t/one", "ledgerSessionId": "L1", "file": "session-L1.md" }))]);
        app.run("session.rename", Instant::now(), 10).unwrap();
        assert!(matches!(&app.dialog, Some(Dialog::Input { purpose: Purpose::Rename { cwd, .. }, .. }) if cwd == "/t/one"));
    }

    fn calls(out: &[Action]) -> Vec<(&'static str, Value)> {
        out.iter().filter_map(|a| if let Action::Call { method, params, .. } = a { Some((*method, params.clone())) } else { None }).collect()
    }

    fn two_tabs() -> App {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        session_event(&mut app, "s1", 1, SessionStatus::Idle, "L1", "first");
        app.started("s2".into());
        session_event(&mut app, "s2", 1, SessionStatus::Idle, "L2", "second");
        app
    }

    /// PR 88 audit finding 51: a session that ended with no tab to show or reopen leaves the store.
    #[test]
    fn a_closed_session_with_no_tab_is_forgotten() {
        let mut app = two_tabs();
        app.run("session.tab.close", Instant::now(), 10);
        assert!(app.store.sessions.contains_key("s2"), "a closed tab can be reopened");
        session_event(&mut app, "s2", 2, SessionStatus::Closed, "L2", "second");
        assert!(app.store.sessions.contains_key("s2"), "still reopenable after it ended");
        app.tabs.forget_closed("s2");
        session_event(&mut app, "s2", 3, SessionStatus::Closed, "L2", "second");
        assert!(!app.store.sessions.contains_key("s2"), "ended, no tab: forgotten");
        session_event(&mut app, "s2", 4, SessionStatus::Closed, "L2", "second");
        assert!(!app.store.sessions.contains_key("s2"), "a later status does not bring an empty one back");
        assert!(app.store.sessions.contains_key("s1"), "the open tab keeps its session");
    }

    #[test]
    fn a_reopened_session_is_not_sent_the_next_sessions_picks() {
        let mut app = App::new("/w".into());
        app.connected();
        app.next_effort = Some("high".into());
        app.next_specialist = Some("debug".into());
        let out = app.on_reply(Then::Started { replaces: None }, Ok(json!({ "id": "old" })));
        assert!(!out.iter().any(|a| matches!(a, Action::Prompt { .. })), "nothing is sent to it: {out:?}");
        assert!(app.queue.is_empty(), "PR 88 finding 58: {:?}", app.queue);
        assert_eq!(app.next_effort.as_deref(), Some("high"), "the picks wait for the next new session");
        assert_eq!(app.effort_now(), None, "finding 59: its effort is unknown until it says");
        assert_eq!(app.specialist_now(), None);
    }

    #[test]
    fn a_reopened_tab_names_its_own_model_not_the_next_sessions() {
        let mut app = two_tabs();
        app.next_model = Some("other/default".into());
        assert_eq!(app.model_now().as_deref(), Some("m1"), "PR 88 finding 25");
    }

    #[test]
    fn a_click_on_a_tab_shows_its_session() {
        let mut app = two_tabs();
        crate::view::draw(&app, &mut lykos_term::Buffer::new(100, 30));
        let (x0, _, id) = app.tab_hits.borrow()[0].clone();
        assert_eq!(id, "s1");
        let click = MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: x0 + 1, row: 0, modifiers: KeyModifiers::NONE };
        app.on_mouse(click, Instant::now());
        assert_eq!(app.session.as_deref(), Some("s1"));
    }

    #[test]
    fn tabs_cycle_close_to_the_neighbour_reopen_and_mark_a_finished_turn_unread() {
        let mut app = two_tabs();
        assert_eq!(app.tabs.open, ["s1", "s2"]);
        assert_eq!(app.session.as_deref(), Some("s2"));
        event(&mut app, "s1", 2, EventData::TurnEnd);
        assert!(app.tabs.unread.contains("s1"), "a turn that ended out of sight is unread");
        let out = press(&mut app, KeyEvent::new(KeyCode::Up, KeyModifiers::ALT));
        assert_eq!(app.session.as_deref(), Some("s1"));
        assert_eq!(out, vec![Action::Options { session: "s1".into(), wake: false }], "the lists are asked for the tab shown");
        assert!(app.tabs.unread.is_empty());
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('w')));
        assert_eq!(app.tabs.open, ["s2"]);
        assert_eq!(app.session.as_deref(), Some("s2"));
        press(&mut app, KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL | KeyModifiers::SHIFT));
        assert_eq!(app.tabs.open, ["s1", "s2"], "reopened where it was");
        assert_eq!(app.session.as_deref(), Some("s1"));
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('2')));
        assert_eq!(app.session.as_deref(), Some("s2"));
        // A new session: the home screen, and the next prompt starts one.
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('n')));
        assert!(app.session.is_none());
        typed(&mut app, "hi");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Start { model: None }]);
    }

    #[test]
    fn undo_redo_fork_and_compact_run_the_sessions_commands_and_an_undone_prompt_comes_back() {
        let mut app = idle();
        for (k, cmd) in [('u', "/undo"), ('r', "/redo"), ('c', "/compact")] {
            press(&mut app, ctrl('x'));
            assert_eq!(sent(&press(&mut app, key(KeyCode::Char(k)))), [cmd]);
        }
        assert_eq!(sent(&app.run("session.fork", Instant::now(), 10).unwrap()), ["/fork"]);
        typed(&mut app, "draft");
        event(&mut app, "s1", 2, EventData::PromptSet { text: "do it again".into() });
        assert_eq!(app.editor.text(), "do it again\ndraft", "the undone prompt goes ahead of the draft");
        event(&mut app, "s1", 3, EventData::PromptSet { text: String::new() });
        assert_eq!(app.editor.text(), "do it again\ndraft", "a redo's empty text leaves the box alone");
    }

    #[test]
    fn an_undone_prompt_from_a_background_tab_waits_for_that_tab() {
        let mut app = two_tabs();
        assert_eq!(app.session.as_deref(), Some("s2"));
        event(&mut app, "s1", 2, EventData::PromptSet { text: "do it again".into() });
        assert_eq!(app.editor.text(), "", "s2's box is not s1's draft");
        app.activate("s1".into());
        assert_eq!(app.editor.text(), "do it again", "the draft arrives with its tab");
    }

    #[test]
    fn a_delegated_session_lists_with_its_owner_and_opens_as_a_watch() {
        let mut app = two_tabs();
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('l')));
        let today = format!("{}T09:30:00Z", crate::clock::utc_date(crate::clock::now()));
        app.on_reply(Then::History, Ok(json!({
            "rows": [{ "id": "D1", "title": null, "startedUtc": today, "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": false, "projectPath": null, "projectName": null }],
            "live": {},
            "delegated": { "D1": { "owner": "mcp", "state": "running", "startedAt": today, "specialist": "general" } }
        })));
        assert_eq!(app.session_rows("", None)[0].detail, "MCP running · 09:30");
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.watch", json!({ "cwd": "/w", "id": "D1" }))], "watched, not resumed: its owner keeps it");
        assert_eq!(owner_label("run"), Some("lykos run"));
        assert_eq!(owner_label("tui"), None);
    }

    #[test]
    fn the_session_list_groups_pins_resumes_renames_and_archives_on_a_second_press() {
        let mut app = two_tabs();
        press(&mut app, ctrl('x'));
        let out = press(&mut app, key(KeyCode::Char('l')));
        assert_eq!(calls(&out), [("sessions.history", json!({ "cwd": "/w", "all": false, "archived": true }))]);
        let today = format!("{}T09:30:00Z", crate::clock::utc_date(crate::clock::now()));
        let history = json!({
            "rows": [
                { "id": "L2", "title": "second", "startedUtc": today, "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null },
                { "id": "L1", "title": "first", "startedUtc": "2026-01-02T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null },
                { "id": "L0", "title": "old", "startedUtc": "2026-01-01T08:00:00Z", "endedUtc": "2026-01-01T09:00:00Z", "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null },
                { "id": "C1", "title": "a subagent", "startedUtc": "2026-01-01T08:10:00Z", "endedUtc": null, "model": null, "parentSessionId": "L0", "archived": false, "resumable": false, "projectPath": null, "projectName": null }
            ],
            "live": { "L1": "s1", "L2": "s2" }
        });
        app.on_reply(Then::History, Ok(history));
        let day = |d: &str| crate::clock::day_label(d, crate::clock::now());
        let rows = app.session_rows("", None);
        let groups: Vec<(&str, &str)> = rows.iter().map(|r| (r.value.as_str(), r.group.as_str())).collect();
        assert_eq!(groups, [("L2", "Today"), ("L1", day("2026-01-02").as_str()), ("L0", day("2026-01-01").as_str())], "root sessions only, by day");
        assert!(rows[0].current, "the session shown is marked");
        // Pin the third: it moves to the top under Pinned.
        press(&mut app, key(KeyCode::Down));
        press(&mut app, key(KeyCode::Down));
        press(&mut app, ctrl('f'));
        assert_eq!(app.session_rows("", None)[0].group, "Pinned");
        assert_eq!(app.session_rows("", None)[0].value, "L0");
        // A live session is its tab; one that is not is resumed. The selection stayed on the third row: L1.
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.session.as_deref(), Some("s1"));
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('l')));
        app.on_reply(Then::History, Ok(json!({ "rows": [{ "id": "L0", "title": "old", "startedUtc": "2026-01-01T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": "/p", "projectName": null }], "live": {} })));
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.start", json!({ "cwd": "/p", "origin": "tui", "resume": "L0" }))]);
        assert_eq!(app.on_reply(Then::Started { replaces: None }, Ok(json!({ "id": "s3" }))), vec![]);
        assert_eq!(app.tabs.open, ["s1", "s2", "s3"]);
        // Delete arms on the first press and archives on the second.
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('l')));
        app.on_reply(Then::History, Ok(json!({ "rows": [{ "id": "L0", "title": "old", "startedUtc": "2026-01-01T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null }], "live": {} })));
        assert!(calls(&press(&mut app, ctrl('d'))).is_empty());
        assert!(app.session_rows("", Some("L0"))[0].title.starts_with("Press ctrl+d again"));
        let out = press(&mut app, ctrl('d'));
        assert_eq!(calls(&out), [("session.archive", json!({ "cwd": "/w", "ledgerSessionId": "L0" }))]);
        let out = app.on_reply(Then::Refresh { all: false }, Err("no ledger".into()));
        assert_eq!(calls(&out), [("sessions.history", json!({ "cwd": "/w", "all": false, "archived": true }))], "a failed archive reloads the list");
        // PR 88 audit finding 46: an archived session is listed last, marked, and opens like any other.
        app.on_reply(Then::History, Ok(json!({ "rows": [
            { "id": "L0", "title": "old", "startedUtc": "2026-01-01T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": true, "resumable": true, "projectPath": null, "projectName": null },
            { "id": "L5", "title": "new", "startedUtc": "2026-01-03T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null }
        ], "live": {} })));
        let rows = app.session_rows("", None);
        let groups: Vec<(&str, &str)> = rows.iter().map(|r| (r.value.as_str(), r.group.as_str())).collect();
        assert_eq!(groups, [("L5", crate::clock::day_label("2026-01-03", crate::clock::now()).as_str()), ("L0", "Archived")], "archived last, pinned or not");
        assert!(rows[1].detail.starts_with("archived"), "{}", rows[1].detail);
        assert_eq!(app.session_rows("old", None)[0].value, "L0", "a search finds it");
        press(&mut app, key(KeyCode::Down));
        // An already-archived session cannot be archived again.
        assert!(press(&mut app, ctrl('d')).is_empty());
        assert!(matches!(app.dialog, Some(Dialog::Sessions { confirm: None, .. })));
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.start", json!({ "cwd": "/w", "origin": "tui", "resume": "L0" }))]);
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('l')));
        // Rename from the list.
        app.on_reply(Then::History, Ok(json!({ "rows": [{ "id": "L0", "title": "old", "startedUtc": "2026-01-01T08:00:00Z", "endedUtc": null, "model": null, "parentSessionId": null, "archived": false, "resumable": true, "projectPath": null, "projectName": null }], "live": {} })));
        press(&mut app, ctrl('r'));
        typed(&mut app, "er");
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.rename", json!({ "cwd": "/w", "ledgerSessionId": "L0", "title": "older" }))]);
    }

    /// A session of `n` prompts and answers, drawn once at 80x20 so the message keys have a layout.
    fn conversation(n: usize) -> App {
        let mut app = idle();
        let mut seq = 2;
        for i in 0..n {
            event(&mut app, "s1", seq, EventData::MessageUser { text: format!("prompt {i}"), prompt_id: None });
            event(&mut app, "s1", seq + 1, EventData::MessageDelta { text: format!("answer {i}"), output_tokens: None });
            event(&mut app, "s1", seq + 2, EventData::MessageEnd { model: None, duration_ms: None });
            seq += 3;
        }
        draw(&app);
        app
    }

    fn draw(app: &App) -> lykos_term::Buffer {
        let mut buf = lykos_term::Buffer::new(80, 20);
        crate::view::draw(app, &mut buf);
        buf
    }

    #[test]
    fn a_scrolled_up_view_stays_on_its_rows_while_the_reply_grows() {
        let mut app = conversation(10);
        event(&mut app, "s1", 32, EventData::MessageDelta { text: "start".into(), output_tokens: None });
        draw(&app);
        app.on_scroll(true, 12);
        draw(&app);
        let top = app.frame.get().unwrap().top;
        event(&mut app, "s1", 33, EventData::MessageDelta { text: "\n\nmore\n\nand more\n\nand more".into(), output_tokens: None });
        draw(&app);
        assert_eq!(app.frame.get().unwrap().top, top);
        app.on_scroll(false, 1);
        draw(&app);
        assert_eq!(app.frame.get().unwrap().top, top + 1, "and scrolls on from there");
    }

    #[test]
    fn a_copy_joins_the_lines_the_window_wrapped_and_leaves_codes_padding_out() {
        let mut app = idle();
        app.prefs.verbosity = crate::transcript::Verbosity::Medium;
        let words = (0..30).map(|n| format!("word{n}")).collect::<Vec<_>>().join(" ");
        event(&mut app, "s1", 2, EventData::MessageDelta { text: format!("{words}\n\n```sh\nls -la\n  pwd\n```\n"), output_tokens: None });
        draw(&app);
        let lay = app.laid.borrow().clone().unwrap();
        app.selection = Some(Selection { anchor: (0, 0), head: (lay.total - 1, 200), dragged: true });
        assert_eq!(app.selected_text().trim(), format!("{words}\n\nls -la\n  pwd"));
    }

    #[test]
    fn new_output_brings_a_scrolled_up_transcript_back_to_its_end() {
        let mut app = conversation(10);
        app.scroll_chat(true, 6);
        assert!(app.scroll > 0);
        // A number that moves is not output: the view stays where it was read.
        event(&mut app, "s1", 32, EventData::TurnEnd);
        assert!(app.scroll > 0);
        // A new prompt is a new block: it brings the end back.
        event(&mut app, "s1", 33, EventData::MessageUser { text: "next".into(), prompt_id: None });
        assert_eq!(app.scroll_now(), 0);
        event(&mut app, "s1", 34, EventData::MessageDelta { text: "an answer".into(), output_tokens: None });
        // More text for the reply already open keeps the place being read.
        draw(&app);
        app.scroll_chat(true, 6);
        assert!(app.scroll > 0);
        event(&mut app, "s1", 35, EventData::MessageDelta { text: " and more".into(), output_tokens: None });
        assert!(app.scroll > 0);
        event(&mut app, "s1", 36, EventData::ToolStart { tool_id: "t1".into(), name: "read".into(), summary: "a.rs".into(), args: serde_json::Value::Null, parent_id: None });
        assert_eq!(app.scroll_now(), 0);
    }

    #[test]
    fn the_message_keys_step_from_the_view_then_from_the_message_gone_to() {
        let mut app = conversation(10);
        let now = Instant::now();
        // From the bottom, the previous message is the last one starting above the view's top.
        app.run("session.message.previous", now, 10);
        let first = app.jump.get().expect("a jump");
        assert!(matches!(app.current().unwrap().items[first], Item::User(_) | Item::Assistant(_)));
        draw(&app);
        app.run("session.message.previous", now, 10);
        assert_eq!(app.jump.get(), Some(first - 1), "the next step is from the message gone to");
        app.run("session.message.user.previous", now, 10);
        let user = app.jump.get().unwrap();
        assert!(matches!(app.current().unwrap().items[user], Item::User(_)) && user < first - 1);
        app.run("session.message.user.next", now, 10);
        assert_eq!(app.jump.get(), Some(user + 2));
        app.run("session.messages_last_user", now, 10);
        assert_eq!(app.jump.get(), Some(18), "prompt 9");
        app.on_scroll(true, 3);
        assert_eq!(app.nav, None, "scrolling forgets the message gone to");
    }

    #[test]
    fn copy_takes_the_last_answer_and_says_when_there_is_none() {
        let mut app = idle();
        let now = Instant::now();
        assert_eq!(app.run("messages.copy", now, 10).unwrap(), Vec::new());
        assert_eq!(said(&app), Some("No assistant messages found"));
        event(&mut app, "s1", 2, EventData::MessageUser { text: "hi".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::MessageDelta { text: "  hello  ".into(), output_tokens: None });
        assert_eq!(app.run("messages.copy", now, 10).unwrap(), vec![Action::Copy("hello".into())]);
        assert_eq!(said(&app), Some("Message copied to clipboard!"));
        assert!(crate::menu::LOCAL.iter().any(|(l, name, _)| *name == "/copy" && *l == Local::Run("messages.copy")));
    }

    #[test]
    fn the_toggles_flip_and_their_titles_say_what_they_will_do() {
        let mut app = idle();
        let def = |id: &str| keymap::DEFS.iter().find(|d| d.id == id).unwrap();
        let now = Instant::now();
        assert_eq!(app.title(def("session.verbosity.cycle")), "Verbosity: Low");
        app.run("session.verbosity.cycle", now, 10);
        assert_eq!(app.title(def("session.verbosity.cycle")), "Verbosity: Medium");
        assert_eq!(app.title(def("session.toggle.thinking")), "Expand thinking");
        app.run("session.toggle.thinking", now, 10);
        assert_eq!((app.prefs.show_thinking, app.title(def("session.toggle.thinking"))), (true, "Collapse thinking".to_string()));
        app.run("session.toggle.exploration_grouping", now, 10);
        assert_eq!(app.title(def("session.toggle.exploration_grouping")), "Group related tool calls");
        app.run("app.toggle.animations", now, 10);
        assert_eq!(app.title(def("app.toggle.animations")), "Enable animations");
        app.run("session.toggle.scrollbar", now, 10);
        assert!(app.prefs.scrollbar);
        let s: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(s.contains('│'), "the scrollbar draws");
    }

    #[test]
    fn an_answer_is_drawn_as_markdown_and_a_click_on_its_link_opens_it() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "go".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::MessageDelta { text: "## Done\nsee **the** [docs](https://example.com) now".into(), output_tokens: None });
        let s: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(s.contains("Done") && !s.contains("## Done") && s.contains("see the docs now"), "{s}");
        let lay = app.laid.borrow().clone().unwrap();
        let f = app.frame.get().unwrap();
        let row = (0..lay.total).find(|r| lay.row(*r).is_some_and(|x| x.text.contains("docs"))).unwrap();
        let r = lay.row(row).unwrap();
        let col = r.indent + r.text.find("docs").unwrap() as u16 + 1;
        let at = MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: f.x + col, row: f.y + (row - f.top) as u16, modifiers: KeyModifiers::NONE };
        app.on_mouse(at, Instant::now());
        let up = app.on_mouse(MouseEvent { kind: MouseEventKind::Up(MouseButton::Left), ..at }, Instant::now());
        assert_eq!(up, vec![Action::OpenUrl("https://example.com".into())]);
        // A click beside it opens nothing.
        app.on_mouse(MouseEvent { column: f.x + r.indent, ..at }, Instant::now());
        assert_eq!(app.on_mouse(MouseEvent { kind: MouseEventKind::Up(MouseButton::Left), column: f.x + r.indent, ..at }, Instant::now()), vec![]);
        // The mouse over it shows it reversed; off it, plain.
        let reversed = |app: &App| {
            let b = draw(app);
            b.get(f.x + col, f.y + (row - f.top) as u16).style.attr.with(lykos_term::Attr::REVERSE) == b.get(f.x + col, f.y + (row - f.top) as u16).style.attr
        };
        app.on_mouse(MouseEvent { kind: MouseEventKind::Moved, ..at }, Instant::now());
        assert_eq!(app.hover.as_deref(), Some("https://example.com"));
        assert!(reversed(&app));
        app.on_mouse(MouseEvent { kind: MouseEventKind::Moved, column: f.x + r.indent, ..at }, Instant::now());
        assert!(app.hover.is_none() && !reversed(&app));
    }

    #[test]
    fn a_double_click_or_ctrl_click_on_a_prompt_opens_its_message_actions() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "go".into(), prompt_id: Some("p_1".into()) });
        event(&mut app, "s1", 3, EventData::MessageDelta { text: "done".into(), output_tokens: None });
        event(&mut app, "s1", 4, EventData::MessageUser { text: "go".into(), prompt_id: Some("p_2".into()) });
        draw(&app);
        let lay = app.laid.borrow().clone().unwrap();
        let f = app.frame.get().unwrap();
        let first = lay.item_row(0).unwrap();
        let r = lay.row(first).unwrap();
        let at = MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: f.x + r.indent + 1, row: f.y + (first - f.top) as u16, modifiers: KeyModifiers::NONE };
        let up = MouseEvent { kind: MouseEventKind::Up(MouseButton::Left), ..at };
        let t = Instant::now();
        app.on_mouse(at, t);
        app.on_mouse(up, t);
        assert_eq!(app.dialog, None, "one click opens nothing");
        app.on_mouse(at, t + Duration::from_millis(100));
        assert_eq!(app.dialog, Some(Dialog::Message { item: 0, selected: 0 }));
        let s: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(s.contains("Message actions") && s.contains("Revert") && s.contains("Copy") && s.contains("Fork"), "{s}");
        // BFR-15: Revert and Fork target the prompt by its stable id, not by text + count.
        assert_eq!(sent(&press(&mut app, key(KeyCode::Enter))), ["/__rewind id:p_1"]);
        app.on_mouse(MouseEvent { modifiers: KeyModifiers::CONTROL, ..at }, t + Duration::from_secs(5));
        press(&mut app, key(KeyCode::Down));
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Copy("go".into())]);
        app.on_mouse(MouseEvent { modifiers: KeyModifiers::CONTROL, ..at }, t + Duration::from_secs(9));
        press(&mut app, key(KeyCode::Up));
        assert_eq!(sent(&press(&mut app, key(KeyCode::Enter))), ["/__fork id:p_1"]);
    }

    #[test]
    fn bfr15_revert_and_fork_use_stable_prompt_id_and_ignore_steers_and_job_wakes() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "continue".into(), prompt_id: Some("p_first".into()) });
        event(&mut app, "s1", 3, EventData::MessageUser { text: "continue".into(), prompt_id: None }); // steer
        event(&mut app, "s1", 4, EventData::MessageUser { text: "job exited".into(), prompt_id: None }); // job-wake
        event(&mut app, "s1", 5, EventData::MessageUser { text: "continue".into(), prompt_id: Some("p_second".into()) });
        // Reverting the second prompt targets p_second even though a steer had the same text.
        assert_eq!(sent(&app.message_action(3, 0)), ["/__rewind id:p_second"]);
        // Forking the first prompt targets p_first.
        assert_eq!(sent(&app.message_action(0, 2)), ["/__fork id:p_first"]);
        // Steer and job-wake items (prompt_id: None) refuse Revert and Fork, while Copy still works.
        assert!(sent(&app.message_action(1, 0)).is_empty());
        assert!(sent(&app.message_action(2, 2)).is_empty());
        assert_eq!(app.message_action(1, 1), vec![Action::Copy("continue".into())]);
    }

    #[test]
    fn a_click_opens_a_group_and_a_drag_selects_and_copies() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "go".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::ToolStart { tool_id: "t1".into(), name: "bash".into(), summary: "ls".into(), args: Value::Null, parent_id: None });
        event(&mut app, "s1", 4, EventData::ToolEnd { note: None, tool_id: "t1".into(), name: "bash".into(), ok: true, preview: None, diff: None, parent_id: None, duration_ms: None });
        event(&mut app, "s1", 5, EventData::MessageDelta { text: "done here".into(), output_tokens: None });
        draw(&app);
        let f = app.frame.get().unwrap();
        let lay = app.laid.borrow().clone().unwrap();
        let head = (0..lay.total).find(|r| lay.head_at(*r).is_some()).expect("the activity's line");
        let at = |r: usize, col: u16| (f.x + col, f.y + (r - f.top) as u16);
        let mouse = |kind, (column, row): (u16, u16)| MouseEvent { kind, column, row, modifiers: KeyModifiers::NONE };
        let (x, y) = at(head, 2);
        app.on_mouse(mouse(MouseEventKind::Down(MouseButton::Left), (x, y)), Instant::now());
        app.on_mouse(mouse(MouseEventKind::Up(MouseButton::Left), (x, y)), Instant::now());
        assert_eq!(app.opened["s1"].values().copied().collect::<Vec<_>>(), [true], "the click opened it");
        let s: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(s.contains("$ ls"), "its tool shows {s}");
        // Select "done" on the answer's row.
        let lay = app.laid.borrow().clone().unwrap();
        let f = app.frame.get().unwrap();
        let row = (0..lay.total).find(|r| lay.row(*r).is_some_and(|x| x.text.contains("done here"))).unwrap();
        let indent = lay.row(row).unwrap().indent;
        let at = |col: u16| (f.x + indent + col, f.y + (row - f.top) as u16);
        app.on_mouse(mouse(MouseEventKind::Down(MouseButton::Left), at(0)), Instant::now());
        app.on_mouse(mouse(MouseEventKind::Drag(MouseButton::Left), at(3)), Instant::now());
        let up = app.on_mouse(mouse(MouseEventKind::Up(MouseButton::Left), at(3)), Instant::now());
        if COPY_ON_SELECT {
            assert_eq!(up, vec![Action::Copy("done".into())]);
        } else {
            assert_eq!(up, Vec::new(), "on Windows the release keeps the selection");
            assert_eq!(press(&mut app, ctrl('c')), vec![Action::Copy("done".into())]);
            assert!(app.selection.is_some(), "ctrl+c copies and keeps the selection");
            assert_eq!(app.on_mouse(mouse(MouseEventKind::Down(MouseButton::Right), at(0)), Instant::now()), vec![Action::Copy("done".into())]);
        }
        assert_eq!(said(&app), Some("Copied to clipboard"));
        assert_eq!(press(&mut app, key(KeyCode::Esc)), Vec::new());
        assert_eq!(app.selection, None, "esc clears it");
        assert!(app.editor.text().is_empty());
    }

    #[test]
    fn a_click_on_a_tool_or_its_more_lines_row_toggles_full_output() {
        let mut app = idle();
        app.prefs.verbosity = crate::transcript::Verbosity::Medium;
        let out = (1..=8).map(|n| format!("out-{n}")).collect::<Vec<_>>().join("\n");
        event(&mut app, "s1", 2, EventData::MessageUser { text: "go".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::ToolStart { tool_id: "t1".into(), name: "bash".into(), summary: "seq 8".into(), args: Value::Null, parent_id: None });
        event(&mut app, "s1", 4, EventData::ToolEnd { note: None, tool_id: "t1".into(), name: "bash".into(), ok: true, preview: Some(out), diff: None, parent_id: None, duration_ms: None });
        event(&mut app, "s1", 5, EventData::MessageDelta { text: "done".into(), output_tokens: None });
        let before: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(before.contains("… +5 lines") && before.contains("out-8") && !before.contains("out-1"), "{before}");

        let f = app.frame.get().unwrap();
        let lay = app.laid.borrow().clone().unwrap();
        let more_row = (0..lay.total).find(|&r| lay.row(r).is_some_and(|x| x.text == "… +5 lines")).expect("truncation row");
        let click = |app: &mut App, r: usize| {
            let f = app.frame.get().unwrap();
            let pos = (f.x + 5, f.y + (r - f.top) as u16);
            let m = |kind| MouseEvent { kind, column: pos.0, row: pos.1, modifiers: KeyModifiers::NONE };
            app.on_mouse(m(MouseEventKind::Down(MouseButton::Left)), Instant::now());
            app.on_mouse(m(MouseEventKind::Up(MouseButton::Left)), Instant::now());
        };
        let _ = f;
        click(&mut app, more_row);
        let expanded: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(expanded.contains("out-1") && expanded.contains("out-8") && !expanded.contains("… +5 lines"), "{expanded}");

        let lay = app.laid.borrow().clone().unwrap();
        let tool_row = (0..lay.total).find(|&r| lay.row(r).is_some_and(|x| x.text == "$ seq 8")).expect("tool header row");
        click(&mut app, tool_row);
        let collapsed: String = draw(&app).cells.iter().map(|c| c.ch).collect();
        assert!(collapsed.contains("… +5 lines") && !collapsed.contains("out-1"), "{collapsed}");
    }

    #[test]
    fn the_timeline_jumps_to_a_prompt_and_copy_export_and_the_worktrees_ask_the_server() {
        let mut app = idle();
        event(&mut app, "s1", 2, EventData::MessageUser { text: "first prompt".into(), prompt_id: None });
        event(&mut app, "s1", 3, EventData::MessageDelta { text: "answer".into(), output_tokens: None });
        event(&mut app, "s1", 4, EventData::MessageUser { text: "second prompt".into(), prompt_id: None });
        press(&mut app, ctrl('x'));
        press(&mut app, key(KeyCode::Char('g')));
        let titles: Vec<String> = app.timeline_rows("").into_iter().map(|r| r.title).collect();
        assert_eq!(titles, ["second prompt", "first prompt"], "newest first");
        press(&mut app, key(KeyCode::Down));
        press(&mut app, key(KeyCode::Enter));
        assert_eq!(app.jump.get(), Some(0), "the first prompt's item");
        let out = app.run("session.copy", Instant::now(), 10).unwrap();
        assert!(matches!(&out[..], [Action::Copy(t)] if t.starts_with("## User\n\nfirst prompt") && t.contains("## Assistant\n\nanswer")));
        session_event(&mut app, "s1", 5, SessionStatus::Idle, "L9", "t");
        assert_eq!(app.run("session.copy.id", Instant::now(), 10).unwrap(), vec![Action::Copy("L9".into())]);
        assert_eq!(said(&app), Some("Session ID copied to clipboard!"));
        press(&mut app, ctrl('x'));
        assert!(press(&mut app, key(KeyCode::Char('x'))).is_empty(), "the path is asked first");
        press(&mut app, key(KeyCode::Home));
        for _ in 0..8 {
            press(&mut app, key(KeyCode::Delete));
        }
        press(&mut app, key(KeyCode::Char('o')));
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.export", json!({ "cwd": "/w", "ledgerSessionId": "L9", "file": "oL9.md" }))]);
        let out = app.run("session.move", Instant::now(), 10).unwrap();
        assert_eq!(calls(&out), [("worktree.list", json!({ "cwd": "/w" }))]);
        app.on_reply(Then::Worktrees, Ok(json!([{ "path": "/w", "branch": "main", "head": "abc", "main": true, "sessions": true }, { "path": "/t/one", "branch": "lykos/one", "head": "def", "main": false }])));
        press(&mut app, key(KeyCode::Down));
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.move", json!({ "session": "s1", "cwd": "/t/one" }))]);
        assert_eq!(app.on_reply(Then::Started { replaces: Some("s1".into()) }, Ok(json!({ "id": "s5" }))), vec![]);
        assert_eq!(app.tabs.open, ["s5"], "the moved session replaces its tab");
    }

    fn jobs(app: &mut App, seq: u64, running: &[&str], foreground: &[&str]) {
        let jobs = running
            .iter()
            .map(|id| lykos_client::JobInfo { id: id.to_string(), command: format!("run {id}"), status: "running".into(), started_at: "2026-11-24T00:00:00Z".into(), exit_code: None, kind: None })
            .collect();
        let foreground = foreground.iter().map(|id| lykos_client::ForegroundInfo { id: id.to_string(), command: "sleep".into() }).collect();
        event(app, "s1", seq, EventData::Jobs { jobs, foreground });
    }

    fn working() -> App {
        let mut app = App::new("/w".into());
        app.connected();
        app.started("s1".into());
        session_event(&mut app, "s1", 1, SessionStatus::Running, "L1", "first");
        app
    }

    #[test]
    fn down_opens_the_composer_on_the_busy_tab_and_a_shell_shows_its_output_and_is_killed() {
        let mut app = working();
        jobs(&mut app, 2, &["job-1"], &[]);
        assert_eq!(crate::composer::live(&app).as_deref(), Some("1 shell"));
        typed(&mut app, "ab");
        press(&mut app, key(KeyCode::Left));
        press(&mut app, key(KeyCode::Down));
        assert!(app.composer.is_none(), "down away from the end of the prompt moves in it");
        press(&mut app, key(KeyCode::Down));
        let comp = app.composer.clone().expect("down at the end opens the composer");
        assert_eq!(comp.tab, crate::composer::Tab::Shell);
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(calls(&out), [("session.job.logs", json!({ "session": "s1", "jobId": "job-1" }))]);
        assert!(matches!(&app.dialog, Some(Dialog::Output { job, .. }) if job == "job-1"));
        app.on_reply(Then::JobLog("job-1".into()), Ok(json!({ "text": "one
two
", "nextOffset": 9, "size": 9 })));
        assert!(matches!(&app.dialog, Some(Dialog::Output { text, offset: Some(9), .. }) if text == "one
two
"));
        let later = Instant::now() + Duration::from_millis(600);
        assert_eq!(calls(&app.on_tick(later)), [("session.job.logs", json!({ "session": "s1", "jobId": "job-1", "offset": 9 }))]);
        assert!(app.on_tick(later + Duration::from_millis(600)).is_empty(), "one read at a time");
        press(&mut app, key(KeyCode::Esc));
        assert!(app.dialog.is_none());
        let out = press(&mut app, ctrl('d'));
        assert_eq!(calls(&out), [("session.job.stop", json!({ "session": "s1", "jobId": "job-1" }))]);
        press(&mut app, key(KeyCode::Esc));
        assert!(app.composer.is_none());
        assert_eq!(app.editor.text(), "ab", "the prompt is untouched");
    }

    #[test]
    fn composer_live_count_names_shells_and_scripts() {
        let mut app = working();
        let jobs = vec![
            lykos_client::JobInfo { id: "job-sh".into(), command: "sleep 10".into(), status: "running".into(), started_at: "2026-12-03T00:00:00Z".into(), exit_code: None, kind: Some("shell".into()) },
            lykos_client::JobInfo { id: "job-sc1".into(), command: "script 1".into(), status: "running".into(), started_at: "2026-12-03T00:00:00Z".into(), exit_code: None, kind: Some("script".into()) },
            lykos_client::JobInfo { id: "job-sc2".into(), command: "script 2".into(), status: "running".into(), started_at: "2026-12-03T00:00:00Z".into(), exit_code: None, kind: Some("script".into()) },
        ];
        event(&mut app, "s1", 2, EventData::Jobs { jobs, foreground: Vec::new() });
        assert_eq!(crate::composer::live(&app).as_deref(), Some("1 shell, 2 scripts"));
        assert_eq!(crate::composer::entries(&app, crate::composer::Tab::Shell).len(), 1);
        assert_eq!(crate::composer::entries(&app, crate::composer::Tab::Scripts).len(), 2);

        // Breaker status text renders in the status line.
        event(
            &mut app,
            "s1",
            3,
            EventData::Usage {
                usage: lykos_client::UsageData {
                    run_usd: Some(0.01),
                    codemode_status: Some("code mode paused — breaker tripped".into()),
                    ..Default::default()
                },
            },
        );
        let line = crate::view::usage_line(&app, 120).expect("usage line");
        assert!(line.contains("code mode paused — breaker tripped"), "got: {line}");
    }

    #[test]
    fn ctrl_b_moves_a_shell_call_to_the_background_only_while_one_holds_the_turn() {
        let mut app = working();
        typed(&mut app, "ab");
        assert!(calls(&press(&mut app, ctrl('b'))).is_empty());
        assert_eq!(app.editor.cursor(), 1, "ctrl+b moves left without a shell call");
        jobs(&mut app, 2, &[], &["fg-1"]);
        let now = Instant::now();
        app.on_tick(now);
        assert!(!app.bg_hint);
        app.on_tick(now + BACKGROUND_HINT_DELAY);
        assert!(app.bg_hint, "the hint shows after 3 s");
        assert_eq!(calls(&press(&mut app, ctrl('b'))), [("session.background", json!({ "session": "s1" }))]);
        jobs(&mut app, 3, &["job-2"], &[]);
        app.on_tick(now + BACKGROUND_HINT_DELAY * 2);
        assert!(!app.bg_hint);
    }

    #[test]
    fn the_terminal_title_names_the_session_and_cuts_a_long_one() {
        let mut app = App::new("/w".into());
        assert_eq!(app.window_title(), "Lykos");
        app.connected();
        app.started("s1".into());
        session_event(&mut app, "s1", 1, SessionStatus::Idle, "L1", "fix the build");
        assert_eq!(app.window_title(), "Lykos | fix the build");
        session_event(&mut app, "s1", 2, SessionStatus::Idle, "L1", &"x".repeat(41));
        assert_eq!(app.window_title(), format!("Lykos | {}…", "x".repeat(37)));
        let on = app.prefs.terminal_title;
        app.run("terminal.title.toggle", Instant::now(), 10);
        assert_eq!(app.prefs.terminal_title, !on);
    }

    #[test]
    fn the_terminal_keys_open_select_and_close_the_pane() {
        let mut app = working();
        app.side.width.set(120);
        assert_eq!(app.run("terminal.toggle", Instant::now(), 10), Some(vec![Action::NewTerminal]), "no terminal yet: a new one");
        assert_eq!(app.run("terminal.close", Instant::now(), 10), None, "nothing to close");
        app.run("terminal.select", Instant::now(), 10);
        assert_eq!(app.composer.as_ref().map(|c| c.tab), Some(crate::composer::Tab::Terminals));
        let rows = crate::composer::entries(&app, crate::composer::Tab::Terminals);
        assert_eq!(rows.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(), ["+ New terminal"]);
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::NewTerminal]);
        assert!(app.composer.is_none());
        if !cfg!(windows) {
            assert_eq!(app.run("terminal.suspend", Instant::now(), 10), Some(vec![Action::Suspend]));
        } else {
            assert_eq!(app.run("terminal.suspend", Instant::now(), 10), None, "no suspend on Windows");
        }
    }

    #[test]
    fn ctrl_d_in_the_terminals_tab_closes_the_selected_terminal() {
        let mut app = idle();
        let sink: crate::terminal::Sink = std::sync::Arc::new(|_, _| {});
        let id = app.terms.next_id();
        let t = crate::terminal::Term::spawn(id, &std::env::temp_dir().display().to_string(), 80, 24, sink).expect("a shell starts");
        app.terms.add(t);
        app.terms.focused = false;
        app.run("terminal.select", Instant::now(), 10);
        press(&mut app, ctrl('d'));
        assert!(app.terms.is_empty(), "closed");
        assert_eq!(app.terms.visible, None);
    }

    #[test]
    fn context_opens_its_window_and_fills_it_and_usage_opens_its_dialog() {
        let mut app = idle();
        typed(&mut app, "/context");
        press(&mut app, key(KeyCode::Esc));
        assert_eq!(sent(&press(&mut app, key(KeyCode::Enter))), ["/context"], "the session is asked");
        assert_eq!(app.dialog, Some(Dialog::Context { data: None, scroll: 0 }));
        let data = lykos_client::ContextBreakdown {
            model: Some("m1".into()),
            window: Some(1000.0),
            measured: None,
            parts: vec![lykos_client::ContextPart { name: "Tools".into(), tokens: 200.0, count: Some(3), items: Vec::new() }],
        };
        let report = EventData::Report { command: "context".into(), text: "context".into(), context: Some(data.clone()) };
        app.on_event(&Event { event: "report".into(), session: "s1".into(), seq: 90, from: None, data: report });
        assert_eq!(app.dialog, Some(Dialog::Context { data: Some(data), scroll: 0 }));
        app.dialog = None;
        typed(&mut app, "/usage");
        press(&mut app, key(KeyCode::Esc));
        press(&mut app, key(KeyCode::Enter));
        assert!(matches!(app.dialog, Some(Dialog::Info { info: Info::Usage })));
    }

    #[test]
    fn a_commands_report_is_a_popup_or_a_toast_and_one_nobody_asked_for_is_left_out() {
        let mut app = idle();
        let report = |app: &mut App, seq, text: &str| {
            app.on_event(&Event { event: "report".into(), session: "s1".into(), seq, from: None, data: EventData::Report { command: "session".into(), text: text.into(), context: None } });
        };
        report(&mut app, 10, "replayed");
        assert!(app.dialog.is_none() && app.toasts.is_empty(), "not asked for here");
        typed(&mut app, "/session");
        press(&mut app, key(KeyCode::Esc));
        press(&mut app, key(KeyCode::Enter));
        report(&mut app, 11, "id s1\ncwd /w");
        report(&mut app, 12, "model m1");
        match &app.dialog {
            Some(Dialog::Aside { title, answer: Ok(text), .. }) => assert_eq!((title.as_str(), text.as_str()), ("/session", "id s1\ncwd /w\nmodel m1")),
            d => panic!("{d:?}"),
        }
        assert!(app.store.sessions["s1"].items.iter().all(|i| !matches!(i, Item::System(_))), "out of the conversation");
        app.dialog = None;
        typed(&mut app, "/thinking");
        press(&mut app, key(KeyCode::Esc));
        press(&mut app, key(KeyCode::Enter));
        report(&mut app, 13, "thinking hidden");
        assert_eq!(said(&app), Some("thinking hidden"));
        assert!(app.dialog.is_none());
    }

    #[test]
    fn idle_compaction_animates_queues_prompts_and_esc_cancels_without_arming_exit() {
        let mut app = idle();
        let t = Instant::now();
        app.on_event(&Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 2,
            from: None,
            data: EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None },
        });
        assert!(app.running(), "busy while compacting at idle");
        assert!(app.animating(), "spinner ticks while compacting at idle");

        // Footer shows compacting and esc cancel.
        let mut buf = lykos_term::Buffer::new(80, 20);
        crate::view::draw(&app, &mut buf);
        let s = (0..20).map(|y| (0..80).map(|x| buf.get(x, y).ch).collect::<String>()).collect::<Vec<_>>().join("\n");
        assert!(s.contains("Compacting") && s.contains("esc cancel"), "footer while compacting:\n{s}");

        // A prompt typed while compacting waits visibly in the queue until compaction ends.
        typed(&mut app, "next task");
        assert_eq!(app.on_key(key(KeyCode::Enter), t, 10), vec![], "waits for compaction");
        assert_eq!(app.queue, ["next task"]);

        // Esc cancels compaction immediately without arming double-Esc or exit.
        assert_eq!(app.on_key(key(KeyCode::Esc), t, 10), vec![Action::CancelCompaction { session: "s1".into() }]);
        assert!(app.armed.is_none(), "did not arm turn interrupt");
        assert!(app.exit_armed.is_none(), "did not arm exit");
        // A second rapid Esc before compaction_end arrives does not send another interrupt.
        assert_eq!(app.on_key(key(KeyCode::Esc), t + Duration::from_millis(50), 10), vec![]);
        // A cancel that never reached the session can be sent again.
        app.cancel_failed("s1", "connection lost".into());
        assert_eq!(app.on_key(key(KeyCode::Esc), t + Duration::from_millis(80), 10), vec![Action::CancelCompaction { session: "s1".into() }]);

        // When compaction ends, the queued prompt flushes.
        let flushed = app.on_event(&Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 3,
            from: None,
            data: EventData::Compaction { phase: "end".into(), aborted: true, error: None, summary: None },
        });
        assert_eq!(flushed, vec![Action::Prompt { session: "s1".into(), text: "next task".into(), images: Vec::new() }]);
        assert!(!app.running());
    }

    #[test]
    fn esc_on_a_queued_compaction_drops_it_without_arming_interrupt() {
        let mut app = idle();
        let t = Instant::now();
        status(&mut app, 2, SessionStatus::Running);
        app.on_event(&Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 3,
            from: None,
            data: EventData::Compaction { phase: "queued".into(), aborted: false, error: None, summary: None },
        });

        let mut buf = lykos_term::Buffer::new(100, 20);
        crate::view::draw(&app, &mut buf);
        let s = (0..20).map(|y| (0..100).map(|x| buf.get(x, y).ch).collect::<String>()).collect::<Vec<_>>().join("\n");
        assert!(s.contains("esc cancel compact"), "footer shows queued compact cancel:\n{s}");

        // Single Esc drops the queued compaction; neither armed nor exit_armed is set.
        assert_eq!(app.on_key(key(KeyCode::Esc), t, 10), vec![Action::CancelCompaction { session: "s1".into() }]);
        assert!(app.armed.is_none());
        assert!(app.exit_armed.is_none());
        // A rapid second Esc before `dequeued` does not abort the running turn.
        assert_eq!(app.on_key(key(KeyCode::Esc), t + Duration::from_millis(50), 10), vec![]);

        app.on_event(&Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 4,
            from: None,
            data: EventData::Compaction { phase: "dequeued".into(), aborted: false, error: None, summary: None },
        });
        // Now Esc arms turn interrupt as usual.
        assert_eq!(app.on_key(key(KeyCode::Esc), t + Duration::from_millis(100), 10), vec![]);
        assert!(app.armed.is_some());
    }

    #[test]
    fn ctrl_c_on_a_compaction_sends_its_cancel_and_can_resend_it_after_a_failure() {
        let mut app = idle();
        app.on_event(&Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 2,
            from: None,
            data: EventData::Compaction { phase: "start".into(), aborted: false, error: None, summary: None },
        });
        let cancel = vec![Action::CancelCompaction { session: "s1".into() }];
        assert_eq!(press(&mut app, ctrl('c')), cancel, "the compaction's cancel, never a turn interrupt");
        assert_eq!(press(&mut app, ctrl('c')), vec![], "sent once");
        app.cancel_failed("s1", "connection lost".into());
        assert_eq!(press(&mut app, ctrl('c')), cancel, "a failed cancel can be sent again");
    }

    #[test]
    fn ctrl_c_interrupts_running_turn_before_clearing_or_quitting() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        // Even with typed text in the composer, Ctrl+C interrupts the running turn immediately.
        typed(&mut app, "draft");
        assert_eq!(press(&mut app, ctrl('c')), vec![Action::Interrupt { session: "s1".into() }]);
        assert!(app.exit_armed.is_none(), "Ctrl+C while running must not arm exit");
        assert_eq!(app.editor.text(), "draft", "interrupting preserves draft text");

        // With an empty composer while running, Ctrl+C still interrupts rather than arming exit or quitting.
        app.editor.set("");
        assert_eq!(press(&mut app, ctrl('c')), vec![Action::Interrupt { session: "s1".into() }]);
        assert!(app.exit_armed.is_none());

        // Quitting via Ctrl+D while a turn runs warns in the toast and surfaces an exit notice.
        assert_eq!(press(&mut app, ctrl('d')), vec![]);
        assert!(app.exit_armed.is_some());
        assert!(
            app.toasts.last().is_some_and(|t| t.text.contains("Turn still running") && t.text.contains("keeps running on server")),
            "expected running-turn warning toast, got {:?}",
            app.toasts.last()
        );
        assert!(app.exit_running_notice().is_some_and(|n| n.contains("1 turn is still running")));
        assert_eq!(press(&mut app, ctrl('d')), vec![Action::Quit]);

        // Once idle, Ctrl+C clears the composer, then arms exit, then quits with no running-turn notice.
        app.exit_armed = None;
        status(&mut app, 3, SessionStatus::Idle);
        assert!(app.exit_running_notice().is_none());
        typed(&mut app, "draft");
        assert_eq!(press(&mut app, ctrl('c')), vec![]);
        assert_eq!(app.editor.text(), "");
        assert!(app.exit_armed.is_none());
        assert_eq!(press(&mut app, ctrl('c')), vec![]);
        assert!(app.exit_armed.is_some());
        assert_eq!(press(&mut app, ctrl('c')), vec![Action::Quit]);
    }

    #[test]
    fn shift_tab_cycles_permission_mode_and_f3_cycles_specialist() {
        let mut app = with_options();
        app.on_reply(Then::Mode("/w".into()), Ok(json!({ "mode": "manual" })));
        let shift_tab = KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT);

        let out = press(&mut app, shift_tab);
        assert_eq!(app.mode_now(), Some("accept-edits"));
        assert!(matches!(&out[..], [Action::Call { method: "permissions.set", params, .. }] if params["args"] == "mode accept-edits"));

        let out = press(&mut app, shift_tab);
        assert_eq!(app.mode_now(), Some("auto"));
        assert!(matches!(&out[..], [Action::Call { method: "permissions.set", params, .. }] if params["args"] == "mode auto"));

        let out = press(&mut app, shift_tab);
        assert_eq!(app.mode_now(), Some("manual"), "full access is never reached by Shift+Tab");
        assert!(matches!(&out[..], [Action::Call { method: "permissions.set", params, .. }] if params["args"] == "mode manual"));

        app.on_reply(Then::Mode("/w".into()), Ok(json!({ "mode": "full-access" })));
        press(&mut app, shift_tab);
        assert_eq!(app.mode_now(), Some("manual"), "from full access the cycle goes back to manual");

        // Specialist cycling is now on F3 / Shift+F3.
        assert_eq!(sent(&press(&mut app, key(KeyCode::F(3)))), ["/specialist plan"]);
        assert_eq!(sent(&press(&mut app, KeyEvent::new(KeyCode::F(3), KeyModifiers::SHIFT))), ["/specialist build"]);
    }

    #[test]
    fn server_restart_reports_lost_turn_and_offers_one_key_resume() {
        let mut app = two_tabs();
        // Switch to s1 so s1 is the active tab with a running turn (ledger L1); s2 is background idle (ledger L2).
        app.activate("s1".into());
        session_event(&mut app, "s1", 2, SessionStatus::Running, "L1", "first");
        assert_eq!(app.status(), Some(SessionStatus::Running));
        assert!(app.running());

        // Same-server reconnect (new_server = false) must NOT close open tabs.
        app.reconnected(false, &["s1".into(), "s2".into()]);
        assert_eq!(app.status(), Some(SessionStatus::Running));
        assert!(app.running());

        // Reconnect to a new server instance that has no live sessions.
        app.reconnected(true, &[]);

        // Active tab s1 is closed, reports the lost running turn in its transcript, and stops spinning.
        assert_eq!(app.status(), Some(SessionStatus::Closed));
        assert!(!app.running());
        assert!(app.toasts.iter().any(|t| t.kind == ToastKind::Error && t.text.contains("running turn was lost")));
        let s1_sys: Vec<&str> = app.store.sessions["s1"]
            .items
            .iter()
            .filter_map(|it| match it {
                Item::System(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            s1_sys.iter().any(|t| t.contains("restarted") && t.contains("running turn was lost") && t.contains("Enter to resume")),
            "expected lost-turn notice in s1 transcript, got {s1_sys:?}"
        );

        // Background tab s2 is also closed and reports its session ended.
        assert_eq!(app.store.sessions["s2"].summary.status, SessionStatus::Closed);
        let s2_sys: Vec<&str> = app.store.sessions["s2"]
            .items
            .iter()
            .filter_map(|it| match it {
                Item::System(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            s2_sys.iter().any(|t| t.contains("restarted") && t.contains("Enter to resume")),
            "expected session-ended notice in s2 transcript, got {s2_sys:?}"
        );

        // One Enter keypress on s1 resumes L1 and replaces the dead tab.
        let out = press(&mut app, key(KeyCode::Enter));
        assert_eq!(
            calls(&out),
            [("session.start", json!({ "cwd": "/w", "origin": "tui", "resume": "L1" }))]
        );
        assert!(matches!(
            &out[..],
            [Action::Call { then: Then::Started { replaces: Some(old) }, .. }] if old == "s1"
        ));

        // When the resumed session answers, it replaces s1 in the tab bar and clears lost_sessions.
        app.on_reply(Then::Started { replaces: Some("s1".into()) }, Ok(json!({ "id": "s3" })));
        assert_eq!(app.session.as_deref(), Some("s3"));
        assert!(!app.tabs.open.iter().any(|t| t == "s1"));
        assert!(app.resumable_lost().is_none());
    }

    #[test]
    fn paste_key_reads_clipboard_image_and_sends_it_with_prompt() {
        let mut app = idle();
        assert_eq!(press(&mut app, ctrl('v')), vec![Action::PasteImage]);
        let png = ClipboardImage { mime_type: "image/png".into(), data: "iVBORw0KGgo=".into(), bytes: 8 };
        app.on_clipboard_image(Some(png));
        assert_eq!(app.editor.images().len(), 1);
        typed(&mut app, "describe this");
        let sent = press(&mut app, key(KeyCode::Enter));
        assert_eq!(
            sent,
            vec![Action::Prompt {
                session: "s1".into(),
                text: "[Image 1] describe this".into(),
                images: vec![PastedImage { name: "clipboard image 1".into(), mime_type: "image/png".into(), data: "iVBORw0KGgo=".into() }],
            }]
        );
        // When the clipboard holds no image, fall back to the kill register if non-empty.
        app.editor.register = "killed".into();
        assert_eq!(press(&mut app, ctrl('v')), vec![Action::PasteImage]);
        app.on_clipboard_image(None);
        assert_eq!(app.editor.text(), "killed");
    }

    #[test]
    fn a_recap_waits_five_minutes_away_and_an_idle_session_then_lands_once_unless_the_user_is_back() {
        let mut app = idle();
        assert!(app.prefs.recap, "recap is on by default");
        let t0 = Instant::now();
        let recap = vec![Action::Recap { session: "s1".into(), away: true }];
        // Away with nothing written: nothing is due, so the main loop sleeps rather than waking at once forever.
        app.focus_changed(false, t0);
        assert_eq!(app.recap_due(), None);
        assert!(app.poll_recap(t0 + RECAP_AFTER).is_empty());
        app.focus_changed(true, t0);
        app.store.sessions.get_mut("s1").unwrap().items.push(Item::User("fix the bug".into()));

        // Away, written to: nothing before 5 minutes; a running turn holds it; idle at last, it is asked once.
        app.focus_changed(false, t0);
        assert!(app.poll_recap(t0 + RECAP_AFTER - Duration::from_secs(1)).is_empty());
        status(&mut app, 2, SessionStatus::Running);
        assert_eq!(app.recap_due(), None, "a turn's spinner wakes the loop; the recap waits for idle");
        assert!(app.poll_recap(t0 + RECAP_AFTER).is_empty());
        status(&mut app, 3, SessionStatus::Idle);
        assert_eq!(app.recap_due(), Some(t0 + RECAP_AFTER));
        assert_eq!(app.poll_recap(t0 + RECAP_AFTER + Duration::from_secs(60)), recap);
        assert!(app.poll_recap(t0 + RECAP_AFTER * 2).is_empty(), "once a time away");

        // Back before the answer: dropped. Away again: asked again, and its answer lands, dim, under the mark.
        app.focus_changed(true, t0);
        app.on_recap("s1".into(), true, Ok("Fixing the bug. Next: run the tests.".into()));
        assert!(!app.store.sessions["s1"].recapped_since_user());
        app.focus_changed(false, t0);
        assert_eq!(app.poll_recap(t0 + RECAP_AFTER), recap);
        app.on_recap("s1".into(), true, Ok("Fixing the bug. Next: run the tests.".into()));
        assert_eq!(app.store.sessions["s1"].items.last(), Some(&Item::Recap("Fixing the bug. Next: run the tests.".into())));

        // Recapped since the user last wrote: the next time away asks nothing.
        app.focus_changed(true, t0);
        app.focus_changed(false, t0);
        assert!(app.poll_recap(t0 + RECAP_AFTER).is_empty());

        // Switched off in the settings: never due.
        app.focus_changed(true, t0);
        app.store.sessions.get_mut("s1").unwrap().items.push(Item::User("and now?".into()));
        app.run_view("app.toggle.recap");
        assert_eq!(app.setting("app.toggle.recap"), Some(("Recap", "off".into())));
        app.focus_changed(false, t0);
        assert_eq!(app.recap_due(), None);
        assert!(app.poll_recap(t0 + RECAP_AFTER).is_empty());
    }

    #[test]
    fn a_bang_line_runs_in_the_idle_session_one_at_a_time_and_esc_stops_it() {
        let mut app = idle();
        typed(&mut app, "!");
        assert!(app.shell_mode());
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "nothing to run");
        typed(&mut app, " ls -la ");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Shell { session: "s1".into(), command: "ls -la".into() }]);
        assert!(app.editor.is_empty() && !app.shell_mode());
        assert!(app.animating(), "its call's spinner turns");
        // One at a time: the next waits in the queue. Esc stops the running one without arming the exit.
        typed(&mut app, "!pwd");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["!pwd"]);
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![Action::StopShell { session: "s1".into() }]);
        let next = app.on_shell("s1", Err("the session ended".into()));
        assert_eq!(next, vec![Action::Shell { session: "s1".into(), command: "pwd".into() }]);
        assert!(app.toasts.iter().any(|t| t.text == "! failed: the session ended"));
        assert_eq!(app.on_shell("s1", Ok(())), vec![]);
        assert!(app.shell_running.is_none());
    }

    #[test]
    fn a_bang_line_typed_during_a_turn_runs_when_it_ends_in_order_with_queued_prompts() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "!npm test");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "never sent to the model as text");
        assert!(app.editor.is_empty());
        app.enqueue("fix the failures".into(), Vec::new());
        typed(&mut app, "!git status");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["!npm test", "fix the failures", "!git status"]);
        // The turn ends: the command runs first, and the prompt waits for its output.
        assert_eq!(status(&mut app, 3, SessionStatus::Idle), vec![Action::Shell { session: "s1".into(), command: "npm test".into() }]);
        assert!(matches!(&app.on_shell("s1", Ok(()))[..], [Action::Prompt { text, .. }] if text == "fix the failures"));
        status(&mut app, 4, SessionStatus::Running);
        assert_eq!(status(&mut app, 5, SessionStatus::Idle), vec![Action::Shell { session: "s1".into(), command: "git status".into() }]);
    }

    #[test]
    fn a_queued_bang_line_waits_for_the_command_of_another_tab() {
        let mut app = idle();
        app.shell_running = Some("s2".into());
        typed(&mut app, "!ls");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.shell_running.as_deref(), Some("s2"), "still the one that runs");
        assert_eq!(app.on_shell("s2", Ok(())), vec![Action::Shell { session: "s1".into(), command: "ls".into() }]);
    }

    #[test]
    fn a_prompt_does_not_pass_a_queued_bang_line() {
        let mut app = idle();
        app.shell_running = Some("s2".into());
        typed(&mut app, "!ls");
        press(&mut app, key(KeyCode::Enter));
        typed(&mut app, "what is here?");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["!ls", "what is here?"]);
        assert_eq!(app.on_shell("s2", Ok(())), vec![Action::Shell { session: "s1".into(), command: "ls".into() }]);
        // Nor does the dialog send it while the command still runs.
        app.dialog = Some(Dialog::Queue { selected: 0 });
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["what is here?"]);
        app.dialog = None;
        assert_eq!(app.on_shell("s1", Ok(())), vec![Action::Prompt { session: "s1".into(), text: "what is here?".into(), images: Vec::new() }]);
    }

    #[test]
    fn a_returned_queue_never_gives_a_prompt_to_the_shell() {
        let mut app = idle();
        app.queue = vec!["!npm test".into(), "fix it".into()];
        app.queue_images = vec![Vec::new(), Vec::new()];
        assert_eq!(app.queue_take_all().0, "fix it\n!npm test");
    }

    #[test]
    fn a_bang_line_waits_for_the_connection() {
        let mut app = idle();
        app.link = Link::Connecting;
        typed(&mut app, "!ls");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["!ls"]);
    }

    #[test]
    fn the_queue_dialog_does_not_steer_a_turn_with_a_bang_line() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Running);
        typed(&mut app, "!ls");
        press(&mut app, key(KeyCode::Enter));
        app.dialog = Some(Dialog::Queue { selected: 0 });
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![]);
        assert_eq!(app.queue_here(), ["!ls"], "still waiting for the turn");
    }

    #[test]
    fn esc_twice_with_no_turn_clears_the_prompt_into_history_then_opens_rewind() {
        let mut app = idle();
        // Nothing typed and nothing to rewind: Esc does nothing.
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![]);
        assert!(app.toasts.is_empty());
        typed(&mut app, "half a thought");
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![]);
        assert!(app.toasts.iter().any(|t| t.text == "Esc again to clear"));
        assert_eq!(app.editor.text(), "half a thought", "one Esc keeps it");
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![]);
        assert!(app.editor.is_empty());
        assert_eq!(press(&mut app, key(KeyCode::Up)), vec![]);
        assert_eq!(app.editor.text(), "half a thought", "up brings it back");
        app.editor.reset();
        // With a prompt in the conversation, an empty box's Esc twice opens /rewind.
        app.store.sessions.get_mut("s1").unwrap().items.push(Item::User("fix the bug".into()));
        assert_eq!(press(&mut app, key(KeyCode::Esc)), vec![]);
        assert!(app.toasts.iter().any(|t| t.text == "Esc again to rewind"));
        assert_eq!(sent(&press(&mut app, key(KeyCode::Esc))), ["/rewind"]);
    }

    #[test]
    fn a_question_mark_in_an_empty_prompt_shows_the_keys_and_is_typed_anywhere_else() {
        let mut app = idle();
        typed(&mut app, "?");
        assert_eq!(app.dialog, Some(Dialog::Help { scroll: 0 }));
        assert!(app.editor.is_empty());
        app.dialog = None;
        typed(&mut app, "why?");
        assert_eq!(app.editor.text(), "why?");
    }

    #[test]
    fn a_prompt_sent_while_a_bang_line_runs_waits_for_it_and_then_goes() {
        let mut app = idle();
        typed(&mut app, "!npm test");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Shell { session: "s1".into(), command: "npm test".into() }]);
        typed(&mut app, "fix the failures");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "held, so the command's output goes with it");
        assert!(matches!(&app.on_shell("s1", Ok(()))[..], [Action::Prompt { session, text, .. }] if session == "s1" && text == "fix the failures"));
    }

    #[test]
    fn home_and_away_with_no_session_nothing_is_due_and_esc_twice_still_clears() {
        let mut app = App::new("/w".into());
        app.connected();
        app.focus_changed(false, Instant::now());
        assert_eq!(app.recap_due(), None, "no session: the main loop must not wake at once");
        typed(&mut app, "draft");
        let t = Instant::now();
        assert!(app.on_key(key(KeyCode::Esc), t, 10).is_empty());
        assert!(app.on_key(key(KeyCode::Esc), t + Duration::from_millis(100), 10).is_empty());
        assert!(app.editor.is_empty(), "Esc twice clears a typed prompt on the home screen too");
    }

    #[test]
    fn question_mark_and_ctrl_s_type_into_an_open_question_and_never_stash_it() {
        let mut app = idle();
        status(&mut app, 2, SessionStatus::Waiting);
        let request = lykos_client::RequestData { request_id: "r3".into(), kind: "question".into(), title: "API key".into(), detail: String::new(), body: None, patch: None, options: Vec::new(), assumption: None, secret: true };
        app.on_event(&Event { event: "request".into(), session: "s1".into(), seq: 3, from: None, data: EventData::Request { request } });
        typed(&mut app, "?");
        assert_eq!(app.dialog, None, "? is typed into the answer, not the keys");
        app.editor.reset();
        typed(&mut app, "sk-test-not-real");
        press(&mut app, ctrl('s'));
        assert!(app.stash.entries.is_empty(), "an answer never reaches the stash's file");
        assert_eq!(app.editor.text(), "sk-test-not-real");
    }

    #[test]
    fn slash_recap_asks_now_and_reports_a_failure() {
        let mut app = idle();
        typed(&mut app, "/recap");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "nothing written: no model call");
        assert!(app.toasts.iter().any(|t| t.text == "Nothing to recap yet"));
        app.store.sessions.get_mut("s1").unwrap().items.push(Item::User("build the todo panel".into()));
        typed(&mut app, "/recap");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![Action::Recap { session: "s1".into(), away: false }]);
        // Asked by hand, it lands even while focused; its failure is shown.
        app.on_recap("s1".into(), false, Ok("Building the todo panel.".into()));
        assert_eq!(app.store.sessions["s1"].items.last(), Some(&Item::Recap("Building the todo panel.".into())));
        app.on_recap("s1".into(), false, Err("overloaded".into()));
        assert!(app.toasts.iter().any(|t| t.text.contains("Recap failed: overloaded")));
    }

    #[test]
    fn a_clipboard_image_that_comes_back_after_its_draft_was_sent_is_not_attached_to_the_next() {
        let mut app = idle();
        typed(&mut app, "first");
        assert_eq!(press(&mut app, ctrl('v')), vec![Action::PasteImage]);
        assert!(matches!(&press(&mut app, key(KeyCode::Enter))[..], [Action::Prompt { images, .. }] if images.is_empty()));
        typed(&mut app, "second");
        let png = ClipboardImage { mime_type: "image/png".into(), data: "iVBORw0KGgo=".into(), bytes: 8 };
        app.on_clipboard_image(Some(png));
        assert!(app.editor.images().is_empty(), "the image was asked for the sent draft");
        assert!(app.toasts.last().is_some_and(|t| t.text.contains("Image not attached")));
    }

    #[test]
    fn notifications_fire_only_when_unfocused_and_enabled() {
        let mut app = idle();
        assert!(app.prefs.notifications, "notifications are on by default");
        assert!(app.terminal_focused, "starts focused");

        let turn_end = Event { event: "e".into(), session: "s1".into(), seq: 2, from: None, data: EventData::TurnEnd };
        let req = Event {
            event: "e".into(),
            session: "s1".into(),
            seq: 3,
            from: None,
            data: EventData::Request {
                request: lykos_client::RequestData {
                    request_id: "r1".into(),
                    kind: "approval".into(),
                    title: "bash: rm -rf tmp".into(),
                    detail: String::new(),
                    body: None,
                    patch: None,
                    options: Vec::new(),
                    assumption: None,
                    secret: false,
                },
            },
        };

        // Focused: no notifications.
        assert!(!app.on_event(&turn_end).iter().any(|a| matches!(a, Action::Notify { .. })));
        assert!(!app.on_event(&req).iter().any(|a| matches!(a, Action::Notify { .. })));

        // Unfocused: both turn end and waiting approval notify.
        app.terminal_focused = false;
        let a1 = app.on_event(&Event { seq: 4, ..turn_end.clone() });
        assert!(a1.iter().any(|a| matches!(a, Action::Notify { title, body } if title == "Lykos" && body.contains("Turn finished"))), "{a1:?}");
        let a2 = app.on_event(&Event { seq: 5, ..req.clone() });
        assert!(a2.iter().any(|a| matches!(a, Action::Notify { title, body } if title == "Lykos" && body.contains("Approval needed: bash: rm -rf tmp"))), "{a2:?}");

        // Toggle setting off: no notifications even when unfocused.
        app.run_view("terminal.notifications.toggle");
        assert!(!app.prefs.notifications);
        assert_eq!(app.setting("terminal.notifications.toggle"), Some(("Notifications", "off".into())));
        assert!(!app.on_event(&Event { seq: 6, ..turn_end }).iter().any(|a| matches!(a, Action::Notify { .. })));
    }

    #[test]
    fn notifications_ignore_other_clients_sessions_but_notify_background_tabs() {
        let mut app = idle();
        // Open a second tab s2 so s1 is now an open background tab.
        app.started("s2".into());
        assert_eq!(app.session.as_deref(), Some("s2"));
        assert!(app.tabs.open.contains(&"s1".to_string()));
        assert!(app.tabs.open.contains(&"s2".to_string()));

        // A third session owned by another TUI client on the same engine server appears in the store,
        // but is not open in any tab of this client.
        let other_summary = SessionSummary {
            id: "other".into(),
            cwd: "/w".into(),
            status: SessionStatus::Running,
            model: "m1".into(),
            title: Some("Other client".into()),
            started_at: "2026-11-23T00:00:00Z".into(),
            origin: "tui".into(),
            ledger_session_id: None,
            specialist: None,
            effort: None,
        };
        app.on_event(&Event { event: "session.status".into(), session: "other".into(), seq: 1, from: None, data: EventData::SessionStatus { session: other_summary } });
        assert!(app.store.sessions.contains_key("other"));
        assert!(!app.tabs.open.contains(&"other".to_string()));

        app.terminal_focused = false;
        let make_req = |session: &str, seq: u64| Event {
            event: "e".into(),
            session: session.into(),
            seq,
            from: None,
            data: EventData::Request {
                request: lykos_client::RequestData {
                    request_id: format!("r-{session}-{seq}"),
                    kind: "approval".into(),
                    title: "bash: ls".into(),
                    detail: String::new(),
                    body: None,
                    patch: None,
                    options: Vec::new(),
                    assumption: None,
                    secret: false,
                },
            },
        };

        // Session not open in this client: neither turn end nor approval notifies.
        let other_turn = app.on_event(&Event { event: "e".into(), session: "other".into(), seq: 2, from: None, data: EventData::TurnEnd });
        assert!(!other_turn.iter().any(|a| matches!(a, Action::Notify { .. })), "unowned session must not notify on TurnEnd: {other_turn:?}");
        let other_req = app.on_event(&make_req("other", 3));
        assert!(!other_req.iter().any(|a| matches!(a, Action::Notify { .. })), "unowned session must not notify on Request: {other_req:?}");

        // Open background tab (s1, while s2 is active): both turn end and approval still notify.
        let bg_turn = app.on_event(&Event { event: "e".into(), session: "s1".into(), seq: 2, from: None, data: EventData::TurnEnd });
        assert!(bg_turn.iter().any(|a| matches!(a, Action::Notify { .. })), "open background tab must notify on TurnEnd: {bg_turn:?}");
        let bg_req = app.on_event(&make_req("s1", 3));
        assert!(bg_req.iter().any(|a| matches!(a, Action::Notify { .. })), "open background tab must notify on Request: {bg_req:?}");
    }

    #[test]
    fn gap19_unknown_command_clear_memory_and_paths() {
        // Without a session: unknown /word shows closest matches and does not start a session.
        let mut app = App::new("/w".into());
        app.link = Link::Ready;
        typed(&mut app, "/modle");
        assert_eq!(press(&mut app, key(KeyCode::Enter)), vec![], "unknown command must not start a session");
        assert!(
            app.toasts.iter().any(|t| t.text.contains("Unknown command /modle") && t.text.contains("/model")),
            "expected Unknown command with /model suggestion, got {:?}",
            app.toasts
        );

        // A filesystem path like /usr/bin IS sent as a prompt (starts a session when none is open).
        typed(&mut app, "/usr/bin is missing");
        assert!(
            press(&mut app, key(KeyCode::Enter)).iter().any(|a| matches!(a, Action::Start { .. })),
            "a path like /usr/bin must go to the model, not be rejected as a command"
        );

        // /clear aliases /new; /memory opens the project memory file in the editor.
        let mut app = idle();
        typed(&mut app, "/memory");
        let actions = press(&mut app, key(KeyCode::Enter));
        assert!(
            actions.iter().any(|a| matches!(a, Action::OpenFile(p) if p.ends_with("AGENTS.md"))),
            "/memory should open AGENTS.md: {actions:?}"
        );
        typed(&mut app, "/clear");
        let clear_actions = press(&mut app, key(KeyCode::Enter));
        assert!(clear_actions.is_empty() && app.session.is_none(), "/clear starts a new session like /new");
    }
}
