//! An in-process fake T3 server for tests: HTTP endpoints and a WebSocket peer
//! on a random `127.0.0.1` port. It plays scripted steps, one connection per
//! step, so a test can split frames, drop the connection mid-stream, send
//! duplicates, gaps and malformed frames, and reject a token.
//!
//! No test touches a real T3 server.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::crypto::{base64_encode, sha1};
use crate::http::Origin;
use crate::json::{self, Value};

const HANDSHAKE_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const STEP_TIMEOUT: Duration = Duration::from_secs(20);
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(30);

pub type Step = Box<dyn FnOnce(&mut Conn) -> Result<(), String> + Send>;

/// One scripted connection. A concurrent step runs on its own thread, so the
/// accept loop can serve the next connection while it keeps its socket open
/// (a history page or a token renewal during a live stream).
pub struct Script {
    step: Step,
    concurrent: bool,
}

pub fn inline(step: Step) -> Script {
    Script {
        step,
        concurrent: false,
    }
}

pub fn concurrent(step: Step) -> Script {
    Script {
        step,
        concurrent: true,
    }
}

/// One HTTP request or WebSocket frame the client sent, tagged with the
/// connection (step) it arrived on.
#[derive(Clone, Debug)]
pub enum Recorded {
    Http {
        method: String,
        path: String,
        body: String,
    },
    Ws(String),
}

pub type Recorder = Arc<Mutex<Vec<(usize, Recorded)>>>;

pub fn step<F>(f: F) -> Step
where
    F: FnOnce(&mut Conn) -> Result<(), String> + Send + 'static,
{
    Box::new(f)
}

pub struct FakeServer {
    origin: Origin,
    errors: Arc<Mutex<Vec<String>>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl FakeServer {
    pub fn start(steps: Vec<Step>) -> FakeServer {
        Self::start_recording(steps).0
    }

    pub fn start_scripted(scripts: Vec<Script>) -> FakeServer {
        Self::scripted(scripts, false).0
    }

    /// Like `start`, but every HTTP request and WebSocket frame the client
    /// sends is also collected, for the outgoing-payload validator.
    pub fn start_recording(steps: Vec<Step>) -> (FakeServer, Recorder) {
        Self::scripted(steps.into_iter().map(inline).collect(), true)
    }

    fn scripted(scripts: Vec<Script>, recording: bool) -> (FakeServer, Recorder) {
        let recorder: Recorder = Arc::new(Mutex::new(Vec::new()));
        let collected_frames = Arc::clone(&recorder);
        let use_recorder = recording;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake server");
        let port = listener.local_addr().expect("addr").port();
        let origin = Origin::parse(&format!("http://127.0.0.1:{port}")).expect("origin");
        let errors = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&errors);
        let handle = std::thread::spawn(move || {
            listener.set_nonblocking(true).expect("nonblocking");
            let mut spawned = Vec::new();
            let mut index = 0;
            for script in scripts {
                index += 1;
                let deadline = Instant::now() + ACCEPT_TIMEOUT;
                let stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            if Instant::now() > deadline {
                                collected
                                    .lock()
                                    .expect("lock")
                                    .push(format!("step {index}: no connection arrived"));
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => {
                            collected
                                .lock()
                                .expect("lock")
                                .push(format!("step {index}: accept failed: {error}"));
                            return;
                        }
                    }
                };
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(STEP_TIMEOUT));
                let _ = stream.set_write_timeout(Some(STEP_TIMEOUT));
                let _ = stream.set_nodelay(true);
                let mut conn = Conn {
                    stream,
                    buffer: Vec::new(),
                    record: use_recorder.then(|| (index, Arc::clone(&collected_frames))),
                };
                let step = script.step;
                if script.concurrent {
                    let errors = Arc::clone(&collected);
                    spawned.push(std::thread::spawn(move || {
                        if let Err(error) = step(&mut conn) {
                            eprintln!("fake server step {index} failed: {error}");
                            errors
                                .lock()
                                .expect("lock")
                                .push(format!("step {index}: {error}"));
                        }
                    }));
                } else if let Err(error) = step(&mut conn) {
                    eprintln!("fake server step {index} failed: {error}");
                    collected
                        .lock()
                        .expect("lock")
                        .push(format!("step {index}: {error}"));
                    return;
                }
            }
            for handle in spawned {
                let _ = handle.join();
            }
        });
        (
            FakeServer {
                origin,
                errors,
                handle: Some(handle),
            },
            recorder,
        )
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    pub fn origin_url(&self) -> String {
        format!("http://{}", self.origin.authority())
    }

    /// Waits for the script to finish and returns every recorded error.
    pub fn finish(mut self) -> Vec<String> {
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.errors.lock().expect("lock").clone()
    }

    pub fn assert_clean(self) {
        let errors = self.finish();
        assert!(errors.is_empty(), "fake server errors: {errors:?}");
    }
}

