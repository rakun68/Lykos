//! Pastes on Windows. crossterm reads Windows console input records, and ConPTY strips the terminal's bracketed
//! paste markers, so a paste arrives as one key event per character and each of its lines would submit. A paste
//! is told from typing by its speed: character keys already waiting in the input buffer when one is read came in
//! together, which no typist does. Such a run is one `Event::Paste`, with its returns as newlines. Elsewhere
//! crossterm parses the markers and this is not used.
use std::io;
use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};

/// The character a key event adds to a paste: a press with no modifier but shift (or AltGr, ctrl and alt).
pub fn plain(ev: &Event) -> Option<char> {
    let Event::Key(k) = ev else { return None };
    if k.kind == KeyEventKind::Release {
        return None;
    }
    let (ctrl, alt) = (k.modifiers.contains(KeyModifiers::CONTROL), k.modifiers.contains(KeyModifiers::ALT));
    if ctrl != alt {
        return None;
    }
    match k.code {
        KeyCode::Char(c) => Some(c),
        KeyCode::Enter if !ctrl => Some('\n'),
        KeyCode::Tab if !ctrl => Some('\t'),
        _ => None,
    }
}

fn is_release(ev: &Event) -> bool {
    matches!(ev, Event::Key(k) if k.kind == KeyEventKind::Release)
}

/// Once two keys came together, how long the next may take: ConPTY hands a large paste over in chunks.
const BURST_GAP: Duration = Duration::from_millis(15);

/// Folds `first` and the events behind it into a paste when two or more character keys came in together.
/// `next(keys)` gives the next event, given how many character keys came so far, or `None`.
pub fn gather(first: Event, mut next: impl FnMut(usize) -> io::Result<Option<Event>>) -> io::Result<Vec<Event>> {
    let Some(c) = plain(&first) else { return Ok(vec![first]) };
    let mut text = String::from(c);
    let mut keys = 1;
    let mut tail = None;
    while let Some(ev) = next(keys)? {
        if is_release(&ev) {
            continue;
        }
        match plain(&ev) {
            Some(c) => {
                text.push(c);
                keys += 1;
            }
            None => {
                tail = Some(ev);
                break;
            }
        }
    }
    let mut out = if keys == 1 { vec![first] } else { vec![Event::Paste(text)] };
    out.extend(tail);
    Ok(out)
}

/// How soon after a key typed alone a paste may start and still take it: ConPTY can hand a paste's first character
/// over before the rest, which then read as a typed key and a paste of the others.
const JOIN_GAP: Duration = Duration::from_millis(30);

/// What the input thread sends: an event, or a paste.
#[derive(Debug, PartialEq)]
pub enum Read {
    Event(Event),
    /// `after`: the key typed just before that belongs to the paste, to take back. `full`: Ctrl+Shift+V pasted it,
    /// so it goes in as text, never as a chip.
    Paste { text: String, after: Option<char>, full: bool },
}

/// The input thread's memory of the key it last sent alone.
#[derive(Default)]
pub struct Reader {
    lone: Option<(char, Instant, bool)>,
}

impl Reader {
    /// `first` and what came with it, as `gather` reads them; `held` says whether ctrl and shift are down now.
    pub fn read(&mut self, first: Event, now: Instant, held: impl Fn() -> bool, next: impl FnMut(usize) -> io::Result<Option<Event>>) -> io::Result<Vec<Read>> {
        let typed = plain(&first);
        let full = typed.is_some() && held();
        let evs = gather(first, next)?;
        let mut out = Vec::with_capacity(evs.len());
        let mut iter = evs.into_iter();
        match iter.next() {
            Some(Event::Paste(text)) => {
                let joined = self.lone.take().filter(|(_, at, _)| now.duration_since(*at) <= JOIN_GAP);
                out.push(Read::Paste { text, after: joined.map(|j| j.0), full: full || joined.is_some_and(|j| j.2) });
            }
            Some(ev) => {
                self.lone = typed.filter(|c| *c != '\n').map(|c| (c, now, full));
                out.push(Read::Event(ev));
            }
            None => {}
        }
        out.extend(iter.map(Read::Event));
        Ok(out)
    }
}

