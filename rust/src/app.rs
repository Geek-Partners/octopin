//! The app's own origin: the window, the API behind it, MCP, and sync for another computer.

use std::sync::{Arc, LazyLock};

use crate::config::Config;
use crate::http::{EXTRA_HOSTS, Headers, Reply, Req, Site, blocking, check, send_events, send_file, send_json};
use crate::js;
use crate::json::Value;
use crate::mcp::{self, Mcp};
use crate::object;
use crate::schema::Check::{Above, AtLeast, AtMost, Longest, Round, Shortest, Trim, Whole};
use crate::schema::Schema;
use crate::store::{FileStore, PageChanges, ThreadChanges, Version};
use crate::sync::{Serve, Status};
use crate::util::{Result, app_error, invalid, is_word, not_found, resolve_inside, same_secret};

pub struct App {
    pub store: Arc<FileStore>,
    pub config: Arc<Config>,
    pub ui_dir: String,
    pub library_label: String,
    pub pages_port: u16,
    pub mcp: Arc<Mcp>,
    /// What the sync with the server copy is doing, on the computer.
    pub sync_status: Option<Arc<Status>>,
    /// On the server: answers the computer's sync at /sync/...
    pub sync_serve: Option<Arc<Serve>>,
}

// ---- What the API accepts ----

struct Accepts {
    name: Schema,
    new_project: Schema,
    to: Schema,
    page_changes: Schema,
    new_thread: Schema,
    reply: Schema,
    thread_changes: Schema,
    publish: Schema,
}

static ACCEPTS: LazyLock<Accepts> = LazyLock::new(|| {
    use Schema::{Bool, Either, Number, Object, Only, Text};
    let name = || Text(vec![Trim, Shortest(1), Longest(120)]);
    let text = || Text(vec![Trim, Shortest(1), Longest(10_000)]);
    let position = || Number(vec![AtLeast(-1e6), AtMost(1e6), Round]).optional();
    let percent = || Number(vec![AtLeast(0.0), AtMost(100.0)]);
    let group = || Text(vec![Longest(200)]);
    let target = Object(vec![
        ("selector", Text(vec![Longest(2000)])),
        ("tag", Text(vec![Longest(100)])),
        ("text", Text(vec![Longest(1000)])),
    ]);
    Accepts {
        name: Object(vec![("name", name())]),
        new_project: Object(vec![("name", name()), ("group", group().optional())]),
        to: Object(vec![("group", group())]),
        page_changes: Object(vec![
            ("name", name().optional()),
            ("x", position()),
            ("y", position()),
            ("width", Number(vec![Whole, AtLeast(240.0), AtMost(10_000.0)]).optional()),
            ("board", Text(vec![Trim, Longest(120)]).optional()),
        ]),
        new_thread: Object(vec![
            ("version", Either(vec![Only(vec!["draft".into()]), Number(vec![Whole, Above(0.0)])])),
            ("pageId", Text(vec![])),
            ("x", percent()),
            ("y", percent()),
            ("body", text()),
            ("target", target.nullable()),
        ]),
        reply: Object(vec![("body", text())]),
        thread_changes: Object(vec![
            ("status", Only(vec!["open".into(), "resolved".into()]).optional()),
            ("body", text().optional()),
            ("unread", Only(vec![false.into()]).optional()),
        ]),
        publish: Object(vec![("label", Text(vec![Trim, Longest(120)]).optional()), ("carryOpen", Bool)]),
    }
});

pub fn text_of(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.str().map(str::to_owned)
}

/// The version in checked input; the draft when it has none.
pub fn version_of(value: Option<&Value>) -> Version {
    value.and_then(Value::num).map_or(Version::Draft, Version::Number)
}

pub fn page_changes(value: &Value) -> PageChanges {
    let number = |key: &str| value.get(key)?.num();
    PageChanges {
        name: text_of(value, "name"),
        x: number("x"),
        y: number("y"),
        width: number("width"),
        board: text_of(value, "board"),
    }
}

fn list<T>(items: &[T], one: impl Fn(&T) -> Value) -> Value {
    Value::Arr(items.iter().map(one).collect())
}

// ---- Routes ----

