//! A minimal HTTP/1.1 client over `std::net::TcpStream`.
//!
//! Only what the T3 Code server needs: one request per connection, JSON
//! bodies, `Content-Length` or chunked answers. No TLS: `https://` origins are
//! reported as unsupported (the local server speaks plain HTTP; a tunnel
//! terminates TLS outside this crate).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use crate::error::{Error, Result};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_TIMEOUT: Duration = Duration::from_secs(20);
/// Budget for one whole request, not just one read.
const REQUEST_DEADLINE: Duration = Duration::from_secs(30);
/// JSON answers from this server are small; a hostile server cannot balloon us.
const MAX_BODY: usize = 8 * 1024 * 1024;
/// One status line or header line.
const MAX_LINE: usize = 8 * 1024;
/// Header fields per answer, trailers included.
const MAX_HEADERS: usize = 100;

/// Where the server lives: scheme, host, port and optional base path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub host: String,
    pub port: u16,
    pub base_path: String,
}

impl Origin {
    pub fn parse(url: &str) -> Result<Self> {
        let url = url.trim();
        let rest = if let Some(rest) = url.strip_prefix("http://") {
            rest
        } else if url.starts_with("https://") {
            return Err(Error::Unsupported(
                "https origins need a TLS stack this crate does not ship",
            ));
        } else if url.contains("://") {
            return Err(Error::Url(url.to_string()));
        } else {
            url
        };
        let (authority, base_path) = match rest.split_once('/') {
            Some((authority, path)) => (authority, format!("/{path}")),
            None => (rest, String::new()),
        };
        if authority.is_empty() {
            return Err(Error::Url(url.to_string()));
        }
        let (host, port) = if let Some(after) = authority.strip_prefix('[') {
            // [::1]:3773
            let (host, tail) = after
                .split_once(']')
                .ok_or_else(|| Error::Url(url.to_string()))?;
            let port = match tail.strip_prefix(':') {
                Some(port) => port.parse().map_err(|_| Error::Url(url.to_string()))?,
                None => 80,
            };
            (host.to_string(), port)
        } else if let Some((host, port)) = authority.rsplit_once(':') {
            let port = port.parse().map_err(|_| Error::Url(url.to_string()))?;
            (host.to_string(), port)
        } else {
            (authority.to_string(), 80)
        };
        Ok(Origin {
            host,
            port,
            base_path,
        })
    }

    /// `host:port`, for the `Host` header and for display.
    pub fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub fn connect(&self) -> Result<TcpStream> {
        self.connect_with_timeout(CONNECT_TIMEOUT)
    }

    /// Like [`Origin::connect`] with a caller's connect timeout (probing).
    pub fn connect_with_timeout(&self, timeout: Duration) -> Result<TcpStream> {
        let addresses = (self.host.as_str(), self.port).to_socket_addrs()?;
        let mut last = None;
        for address in addresses {
            match TcpStream::connect_timeout(&address, timeout) {
                Ok(stream) => {
                    stream.set_read_timeout(Some(IO_TIMEOUT))?;
                    stream.set_write_timeout(Some(IO_TIMEOUT))?;
                    stream.set_nodelay(true)?;
                    return Ok(stream);
                }
                Err(error) => last = Some(error),
            }
        }
        Err(Error::Io(last.unwrap_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no address for host")
        })))
    }

    fn path(&self, path: &str) -> String {
        if self.base_path.is_empty() {
            path.to_string()
        } else {
            format!("{}{}", self.base_path.trim_end_matches('/'), path)
        }
    }
}

#[derive(Clone, Debug)]
pub struct Response {
    pub status: u16,
    #[allow(dead_code)] // kept for diagnostics; bodies are what callers read
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// The body as JSON, or an `Http` error carrying a short sanitised body.
    pub fn json(&self) -> Result<crate::json::Value> {
        if !(200..300).contains(&self.status) {
            return Err(Error::Http {
                status: self.status,
                body: short_body(&self.text()),
            });
        }
        Ok(crate::json::parse(&self.text())?)
    }
}

