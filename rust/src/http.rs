//! The HTTP servers: who may speak to them, how requests are read and how files and answers are sent.

use std::convert::Infallible;
use std::fs::File;
use std::io::{self, Read};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use hyper::body::{Body as HttpBody, Frame, Incoming, SizeHint};
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, Version as HttpVersion, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::{Instant, Interval, interval_at};

use crate::js;
use crate::json::{self, Obj, Value};
use crate::log_error;
use crate::object;
use crate::schema::{self, Schema};
use crate::util::{Error, Result, app_error, at, for_life, invalid, lock, mtime_ns, on_disk, other, read_text, utf8};

pub const JSON_TYPE: &str = "application/json; charset=utf-8";
/// How long a connection may stay open without a request, as in Node.
const IDLE: Duration = Duration::from_secs(5);
/// How long a request may take to arrive as a whole, as in Node.
const ARRIVE: Duration = Duration::from_secs(300);
/// The largest head of a request, as in Node.
const MAX_HEAD: usize = 16 * 1024;
const PIECE: u64 = 64 * 1024;
const BEAT: Duration = Duration::from_secs(20);

/// The extension with its dot, as `extname` gives it.
pub fn extension(path: &str) -> &str {
    let name = path.rsplit_once('/').map_or(path, |(_, name)| name);
    name.rfind('.').filter(|at| *at > 0).map_or("", |at| &name[at..])
}

pub fn type_of(path: &str) -> &'static str {
    match extension(path).to_lowercase().trim_start_matches('.') {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => JSON_TYPE,
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// More names this Octopin answers to, besides this computer's own: on a server, its names on the private network.
pub static EXTRA_HOSTS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let names = std::env::var("OCTOPIN_HOSTS").unwrap_or_default();
    names.split(',').map(|h| js::trim(h).to_lowercase()).filter(|h| !h.is_empty()).collect()
});

// ---- Requests ----

pub struct Req {
    pub method: String,
    /// The address as it was asked for: the path and the query.
    pub url: String,
    pub headers: HeaderMap,
    pub local_port: u16,
    body: Option<Incoming>,
    /// When all of it must be here, and whether it was not.
    ends: Instant,
    is_late: bool,
}

impl Req {
    /// A header as Node gives it. Some may come once, and then the first counts; the others are joined.
    pub fn header(&self, name: &str) -> Option<String> {
        let mut values = self.headers.get_all(name).iter().map(|v| v.as_bytes().iter().map(|b| *b as char).collect::<String>());
        let first = values.next()?;
        let rest: Vec<String> = values.collect();
        if rest.is_empty() || matches!(name, "host" | "authorization" | "content-type" | "content-length" | "user-agent") {
            return Some(first);
        }
        let between = if name == "cookie" { "; " } else { ", " };
        Some(std::iter::once(first).chain(rest).collect::<Vec<_>>().join(between))
    }

    /// The path as decoded names, or None when it is malformed. ".." is not resolved here.
    pub fn path(&self) -> Option<Vec<String>> {
        let path = self.url.split(['?', '#']).next().unwrap_or("");
        // Node reads the bytes of an address one by one, so a letter that was not encoded is not the letter it was.
        let names =
            path.split('/').skip(1).map(|name| js::decode_component(&name.bytes().map(|b| b as char).collect::<String>()));
        names.collect()
    }

    pub fn query(&self) -> Vec<(String, String)> {
        js::parse_query(self.url.split('?').nth(1).unwrap_or(""))
    }

    /// The next piece of the body, or None at its end.
    pub async fn piece(&mut self) -> Result<Option<Bytes>> {
        let Some(body) = &mut self.body else { return Ok(None) };
        loop {
            let frame = std::future::poll_fn(|cx| Pin::new(&mut *body).poll_frame(cx));
            let Ok(frame) = tokio::time::timeout_at(self.ends, frame).await else {
                (self.body, self.is_late) = (None, true);
                return Err(other("A request took too long to arrive."));
            };
            match frame {
                None => {
                    self.body = None;
                    return Ok(None);
                }
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        return Ok(Some(data));
                    }
                }
                Some(Err(_)) => {
                    self.body = None;
                    return Err(other("The connection closed in the middle of a request."));
                }
            }
        }
    }

    pub async fn json(&mut self, limit: usize) -> Result<Value> {
        let said = self.header("content-length").and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
        let mut body = Vec::with_capacity(said.min(limit));
        while let Some(piece) = self.piece().await? {
            if body.len() + piece.len() > limit {
                return Err(app_error(
                    413,
                    "too_large",
                    format!("The request is larger than {} MB.", js::number(js::round(limit as f64 / 1e6))),
                ));
            }
            body.extend_from_slice(&piece);
        }
        if body.is_empty() {
            return Ok(Obj::new().into());
        }
        json::parse(&utf8(body)).map_err(|_| invalid("The request is not valid JSON."))
    }

    /// Reads what is left of the body and forgets it, so that the other side can finish sending and read the answer.
    fn drain(mut self) {
        if self.body.is_none() {
            return;
        }
        tokio::spawn(async move {
            let rest = async { while matches!(self.piece().await, Ok(Some(_))) {} };
            let _ = tokio::time::timeout(Duration::from_secs(30), rest).await;
        });
    }
}

