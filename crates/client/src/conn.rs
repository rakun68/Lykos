//! One connection to the engine server: newline-delimited JSON, after the handshake `lykos/server/wire.ts` runs.
use std::fmt;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use hmac::{Hmac, KeyInit, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

use crate::address::{hex, unhex};
use crate::protocol::Welcome;

#[cfg(windows)]
type Stream = std::fs::File;
#[cfg(unix)]
type Stream = std::os::unix::net::UnixStream;

/// Default timeout for the initial handshake so connecting to a stalled server cannot hang forever.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    /// The server speaks another protocol version; the message names both.
    Protocol(String),
    /// A key did not prove itself, on either side.
    Auth(String),
    /// The server answered a request with an error.
    Server(String),
    /// The server did not answer within the request timeout.
    Timeout(String),
    /// The caller cancelled the in-flight request.
    Cancelled,
    Closed,
    Malformed(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Io(e) => write!(f, "{e}"),
            Error::Protocol(m) | Error::Auth(m) | Error::Server(m) | Error::Timeout(m) => f.write_str(m),
            Error::Cancelled => f.write_str("request cancelled"),
            Error::Closed => f.write_str("the engine server closed the connection"),
            Error::Malformed(m) => write!(f, "the engine server sent {m}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

fn open(path: &Path) -> io::Result<Stream> {
    #[cfg(windows)]
    {
        // Every pipe instance busy (ERROR_PIPE_BUSY, 231): the server is between accepts. Brief, so retry.
        let mut tries = 0;
        loop {
            match std::fs::OpenOptions::new().read(true).write(true).open(path) {
                Err(e) if e.raw_os_error() == Some(231) && tries < 50 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                other => return other,
            }
        }
    }
    #[cfg(unix)]
    {
        Stream::connect(path)
    }
}

fn proof(key: &[u8], side: &str, nonce: &str) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(side.as_bytes());
    mac.update(b":");
    mac.update(nonce.as_bytes());
    hex(&mac.finalize().into_bytes())
}

fn same(a: &str, b: &str) -> bool {
    // Constant time over equal lengths: what leaks is only the length, which is fixed.
    match (unhex(a), unhex(b)) {
        (Some(x), Some(y)) if x.len() == y.len() && !x.is_empty() => x.iter().zip(&y).fold(0u8, |acc, (p, q)| acc | (p ^ q)) == 0,
        _ => false,
    }
}

pub struct Conn {
    reader: Stream,
    writer: Stream,
    buf: Vec<u8>,
}

impl Conn {
    /// Connects and runs the handshake. `protocol` is the version this client claims (tests claim an old one).
    pub fn open(path: &Path, key: &[u8], client: &str, protocol: u32) -> Result<(Conn, Welcome)> {
        let stream = open(path)?;
        let writer = stream.try_clone()?;
        let mut conn = Conn { reader: stream, writer, buf: Vec::with_capacity(4096) };
        let welcome = conn.handshake(key, client, protocol)?;
        Ok((conn, welcome))
    }

    fn handshake(&mut self, key: &[u8], client: &str, protocol: u32) -> Result<Welcome> {
        let mut nonce = [0u8; 32];
        getrandom::fill(&mut nonce).map_err(|e| Error::Io(io::Error::other(e.to_string())))?;
        let nonce = hex(&nonce);
        self.send(&json!({ "type": "hello", "protocol": protocol, "client": client, "nonce": nonce }))?;
        let challenge = self.recv_with(Some(HANDSHAKE_TIMEOUT), None)?.ok_or(Error::Closed)?;
        refused(&challenge)?;
        let (Some(server_nonce), Some(server_proof)) = (challenge["nonce"].as_str(), challenge["proof"].as_str()) else {
            return Err(Error::Malformed("no challenge".into()));
        };
        if !same(server_proof, &proof(key, "server", &nonce)) {
            return Err(Error::Auth("the server did not prove it holds this user's engine key".into()));
        }
        let auth = proof(key, "client", server_nonce);
        self.send(&json!({ "type": "auth", "proof": auth }))?;
        let welcome = self.recv_with(Some(HANDSHAKE_TIMEOUT), None)?.ok_or(Error::Closed)?;
        refused(&welcome)?;
        serde_json::from_value(welcome).map_err(|e| Error::Malformed(e.to_string()))
    }

    pub fn send(&mut self, value: &Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(value).map_err(|e| Error::Malformed(e.to_string()))?;
        bytes.push(b'\n');
        self.writer.write_all(&bytes)?;
        self.writer.flush()?;
        Ok(())
    }

    /// The next line, or None once the server closed the connection. Blocks indefinitely (for event streams).
    pub fn recv(&mut self) -> Result<Option<Value>> {
        self.recv_with(None, None)
    }

    /// The next line, failing with `Error::Timeout` after `timeout` or `Error::Cancelled` when `cancel` is set.
    pub fn recv_with(&mut self, timeout: Option<Duration>, cancel: Option<&AtomicBool>) -> Result<Option<Value>> {
        let deadline = timeout.map(|d| Instant::now() + d);
        let mut chunk = [0u8; 8192];
        #[cfg(windows)]
        let mut poll_step = Duration::from_millis(1);
        // Most answers come within this many 1 ms polls; only a slower one is looked for less often.
        #[cfg(windows)]
        let mut quick = 40u32;
        loop {
            while let Some(line) = take_line(&mut self.buf) {
                let s = String::from_utf8(line).map_err(|e| Error::Malformed(e.to_string()))?;
                if s.trim().is_empty() {
                    continue;
                }
                return parse_line(&s).map(Some);
            }
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Err(Error::Cancelled);
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                return Err(Error::Timeout("timed out waiting for the engine server".into()));
            }
            if timeout.is_none() && cancel.is_none() {
                #[cfg(unix)]
                let _ = self.reader.set_read_timeout(None);
                let n = self.reader.read(&mut chunk)?;
                if n == 0 {
                    return finish_eof(&mut self.buf);
                }
                self.buf.extend_from_slice(&chunk[..n]);
                continue;
            }
            #[cfg(windows)]
            {
                match peek_pipe(&self.reader)? {
                    None => return finish_eof(&mut self.buf),
                    Some(0) => {
                        let wait = match deadline {
                            Some(d) => poll_step.min(d.saturating_duration_since(Instant::now())),
                            None => poll_step,
                        };
                        if !wait.is_zero() {
                            std::thread::sleep(wait);
                        }
                        if quick > 0 {
                            quick -= 1;
                        } else {
                            poll_step = (poll_step * 2).min(Duration::from_millis(10));
                        }
                    }
                    Some(avail) => {
                        poll_step = Duration::from_millis(1);
                        let want = (avail as usize).min(chunk.len());
                        let n = self.reader.read(&mut chunk[..want])?;
                        if n == 0 {
                            return finish_eof(&mut self.buf);
                        }
                        self.buf.extend_from_slice(&chunk[..n]);
                    }
                }
            }
            #[cfg(unix)]
            {
                let mut slice = deadline.map(|d| d.saturating_duration_since(Instant::now()));
                if cancel.is_some() {
                    let cap = Duration::from_millis(20);
                    slice = Some(slice.map_or(cap, |s| s.min(cap)));
                }
                let slice = slice.unwrap_or(Duration::from_millis(20)).max(Duration::from_millis(1));
                // macOS refuses (`EINVAL`) once the other end has closed: what it sent last is still there to read, and
                // such a read does not wait.
                if let Err(e) = self.reader.set_read_timeout(Some(slice)) {
                    if e.kind() != io::ErrorKind::InvalidInput {
                        return Err(Error::Io(e));
                    }
                }
                match self.reader.read(&mut chunk) {
                    Ok(0) => return finish_eof(&mut self.buf),
                    Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                    Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
                    Err(e) => return Err(Error::Io(e)),
                }
            }
        }
    }
}

fn take_line(buf: &mut Vec<u8>) -> Option<Vec<u8>> {
    let pos = buf.iter().position(|&b| b == b'\n')?;
    let mut line: Vec<u8> = buf.drain(..=pos).collect();
    line.pop();
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Some(line)
}

fn finish_eof(buf: &mut Vec<u8>) -> Result<Option<Value>> {
    if buf.is_empty() {
        return Ok(None);
    }
    let rest = std::mem::take(buf);
    let s = String::from_utf8(rest).map_err(|e| Error::Malformed(e.to_string()))?;
    if s.trim().is_empty() {
        return Ok(None);
    }
    parse_line(&s).map(Some)
}

/// One line of JSON. A JS server that cuts a string inside a surrogate pair writes a lone `\uD83D`, which serde_json
/// rejects (TC-1); such a line is read again with each lone half as U+FFFD. A line that parses costs nothing more.
fn parse_line(s: &str) -> Result<Value> {
    serde_json::from_str(s).or_else(|e| {
        let malformed = Error::Malformed(e.to_string());
        let fixed = repair_lone_surrogates(s).ok_or_else(|| Error::Malformed(e.to_string()))?;
        serde_json::from_str(&fixed).map_err(|_| malformed)
    })
}

/// `s` with every `\u` escape of an unpaired surrogate written as `\ufffd`, or None when it has none. One pass:
/// `\\` is skipped as a pair, so an escaped backslash before `ud83d` is left alone.
fn repair_lone_surrogates(s: &str) -> Option<String> {
    fn hex4(b: &[u8], at: usize) -> Option<u16> {
        let h = b.get(at..at + 4)?;
        if !h.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()
    }
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut changed = false;
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        if b.get(i + 1) != Some(&b'u') {
            out.extend_from_slice(&b[i..(i + 2).min(b.len())]);
            i += 2;
            continue;
        }
        match hex4(b, i + 2) {
            Some(0xD800..=0xDBFF) if b.get(i + 6) == Some(&b'\\') && b.get(i + 7) == Some(&b'u') && matches!(hex4(b, i + 8), Some(0xDC00..=0xDFFF)) => {
                out.extend_from_slice(&b[i..i + 12]);
                i += 12;
            }
            Some(0xD800..=0xDFFF) => {
                out.extend_from_slice(b"\\ufffd");
                changed = true;
                i += 6;
            }
            Some(_) => {
                out.extend_from_slice(&b[i..i + 6]);
                i += 6;
            }
            None => {
                out.extend_from_slice(&b[i..i + 2]);
                i += 2;
            }
        }
    }
    // Only whole ASCII escapes were replaced, so `out` is still UTF-8.
    changed.then(|| String::from_utf8(out).ok()).flatten()
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn PeekNamedPipe(
        hNamedPipe: *mut std::ffi::c_void,
        lpBuffer: *mut std::ffi::c_void,
        nBufferSize: u32,
        lpBytesRead: *mut u32,
        lpTotalBytesAvail: *mut u32,
        lpBytesLeftThisMessage: *mut u32,
    ) -> i32;
}

