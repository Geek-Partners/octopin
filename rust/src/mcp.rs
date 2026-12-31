//! MCP, the way Claude works with Octopin: JSON-RPC in a POST request, answered with JSON. Nothing is remembered between
//! requests, so a restart never breaks Claude's connection.
//!
//! What the tools say about themselves is in gen/mcp.json, taken from the Node core by scripts/gen-rust.mjs.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use crate::app::{page_changes, text_of, version_of};
use crate::http::{Body, Headers, Reply, Req, blocking};
use crate::js;
use crate::json::{self, Obj, Value};
use crate::object;
use crate::schema::Check::{Above, AtLeast, AtMost, Longest, Round, Shortest, Trim, Whole};
use crate::schema::Schema::{self, Any, Either, List, Loose, Number, Object, Only, Record, Strict, Text, Thing};
use crate::schema::{Issue, as_json, describe_for_tool};
use crate::shots::Shots;
use crate::store::{FileStore, Page, Project, ThreadChanges, Version};
use crate::util::{Result, app_error, invalid, not_found};

/// Instructions and tools, as JSON. Read again for each request that asks for it, so it takes no memory in between.
const ABOUT: &str = include_str!("../gen/mcp.json");
const VERSIONS: [&str; 5] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MAX_BATCH: usize = 100;
const MAX_BODY: usize = 60_000_000;

/// Where people open Octopin, for links to a frame: `main` is this Octopin, `server` the copy on the home server when there is
/// one, for other devices.
#[derive(Debug, PartialEq)]
pub struct Links {
    pub main: String,
    pub server: Option<String>,
}

pub struct Mcp {
    pub store: Arc<FileStore>,
    /// Where the library is on the person's computer, so Claude knows where to put images.
    pub library_label: String,
    pub shots: Option<Arc<Shots>>,
    pub links: Links,
    /// Where pages are, up to and with the key: "http://127.0.0.1:4861/<key>".
    pub pages: String,
}

// ---- What may come in ----

struct Accepts {
    message: Schema,
    request: Schema,
    with_task: Schema,
    initialize: Schema,
    ping: Schema,
    list: Schema,
    call: Schema,
    tools: HashMap<&'static str, Schema>,
}

static ACCEPTS: LazyLock<Accepts> = LazyLock::new(|| {
    let text = || Text(vec![]);
    let meta = || {
        let token = Either(vec![Text(vec![]), Number(vec![Whole])]);
        let task = Object(vec![("taskId", Text(vec![]))]);
        (
            "_meta",
            Loose(vec![("progressToken", token.optional()), ("io.modelcontextprotocol/related-task", task.optional())])
                .optional(),
        )
    };
    let two = || ("jsonrpc", Only(vec!["2.0".into()]));
    let id = || Either(vec![Text(vec![]), Number(vec![Whole])]);
    let params = || ("params", Loose(vec![meta()]).optional());
    let request = || Strict(vec![two(), ("id", id()), ("method", text()), params()]);
    let error = Object(vec![("code", Number(vec![Whole])), ("message", text()), ("data", Any.optional())]);
    let task = || ("task", Object(vec![("ttl", Number(vec![]).optional())]).optional());
    let of = |method: &str, params: Schema| Object(vec![("method", Only(vec![method.into()])), ("params", params)]);

    let icon = Object(vec![
        ("src", text()),
        ("mimeType", text().optional()),
        ("sizes", List(Box::new(text())).optional()),
        ("theme", Only(vec!["light".into(), "dark".into()]).optional()),
    ]);
    let client = Object(vec![
        ("name", text()),
        ("title", text().optional()),
        ("icons", List(Box::new(icon)).optional()),
        ("version", text()),
        ("websiteUrl", text().optional()),
        ("description", text().optional()),
    ]);
    let thing = || Thing.optional();
    let requests = Loose(vec![
        ("sampling", Loose(vec![("createMessage", thing())]).optional()),
        ("elicitation", Loose(vec![("create", thing())]).optional()),
    ]);
    let capabilities = Object(vec![
        ("experimental", Record.optional()),
        ("sampling", Object(vec![("context", thing()), ("tools", thing())]).optional()),
        (
            "elicitation",
            Loose(vec![("form", Loose(vec![("applyDefaults", Schema::Bool.optional())]).optional()), ("url", thing())])
                .optional(),
        ),
        ("roots", Object(vec![("listChanged", Schema::Bool.optional())]).optional()),
        ("tasks", Loose(vec![("list", thing()), ("cancel", thing()), ("requests", requests.optional())]).optional()),
        ("extensions", Record.optional()),
    ]);
    Accepts {
        message: Either(vec![
            request(),
            Strict(vec![two(), ("method", text()), params()]),
            Strict(vec![two(), ("id", id()), ("result", Loose(vec![meta()]))]),
            Strict(vec![two(), ("id", id().optional()), ("error", error)]),
        ]),
        request: request(),
        with_task: Object(vec![meta(), task()]),
        initialize: of(
            "initialize",
            Object(vec![meta(), ("protocolVersion", text()), ("capabilities", capabilities), ("clientInfo", client)]),
        ),
        ping: of("ping", Object(vec![meta()]).optional()),
        list: of("tools/list", Object(vec![meta(), ("cursor", text().optional())]).optional()),
        call: of("tools/call", Object(vec![meta(), task(), ("name", text()), ("arguments", Record.optional())])),
        tools: tool_inputs(),
    }
});