/// The request's body as this schema wants it, or an error that says what is wrong.
pub fn check(schema: &Schema, body: Value) -> Result<Value> {
    schema.parse(Some(body)).map_err(|issues| invalid(schema::describe(&issues)))
}

// ---- Answers ----

/// Headers that are set on the way to an answer. They stay when it becomes an error, as in Node.
#[derive(Default)]
pub struct Headers(Vec<(&'static str, String)>);

impl Headers {
    pub fn set(&mut self, name: &'static str, value: impl Into<String>) {
        let value = value.into();
        match self.0.iter_mut().find(|(known, _)| known.eq_ignore_ascii_case(name)) {
            Some(header) => header.1 = value,
            None => self.0.push((name, value)),
        }
    }
    fn has(&self, name: &str) -> bool {
        self.0.iter().any(|(known, _)| known.eq_ignore_ascii_case(name))
    }
}

pub enum Body {
    Empty,
    /// `true` when the length is told beforehand. Node does that for some answers and not for others.
    Whole(Bytes, bool),
    /// An open file, how much of it is left to send, and whether the length is told. It is read piece by piece.
    File(File, u64, bool),
    Events {
        first: bool,
        events: mpsc::Receiver<String>,
        beat: Interval,
    },
}

impl HttpBody for Body {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let piece = match &mut *self {
            Body::Empty => None,
            Body::Whole(bytes, _) => Some(Ok(std::mem::take(bytes))).filter(|b| !matches!(b, Ok(b) if b.is_empty())),
            Body::File(_, 0, _) => None,
            Body::File(file, left, _) => {
                let mut piece = vec![0; (*left).min(PIECE) as usize];
                Some(file.read(&mut piece).and_then(|read| {
                    if read == 0 {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                    piece.truncate(read);
                    *left -= read as u64;
                    Ok(Bytes::from(piece))
                }))
            }
            Body::Events { first, events, beat } => {
                if std::mem::take(first) {
                    Some(Ok(Bytes::from_static(b"retry: 1000\n\n")))
                } else if let Poll::Ready(event) = events.poll_recv(cx) {
                    event.map(|event| Ok(Bytes::from(format!("data: {event}\n\n"))))
                } else if beat.poll_tick(cx).is_ready() {
                    Some(Ok(Bytes::from_static(b": still here\n\n")))
                } else {
                    return Poll::Pending;
                }
            }
        };
        if matches!(piece, Some(Err(_))) {
            *self = Body::Empty;
        }
        Poll::Ready(piece.map(|p| p.map(Frame::data)))
    }

    fn is_end_stream(&self) -> bool {
        match self {
            Body::Empty => true,
            Body::Whole(bytes, known) => *known && bytes.is_empty(),
            Body::File(_, left, known) => *known && *left == 0,
            Body::Events { .. } => false,
        }
    }

    fn size_hint(&self) -> SizeHint {
        match self {
            Body::Empty => SizeHint::with_exact(0),
            Body::Whole(bytes, true) => SizeHint::with_exact(bytes.len() as u64),
            Body::File(_, left, true) => SizeHint::with_exact(*left),
            _ => SizeHint::default(),
        }
    }
}

pub struct Reply {
    pub status: u16,
    pub body: Body,
}

pub fn send_text(headers: &mut Headers, kind: &str, cache: &str, text: impl Into<Bytes>) -> Reply {
    headers.set("Content-Type", kind);
    headers.set("Cache-Control", cache);
    Reply { status: 200, body: Body::Whole(text.into(), false) }
}

pub fn send_json(headers: &mut Headers, value: &Value) -> Reply {
    send_text(headers, JSON_TYPE, "no-store", js::into_utf8(value.text()))
}

pub fn send_events(headers: &mut Headers, events: mpsc::Receiver<String>) -> Reply {
    headers.set("Content-Type", "text/event-stream");
    headers.set("Cache-Control", "no-store");
    Reply { status: 200, body: Body::Events { first: true, events, beat: interval_at(Instant::now() + BEAT, BEAT) } }
}

fn send_error(headers: &mut Headers, error: &Error) -> Reply {
    let (status, code, message) = match error {
        Error::App { status, code, message } => (*status, *code, message.as_str()),
        Error::Other { message, .. } => {
            log_error!("{message}");
            (500, "internal", "Something went wrong in Octopin. Its log has the details.")
        }
    };
    let body = object! { "error" => object! { "code" => code, "message" => message } };
    Reply { status, ..send_json(headers, &body.into()) }
}

/// Edits the text of a file on its way out; `tag` goes in the ETag.
pub struct Change<'a> {
    pub tag: &'a str,
    pub text: &'a dyn Fn(&str) -> String,
}

/// Sends a file, or 304 when the browser already has this exact one.
pub fn send_file(req: &Req, headers: &mut Headers, path: &str, change: Option<&Change>) -> Result<Reply> {
    let file = File::open(on_disk(path)).map_err(at("open", path))?;
    let info = file.metadata().map_err(at("stat", path))?;
    let tag = change.map_or(String::new(), |c| format!("-{}", c.tag));
    let etag = format!("\"{}-{}{tag}\"", js::base36(u128::from(info.len())), js::base36(mtime_ns(&info).unsigned_abs()));
    if !headers.has("Cache-Control") {
        headers.set("Cache-Control", "no-cache");
    }
    headers.set("ETag", etag.as_str());
    headers.set("Content-Type", type_of(path));
    if req.header("if-none-match") == Some(etag) {
        return Ok(Reply { status: 304, body: Body::Empty });
    }
    let head_only = req.method == "HEAD";
    if let Some(change) = change {
        let text = js::into_utf8((change.text)(&read_text(path)?));
        headers.set("Content-Length", text.len().to_string());
        return Ok(Reply { status: 200, body: if head_only { Body::Empty } else { Body::Whole(text.into(), true) } });
    }
    headers.set("Content-Length", info.len().to_string());
    Ok(Reply { status: 200, body: if head_only { Body::Empty } else { Body::File(file, info.len(), true) } })
}

// ---- Servers ----

/// What a server does with a request that reached it by one of its own names.
pub trait Site: Send + Sync + 'static {
    fn answer(self: Arc<Self>, req: &mut Req, headers: &mut Headers) -> impl Future<Output = Result<Reply>> + Send;
}