/// Answers one call of the API. `body` gives the request's body, checked.
fn call(app: &App, method: &str, path: &[&str], version: Version, body: impl Fn(&Schema) -> Result<Value>) -> Result<Value> {
    let App { store, config, .. } = app;
    let accepts = &*ACCEPTS;
    let ok = || Value::from(object! { "ok" => true });
    let name = |body: &Value| text_of(body, "name").unwrap_or_default();
    Ok(match (method, path) {
        ("PATCH", ["me"]) => config.rename(&name(&body(&accepts.name)?))?,
        ("GET", ["projects"]) => list(&store.list_projects()?, |p| p.json()),
        ("POST", ["projects"]) => {
            let new = body(&accepts.new_project)?;
            store.create_project(&name(&new), &text_of(&new, "group").unwrap_or_default())?.json()
        }
        ("POST", ["projects", id, "move"]) => {
            store.move_project(id, &text_of(&body(&accepts.to)?, "group").unwrap_or_default())?.json()
        }
        ("GET", ["groups"]) => list(&store.list_groups()?, |g| g.json()),
        ("POST", ["groups"]) => store.create_group(&name(&body(&accepts.name)?))?.json(),
        ("GET", ["projects", id]) => store.get_project(id, version)?.json(),
        ("PATCH", ["projects", id]) => store.rename_project(id, &name(&body(&accepts.name)?))?.json(),
        ("PATCH", ["projects", id, "pages", page]) => {
            store.update_page(id, page, &page_changes(&body(&accepts.page_changes)?))?.json()
        }
        ("DELETE", ["projects", id, "pages", page]) => store.delete_page(id, page).map(|()| ok())?,
        ("GET", ["projects", id, "pages", page, "past"]) => store.list_past(id, page)?,
        ("GET", ["projects", id, "threads"]) => store.list_threads(id, version)?.into(),
        ("POST", ["projects", id, "threads"]) => match body(&accepts.new_thread)? {
            Value::Obj(input) => store.add_thread(id, version_of(input.get("version")), &input, &config.me())?,
            _ => return Err(not_found("The comment")),
        },
        ("POST", ["projects", id, "threads", thread, "replies"]) => {
            store.add_reply(id, thread, &text_of(&body(&accepts.reply)?, "body").unwrap_or_default(), &config.me())?
        }
        ("PATCH", ["projects", id, "threads", thread]) => {
            let new = body(&accepts.thread_changes)?;
            let changes = ThreadChanges {
                status: text_of(&new, "status"),
                body: text_of(&new, "body"),
                reply: None,
                seen: new.get("unread").is_some(),
            };
            store.update_thread(id, thread, &changes, &config.me())?
        }
        ("DELETE", ["projects", id, "threads", thread]) => store.delete_thread(id, thread).map(|()| ok())?,
        ("POST", ["projects", id, "publish"]) => {
            let new = body(&accepts.publish)?;
            store.publish(id, &text_of(&new, "label").unwrap_or_default(), new.get("carryOpen") == Some(&Value::Bool(true)))?
        }
        _ => return Err(not_found("The address")),
    })
}

/// Whether `call` knows this address, which is looked at before the request's body is.
fn is_route(method: &str, path: &[&str]) -> bool {
    matches!(
        (method, path),
        ("PATCH", ["me"])
            | ("GET" | "POST", ["projects" | "groups"])
            | ("GET" | "PATCH", ["projects", _])
            | ("POST", ["projects", _, "move" | "publish"])
            | ("PATCH" | "DELETE", ["projects", _, "pages" | "threads", _])
            | ("GET", ["projects", _, "pages", _, "past"])
            | ("GET" | "POST", ["projects", _, "threads"])
            | ("POST", ["projects", _, "threads", _, "replies"])
    )
}

/// What comes after "Bearer " in the Authorization header.
pub fn bearer(req: &Req) -> String {
    let given = req.header("authorization").unwrap_or_default();
    match given.split_at_checked(7) {
        Some((kind, token)) if kind.eq_ignore_ascii_case("bearer ") && !token.contains(['\n', '\r']) => token.to_owned(),
        _ => String::new(),
    }
}

fn session_cookie(req: &Req) -> String {
    let all = req.header("cookie").unwrap_or_default();
    let mut parts = all.split(';').enumerate().map(|(i, part)| if i == 0 { part } else { part.trim_start_matches(js::is_space) });
    parts.find_map(|part| part.strip_prefix("octopin_session=")).unwrap_or("").to_owned()
}

impl App {
    fn config_for(&self, req: &Req) -> Value {
        let host = req.header("host").unwrap_or_default();
        let hostname = host.split(':').next().unwrap_or("");
        object! {
            "pagesBaseUrl" => format!("http://{hostname}:{}/{}/", self.pages_port, self.config.page_key),
            "me" => self.config.me(),
            "mcp" => object! { "url" => format!("http://127.0.0.1:{}/mcp", req.local_port), "token" => self.config.mcp_token.as_str() },
            "libraryLabel" => self.library_label.as_str(),
            "linkBase" => self.mcp.links.main.as_str(),
        }
        .into()
    }