fn tool_inputs() -> HashMap<&'static str, Schema> {
    let text = || Text(vec![]);
    let project = || ("project", text());
    let page = || ("page", text());
    let title = || Text(vec![Trim, Shortest(1), Longest(120)]);
    let name = || ("name", title().optional());
    let place = |key: &'static str| (key, Number(vec![AtLeast(-1e6), AtMost(1e6), Round]).optional());
    let width = || ("width", Number(vec![Whole, AtLeast(240.0), AtMost(10_000.0)]).optional());
    let board = || ("board", Text(vec![Trim, Longest(120)]).optional());
    let any_board = || ("board", Text(vec![Longest(120)]));
    let version = || ("version", Either(vec![Only(vec!["draft".into()]), Number(vec![Whole, Above(0.0)])]).optional());
    let comment = || ("comment", Either(vec![Text(vec![]), Number(vec![])]));
    let body = || ("body", Text(vec![Trim, Shortest(1), Longest(10_000)]));
    let types = ["png", "jpg", "webp", "gif", "svg"].map(Value::from).to_vec();
    let position = Number(vec![Whole, AtLeast(1.0), AtMost(1000.0)]).optional();
    HashMap::from([
        ("open_link", Object(vec![("link", Text(vec![Trim, Shortest(1), Longest(2000)]))])),
        ("list_projects", Any),
        ("create_project", Object(vec![("name", title()), ("folder", Text(vec![Longest(120)]).optional())])),
        ("list_folders", Any),
        ("create_folder", Object(vec![("name", title())])),
        ("move_project", Object(vec![project(), ("folder", Text(vec![Longest(120)]))])),
        ("list_pages", Object(vec![project()])),
        ("read_page", Object(vec![project(), page()])),
        (
            "write_page",
            Object(vec![
                project(),
                page(),
                ("html", Text(vec![Shortest(1), Longest(5_000_000)])),
                name(),
                width(),
                place("x"),
                place("y"),
                board(),
            ]),
        ),
        (
            "write_file_page",
            Object(vec![
                project(),
                page(),
                ("type", Only(types)),
                ("base64", Text(vec![Shortest(1), Longest(56_000_000)])),
                name(),
                width(),
                place("x"),
                place("y"),
                board(),
            ]),
        ),
        ("move_page", Object(vec![project(), page(), place("x"), place("y"), width(), name(), board()])),
        ("delete_page", Object(vec![project(), page()])),
        (
            "change_board",
            Object(vec![project(), any_board(), ("name", Text(vec![Trim, Longest(120)]).optional()), ("position", position)]),
        ),
        ("delete_board", Object(vec![project(), any_board()])),
        ("screenshot_page", Object(vec![project(), page(), width(), version()])),
        (
            "list_comments",
            Object(vec![
                project(),
                ("page", text().optional()),
                version(),
                ("status", Only(["open", "resolved", "all"].map(Value::from).to_vec()).optional()),
            ]),
        ),
        ("reply_comment", Object(vec![project(), comment(), body()])),
        ("resolve_comment", Object(vec![project(), comment(), body()])),
    ])
}

// ---- JSON-RPC ----

fn send(headers: &mut Headers, status: u16, value: &Value) -> Reply {
    headers.set("Content-Type", "application/json");
    Reply { status, body: Body::Whole(js::into_utf8(value.text()).into(), true) }
}

/// A request that is wrong as a whole, before any message in it is looked at.
fn refuse(headers: &mut Headers, status: u16, code: f64, message: &str) -> Reply {
    let error = object! { "code" => code, "message" => message };
    send(headers, status, &object! { "jsonrpc" => "2.0", "error" => error, "id" => Value::Null }.into())
}

fn failure(id: &Value, code: f64, message: &str) -> Value {
    object! { "jsonrpc" => "2.0", "id" => id.clone(), "error" => object! { "code" => code, "message" => message } }.into()
}