/// How many requests a connection is busy with, and since when it has none.
struct Busy(Mutex<(usize, Instant)>);

struct Work(Arc<Busy>);

impl Work {
    fn start(busy: &Arc<Busy>) -> Work {
        lock(&busy.0).0 += 1;
        Work(busy.clone())
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        let mut busy = lock(&self.0.0);
        *busy = (busy.0 - 1, Instant::now());
    }
}

/// An answer's body, which keeps the connection busy until it is sent.
struct Sending {
    body: Body,
    _work: Work,
}
impl HttpBody for Sending {
    type Data = Bytes;
    type Error = io::Error;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }
    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }
    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

/// The names this server answers to. Any other Host means a web page elsewhere has pointed its own domain name at
/// 127.0.0.1 to read what is here.
fn is_own_name(req: &Req) -> bool {
    let host = req.header("host").unwrap_or_default().to_lowercase();
    let port = req.local_port;
    let mut own = ["127.0.0.1", "localhost"].into_iter().chain(EXTRA_HOSTS.iter().map(String::as_str));
    own.any(|name| host == format!("{name}:{port}"))
}

async fn respond<S: Site>(
    site: Arc<S>,
    req: Request<Incoming>,
    local_port: u16,
    work: Work,
) -> std::result::Result<Response<Sending>, Infallible> {
    let (parts, body) = req.into_parts();
    let url = if parts.uri.scheme().is_some() {
        parts.uri.to_string()
    } else {
        parts.uri.path_and_query().map_or(String::new(), |p| p.as_str().to_owned())
    };
    let old = parts.version == HttpVersion::HTTP_10;
    let mut req = Req {
        method: parts.method.as_str().to_owned(),
        url,
        headers: parts.headers,
        local_port,
        body: Some(body),
        ends: Instant::now() + ARRIVE,
        is_late: false,
    };
    let mut headers = Headers::default();
    let mut closing =
        old || req.header("connection").is_some_and(|c| c.to_ascii_lowercase().split(',').any(|part| part.trim() == "close"));

    // Node takes no letters in an address that are not encoded.
    let bad_address = !req.url.is_ascii();
    let reply = if bad_address || !old && !req.headers.contains_key("host") {
        closing = true;
        Reply { status: 400, body: Body::Whole(Bytes::new(), bad_address) }
    } else {
        headers.set("X-Content-Type-Options", "nosniff");
        let answer = if is_own_name(&req) {
            site.answer(&mut req, &mut headers).await
        } else {
            Err(app_error(403, "bad_host", "Open Octopin at http://localhost or http://127.0.0.1."))
        };
        answer.unwrap_or_else(|error| send_error(&mut headers, &error))
    };
    let reply = if req.is_late {
        // Node says no more than this, whatever the request was for.
        closing = true;
        headers = Headers::default();
        Reply { status: 408, body: Body::Empty }
    } else {
        reply
    };
    let is_events = matches!(reply.body, Body::Events { .. });
    if closing {
        headers.set("Connection", "close");
    } else {
        headers.set("Connection", "keep-alive");
        headers.set("Keep-Alive", "timeout=5");
    }
    if !is_events {
        req.drain();
    }
    let mut response = Response::new(Sending { body: reply.body, _work: work });
    *response.status_mut() = hyper::StatusCode::from_u16(reply.status).unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in headers.0 {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    Ok(response)
}

async fn serve_connection<S: Site>(site: Arc<S>, stream: TcpStream) {
    let Ok(local) = stream.local_addr() else { return };
    let _ = stream.set_nodelay(true);
    let busy = Arc::new(Busy(Mutex::new((0, Instant::now()))));
    let service = {
        let busy = busy.clone();
        service_fn(move |req| respond(site.clone(), req, local.port(), Work::start(&busy)))
    };
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder.timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(60)).max_buf_size(MAX_HEAD).title_case_headers(true);
    let connection = builder.serve_connection(TokioIo::new(stream), service);
    tokio::pin!(connection);
    loop {
        let (requests, since) = *lock(&busy.0);
        // While it is busy there is nothing to close; look again later.
        let wake = if requests > 0 { Instant::now() + BEAT } else { since + IDLE + Duration::from_secs(1) };
        tokio::select! {
            _ = connection.as_mut() => return,
            () = tokio::time::sleep_until(wake) => {
                let (requests, since) = *lock(&busy.0);
                if requests == 0 && since.elapsed() > IDLE {
                    connection.as_mut().graceful_shutdown();
                    let _ = tokio::time::timeout(IDLE, connection.as_mut()).await;
                    return;
                }
            }
        }
    }
}