/// Whether ctrl and shift are held: Ctrl+Shift+V is the terminal's own paste, so its key never arrives, only what
/// it pastes; the keys are still down when the paste's first character is read.
#[cfg(windows)]
pub fn ctrl_shift_held() -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetAsyncKeyState(key: i32) -> i16;
    }
    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL: i32 = 0x11;
    // SAFETY: GetAsyncKeyState reads the keyboard's state and takes no pointer.
    unsafe { GetAsyncKeyState(VK_SHIFT) < 0 && GetAsyncKeyState(VK_CONTROL) < 0 }
}

#[cfg(not(windows))]
pub fn ctrl_shift_held() -> bool {
    false
}

/// An image read from the system clipboard, encoded as base64.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClipboardImage {
    pub mime_type: String,
    pub data: String,
    pub bytes: usize,
}

/// Decoded byte count of a base64 string (without allocating a decoded buffer).
fn base64_decoded_len(s: &str) -> Option<usize> {
    let len = s.len();
    if len == 0 || !len.is_multiple_of(4) {
        return None;
    }
    if !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=') {
        return None;
    }
    let pad = s.bytes().rev().take(2).take_while(|&b| b == b'=').count();
    Some((len / 4) * 3 - pad)
}

/// Validates base64 PNG output from a clipboard reader (checks the 8-byte PNG signature prefix `iVBORw0KGgo`).
pub fn parse_clipboard_png_base64(raw: &str) -> Option<ClipboardImage> {
    let data: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if !data.starts_with("iVBORw0KGgo") {
        return None;
    }
    let bytes = base64_decoded_len(&data)?;
    Some(ClipboardImage { mime_type: "image/png".into(), data, bytes })
}

#[cfg(not(windows))]
fn base64_encode(bytes: &[u8]) -> String {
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

/// Validates raw PNG bytes and encodes them as a [`ClipboardImage`].
#[cfg(not(windows))]
fn encode_png_bytes(bytes: &[u8]) -> Option<ClipboardImage> {
    const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < PNG_SIG.len() || !bytes.starts_with(&PNG_SIG) {
        return None;
    }
    Some(ClipboardImage { mime_type: "image/png".into(), data: base64_encode(bytes), bytes: bytes.len() })
}

/// Reads an image from the system clipboard. Runs a child process, so call only on the paste key off the UI thread.
#[cfg(windows)]
pub fn read_clipboard_image() -> Option<ClipboardImage> {
    const SCRIPT: &str = "\
Add-Type -AssemblyName System.Drawing; \
$img = Get-Clipboard -Format Image; \
if ($null -ne $img) { \
  $ms = New-Object System.IO.MemoryStream; \
  $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); \
  [Convert]::ToBase64String($ms.ToArray()) \
}";
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    parse_clipboard_png_base64(&text)
}

/// Temp files nobody can guess or plant first: the clipboard's PNG, the external editor's prompt.
pub(crate) mod clip_temp {
    use std::collections::hash_map::RandomState;
    use std::fs::{self, OpenOptions};
    use std::hash::{BuildHasher, Hasher};
    use std::io;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// Unpredictable filename for a clipboard PNG temp file (avoids a predictable `lykos-clip-{pid}.png`).
    #[cfg(any(target_os = "macos", test))]
    pub fn next_name() -> String {
        name("lykos-clip", "png")
    }

    /// `{prefix}-{pid}-{32 hex digits}.{ext}`: the hex is random per call, so the name cannot be guessed.
    pub fn name(prefix: &str, ext: &str) -> String {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let mut h1 = RandomState::new().build_hasher();
        h1.write_u32(pid);
        h1.write_u64(seq);
        h1.write_u128(nanos);
        let mut h2 = RandomState::new().build_hasher();
        h2.write_u128(nanos);
        h2.write_u64(seq);
        h2.write_u32(pid);
        format!("{prefix}-{pid}-{:016x}{:016x}.{ext}", h1.finish(), h2.finish())
    }

    /// A newly created temp file removed automatically when dropped.
    pub struct TempClipFile {
        pub path: PathBuf,
    }

    impl Drop for TempClipFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    /// Creates a new file in `dir` exclusively (`O_CREAT | O_EXCL` on Unix, `CREATE_NEW` on Windows),
    /// refusing to overwrite existing files or follow symlinks, and retrying on name collision.
    pub fn create_in(dir: &Path, mut make_name: impl FnMut() -> String) -> io::Result<TempClipFile> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut last_err = None;
        for _ in 0..16 {
            let path = dir.join(make_name());
            match opts.open(&path) {
                Ok(_file) => return Ok(TempClipFile { path }),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => last_err = Some(e),
                Err(e) => return Err(e),
            }
        }
        Err(last_err.unwrap_or_else(|| io::Error::new(io::ErrorKind::AlreadyExists, "failed to create unique clipboard temp file")))
    }
}