pub async fn answer(mcp: &Arc<Mcp>, req: &mut Req, headers: &mut Headers) -> Result<Reply> {
    if req.method != "POST" {
        return Err(app_error(405, "method", "MCP here answers POST requests only."));
    }
    let body = req.json(MAX_BODY).await?;
    let accept = req.header("accept").unwrap_or_default();
    if !accept.contains("application/json") || !accept.contains("text/event-stream") {
        return Ok(refuse(
            headers,
            406,
            -32000.0,
            "Not Acceptable: Client must accept both application/json and text/event-stream",
        ));
    }
    let kind = req.header("content-type").unwrap_or_default();
    if !js::trim(kind.split(';').next().unwrap_or("")).eq_ignore_ascii_case("application/json") {
        return Ok(refuse(headers, 415, -32000.0, "Unsupported Media Type: Content-Type must be application/json"));
    }
    let accepts = &*ACCEPTS;
    let messages = match body {
        Value::Arr(all) if all.len() > MAX_BATCH => {
            return Ok(refuse(headers, 400, -32600.0, &format!("Invalid Request: Batch must not exceed {MAX_BATCH} messages")));
        }
        Value::Arr(all) => all,
        one => vec![one],
    };
    if !messages.iter().all(|m| accepts.message.fits(Some(m))) {
        return Ok(refuse(headers, 400, -32700.0, "Parse error: Invalid JSON-RPC message"));
    }
    if messages.iter().any(|m| accepts.initialize.fits(Some(m))) {
        if messages.len() > 1 {
            return Ok(refuse(headers, 400, -32600.0, "Invalid Request: Only one initialization request is allowed"));
        }
    } else if let Some(version) = req.header("mcp-protocol-version").filter(|v| !VERSIONS.contains(&v.as_str())) {
        let message =
            format!("Bad Request: Unsupported protocol version: {version} (supported versions: {})", VERSIONS.join(", "));
        return Ok(refuse(headers, 400, -32000.0, &message));
    }

    let mut answers: Vec<(Value, Value)> = vec![];
    for message in messages {
        if !accepts.request.fits(Some(&message)) {
            continue; // A notification, or an answer to a question that was never asked.
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        if answers.iter().any(|(known, _)| *known == id) {
            continue;
        }
        let answer = respond(mcp, message, &id).await;
        answers.push((id, answer));
    }
    let mut answers: Vec<Value> = answers.into_iter().map(|(_, answer)| answer).collect();
    Ok(match answers.len() {
        0 => Reply { status: 202, body: Body::Whole(bytes::Bytes::new(), false) },
        1 => send(headers, 200, &answers.remove(0)),
        _ => send(headers, 200, &answers.into()),
    })
}

/// The answer to one message with an id.
async fn respond(mcp: &Arc<Mcp>, message: Value, id: &Value) -> Value {
    let accepts = &*ACCEPTS;
    let method = text_of(&message, "method").unwrap_or_default();
    let schema = match method.as_str() {
        "initialize" => &accepts.initialize,
        "ping" => &accepts.ping,
        "tools/list" => &accepts.list,
        "tools/call" => &accepts.call,
        _ => return failure(id, -32601.0, "Method not found"),
    };
    let params = message.get("params");
    if accepts.with_task.fits(params) && params.is_some_and(|p| p.get("task").is_some()) {
        return failure(id, -32603.0, &format!("Server does not support task creation (required for {method})"));
    }
    let request = match schema.parse(Some(message)) {
        Ok(request) => request,
        Err(issues) => return failure(id, -32603.0, &as_json(&issues)),
    };
    let result = match method.as_str() {
        "ping" => Obj::new().into(),
        "initialize" => {
            let asked = request.get("params").and_then(|p| text_of(p, "protocolVersion")).unwrap_or_default();
            object! {
                "protocolVersion" => VERSIONS.into_iter().find(|v| *v == asked).unwrap_or(VERSIONS[0]),
                "capabilities" => object! { "tools" => object! { "listChanged" => true } },
                "serverInfo" => object! { "name" => "octopin", "version" => env!("CARGO_PKG_VERSION") },
                "instructions" => about("instructions"),
            }
            .into()
        }
        "tools/list" => object! { "tools" => about("tools") }.into(),
        _ => call_tool(mcp, request).await,
    };
    object! { "result" => result, "jsonrpc" => "2.0", "id" => id.clone() }.into()
}

fn about(key: &str) -> Value {
    match json::parse(ABOUT) {
        Ok(Value::Obj(mut about)) => about.remove(key).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

// ---- Tools ----

/// What a tool gives back: text, or a page to take a picture of.
enum Outcome {
    Text(String),
    Picture { url: String, width: f64, about: String },
}

fn content(parts: Vec<Obj>, failed: bool) -> Value {
    let mut result = object! { "content" => parts.into_iter().map(Value::from).collect::<Vec<_>>() };
    if failed {
        result.set("isError", true);
    }
    result.into()
}

fn text_part(text: &str) -> Obj {
    object! { "type" => "text", "text" => text }
}

/// Names that every JavaScript object has. Node finds them where it keeps the tools, and takes them for tools that are off.
const EVERY_OBJECT_HAS: [&str; 12] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
];

async fn call_tool(mcp: &Arc<Mcp>, request: Value) -> Value {
    let Value::Obj(mut request) = request else { return Value::Null };
    let mut params = request.remove("params").unwrap_or(Value::Null);
    let name = text_of(&params, "name").unwrap_or_default();
    let refused = |what: String| content(vec![text_part(&format!("MCP error -32602: {what}"))], true);
    let Some(schema) = ACCEPTS.tools.get(name.as_str()) else {
        let what = if EVERY_OBJECT_HAS.contains(&name.as_str()) { "disabled" } else { "not found" };
        return refused(format!("Tool {name} {what}"));
    };
    let given = if let Value::Obj(params) = &mut params { params.remove("arguments") } else { None };
    let arguments = given.unwrap_or_else(|| Obj::new().into());
    let input = match schema.parse(Some(arguments)) {
        Ok(input) => input,
        Err(issues) => return refused(wrong_input(&name, &issues)),
    };
    let tools = mcp.clone();
    let done = match blocking(move || tools.run(&name, &input)).await {
        Ok(Outcome::Picture { url, width, about }) => match &mcp.shots {
            Some(shots) => shots.capture(&url, width).await.map(|picture| {
                vec![object! { "type" => "image", "data" => picture, "mimeType" => "image/png" }, text_part(&about)]
            }),
            None => Err(no_browser()),
        },
        Ok(Outcome::Text(text)) => Ok(vec![text_part(&text)]),
        Err(error) => Err(error),
    };
    match done {
        Ok(parts) => content(parts, false),
        Err(error) => content(vec![text_part(error.message())], true),
    }
}

fn wrong_input(name: &str, issues: &[Issue]) -> String {
    format!("Input validation error: Invalid arguments for tool {name}: {}", describe_for_tool(issues))
}

fn no_browser() -> crate::util::Error {
    app_error(
        501,
        "no_browser",
        "Screenshots are not available: Octopin found no browser to take them with. Set OCTOPIN_CHROMIUM to the path of Chrome or Chromium.",
    )
}

/// What an Octopin link points to: http://…/#/p/<project>[/<version>]?board=…&frame=…&comment=…
struct Link {
    project: String,
    version: Version,
    board: Option<String>,
    frame: Option<String>,
    comment: Option<String>,
}

fn parse_link(text: &str) -> Result<Option<Link>> {
    let text = js::trim(text);
    let Some(rest) = text.rfind('#').and_then(|at| text[at..].strip_prefix("#/p/")) else { return Ok(None) };
    if rest.contains(js::is_space) {
        return Ok(None);
    }
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (project, version) = path.split_once('/').map_or((path, None), |(project, version)| (project, Some(version)));
    if project.is_empty() || version.is_some_and(|v| v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit())) {
        return Ok(None);
    }
    let query = js::parse_query(query);
    let get = |key: &str| js::query_get(&query, key);
    Ok(Some(Link {
        project: js::decode_component(project).ok_or_else(|| crate::util::other("URI malformed"))?,
        version: version.map_or(Version::Draft, |v| Version::Number(v.parse().unwrap_or(f64::INFINITY))),
        board: get("board"),
        frame: get("frame"),
        comment: get("comment"),
    }))
}

fn bare_id(text: &str) -> &str {
    let text = js::trim(text);
    let end = text.len().saturating_sub(5);
    if text.get(end..).is_some_and(|e| e.eq_ignore_ascii_case(".html")) { &text[..end] } else { text }
}

fn lower(text: &str) -> String {
    text.to_lowercase()
}

fn pretty(value: impl Into<Value>) -> Outcome {
    Outcome::Text(value.into().pretty(1))
}

fn named_boards(project: &Project) -> Vec<String> {
    project.boards.iter().filter(|b| !b.is_empty()).cloned().collect()
}

fn number_is(thread: &Value, text: &str) -> bool {
    thread.get("number").and_then(Value::num).is_some_and(|n| js::number(n) == text)
        || thread.get("id").and_then(Value::str) == Some(text)
}

fn id_of(thread: &Value) -> String {
    text_of(thread, "id").unwrap_or_default()
}

impl Mcp {
    fn project_id(&self, wanted: &str) -> Result<String> {
        let link = parse_link(wanted)?;
        let wanted = link.as_ref().map_or(wanted, |l| l.project.as_str());
        let all = self.store.list_projects()?;
        if let Some(exact) = all.iter().find(|p| p.id == wanted) {
            return Ok(exact.id.clone());
        }
        let name = lower(js::trim(wanted));
        let named: Vec<_> = all.iter().filter(|p| lower(&p.name) == name).collect();
        match named[..] {
            [one] => Ok(one.id.clone()),
            [] => {
                let names: Vec<&str> = all.iter().map(|p| p.name.as_str()).collect();
                let hint = if names.is_empty() {
                    "Make one with create_project.".into()
                } else {
                    format!("Projects: {}.", names.join(", "))
                };
                Err(app_error(404, "not_found", format!("There is no project \"{wanted}\". {hint}")))
            }
            _ => {
                let ids: Vec<String> = named.iter().map(|p| format!("{} (folder {})", p.id, p.folder)).collect();
                Err(invalid(format!("{} projects are called \"{wanted}\". Use an id: {}.", named.len(), ids.join(", "))))
            }
        }
    }

    fn find_page(&self, id: &str, wanted: &str, at: Version) -> Result<Page> {
        let mut pages = self.store.get_project(id, at)?.pages;
        let link = parse_link(wanted)?.and_then(|l| l.frame);
        let bare = lower(bare_id(link.as_deref().unwrap_or(wanted)));
        let found =
            pages.iter().position(|p| lower(&p.id) == bare).or_else(|| pages.iter().position(|p| lower(p.name()) == bare));
        found.map(|at| pages.swap_remove(at)).ok_or_else(|| {
            let ids = pages.iter().map(|p| p.id.as_str()).collect::<Vec<_>>().join(", ");
            app_error(
                404,
                "not_found",
                format!("There is no page \"{wanted}\". Pages: {}.", if ids.is_empty() { "none yet" } else { &ids }),
            )
        })
    }

    /// The id of a project folder; "" stays "".
    fn group_id(&self, wanted: &str) -> Result<String> {
        if wanted.is_empty() {
            return Ok(String::new());
        }
        let all = self.store.list_groups()?;
        let name = lower(js::trim(wanted));
        let found = all.iter().find(|g| g.id == wanted).or_else(|| all.iter().find(|g| lower(&g.name) == name));
        found.map(|g| g.id.clone()).ok_or_else(|| {
            let names = all.iter().map(|g| g.name.as_str()).collect::<Vec<_>>().join(", ");
            let hint = if all.is_empty() { "Make one with create_folder.".into() } else { format!("Folders: {names}.") };
            app_error(404, "not_found", format!("There is no project folder \"{wanted}\". {hint}"))
        })
    }

    fn threads_of(&self, id: &str, versions: &[Version]) -> Result<Vec<Value>> {
        let mut all = vec![];
        for version in versions {
            all.append(&mut self.store.list_threads(id, *version)?);
        }
        Ok(all)
    }

    /// The id of a comment, given by its number or its id.
    fn find_thread(&self, id: &str, wanted: Option<&Value>) -> Result<String> {
        let wanted = match wanted {
            Some(Value::Num(n)) => js::number(*n),
            other => other.and_then(Value::str).unwrap_or("").to_owned(),
        };
        let text = js::trim(&wanted);
        let text = text.strip_prefix('#').unwrap_or(text);
        let versions = self.store.get_project(id, Version::Draft)?.versions;
        let numbers = versions.iter().filter_map(|v| v.get("number")?.num()).map(Version::Number);
        let threads = self.threads_of(id, &std::iter::once(Version::Draft).chain(numbers).collect::<Vec<_>>())?;
        threads.iter().find(|t| number_is(t, text)).map(id_of).ok_or_else(|| not_found(&format!("Comment \"{wanted}\"")))
    }

    /// Adds links into the app: the project, with ?board=, &frame= or &comment= as asked.
    fn add_links(&self, out: &mut Obj, project: &str, at: Version, query: &[(&str, &str)]) {
        let query: Vec<_> = query.iter().copied().filter(|(_, v)| !v.is_empty()).collect();
        let search = js::write_query(&query, "%20");
        let version = if at == Version::Draft { String::new() } else { format!("/{}", at.text()) };
        let hash = format!("#/p/{}{version}{}{search}", js::encode_component(project), if search.is_empty() { "" } else { "?" });
        out.set("link", format!("{}/{hash}", self.links.main));
        if let Some(server) = &self.links.server {
            out.set("serverLink", format!("{server}/{hash}"));
        }
    }

    fn describe_page(&self, project: &str, page: &Page) -> Obj {
        let mut out = page.plain();
        self.add_links(&mut out, project, Version::Draft, &[("frame", &page.id)]);
        out
    }

    fn describe_thread(&self, project: &str, thread: &Value) -> Obj {
        /// Copies a field under another name, when it is there.
        fn copy(from: &Value, key: &str, to: &mut Obj, name: &str) {
            if let Some(value) = from.get(key) {
                to.set(name, value.clone());
            }
        }
        let author = |from: &Value, to: &mut Obj| {
            if let Some(author) = from.get("author") {
                copy(author, "name", to, "author");
            }
        };
        let mut out = Obj::new();
        for (key, name) in [("number", "number"), ("id", "id"), ("pageId", "page"), ("version", "version"), ("status", "status")]
        {
            copy(thread, key, &mut out, name);
        }
        let mut pin = Obj::new();
        copy(thread, "x", &mut pin, "xPercent");
        copy(thread, "y", &mut pin, "yPercent");
        out.set("pin", pin);
        copy(thread, "target", &mut out, "element");
        author(thread, &mut out);
        copy(thread, "createdAt", &mut out, "createdAt");
        copy(thread, "body", &mut out, "text");
        let replies = thread.get("replies").and_then(Value::arr).unwrap_or_default().iter().map(|reply| {
            let mut out = Obj::new();
            author(reply, &mut out);
            copy(reply, "body", &mut out, "text");
            copy(reply, "createdAt", &mut out, "createdAt");
            Value::from(out)
        });
        out.set("replies", replies.collect::<Vec<_>>());
        let number = thread.get("number").and_then(Value::num).map_or_else(|| "undefined".into(), js::number);
        self.add_links(&mut out, project, version_of(thread.get("version")), &[("comment", &number)]);
        out
    }

    fn describe_project(&self, p: &Project) -> Obj {
        let folder = format!("{}/{}", self.library_label, p.folder);
        let boards = named_boards(p);
        let mut out = object! { "id" => p.id.as_str(), "name" => p.name.as_str(), "assetsFolder" => format!("{folder}/assets"), "boards" => boards.clone() };
        self.add_links(&mut out, &p.id, Version::Draft, &[]);
        let mut links = Obj::new();
        for board in &boards {
            let mut link = Obj::new();
            self.add_links(&mut link, &p.id, Version::Draft, &[("board", board)]);
            links.set(board, link.remove("link").unwrap_or(Value::Null));
        }
        out.set("boardLinks", links);
        let pages = p.pages.iter().map(|page| {
            let mut out = page.plain();
            if let Some(file) = &page.file {
                out.set("file", format!("{folder}/pages/{file}"));
                out.set("kind", "picture");
            }
            Value::from(out)
        });
        out.set("pages", pages.collect::<Vec<_>>());
        out.set("versions", p.versions.clone());
        out
    }

    fn open_link(&self, text: &str) -> Result<Outcome> {
        let link = parse_link(text)?.ok_or_else(|| invalid("This is not an Octopin link: it has no #/p/<project> in it."))?;
        let id = &self.project_id(&link.project)?;
        let at = link.version;
        let p = self.store.get_project(id, at)?;
        let about = object! { "id" => p.id.as_str(), "name" => p.name.as_str(), "folder" => p.folder.as_str() };
        let mut out = object! { "project" => about, "version" => at.json() };
        if let Some(wanted) = link.comment.filter(|c| !c.is_empty()) {
            let wanted = wanted.strip_prefix('#').unwrap_or(&wanted);
            let threads = self.store.list_threads(id, at)?;
            let thread = threads.iter().find(|t| number_is(t, wanted)).ok_or_else(|| not_found(&format!("Comment #{wanted}")))?;
            let page = p.pages.iter().find(|x| thread.get("pageId").and_then(Value::str) == Some(&x.id));
            out.set("board", page.map_or("", Page::board));
            if let Some(page) = page {
                out.set("frame", self.describe_page(id, page));
            }
            out.set("comment", self.describe_thread(id, thread));
            return Ok(pretty(out));
        }
        if let Some(frame) = link.frame.filter(|f| !f.is_empty()) {
            let page = self.find_page(id, &frame, at)?;
            let threads = self.store.list_threads(id, at)?;
            let is = |t: &Value, key: &str, wanted: &str| t.get(key).and_then(Value::str) == Some(wanted);
            let open = threads
                .iter()
                .filter(|t| is(t, "pageId", &page.id) && is(t, "status", "open"))
                .filter_map(|t| t.get("number").cloned());
            out.set("board", page.board());
            out.set("frame", self.describe_page(id, &page));
            out.set("openComments", open.collect::<Vec<_>>());
            out.set("next", format!("read_page or screenshot_page with project \"{id}\" and page \"{}\"", page.id));
            return Ok(pretty(out));
        }
        let Some(board) = link.board else {
            out.set("boards", named_boards(&p));
            self.add_links(&mut out, id, at, &[]);
            out.set("frames", p.pages.len());
            return Ok(pretty(out));
        };
        let frames: Vec<Value> = p.pages.iter().filter(|x| x.board() == board).map(|x| x.plain().into()).collect();
        if frames.is_empty() {
            return Err(not_found(&format!("Board \"{board}\"")));
        }
        out.set("board", board.as_str());
        self.add_links(&mut out, id, at, &[("board", &board)]);
        out.set("frames", frames);
        Ok(pretty(out))
    }

    fn list_comments(&self, input: &Value) -> Result<Outcome> {
        let id = &self.project_id(&text_of(input, "project").unwrap_or_default())?;
        let latest = self.store.get_project(id, Version::Draft)?.versions.last().and_then(|v| v.get("number")?.num());
        let versions = match input.get("version") {
            Some(version) => vec![version_of(Some(version))],
            None => std::iter::once(Version::Draft).chain(latest.map(Version::Number)).collect(),
        };
        let status = text_of(input, "status").unwrap_or_else(|| "open".into());
        // A link is not looked into here, as in the Node core.
        let page = text_of(input, "page").map(|p| lower(bare_id(&p))).filter(|p| !p.is_empty());
        let mut threads = self.threads_of(id, &versions)?;
        threads.retain(|t| {
            let right = |key: &str, wanted: &str| t.get(key).and_then(Value::str).is_some_and(|v| v == wanted);
            (status == "all" || right("status", &status))
                && page.as_ref().is_none_or(|page| t.get("pageId").and_then(Value::str).is_some_and(|id| lower(id) == *page))
        });
        Ok(pretty(threads.iter().map(|t| self.describe_thread(id, t).into()).collect::<Vec<Value>>()))
    }

    /// Runs a tool. It waits for the disk, so it needs a thread of its own.
    fn run(&self, name: &str, input: &Value) -> Result<Outcome> {
        let store = &self.store;
        let get = |key: &str| text_of(input, key).unwrap_or_default();
        let id = || self.project_id(&get("project"));
        let claude = || Value::from(object! { "id" => "claude", "name" => "Claude", "kind" => "ai" });
        Ok(match name {
            "open_link" => self.open_link(&get("link"))?,
            "list_projects" => pretty(store.list_projects()?.iter().map(|p| p.json()).collect::<Vec<_>>()),
            "create_project" => pretty(self.describe_project(&store.create_project(&get("name"), &self.group_id(&get("folder"))?)?)),
            "list_folders" => pretty(
                (store.list_groups()?.iter())
                    .map(|g| object! { "id" => g.id.as_str(), "name" => g.name.as_str(), "hasLogo" => g.logo, "folder" => format!("{}/{}", self.library_label, g.id) }.into())
                    .collect::<Vec<Value>>(),
            ),
            "create_folder" => {
                let g = store.create_group(&get("name"))?;
                pretty(object! { "id" => g.id.as_str(), "name" => g.name.as_str(), "folder" => format!("{}/{}", self.library_label, g.id) })
            }
            "move_project" => {
                let id = id()?;
                pretty(store.move_project(&id, &self.group_id(&get("folder"))?)?.json())
            }
            "list_pages" => pretty(self.describe_project(&store.get_project(&id()?, Version::Draft)?)),
            "read_page" => {
                let id = id()?;
                let page = self.find_page(&id, &get("page"), Version::Draft)?;
                Outcome::Text(match &page.file {
                    Some(file) => format!(
                        "Page \"{}\" is a picture, not HTML: the file {}/{}/pages/{file}, shown {} px wide. Replace it with write_file_page. Look at it with screenshot_page.",
                        page.id,
                        self.library_label,
                        store.get_project(&id, Version::Draft)?.folder,
                        js::number(page.width())
                    ),
                    None => store.read_page(&id, &page.id, Version::Draft)?,
                })
            }
            "write_page" => {
                let id = id()?;
                pretty(self.describe_page(&id, &store.write_page(&id, bare_id(&get("page")), &get("html"), &page_changes(input))?))
            }
            "write_file_page" => {
                let id = id()?;
                let bytes = js::from_base64(input.get("base64").and_then(Value::str).unwrap_or(""));
                pretty(self.describe_page(&id, &store.write_file_page(&id, bare_id(&get("page")), &get("type"), &bytes, &page_changes(input))?))
            }
            "move_page" => {
                let id = id()?;
                let page = self.find_page(&id, &get("page"), Version::Draft)?.id;
                pretty(self.describe_page(&id, &store.update_page(&id, &page, &page_changes(input))?))
            }
            "delete_page" => {
                let id = id()?;
                let page = self.find_page(&id, &get("page"), Version::Draft)?.id;
                store.delete_page(&id, &page)?;
                pretty(object! { "deleted" => page })
            }
            "change_board" => {
                let (name, position) = (text_of(input, "name"), input.get("position").and_then(Value::num));
                if name.is_none() && position.is_none() {
                    return Err(invalid("Give a new name, a position, or both."));
                }
                let p = store.change_board(&id()?, &get("board"), name.as_deref(), position)?;
                let mut out = object! { "boards" => p.boards.clone() };
                self.add_links(&mut out, &p.id, Version::Draft, &[("board", &name.unwrap_or_else(|| get("board")))]);
                pretty(out)
            }
            "delete_board" => {
                let id = id()?;
                let deleted = store.delete_board(&id, &get("board"))?;
                pretty(object! { "deleted" => deleted, "boards" => store.get_project(&id, Version::Draft)?.boards })
            }
            "screenshot_page" => {
                if self.shots.is_none() {
                    return Err(no_browser());
                }
                let id = id()?;
                let at = version_of(input.get("version"));
                let page = self.find_page(&id, &get("page"), at)?;
                let width = input.get("width").and_then(Value::num).unwrap_or(page.width());
                let version = if at == Version::Draft { "draft".into() } else { format!("version {}", at.text()) };
                Outcome::Picture {
                    url: format!("{}/{id}/{}/pages/{}.html", self.pages, at.text(), page.id),
                    width,
                    about: format!("{}, {version}, {} px wide", page.id, js::number(width)),
                }
            }
            "list_comments" => self.list_comments(input)?,
            "reply_comment" => {
                let id = id()?;
                let thread = self.find_thread(&id, input.get("comment"))?;
                pretty(self.describe_thread(&id, &store.add_reply(&id, &thread, &get("body"), &claude())?))
            }
            "resolve_comment" => {
                let id = id()?;
                let thread = self.find_thread(&id, input.get("comment"))?;
                let changes = ThreadChanges { status: Some("resolved".into()), reply: Some(get("body")), ..ThreadChanges::default() };
                pretty(self.describe_thread(&id, &store.update_thread(&id, &thread, &changes, &claude())?))
            }
            _ => return Err(not_found("The tool")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_has_its_input() {
        let tools = about("tools");
        let names: Vec<&str> = tools.arr().unwrap().iter().map(|t| t.get("name").unwrap().str().unwrap()).collect();
        assert_eq!(names.len(), ACCEPTS.tools.len());
        for tool in tools.arr().unwrap() {
            let name = tool.get("name").unwrap().str().unwrap();
            let schema = tool.get("inputSchema").unwrap();
            let Some(Schema::Object(shape)) = ACCEPTS.tools.get(name) else {
                assert!(schema.get("properties").is_none_or(|p| p.obj().unwrap().len() == 0), "{name}");
                continue;
            };
            let told: Vec<&str> = schema.get("properties").unwrap().obj().unwrap().iter().map(|(key, _)| key).collect();
            assert_eq!(told, shape.iter().map(|(key, _)| *key).collect::<Vec<_>>(), "{name}");
            let needed: Vec<Value> =
                shape.iter().filter(|(_, s)| !matches!(s, Schema::Optional(_))).map(|(key, _)| Value::from(*key)).collect();
            assert_eq!(schema.get("required").unwrap().arr().unwrap(), needed, "{name}");
        }
    }

    #[test]
    fn links_people_paste() {
        let link = |text: &str| parse_link(text).unwrap().map(|l| (l.project, l.version.text(), l.board, l.frame, l.comment));
        let some = |text: &str| Some(text.to_owned());
        assert_eq!(link(" http://x/#/p/p1?frame=a%20b "), Some(("p1".into(), "draft".into(), None, some("a b"), None)));
        assert_eq!(link("#/p/%D7%A9/3?board=&comment=7"), Some(("ש".into(), "3".into(), some(""), None, some("7"))));
        for wrong in ["p1", "#/p/", "#/p/a/b", "#/p/a/", "#/p/a b", "#/p/a#x", "#/p/a/1/2"] {
            assert_eq!(link(wrong), None, "{wrong}");
        }
        assert_eq!(parse_link("#/p/%E0").err().unwrap().message(), "URI malformed");
        assert_eq!((bare_id(" Home.HTML "), bare_id(".html"), bare_id("ש")), ("Home", "", "ש"));
    }
}
