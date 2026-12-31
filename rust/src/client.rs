//! Requests to the server copy, for sync. Plain HTTP: the private network between the two computers is encrypted already.

use std::fs::File;
use std::io;
use std::time::Duration;

use bytes::Bytes;
use hyper::Request;
use hyper::body::{Body as _, Incoming};
use hyper::client::conn::http1::{SendRequest, handshake};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::http::Body;
use crate::js;
use crate::util::{Error, Result, at, on_disk, other, system_words, utf8};

const CONNECT_LIMIT: Duration = Duration::from_secs(10);
const LIMIT: Duration = Duration::from_secs(120);

/// The part of an address that says which server it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Address {
    secure: bool,
    pub host: String,
    port: Option<u16>,
}

impl Address {
    pub fn parse(text: &str) -> Result<Address> {
        let wrong = || other("Invalid URL");
        let (scheme, rest) = js::trim(text).split_once("://").ok_or_else(wrong)?;
        let secure = match scheme.to_ascii_lowercase().as_str() {
            "http" => false,
            "https" => true,
            _ => return Err(wrong()),
        };
        let name = rest.split(['/', '?', '#']).next().unwrap_or("");
        let name = name.rsplit_once('@').map_or(name, |(_, name)| name);
        let (host, port) = match name.rsplit_once(':') {
            Some((host, port)) if !port.contains(']') => (host, port),
            _ => (name, ""),
        };
        let port = if port.is_empty() { None } else { Some(port.parse::<u16>().map_err(|_| wrong())?) };
        if host.is_empty() || host.contains(js::is_space) {
            return Err(wrong());
        }
        Ok(Address { secure, host: host.to_lowercase(), port: port.filter(|p| *p != if secure { 443 } else { 80 }) })
    }

    fn name(&self) -> String {
        self.port.map_or_else(|| self.host.clone(), |port| format!("{}:{port}", self.host))
    }

    pub fn origin(&self) -> String {
        format!("{}://{}", if self.secure { "https" } else { "http" }, self.name())
    }
}

/// What is sent with a request. It can be sent again when the connection turns out to be closed.
pub enum Upload {
    Nothing,
    Bytes(Bytes),
    File(String),
}

impl Upload {
    fn open(&self) -> Result<Body> {
        Ok(match self {
            Upload::Nothing => Body::Empty,
            Upload::Bytes(bytes) => Body::Whole(bytes.clone(), true),
            Upload::File(path) => {
                let file = File::open(on_disk(path)).map_err(at("open", path))?;
                let size = file.metadata().map_err(at("stat", path))?.len();
                Body::File(file, size, true)
            }
        })
    }
}

/// Why a request failed: `true` when the server could not be reached at all.
pub type Failure = (Error, bool);

pub fn offline(why: impl std::fmt::Display) -> Failure {
    (other(format!("The server cannot be reached ({why}).")), true)
}

pub struct Answer {
    pub status: u16,
    body: Incoming,
    ends: tokio::time::Instant,
}

impl Answer {
    pub async fn piece(&mut self) -> Result<Option<Bytes>> {
        loop {
            let next = std::future::poll_fn(|cx| std::pin::Pin::new(&mut self.body).poll_frame(cx));
            match tokio::time::timeout_at(self.ends, next).await {
                Err(_) => return Err(other("The operation was aborted due to timeout")),
                Ok(None) => return Ok(None),
                Ok(Some(Err(_))) => return Err(other("terminated")),
                Ok(Some(Ok(frame))) => {
                    if let Ok(data) = frame.into_data() {
                        return Ok(Some(data));
                    }
                }
            }
        }
    }

    pub async fn text(mut self) -> Result<String> {
        let mut all = Vec::new();
        while let Some(piece) = self.piece().await? {
            all.extend_from_slice(&piece);
        }
        Ok(utf8(all))
    }
}

/// One connection, opened when it is needed and used again while the server keeps it.
pub struct Client {
    server: Address,
    token: String,
    open: Option<SendRequest<Body>>,
}