#[cfg(target_os = "macos")]
pub fn read_clipboard_image() -> Option<ClipboardImage> {
    if let Ok(out) = std::process::Command::new("pngpaste")
        .arg("-")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
    {
        if out.status.success() {
            if let Some(img) = encode_png_bytes(&out.stdout) {
                return Some(img);
            }
        }
    }
    let temp = clip_temp::create_in(&std::env::temp_dir(), clip_temp::next_name).ok()?;
    let script = format!(
        "set f to open for access POSIX file {:?} with write permission\ntry\nset d to the clipboard as «class PNGf»\nwrite d to f\nend try\nclose access f",
        temp.path.to_string_lossy()
    );
    let ok = std::process::Command::new("osascript")
        .args(["-e", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    let bytes = if ok { std::fs::read(&temp.path).ok() } else { None };
    drop(temp);
    bytes.and_then(|b| encode_png_bytes(&b))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn read_clipboard_image() -> Option<ClipboardImage> {
    for (prog, args) in [
        ("wl-paste", &["--no-newline", "--type", "image/png"][..]),
        ("xclip", &["-selection", "clipboard", "-t", "image/png", "-o"][..]),
    ] {
        if let Ok(out) = std::process::Command::new(prog)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Some(img) = encode_png_bytes(&out.stdout) {
                    return Some(img);
                }
            }
        }
    }
    None
}

/// Reads what is already waiting; inside a burst, what comes within `BURST_GAP`. A key typed alone waits for nothing.
pub fn waiting(keys: usize) -> io::Result<Option<Event>> {
    if crossterm::event::poll(if keys >= 2 { BURST_GAP } else { Duration::ZERO })? {
        crossterm::event::read().map(Some)
    } else {
        Ok(None)
    }
}

/// Puts `text` on the Windows clipboard. False when another program holds it open or there is no memory for it.
#[cfg(windows)]
pub fn set_clipboard(text: &str) -> bool {
    use std::ffi::c_void;
    #[link(name = "user32", kind = "raw-dylib")]
    extern "system" {
        fn OpenClipboard(owner: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, data: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
        #[allow(clippy::too_many_arguments)]
        fn CreateWindowExW(ex: u32, class: *const u16, name: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: *mut c_void, menu: *mut c_void, module: *mut c_void, param: *mut c_void) -> *mut c_void;
        fn DestroyWindow(window: *mut c_void) -> i32;
    }
    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
    }
    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    let wide: Vec<u16> = text.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: the block holds `wide` whole and is written before it is handed over; `SetClipboardData` owns it once it
    // succeeds, and it is freed here only when it does not. The clipboard is closed on every path that opened it.
    unsafe {
        // `EmptyClipboard` makes the window that opened the clipboard its owner, and `SetClipboardData` is only promised
        // to work for an owner. A console program has no window of its own: a message-only one serves.
        const HWND_MESSAGE: *mut c_void = -3isize as *mut c_void;
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let none = std::ptr::null_mut();
        let window = CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, HWND_MESSAGE, none, none, none);
        if window.is_null() {
            return false;
        }
        if OpenClipboard(window) == 0 {
            DestroyWindow(window);
            return false;
        }
        let mem = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2);
        let at = if mem.is_null() { mem } else { GlobalLock(mem) };
        let mut set = false;
        if !at.is_null() {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), at.cast::<u16>(), wide.len());
            GlobalUnlock(mem);
            set = EmptyClipboard() != 0 && !SetClipboardData(CF_UNICODETEXT, mem).is_null();
        }
        if !set && !mem.is_null() {
            GlobalFree(mem);
        }
        CloseClipboard();
        DestroyWindow(window);
        set
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyEvent;

    fn key(code: KeyCode) -> Event {
        Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
    }

    fn release(code: KeyCode) -> Event {
        let mut k = KeyEvent::new(code, KeyModifiers::NONE);
        k.kind = KeyEventKind::Release;
        Event::Key(k)
    }

    fn run(events: Vec<Event>) -> Vec<Event> {
        let mut it = events.into_iter();
        let first = it.next().unwrap();
        gather(first, |_| Ok(it.next())).unwrap()
    }

    #[test]
    fn keys_that_came_together_are_one_paste_with_returns_as_newlines() {
        let got = run(vec![key(KeyCode::Char('a')), release(KeyCode::Char('a')), key(KeyCode::Enter), key(KeyCode::Char('b')), key(KeyCode::Esc)]);
        assert_eq!(got, vec![Event::Paste("a\nb".into()), key(KeyCode::Esc)]);
    }

    #[test]
    fn a_first_key_read_alone_goes_back_into_the_paste_behind_it() {
        let mut r = Reader::default();
        let t = Instant::now();
        let one = |r: &mut Reader, evs: Vec<Event>, at: Instant, held: bool| {
            let mut it = evs.into_iter();
            let first = it.next().unwrap();
            r.read(first, at, || held, |_| Ok(it.next())).unwrap()
        };
        assert_eq!(one(&mut r, vec![key(KeyCode::Char('R'))], t, false), vec![Read::Event(key(KeyCode::Char('R')))]);
        let got = one(&mut r, vec![key(KeyCode::Char('e')), key(KeyCode::Char('p'))], t + Duration::from_millis(3), false);
        assert_eq!(got, vec![Read::Paste { text: "ep".into(), after: Some('R'), full: false }]);
        // Typed a while before, a key stays typed; ctrl+shift held makes the paste a full one.
        one(&mut r, vec![key(KeyCode::Char('x'))], t, false);
        let got = one(&mut r, vec![key(KeyCode::Char('a')), key(KeyCode::Char('b'))], t + Duration::from_millis(500), true);
        assert_eq!(got, vec![Read::Paste { text: "ab".into(), after: None, full: true }]);
    }

    #[test]
    fn one_key_alone_and_control_keys_pass_through() {
        assert_eq!(run(vec![key(KeyCode::Char('a')), release(KeyCode::Char('a'))]), vec![key(KeyCode::Char('a'))]);
        assert_eq!(run(vec![key(KeyCode::Enter)]), vec![key(KeyCode::Enter)]);
        let ctrl_c = Event::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert_eq!(run(vec![ctrl_c.clone(), key(KeyCode::Char('x'))]), vec![ctrl_c], "only the first is read here");
    }

    #[test]
    fn clipboard_png_base64_validates_signature_and_size() {
        // Minimal 1x1 PNG header + body, with whitespace/newlines as PowerShell can wrap it.
        let raw = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk\r\n+A8AAQUBAScY42YAAAAASUVORK5CYII=\n";
        let img = parse_clipboard_png_base64(raw).expect("valid PNG base64");
        assert_eq!(img.mime_type, "image/png");
        assert!(!img.data.contains('\n') && !img.data.contains('\r'));
        assert!(img.bytes > 8);
        assert!(parse_clipboard_png_base64("not a png").is_none());
        assert!(parse_clipboard_png_base64("").is_none());
    }

    #[test]
    fn clip_temp_name_is_unique_and_unpredictable() {
        let predictable = format!("lykos-clip-{}.png", std::process::id());
        let a = clip_temp::next_name();
        let b = clip_temp::next_name();
        assert_ne!(a, predictable, "filename must not be the predictable pid-only path");
        assert_ne!(a, b, "consecutive temp filenames must differ");
        assert!(a.starts_with("lykos-clip-") && a.ends_with(".png"), "unexpected format: {a}");
    }

    #[test]
    fn clip_temp_create_is_exclusive_and_cleans_up_on_drop() {
        let dir = std::env::temp_dir().join(format!("lykos-clip-test-{}", clip_temp::next_name()));
        std::fs::create_dir_all(&dir).unwrap();

        // Pre-create a colliding file with sentinel contents; exclusive create must not overwrite it.
        let taken = "taken.png";
        let taken_path = dir.join(taken);
        std::fs::write(&taken_path, b"do-not-touch").unwrap();

        let mut names = vec![taken.to_string(), "fresh.png".to_string()].into_iter();
        let temp = clip_temp::create_in(&dir, || names.next().unwrap()).expect("should retry past colliding name");
        assert_eq!(temp.path, dir.join("fresh.png"));
        assert!(temp.path.exists());
        assert_eq!(std::fs::read(&taken_path).unwrap(), b"do-not-touch");

        let created_path = temp.path.clone();
        drop(temp);
        assert!(!created_path.exists(), "temp file must be removed on drop");

        // When every candidate already exists, create_in fails with AlreadyExists instead of overwriting.
        let err = clip_temp::create_in(&dir, || taken.to_string()).err().expect("all-colliding must fail");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&taken_path).unwrap(), b"do-not-touch");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