    async fn api(self: Arc<Self>, req: &mut Req, headers: &mut Headers, path: Vec<String>) -> Result<Reply> {
        if !same_secret(&session_cookie(req), &self.config.session_token) {
            return Err(app_error(401, "no_session", "Reload the Octopin window."));
        }
        let reading = req.method == "GET";
        if !reading {
            if req.header("origin").unwrap_or_default().is_empty() {
                return Err(app_error(403, "bad_origin", "This request did not come from the Octopin window."));
            }
            let kind = req.header("content-type").unwrap_or_default();
            let is_json =
                kind.get(..16).is_some_and(|k| k.eq_ignore_ascii_case("application/json")) && !kind[16..].starts_with(is_word);
            if !is_json {
                return Err(app_error(415, "not_json", "Requests must be sent as application/json."));
            }
        }
        let names: Vec<&str> = path.iter().map(String::as_str).collect();
        if reading {
            match names[..] {
                ["config"] => return Ok(send_json(headers, &self.config_for(req))),
                ["events"] => return Ok(send_events(headers, self.store.listen())),
                ["sync"] => return Ok(send_json(headers, &self.sync_status.as_ref().map_or_else(Status::off, |s| s.json()))),
                ["groups", group, "logo"] => {
                    let (store, group) = (self.store.clone(), group.to_owned());
                    let logo = blocking(move || store.group_logo(&group)).await?.ok_or_else(|| not_found("The logo"))?;
                    headers.set("Cache-Control", "no-cache");
                    return send_file(req, headers, &logo, None);
                }
                _ => {}
            }
        }
        if !is_route(&req.method, &names) {
            return Err(not_found("The address"));
        }
        let version = js::query_get(&req.query(), "version").map_or(Some(Version::Draft), |v| Version::parse(&v));
        let version = version.ok_or_else(|| invalid("version must be \"draft\" or a number."))?;
        let body = if reading { Value::Null } else { req.json(1_000_000).await? };
        let method = req.method.clone();
        let answer = blocking(move || {
            let names: Vec<&str> = path.iter().map(String::as_str).collect();
            call(&self, &method, &names, version, |schema| check(schema, body.clone()))
        });
        Ok(send_json(headers, &answer.await?))
    }

    async fn ui(&self, req: &Req, headers: &mut Headers, path: Vec<String>) -> Result<Reply> {
        if req.method != "GET" && req.method != "HEAD" {
            return Err(app_error(405, "method", "This address can only be read."));
        }
        let is_page = path.iter().all(String::is_empty) || path == ["index.html"];
        let is_asset = path[0] == "assets";
        let folder = self.ui_dir.clone();
        let find = move || {
            let names: Vec<&str> = if is_page { vec!["index.html"] } else { path.iter().map(String::as_str).collect() };
            resolve_inside(&folder, &names)
        };
        let missing = || not_found(if is_page { "The built user interface (npm run build:ui)" } else { "The file" });
        let file = blocking(find).await?.ok_or_else(missing)?;
        let frames: Vec<String> = ["127.0.0.1", "localhost"]
            .into_iter()
            .chain(EXTRA_HOSTS.iter().map(String::as_str))
            .map(|h| format!("http://{h}:{}", self.pages_port))
            .collect();
        headers.set(
            "Content-Security-Policy",
            format!(
                "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-src {}; \
                 object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
                frames.join(" ")
            ),
        );
        headers.set("Referrer-Policy", "same-origin");
        if is_page {
            headers.set(
                "Set-Cookie",
                format!("octopin_session={}; HttpOnly; SameSite=Strict; Path=/api", self.config.session_token),
            );
        }
        if is_asset {
            headers.set("Cache-Control", "public, max-age=31536000, immutable"); // Vite puts a hash in these names.
        }
        send_file(req, headers, &file, None)
    }
}

impl Site for App {
    async fn answer(self: Arc<Self>, req: &mut Req, headers: &mut Headers) -> Result<Reply> {
        let mut path = req.path().ok_or_else(|| invalid("The address is malformed."))?;
        let first = path.first().cloned().unwrap_or_default();
        if first == "healthz" {
            return Ok(send_json(
                headers,
                &object! { "ok" => true, "app" => "octopin", "version" => env!("CARGO_PKG_VERSION") }.into(),
            ));
        }
        if let Some(serve) = self.sync_serve.clone().filter(|_| first == "sync") {
            path.remove(0);
            return serve.answer(req, headers, &path).await;
        }
        if first != "api" && first != "mcp" {
            if path.is_empty() {
                path.push(String::new());
            }
            return self.ui(req, headers, path).await;
        }

        let host = req.header("host").unwrap_or_default();
        let from_elsewhere = req.header("origin").is_some_and(|origin| origin != format!("http://{host}"));
        if from_elsewhere || matches!(req.header("sec-fetch-site").as_deref(), Some("cross-site" | "same-site")) {
            return Err(app_error(403, "bad_origin", "This request came from another website."));
        }
        if first == "api" {
            path.remove(0);
            return self.api(req, headers, path).await;
        }
        if !same_secret(&bearer(req), &self.config.mcp_token) {
            return Err(app_error(
                401,
                "bad_token",
                "Wrong or missing token. Copy the command again from \"Connect Claude\" in Octopin.",
            ));
        }
        mcp::answer(&self.mcp, req, headers).await
    }
}