impl Client {
    pub fn new(server: &Address, token: &str) -> Client {
        Client { server: server.clone(), token: token.to_owned(), open: None }
    }

    /// Another one to the same server, with a connection of its own.
    pub fn again(&self) -> Client {
        Client::new(&self.server, &self.token)
    }

    async fn connect(&self) -> std::result::Result<SendRequest<Body>, Failure> {
        let Address { secure, host, port } = &self.server;
        if *secure {
            return Err(offline("https is not supported here; give the http address on the private network"));
        }
        let port = port.unwrap_or(80);
        let found: Vec<_> = match tokio::net::lookup_host((host.trim_matches(['[', ']']), port)).await {
            Ok(found) => found.collect(),
            Err(_) => return Err(offline(format!("getaddrinfo ENOTFOUND {host}"))),
        };
        let mut why = format!("getaddrinfo ENOTFOUND {host}");
        for address in found {
            match timeout(CONNECT_LIMIT, TcpStream::connect(address)).await {
                Ok(Ok(stream)) => {
                    let _ = stream.set_nodelay(true);
                    let (sender, connection) = handshake(TokioIo::new(stream)).await.map_err(offline)?;
                    tokio::spawn(connection);
                    return Ok(sender);
                }
                Ok(Err(error)) => why = format!("connect {} {address}", code_of(&error)),
                Err(_) => {
                    why =
                        format!("Connect Timeout Error (attempted address: {address}, timeout: {}ms)", CONNECT_LIMIT.as_millis())
                }
            }
        }
        Err(offline(why))
    }

    /// `path` with its query. Any answer but a good one or 409 is an error.
    pub async fn call(&mut self, method: &str, path: &str, upload: Upload) -> std::result::Result<Answer, Failure> {
        let ends = tokio::time::Instant::now() + LIMIT;
        loop {
            let (mut sender, used) = match self.open.take().filter(|s| !s.is_closed()) {
                Some(sender) => (sender, true),
                None => (self.connect().await?, false),
            };
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("host", self.server.name())
                .header("authorization", format!("Bearer {}", self.token))
                .body(upload.open().map_err(|e| (e, false))?)
                .map_err(|e| (other(e.to_string()), false))?;
            let sent = async {
                sender.ready().await?;
                sender.send_request(request).await
            };
            let response = match tokio::time::timeout_at(ends, sent).await {
                Err(_) => return Err(offline("The operation was aborted due to timeout")),
                // The server closed it while nobody used it.
                Ok(Err(_)) if used => continue,
                Ok(Err(error)) => {
                    return Err(offline(if error.is_incomplete_message() {
                        "other side closed".into()
                    } else {
                        error.to_string()
                    }));
                }
                Ok(Ok(response)) => response,
            };
            self.open = Some(sender);
            let status = response.status().as_u16();
            let answer = Answer { status, body: response.into_body(), ends };
            if !(200..300).contains(&status) && status != 409 {
                let text = answer.text().await.unwrap_or_default();
                let start = js::to_utf8(&js::slice_to(&text, 200)).into_owned();
                return Err((other(format!("The server answered {status}: {start}")), false));
            }
            return Ok(answer);
        }
    }
}

fn code_of(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED".into(),
        io::ErrorKind::ConnectionReset => "ECONNRESET".into(),
        io::ErrorKind::HostUnreachable => "EHOSTUNREACH".into(),
        io::ErrorKind::NetworkUnreachable => "ENETUNREACH".into(),
        io::ErrorKind::TimedOut => "ETIMEDOUT".into(),
        _ => system_words(error).0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let origin = |text: &str| Address::parse(text).map(|a| a.origin()).ok();
        assert_eq!(origin("http://192.0.2.10:4860").as_deref(), Some("http://192.0.2.10:4860"));
        assert_eq!(origin("HTTPS://user@HomeServer:443/x?y").as_deref(), Some("https://homeserver"));
        assert_eq!(origin("http://[::1]:80/").as_deref(), Some("http://[::1]"));
        assert_eq!((origin("homeserver:4860"), origin("http://"), origin("http://a:b")), (None, None, None));
    }
}