/// A server that stops, with every connection it has, when this is dropped.
pub struct Server {
    pub port: u16,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn bind(host: &str, port: u16) -> Result<(TcpListener, SocketAddr)> {
    let failed = |e: io::Error| {
        other(if e.kind() == io::ErrorKind::AddrInUse {
            format!("Port {port} is already in use by another program.")
        } else {
            format!("Port {port} of {host} cannot be opened: {e}")
        })
    };
    let listener = TcpListener::bind((host, port)).await.map_err(failed)?;
    let address = listener.local_addr().map_err(failed)?;
    Ok((listener, address))
}

pub fn serve<S: Site>(listener: TcpListener, address: SocketAddr, site: Arc<S>) -> Server {
    let listener = Arc::new(listener);
    let task = tokio::spawn(for_life("A server", move |_| accept(listener.clone(), site.clone())));
    Server { port: address.port(), task }
}

async fn accept<S: Site>(listener: Arc<TcpListener>, site: Arc<S>) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => drop(connections.spawn(serve_connection(site.clone(), stream))),
                // Too many open files, for example.
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            },
            Some(_) = connections.join_next() => {}
        }
    }
}

/// Runs work that waits for the disk on a thread of its own.
pub async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|_| Err(other("The work stopped before it was done.")))
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    struct Reader;
    impl Site for Reader {
        async fn answer(self: Arc<Self>, req: &mut Req, headers: &mut Headers) -> Result<Reply> {
            let body = req.json(1000).await?;
            Ok(send_json(headers, &body))
        }
    }

    /// The clock jumps when there is nothing to do but wait, so this takes no 300 seconds.
    #[tokio::test(start_paused = true)]
    async fn a_request_that_never_arrives_is_given_up() {
        let (listener, address) = bind("127.0.0.1", 0).await.unwrap();
        let server = serve(listener, address, Arc::new(Reader));
        let ask = async |body: &str| {
            let mut stream = TcpStream::connect(address).await.unwrap();
            let head = format!("POST / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 2\r\n", server.port);
            stream.write_all(format!("{head}Connection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            answer
        };
        let started = Instant::now();
        assert!(ask("{}").await.starts_with("HTTP/1.1 200 OK"));
        assert!(started.elapsed() < ARRIVE);
        let late = ask("{").await;
        assert!(late.starts_with("HTTP/1.1 408 Request Timeout"), "{late}");
        assert!(late.contains("Connection: close"), "{late}");
        assert!(started.elapsed() >= ARRIVE);
    }
}