/// Checks how many bytes can be read from a Windows named pipe without blocking.
/// Returns `Ok(None)` when the peer has closed the pipe (`ERROR_BROKEN_PIPE` / `ERROR_PIPE_NOT_CONNECTED`).
#[cfg(windows)]
fn peek_pipe(file: &std::fs::File) -> io::Result<Option<u32>> {
    use std::os::windows::io::AsRawHandle;
    let mut avail: u32 = 0;
    // SAFETY: `file` owns a valid named-pipe handle and `avail` is a valid out-pointer; buffer is null with size 0.
    let ok = unsafe {
        PeekNamedPipe(
            file.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut avail,
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        return Ok(Some(avail));
    }
    let err = io::Error::last_os_error();
    if matches!(err.raw_os_error(), Some(109 | 233)) {
        return Ok(None);
    }
    Err(err)
}

fn refused(v: &Value) -> Result<()> {
    if v["type"] != "refused" {
        return Ok(());
    }
    let message = v["message"].as_str().unwrap_or("refused").to_string();
    Err(if v["reason"] == "protocol" { Error::Protocol(message) } else { Error::Auth(message) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proof_is_the_servers_hmac() {
        // Node: createHmac("sha256", Buffer.alloc(32, 1)).update("server:abc").digest("hex")
        assert_eq!(proof(&[1u8; 32], "server", "abc"), "e07072c34be8d3ebc4adb862eb47ce3d21b23a1698c4622ef6f4a776ec8693ef");
        assert!(same("00ff", "00ff"));
        assert!(!same("00ff", "00fe"));
        assert!(!same("", ""));
    }

    #[cfg(windows)]
    fn stalled_pair() -> (Conn, std::fs::File) {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::FromRawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateNamedPipeW(
                lpName: *const u16,
                dwOpenMode: u32,
                dwPipeMode: u32,
                nMaxInstances: u32,
                nOutBufferSize: u32,
                nInBufferSize: u32,
                nDefaultTimeOut: u32,
                lpSecurityAttributes: *mut std::ffi::c_void,
            ) -> isize;
            fn ConnectNamedPipe(hNamedPipe: isize, lpOverlapped: *mut std::ffi::c_void) -> i32;
        }
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).unwrap();
        let name = format!(r"\\.\pipe\lykos-test-timeout-{}", hex(&nonce));
        let wide: Vec<u16> = OsStr::new(&name).encode_wide().chain(std::iter::once(0)).collect();
        // PIPE_ACCESS_DUPLEX (3), PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT (0)
        let handle = unsafe { CreateNamedPipeW(wide.as_ptr(), 3, 0, 1, 4096, 4096, 0, std::ptr::null_mut()) };
        assert_ne!(handle, -1, "CreateNamedPipeW failed: {}", io::Error::last_os_error());
        let server_thread = std::thread::spawn(move || {
            unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
            // SAFETY: `handle` is a valid pipe handle owned by this thread.
            unsafe { std::fs::File::from_raw_handle(handle as *mut std::ffi::c_void) }
        });
        let client_stream = open(Path::new(&name)).unwrap();
        let writer = client_stream.try_clone().unwrap();
        let server = server_thread.join().unwrap();
        (Conn { reader: client_stream, writer, buf: Vec::new() }, server)
    }

    #[cfg(unix)]
    fn stalled_pair() -> (Conn, std::os::unix::net::UnixStream) {
        let (a, b) = std::os::unix::net::UnixStream::pair().unwrap();
        let writer = a.try_clone().unwrap();
        (Conn { reader: a, writer, buf: Vec::new() }, b)
    }

    #[test]
    fn recv_with_times_out_and_cancels_on_a_stalled_pipe() {
        let (mut conn, mut server) = stalled_pair();
        let t0 = Instant::now();
        let err = conn.recv_with(Some(Duration::from_millis(80)), None).unwrap_err();
        assert!(matches!(err, Error::Timeout(_)), "expected Timeout, got {err:?}");
        assert!(t0.elapsed() < Duration::from_secs(2), "timeout returned promptly");

        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        let trigger = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            flag.store(true, Ordering::Relaxed);
        });
        let t1 = Instant::now();
        let err = conn.recv_with(Some(Duration::from_secs(5)), Some(&cancel)).unwrap_err();
        trigger.join().unwrap();
        assert!(matches!(err, Error::Cancelled), "expected Cancelled, got {err:?}");
        assert!(t1.elapsed() < Duration::from_secs(2), "cancel returned promptly");

        server.write_all(b"{\"id\":1,\"result\":{\"ok\":true}}\n").unwrap();
        server.flush().unwrap();
        let v = conn.recv_with(Some(Duration::from_secs(1)), None).unwrap().unwrap();
        assert_eq!(v["result"]["ok"], true);
    }

    /// TC-1: the server's JSON can carry an unpaired surrogate escape (a UTF-16 cut inside an emoji). serde_json
    /// refuses it; a refused event line made the events thread reconnect and replay it forever.
    #[test]
    fn a_line_with_an_unpaired_surrogate_escape_reads_with_a_replacement_character() {
        let (mut conn, mut server) = stalled_pair();
        server.write_all(b"{\"t\":\"ab\\ud83d\"}\n{\"t\":\"\\ude00x\"}\n{\"t\":\"\\ud83d\\ude00\",\"u\":\"\\\\ud83d\",\"v\":\"\\ud83d\"}\n").unwrap();
        server.flush().unwrap();
        let read = |conn: &mut Conn| conn.recv_with(Some(Duration::from_secs(1)), None).unwrap().unwrap();
        assert_eq!(read(&mut conn)["t"], "ab\u{fffd}");
        assert_eq!(read(&mut conn)["t"], "\u{fffd}x");
        // In a repaired line a paired escape stays one character and an escaped backslash before `ud83d` is text.
        let v = read(&mut conn);
        assert_eq!(v["t"], "\u{1f600}");
        assert_eq!(v["u"], "\\ud83d");
        assert_eq!(v["v"], "\u{fffd}");
        // An odd run of backslashes ends in an escape; an even run is text. Two lone highs; hex in any case.
        server.write_all(b"{\"a\":\"\\\\\\ud83d\",\"b\":\"\\\\\\\\ud83d\",\"c\":\"\\ud83d\\ud83d\",\"d\":\"\\uD83D\\uDe00\"}\n").unwrap();
        server.flush().unwrap();
        let v = read(&mut conn);
        assert_eq!(v["a"], "\\\u{fffd}");
        assert_eq!(v["b"], "\\\\ud83d");
        assert_eq!(v["c"], "\u{fffd}\u{fffd}");
        assert_eq!(v["d"], "\u{1f600}");
        // Broken JSON stays broken, lone escape or not.
        server.write_all(b"{\"t\":\"\\ud83d\"\n").unwrap();
        server.flush().unwrap();
        assert!(matches!(conn.recv_with(Some(Duration::from_secs(1)), None), Err(Error::Malformed(_))));
        // The last line of a closed connection, with no newline, is repaired the same way.
        server.write_all(b"{\"t\":\"z\\udc00\"}").unwrap();
        server.flush().unwrap();
        drop(server);
        assert_eq!(read(&mut conn)["t"], "z\u{fffd}");
    }
}