/// Keeps an error body readable in a log without dumping megabytes.
fn short_body(body: &str) -> String {
    let body = body.trim();
    let mut out: String = body.chars().take(400).collect();
    if body.chars().count() > 400 {
        out.push('…');
    }
    out
}

pub(crate) fn request(
    origin: &Origin,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<(&str, &[u8])>,
) -> Result<Response> {
    request_with_timeout(origin, method, path, headers, body, REQUEST_DEADLINE)
}

/// One request with an explicit overall budget, for short probes.
pub(crate) fn request_with_timeout(
    origin: &Origin,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<(&str, &[u8])>,
    timeout: Duration,
) -> Result<Response> {
    let stream = origin.connect_with_timeout(timeout.min(CONNECT_TIMEOUT))?;
    let mut writer = stream.try_clone()?;
    let deadline = Instant::now() + timeout;
    let mut reader = DeadlineReader {
        inner: BufReader::new(stream.try_clone()?),
        deadline,
        // A clone shares the socket, so arming the timeout here bounds the
        // blocking reads of the reader by the remaining request budget.
        socket: Some(stream),
    };
    let path = origin.path(path);

    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n",
        origin.authority()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some((content_type, body)) = body {
        head.push_str(&format!(
            "Content-Type: {content_type}\r\nContent-Length: {}\r\n",
            body.len()
        ));
        head.push_str("\r\n");
        writer.write_all(head.as_bytes())?;
        writer.write_all(body)?;
    } else {
        head.push_str("\r\n");
        writer.write_all(head.as_bytes())?;
    }
    writer.flush()?;

    let (status, headers) = read_head(&mut reader)?;
    let body = read_body(&mut reader, status, &headers, MAX_BODY)?;
    Ok(Response {
        status,
        headers,
        body,
    })
}

/// Reads one CRLF-terminated line, refusing anything longer than `MAX_LINE`.
fn read_line_bounded(reader: &mut impl BufRead) -> Result<String> {
    let mut line: Vec<u8> = Vec::new();
    loop {
        let (found, used) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                (false, 0)
            } else if let Some(index) = available.iter().position(|byte| *byte == b'\n') {
                line.extend_from_slice(&available[..=index]);
                (true, index + 1)
            } else {
                line.extend_from_slice(available);
                (false, available.len())
            }
        };
        reader.consume(used);
        if found || used == 0 {
            break;
        }
        if line.len() > MAX_LINE {
            return Err(Error::Protocol("HTTP line too long".into()));
        }
    }
    String::from_utf8(line).map_err(|_| Error::Protocol("HTTP head is not UTF-8".into()))
}

/// Reads the status line and headers. Shared with the WebSocket upgrade.
pub(crate) fn read_head(reader: &mut impl BufRead) -> Result<(u16, Vec<(String, String)>)> {
    let line = read_line_bounded(reader)?;
    if line.is_empty() {
        return Err(Error::Closed);
    }
    let status = line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| Error::Protocol(format!("bad status line: {}", line.trim())))?;
    let mut headers = Vec::new();
    loop {
        let line = read_line_bounded(reader)?;
        if line.is_empty() {
            return Err(Error::Closed);
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return Ok((status, headers));
        }
        if headers.len() >= MAX_HEADERS {
            return Err(Error::Protocol("too many HTTP headers".into()));
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
}

pub(crate) fn read_body(
    reader: &mut impl BufRead,
    status: u16,
    headers: &[(String, String)],
    max: usize,
) -> Result<Vec<u8>> {
    if status == 101 || status == 204 || status == 304 {
        return Ok(Vec::new());
    }
    let header = |name: &str| {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    };
    if header("transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"))
    {
        return read_chunked(reader, max);
    }
    if let Some(length) = header("content-length") {
        let length: usize = length
            .parse()
            .map_err(|_| Error::Protocol("bad Content-Length".to_string()))?;
        if length > max {
            return Err(Error::Protocol(format!(
                "answer body too large: {length} bytes"
            )));
        }
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body)?;
        return Ok(body);
    }
    let mut body = Vec::new();
    reader
        .take((max as u64).saturating_add(1))
        .read_to_end(&mut body)?;
    if body.len() > max {
        return Err(Error::Protocol("answer body too large".to_string()));
    }
    Ok(body)
}