/// One HTTP request as the fake server saw it.
#[derive(Clone, Debug)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn form(&self) -> HashMap<String, String> {
        let mut fields = HashMap::new();
        for pair in self.body_text().split('&') {
            if pair.is_empty() {
                continue;
            }
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            fields.insert(form_decode(key), form_decode(value));
        }
        fields
    }
}

fn form_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("00");
                out.push(u8::from_str_radix(hex, 16).unwrap_or(b'?'));
                index += 3;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// One connection: HTTP first, then optionally the WebSocket session.
pub struct Conn {
    stream: TcpStream,
    buffer: Vec<u8>,
    record: Option<(usize, Recorder)>,
}

impl Conn {
    fn record(&self, entry: Recorded) {
        if let Some((step, recorder)) = &self.record {
            recorder.lock().expect("recorder").push((*step, entry));
        }
    }
}

impl Conn {
    pub fn set_read_timeout(&mut self, timeout: Duration) {
        let _ = self.stream.set_read_timeout(Some(timeout));
    }

    fn read_more(&mut self) -> Result<(), String> {
        let mut chunk = [0u8; 16 * 1024];
        match self.stream.read(&mut chunk) {
            Ok(0) => Err("peer closed the connection".to_string()),
            Ok(n) => {
                self.buffer.extend_from_slice(&chunk[..n]);
                Ok(())
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                Err("timeout".to_string())
            }
            // The peer went away: the same condition tests already expect.
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::BrokenPipe
                        | std::io::ErrorKind::UnexpectedEof
                ) =>
            {
                Err("client closed the connection".to_string())
            }
            Err(error) => Err(format!("read failed: {error}")),
        }
    }

    fn fill_until(&mut self, needle: &[u8]) -> Result<(), String> {
        while !self
            .buffer
            .windows(needle.len())
            .any(|window| window == needle)
        {
            self.read_more()?;
        }
        Ok(())
    }

    fn take(&mut self, count: usize) -> Result<Vec<u8>, String> {
        while self.buffer.len() < count {
            self.read_more()?;
        }
        Ok(self.buffer.drain(..count).collect())
    }

    pub fn read_http(&mut self) -> Result<HttpRequest, String> {
        self.fill_until(b"\r\n\r\n")?;
        let end = self
            .buffer
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("terminator")
            + 4;
        let head: Vec<u8> = self.buffer.drain(..end).collect();
        let head = String::from_utf8_lossy(&head).into_owned();
        let mut lines = head.split("\r\n");
        let request_line = lines.next().unwrap_or_default();
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_string();
        let path = parts.next().unwrap_or_default().to_string();
        let mut headers = Vec::new();
        for line in lines {
            if line.is_empty() {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.push((name.trim().to_string(), value.trim().to_string()));
            }
        }
        let length: usize = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.parse().ok())
            .unwrap_or(0);
        let body = self.take(length)?;
        self.record(Recorded::Http {
            method: method.clone(),
            path: path.clone(),
            body: String::from_utf8_lossy(&body).into_owned(),
        });
        Ok(HttpRequest {
            method,
            path,
            headers,
            body,
        })
    }

    pub fn respond_json(&mut self, status: u16, body: &Value) -> Result<(), String> {
        self.respond(status, "application/json", &body.to_string())
    }

    pub fn respond(&mut self, status: u16, content_type: &str, body: &str) -> Result<(), String> {
        let reason = match status {
            101 => "Switching Protocols",
            200 => "OK",
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            426 => "Upgrade Required",
            _ => "Status",
        };
        let head = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        self.stream
            .write_all(head.as_bytes())
            .and_then(|()| self.stream.write_all(body.as_bytes()))
            .and_then(|()| self.stream.flush())
            .map_err(|error| format!("write failed: {error}"))
    }

    /// Validates the upgrade request and answers 101.
    pub fn upgrade(&mut self, request: &HttpRequest) -> Result<(), String> {
        if request.header("upgrade").map(str::to_ascii_lowercase) != Some("websocket".to_string()) {
            return Err("upgrade header missing".to_string());
        }
        let key = request
            .header("sec-websocket-key")
            .ok_or("Sec-WebSocket-Key missing")?;
        let accept = base64_encode(&sha1(format!("{key}{HANDSHAKE_GUID}").as_bytes()));
        let head = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        self.stream
            .write_all(head.as_bytes())
            .and_then(|()| self.stream.flush())
            .map_err(|error| format!("handshake write failed: {error}"))
    }

    /// Next client text frame, skipping ping/pong. A close frame is an error.
    pub fn read_text(&mut self) -> Result<String, String> {
        loop {
            while self.buffer.len() < 2 {
                self.read_more()?;
            }
            let first = self.buffer[0];
            let second = self.buffer[1];
            let opcode = first & 0x0F;
            let masked = second & 0x80 != 0;
            let mut length = (second & 0x7F) as usize;
            let mut offset = 2;
            if length == 126 {
                while self.buffer.len() < 4 {
                    self.read_more()?;
                }
                length = u16::from_be_bytes([self.buffer[2], self.buffer[3]]) as usize;
                offset = 4;
            } else if length == 127 {
                while self.buffer.len() < 10 {
                    self.read_more()?;
                }
                let mut bytes = [0u8; 8];
                bytes.copy_from_slice(&self.buffer[2..10]);
                length = u64::from_be_bytes(bytes) as usize;
                offset = 10;
            }
            let mask = if masked {
                while self.buffer.len() < offset + 4 {
                    self.read_more()?;
                }
                let mask = [
                    self.buffer[offset],
                    self.buffer[offset + 1],
                    self.buffer[offset + 2],
                    self.buffer[offset + 3],
                ];
                offset += 4;
                Some(mask)
            } else {
                None
            };
            while self.buffer.len() < offset + length {
                self.read_more()?;
            }
            let mut payload: Vec<u8> = self.buffer.drain(offset..offset + length).collect();
            self.buffer.drain(..offset);
            if let Some(mask) = mask {
                for (index, byte) in payload.iter_mut().enumerate() {
                    *byte ^= mask[index % 4];
                }
            }
            match opcode {
                0x1 => {
                    let text = String::from_utf8(payload)
                        .map_err(|_| "client text frame is not UTF-8".to_string())?;
                    self.record(Recorded::Ws(text.clone()));
                    return Ok(text);
                }
                0x9 => {
                    self.send_frame(0xA, &payload)?;
                }
                0xA => {}
                0x8 => return Err("client closed the connection".to_string()),
                other => return Err(format!("unexpected client opcode {other}")),
            }
        }
    }

    /// Next client `Request`, skipping acks, interrupts and pings the RPC
    /// layer sends on its own.
    pub fn read_rpc_request(&mut self) -> Result<Value, String> {
        loop {
            let text = self.read_text()?;
            let value = json::parse(&text)
                .map_err(|error| format!("client frame is not JSON: {error} ({text})"))?;
            match value.get("_tag").and_then(Value::as_str) {
                Some("Ack" | "Interrupt" | "Ping" | "Pong" | "Eof") => continue,
                _ => return Ok(value),
            }
        }
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes())
    }

    /// Sends one text message as several WebSocket messages, the way the
    /// server does with `frameParts=1`: every part but the last starts with
    /// the record separator.
    pub fn send_text_parts(&mut self, text: &str, part_bytes: usize) -> Result<(), String> {
        let mut start = 0;
        while start < text.len() {
            let mut end = (start + part_bytes).min(text.len());
            while end < text.len() && !text.is_char_boundary(end) {
                end -= 1;
            }
            if end == start {
                end = text.len();
            }
            if end < text.len() {
                let mut part = String::from('\u{1e}');
                part.push_str(&text[start..end]);
                self.send_text(&part)?;
            } else {
                self.send_text(&text[start..])?;
            }
            start = end;
        }
        Ok(())
    }

    pub fn send_close(&mut self, code: u16) -> Result<(), String> {
        self.send_frame(0x8, &code.to_be_bytes())
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(payload.len() + 10);
        frame.push(0x80 | opcode);
        let length = payload.len();
        if length < 126 {
            frame.push(length as u8);
        } else if length <= u16::MAX as usize {
            frame.push(126);
            frame.extend_from_slice(&(length as u16).to_be_bytes());
        } else {
            frame.push(127);
            frame.extend_from_slice(&(length as u64).to_be_bytes());
        }
        frame.extend_from_slice(payload);
        self.stream
            .write_all(&frame)
            .and_then(|()| self.stream.flush())
            .map_err(|error| format!("write failed: {error}"))
    }
}

/// Reads a fixture from the workspace `fixtures/` directory.
pub fn fixture(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures")
        .join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    json::parse(&text).unwrap_or_else(|error| panic!("{} is not JSON: {error}", path.display()))
}

/// A unique temporary directory for a test, removed by `TempDir::drop`.
pub struct TempDir(pub std::path::PathBuf);

impl TempDir {
    pub fn new(label: &str) -> TempDir {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let unique = format!(
            "t3-native-net-{label}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).expect("create temp dir");
        TempDir(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Collects events until one matches, failing the test after a timeout.
pub fn wait_for<F>(events: &mpsc::Receiver<crate::Event>, mut matches: F) -> crate::Event
where
    F: FnMut(&crate::Event) -> bool,
{
    let deadline = Instant::now() + STEP_TIMEOUT;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            panic!("timed out waiting for an event");
        }
        match events.recv_timeout(left) {
            Ok(event) => {
                if matches(&event) {
                    return event;
                }
            }
            Err(error) => panic!("timed out waiting for an event: {error}"),
        }
    }
}