fn read_chunked(reader: &mut impl BufRead, max: usize) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let line = read_line_bounded(reader)?;
        if line.is_empty() {
            return Err(Error::Closed);
        }
        let size_text = line.trim().split(';').next().unwrap_or("");
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| Error::Protocol("bad chunk size".to_string()))?;
        if size == 0 {
            // Trailer headers end with an empty line, bounded like the head.
            for _ in 0..=MAX_HEADERS {
                let trailer = read_line_bounded(reader)?;
                if trailer.trim().is_empty() {
                    return Ok(body);
                }
            }
            return Err(Error::Protocol("too many HTTP trailers".into()));
        }
        let end = body
            .len()
            .checked_add(size)
            .ok_or_else(|| Error::Protocol("chunk size overflows".to_string()))?;
        if end > max {
            return Err(Error::Protocol("answer body too large".to_string()));
        }
        body.resize(end, 0);
        reader.read_exact(&mut body[end - size..])?;
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf)?;
    }
}

/// Enforces one overall deadline across a whole request: before every read
/// the socket timeout is set to whatever is left of the budget, so neither a
/// single blocking read nor a slow trickle can outlive it.
pub(crate) struct DeadlineReader<R> {
    inner: R,
    deadline: Instant,
    socket: Option<TcpStream>,
}

impl<R> DeadlineReader<R> {
    fn arm(&self) -> std::io::Result<()> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "HTTP request deadline exceeded",
            ));
        }
        if let Some(socket) = &self.socket {
            socket.set_read_timeout(Some(remaining))?;
        }
        Ok(())
    }
}

impl<R: std::io::Read> std::io::Read for DeadlineReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.arm()?;
        self.inner.read(buf)
    }
}

impl<R: BufRead> BufRead for DeadlineReader<R> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        self.arm()?;
        self.inner.fill_buf()
    }

    fn consume(&mut self, amount: usize) {
        self.inner.consume(amount);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_an_endless_header_line() {
        let huge = vec![b'a'; MAX_LINE + 10];
        let mut reader = BufReader::new(&huge[..]);
        let error = read_line_bounded(&mut reader).expect_err("must refuse");
        assert!(error.to_string().contains("too long"), "{error}");
    }

    #[test]
    fn reads_a_head_and_limits_its_headers() {
        let data = b"HTTP/1.1 200 OK\r\nA: b\r\n\r\n";
        let mut reader = BufReader::new(&data[..]);
        let (status, headers) = read_head(&mut reader).expect("head");
        assert_eq!(status, 200);
        assert_eq!(headers, vec![("A".to_string(), "b".to_string())]);

        let mut text = String::from("HTTP/1.1 200 OK\r\n");
        for index in 0..MAX_HEADERS + 5 {
            text.push_str(&format!("X-{index}: v\r\n"));
        }
        text.push_str("\r\n");
        let mut reader = BufReader::new(text.as_bytes());
        assert!(read_head(&mut reader).is_err());
    }

    #[test]
    fn parses_origins() {
        let origin = Origin::parse("http://127.0.0.1:3773").expect("origin");
        assert_eq!(origin.host, "127.0.0.1");
        assert_eq!(origin.port, 3773);
        assert_eq!(origin.base_path, "");
        assert_eq!(origin.authority(), "127.0.0.1:3773");

        let origin = Origin::parse("http://localhost").expect("origin");
        assert_eq!(origin.port, 80);

        let origin = Origin::parse("http://[::1]:3773/api").expect("origin");
        assert_eq!(origin.host, "::1");
        assert_eq!(origin.port, 3773);
        assert_eq!(origin.base_path, "/api");
        assert_eq!(origin.authority(), "[::1]:3773");
        assert_eq!(origin.path("/ws"), "/api/ws");

        assert!(matches!(
            Origin::parse("https://example.com"),
            Err(Error::Unsupported(_))
        ));
        assert!(Origin::parse("ftp://x").is_err());
        assert!(Origin::parse("http://").is_err());
    }
}
