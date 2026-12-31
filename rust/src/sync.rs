//! Two copies of the library, kept the same in the background: the working copy on the person's computer and an
//! always-on copy on a server (a second Octopin, on the home server). Either side may change; nothing is lost.
//!
//! The computer runs the client, which every few seconds compares three lists of files with their hashes:
//! its own, the server's, and the base (both as they were after the last sync). A file changed on one side only
//! is copied to the other. A file changed on both sides is merged when it is JSON (project.json, comments), by
//! id, field by field; any other file keeps the computer's copy and the server's is saved aside.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use sha1::{Digest, Sha1};

use crate::app::{bearer, text_of};
use crate::client::{Address, Answer, Client, Failure, Upload};
use crate::collate;
use crate::http::{Body, Headers, Reply, Req, blocking, send_json};
use crate::js;
use crate::json::{self, Obj, Value};
use crate::store::FileStore;
use crate::util::{
    Result, app_error, at, create_new, dirname, invalid, lock, lstat, make_dirs, mtime_ms, new_id, on_disk, or_none, other,
    put_in_place, read_bytes, read_dir, read_json, remove_file, same_secret, to_file, utf8, write_atomic, write_json,
};
use crate::{log, log_error, object};

const EVERY: Duration = Duration::from_secs(4);
const MAX_FILE: u64 = 500_000_000;

/// Settings in dataDir/sync.json. A client has `server` and `token`; a server has `serve_token`.
#[derive(Default)]
pub struct Settings {
    pub server: Option<String>,
    pub token: Option<String>,
    pub serve_token: Option<String>,
    /// What to call the server, e.g. "homeserver".
    pub name: Option<String>,
}

impl Settings {
    pub fn read(data_dir: &str) -> Settings {
        let Ok(Some(saved)) = read_json(&format!("{data_dir}/sync.json")) else { return Settings::default() };
        let get = |key: &str| text_of(&saved, key).filter(|v| !v.is_empty());
        Settings { server: get("server"), token: get("token"), serve_token: get("serveToken"), name: get("name") }
    }
}

// ---- Which files count ----

/// Hidden files are left out, except the .review folder that holds comments, versions and earlier copies.
pub fn is_synced(path: &str) -> bool {
    let last = path.matches('/').count();
    path.split('/').enumerate().all(|(i, name)| {
        let hidden = name.starts_with('.') && !(name == ".review" && i < last);
        !name.is_empty() && !hidden && !name.ends_with('~') && name != "node_modules"
    })
}

/// The path of a library file named by a relative path, or an error when the name is not allowed.
fn inside(library: &str, rel: &str) -> Result<String> {
    if !is_synced(rel) || js::length(rel) > 1000 {
        return Err(invalid("That file name cannot be synced."));
    }
    Ok(format!("{library}/{rel}"))
}

// ---- Hashes ----

struct Known {
    size: u64,
    mtime: f64,
    hash: [u8; 20],
}

/// Lists every synced file with its hash. Hashes are kept while a file's size and time stay the same.
pub struct Scanner {
    store: Arc<FileStore>,
    library: String,
    known: Mutex<HashMap<String, Known>>,
}

impl Scanner {
    pub fn new(store: &Arc<FileStore>) -> Scanner {
        Scanner { store: store.clone(), library: store.library.clone(), known: Mutex::default() }
    }

    fn scan(&self) -> Result<Obj> {
        if lock(&self.known).is_empty() {
            // The first time every file is read, which takes a while. Nobody has to wait for that.
            self.walk(&self.library, "", true, &mut Obj::new())?;
        }
        let mut out = Obj::new();
        self.walk(&self.library, "", false, &mut out)?;
        lock(&self.known).retain(|rel, _| out.has(rel));
        Ok(out)
    }

    /// A project is listed while nobody writes in it, unless `freely`: a new page and its place in project.json are two
    /// files, and the other side would give a page without a place one of its own.
    fn walk(&self, dir: &str, prefix: &str, freely: bool, out: &mut Obj) -> Result<()> {
        for entry in or_none(read_dir(dir))?.unwrap_or_default() {
            let (rel, full) = (format!("{prefix}{}", entry.name), format!("{dir}/{}", entry.name));
            if entry.is_dir && is_synced(&format!("{rel}/x")) {
                let inside = format!("{rel}/");
                if !freely && prefix.matches('/').count() < 2 && self.store.is_project(&rel) {
                    self.store.alone(&format!("{rel}/pages/x"), || self.walk(&full, &inside, true, out))?;
                } else {
                    self.walk(&full, &inside, freely, out)?;
                }
            } else if entry.is_file
                && is_synced(&rel)
                && let Some(hash) = self.hash_of(&rel, &full)?
            {
                out.set(&rel, hash);
            }
        }
        Ok(())
    }

    /// The hash of one file now, or None when it is gone.
    fn hash(&self, rel: &str) -> Result<Option<String>> {
        self.hash_of(rel, &format!("{}/{rel}", self.library))
    }

    /// Runs `work`, which puts this file in its place or removes it, when the file still has the hash it is thought to
    /// have (None for no file); false when it has not. Nobody else writes in its project in between.
    fn change(&self, rel: &str, was: Option<&str>, work: impl FnOnce(&str) -> Result<()>) -> Result<bool> {
        let path = inside(&self.library, rel)?;
        let done = self.store.alone(rel, || {
            let same = self.hash(rel)?.as_deref() == was;
            if same { work(&path).map(|()| true) } else { Ok(false) }
        })?;
        if done {
            self.store.notice_change(rel);
        }
        Ok(done)
    }

    fn hash_of(&self, rel: &str, full: &str) -> Result<Option<String>> {
        let Some(info) = or_none(lstat(full))?.filter(fs::Metadata::is_file) else { return Ok(None) };
        let (size, mtime) = (info.len(), mtime_ms(&info));
        if let Some(known) = lock(&self.known).get(rel).filter(|k| k.size == size && k.mtime == mtime) {
            return Ok(Some(js::hex(&known.hash)));
        }
        let Some(mut file) = or_none(File::open(on_disk(full)).map_err(at("open", full)))? else { return Ok(None) };
        let (hash, _) = hash_file(&mut file)?;
        lock(&self.known).insert(rel.to_owned(), Known { size, mtime, hash });
        Ok(Some(js::hex(&hash)))
    }
}

fn hash_file(file: &mut File) -> Result<([u8; 20], u64)> {
    let (mut hash, mut size, mut piece) = (Sha1::new(), 0, vec![0; 64 * 1024]);
    loop {
        let read = file.read(&mut piece).map_err(at("read", ""))?;
        if read == 0 {
            return Ok((hash.finalize().into(), size));
        }
        hash.update(&piece[..read]);
        size += read as u64;
    }
}

fn hash_bytes(bytes: &[u8]) -> String {
    js::hex(&Sha1::digest(bytes))
}

fn delete(library: &str, path: &str) -> Result<()> {
    remove_file(path)?;
    // Folders left empty go too, up to the library itself.
    let mut dir = dirname(path);
    while dir.len() > library.len() && fs::remove_dir(on_disk(dir)).is_ok() {
        dir = dirname(dir);
    }
    Ok(())
}

/// A file that is coming in, piece by piece, under a hidden name. It goes away unless it is put in its place.
struct Incoming {
    file: File,
    path: String,
    hash: Sha1,
    size: u64,
    placed: bool,
}

impl Incoming {
    fn new(dir: &str) -> Result<Incoming> {
        let path = format!("{dir}/.{}.tmp", new_id("sync-"));
        Ok(Incoming { file: create_new(&path, 0o644)?, path, hash: Sha1::new(), size: 0, placed: false })
    }

    fn add(&mut self, piece: &[u8]) -> Result<()> {
        self.size += piece.len() as u64;
        self.hash.update(piece);
        self.file.write_all(piece).map_err(at("write", &self.path))
    }

    fn hash(&self) -> String {
        js::hex(&self.hash.clone().finalize())
    }

    fn put(mut self, path: &str) -> Result<()> {
        make_dirs(dirname(path))?;
        put_in_place(self.file.try_clone().map_err(at("open", &self.path))?, &self.path, path)?;
        self.placed = true;
        Ok(())
    }
}

impl Drop for Incoming {
    fn drop(&mut self) {
        if !self.placed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

// ---- Merging JSON ----

fn has_ids(value: &Value) -> Option<Vec<(&str, &Value)>> {
    value.arr()?.iter().map(|x| Some((x.obj()?.get("id")?.str()?, x))).collect()
}

/// A three-way merge of two changed copies of the same JSON. What one side changed is kept; where both changed the
/// same value differently, the computer's (`mine`) wins. Lists of things with ids are merged item by item.
pub fn merge3(base: Option<&Value>, mine: Option<&Value>, theirs: Option<&Value>) -> Option<Value> {
    if mine == theirs || theirs == base {
        return mine.cloned();
    }
    if mine == base {
        return theirs.cloned();
    }
    let (Some(mine), Some(theirs)) = (mine, theirs) else { return mine.cloned() };
    if let (Value::Obj(m), Value::Obj(t)) = (mine, theirs) {
        let mut out = Obj::new();
        for (key, _) in m.iter().chain(t.iter().filter(|(key, _)| !m.has(key))) {
            if let Some(value) = merge3(base.and_then(|b| b.get(key)), m.get(key), t.get(key)) {
                out.set(key, value);
            }
        }
        return Some(out.into());
    }
    if let (Some(m), Some(t)) = (has_ids(mine), has_ids(theirs)) {
        let b: HashMap<&str, &Value> = base.and_then(has_ids).unwrap_or_default().into_iter().collect();
        let of_mine: HashSet<&str> = m.iter().map(|(id, _)| *id).collect();
        let of_theirs: HashMap<&str, &Value> = t.iter().copied().collect();
        let mut out = vec![];
        for (id, item) in m {
            match of_theirs.get(id) {
                Some(theirs) => out.extend(merge3(b.get(id).copied(), Some(item), Some(theirs))),
                // New here, or changed here after a delete there.
                None if b.get(id) != Some(&item) => out.push(item.clone()),
                None => {}
            }
        }
        out.extend(
            t.iter().filter(|(id, item)| !of_mine.contains(id) && b.get(id) != Some(item)).map(|(_, item)| (*item).clone()),
        );
        return Some(out.into());
    }
    if let (Value::Arr(m), Value::Arr(t)) = (mine, theirs)
        && !m.iter().chain(t).any(|x| matches!(x, Value::Null | Value::Arr(_) | Value::Obj(_)))
    {
        let b = base.and_then(Value::arr).unwrap_or_default();
        let keep = m.iter().filter(|x| t.contains(x) || !b.contains(x));
        return Some(keep.chain(t.iter().filter(|x| !m.contains(x) && !b.contains(x))).cloned().collect::<Vec<_>>().into());
    }
    Some(mine.clone())
}

/// After a merge two new comments can share a number: the later one gets a new one. None when the comments are not as they should be.
fn fix_thread_numbers(mut data: Obj) -> Option<Obj> {
    let Some(Value::Arr(threads)) = data.get_mut("threads") else { return Some(data) };
    let numbers: Vec<f64> = threads.iter().map(|t| t.get("number")?.num()).collect::<Option<_>>()?;
    let times: Vec<String> = threads.iter().map(|t| text_of(t, "createdAt")).collect::<Option<_>>()?;
    let mut next = numbers.iter().fold(1.0, |next: f64, n| next.max(n + 1.0));
    let mut order: Vec<usize> = (0..threads.len()).collect();
    order.sort_by(|a, b| collate::compare(&times[*a], &times[*b]));
    let mut used: Vec<f64> = vec![];
    for at in order {
        let mut number = numbers[at];
        if used.contains(&number) {
            number = next;
            next += 1.0;
            if let Value::Obj(thread) = &mut threads[at] {
                thread.set("number", number);
            }
        }
        used.push(number);
    }
    let saved = data.get("next").and_then(Value::num).unwrap_or(1.0);
    data.set("next", next.max(saved));
    Some(data)
}

/// None when one of them is not JSON.
fn merge_json(rel: &str, base: Option<Vec<u8>>, mine: Vec<u8>, theirs: Vec<u8>) -> Option<Vec<u8>> {
    let parse = |bytes: Vec<u8>| json::parse(&utf8(bytes)).ok();
    let base = match base {
        Some(base) => Some(parse(base)?),
        None => None,
    };
    let mut merged = merge3(base.as_ref(), Some(&parse(mine)?), Some(&parse(theirs)?))?;
    if rel.ends_with(".review/threads.json")
        && let Value::Obj(data) = merged
    {
        merged = fix_thread_numbers(data)?.into();
    }
    Some(to_file(&merged))
}

// ---- The server's side ----

/// /sync/... on the app port, for the client on the computer. Only when dataDir/sync.json has a serveToken.
pub struct Serve {
    pub scanner: Scanner,
    pub token: String,
}

impl Serve {
    pub async fn answer(self: Arc<Self>, req: &mut Req, headers: &mut Headers, path: &[String]) -> Result<Reply> {
        if !same_secret(&bearer(req), &self.token) {
            return Err(app_error(401, "bad_token", "Wrong or missing sync token."));
        }
        let query = req.query();
        let get = |key: &str| js::query_get(&query, key).unwrap_or_default();
        let (rel, expect) = (get("path"), get("expect"));
        match (req.method.as_str(), path.first().map(String::as_str)) {
            ("GET", Some("manifest")) => {
                let files = blocking(move || self.scanner.scan()).await?;
                Ok(send_json(headers, &object! { "files" => files }.into()))
            }
            ("GET", Some("file")) => {
                let read = move || {
                    let path = inside(&self.scanner.library, &rel)?;
                    let Some(mut file) = or_none(File::open(on_disk(&path)).map_err(at("open", &path)))? else { return Ok(None) };
                    let (hash, size) = hash_file(&mut file)?;
                    file.seek(SeekFrom::Start(0)).map_err(at("read", &path))?;
                    Ok(Some((file, js::hex(&hash), size)))
                };
                let (file, hash, size) =
                    blocking(read).await?.ok_or_else(|| app_error(404, "not_found", "That file is not here."))?;
                headers.set("Content-Type", "application/octet-stream");
                headers.set("X-Hash", hash);
                Ok(Reply { status: 200, body: Body::File(file, size, false) })
            }
            (method @ ("PUT" | "DELETE"), Some("file")) => {
                // The client says what it thinks is here now ("none" for nothing); when that is wrong, it looks again later.
                let changed = || app_error(409, "changed", "The file changed here in the meantime.");
                let (serve, name) = (self.clone(), rel.clone());
                let look = move || {
                    inside(&serve.scanner.library, &name)?;
                    serve.scanner.hash(&name)
                };
                if blocking(look).await?.as_deref().unwrap_or("none") != expect {
                    return Err(changed());
                }
                let incoming = if method == "PUT" { Some(self.receive(req).await?) } else { None };
                // And again, because a large file takes a while to arrive.
                let change = move || {
                    self.scanner.change(&rel, Some(expect.as_str()).filter(|hash| *hash != "none"), |path| match incoming {
                        Some(incoming) => incoming.put(path),
                        None => delete(&self.scanner.library, path),
                    })
                };
                if !blocking(change).await? {
                    return Err(changed());
                }
                Ok(send_json(headers, &object! { "ok" => true }.into()))
            }
            _ => Err(app_error(404, "not_found", "The address was not found.")),
        }
    }

    async fn receive(&self, req: &mut Req) -> Result<Incoming> {
        let mut incoming = Incoming::new(&self.scanner.library)?;
        while let Some(piece) = req.piece().await? {
            incoming.add(&piece)?;
            if incoming.size > MAX_FILE {
                return Err(app_error(413, "too_large", "The file is larger than 500 MB."));
            }
        }
        Ok(incoming)
    }
}

// ---- The computer's side ----

#[derive(Clone)]
struct Now {
    state: &'static str,
    server: Value,
    last_ok: Value,
    pending: usize,
    message: Value,
    conflicts: usize,
}

/// What sync is doing, for the window.
pub struct Status(Mutex<Now>);

impl Status {
    fn new(state: &'static str, server: Value) -> Status {
        Status(Mutex::new(Now { state, server, last_ok: Value::Null, pending: 0, message: Value::Null, conflicts: 0 }))
    }

    /// The status of an Octopin without sync.
    pub fn off() -> Value {
        Status::new("off", Value::Null).json()
    }

    pub fn json(&self) -> Value {
        let now = lock(&self.0).clone();
        object! {
            "state" => now.state, "server" => now.server, "lastOk" => now.last_ok, "pending" => now.pending,
            "message" => now.message, "conflicts" => now.conflicts,
        }
        .into()
    }

    fn change(&self, change: impl FnOnce(&mut Now)) {
        change(&mut lock(&self.0));
    }

    pub fn fail(&self, state: &'static str, message: &str) {
        self.change(|now| {
            if now.state != state || now.message.str() != Some(message) {
                log_error!("Sync {state}: {message}");
            }
            now.state = state;
            now.message = message.into();
        });
    }

    fn fail_with(&self, (error, offline): &Failure) {
        self.fail(if *offline { "offline" } else { "error" }, error.message());
    }
}

pub struct SyncClient {
    pub status: Arc<Status>,
    scanner: Arc<Scanner>,
    /// dataDir/sync: the base, copies of its JSON files, and files that were kept aside.
    dir: String,
    client: Client,
    store: Arc<FileStore>,
}

/// One file that is not the same everywhere: its hash here, on the server, and after the last sync.
struct Op {
    rel: String,
    here: Option<String>,
    there: Option<String>,
    base: Option<String>,
}

/// What came of a file that both sides changed.
enum Merged {
    Into(Vec<u8>),
    /// It is not JSON as it should be.
    Not,
    /// It was deleted here a moment ago.
    Gone,
}

type Outcome<T> = std::result::Result<T, Failure>;

/// Any failure but one of the network.
fn ours<T>(result: Result<T>) -> Outcome<T> {
    result.map_err(|error| (error, false))
}

fn is_json(rel: &str) -> bool {
    rel.ends_with(".json")
}

/// The project.json of a project, not that of one of its versions.
fn is_project_file(rel: &str) -> bool {
    rel.ends_with("/project.json") && rel.matches('/').count() <= 2 && !rel.contains("/.review/")
}

impl SyncClient {
    pub fn new(store: &Arc<FileStore>, data_dir: &str, server: &str, token: &str, name: Option<&str>) -> Result<SyncClient> {
        let address = Address::parse(server)?;
        let shown = name.unwrap_or(&address.host).to_owned();
        Ok(SyncClient {
            status: Arc::new(Status::new("working", shown.into())),
            scanner: Arc::new(Scanner::new(store)),
            dir: format!("{data_dir}/sync"),
            client: Client::new(&address, token),
            store: store.clone(),
        })
    }

    /// The same one, from the start, for after a fault. The status goes on.
    pub fn again(&self) -> SyncClient {
        let (status, scanner, store) = (self.status.clone(), self.scanner.clone(), self.store.clone());
        SyncClient { status, scanner, dir: self.dir.clone(), client: self.client.again(), store }
    }

    pub async fn run(mut self) {
        loop {
            self.cycle().await;
            tokio::time::sleep(EVERY).await;
        }
    }

    fn base_path(&self) -> String {
        format!("{}/base.json", self.dir)
    }

    fn base_copy(&self, rel: &str) -> String {
        format!("{}/base/{rel}", self.dir)
    }

    /// Remembers that both sides have this now. Of JSON files a copy is kept, for a merge later.
    fn keep_base(&self, base: &mut Obj, rel: &str, hash: Option<&str>, bytes: Option<&[u8]>) -> Result<()> {
        let copy = self.base_copy(rel);
        let Some(hash) = hash else {
            base.remove(rel);
            return if is_json(rel) { remove_file(&copy) } else { Ok(()) };
        };
        if is_json(rel) {
            let read = if bytes.is_none() { or_none(read_bytes(&inside(&self.scanner.library, rel)?))? } else { None };
            let Some(bytes) = bytes.or(read.as_deref()).filter(|bytes| hash_bytes(bytes) == hash) else {
                return Ok(()); // It changed since this round looked: the next one sees it.
            };
            make_dirs(dirname(&copy))?;
            write_atomic(&copy, bytes)?;
        }
        base.set(rel, hash);
        Ok(())
    }

    async fn remote(&mut self) -> Outcome<Obj> {
        let answer = self.client.call("GET", "/sync/manifest?", Upload::Nothing).await?;
        let text = ours(answer.text().await)?;
        let files = match json::parse(&text) {
            Ok(Value::Obj(mut all)) => all.remove("files"),
            _ => None,
        };
        match files {
            Some(Value::Obj(files)) => Ok(files),
            _ => ours(Err(other("The server's list of files is not valid."))),
        }
    }

    pub async fn cycle(&mut self) {
        let remote = match self.remote().await {
            Ok(remote) => remote,
            Err(failure) => return self.status.fail_with(&failure),
        };
        let scanner = self.scanner.clone();
        let local = match blocking(move || scanner.scan()).await {
            Ok(local) => local,
            Err(error) => return self.status.fail("error", error.message()),
        };
        let saved = read_json(&self.base_path()).ok().flatten();
        let is_new = saved.is_none();
        let mut base = if let Some(Value::Obj(base)) = saved { base } else { Obj::new() };

        let hash = |of: &Obj, rel: &str| of.get(rel).and_then(Value::str).map(str::to_owned);
        let mut ops = vec![];
        let more = remote.iter().filter(|(rel, _)| !local.has(rel));
        let gone = base.iter().filter(|(rel, _)| !local.has(rel) && !remote.has(rel));
        for (rel, _) in local.iter().chain(more).chain(gone) {
            if local.get(rel) != remote.get(rel) || local.get(rel) != base.get(rel) {
                ops.push(Op { rel: rel.to_owned(), here: hash(&local, rel), there: hash(&remote, rel), base: hash(&base, rel) });
            }
        }

        // A safety stop: a folder that went missing must not empty the other side.
        let is_delete = |op: &Op| {
            op.base.is_some() && ((op.here.is_none() && op.there == op.base) || (op.there.is_none() && op.here == op.base))
        };
        let deletes = ops.iter().filter(|op| is_delete(op)).count();
        let known = base.len();
        let total = ops.len();
        self.status.change(|now| now.pending = total);
        if (known > 0 && (local.len() == 0 || remote.len() == 0)) || deletes as f64 > (known as f64 * 0.25).max(200.0) {
            return self.status.fail("paused", &format!("Sync is paused: it would delete {deletes} files. Nothing was changed."));
        }
        drop((local, remote));

        if total > 0 {
            self.status.change(|now| now.state = "working");
        }
        // Deletes come first, so that a project that moved is not in two places. Then what a project is, before its pages:
        // pages in a folder without project.json get a new one, with another id, other names and other places.
        ops.sort_by_key(|op| if is_delete(op) { 0 } else { 2 - u8::from(is_project_file(&op.rel)) });
        let (mut left, mut offline) = (total, None);
        // Pages whose project.json did not come through this time wait for it, for the same reason.
        let mut held: Vec<String> = vec![];
        for op in ops {
            if !held.iter().any(|pages| op.rel.starts_with(pages)) {
                match self.apply(&op, &mut base).await {
                    Ok(()) => {}
                    Err(failure) if failure.1 => {
                        offline = Some(failure);
                        break;
                    }
                    Err((error, _)) => log_error!("Sync could not handle {}: {}", op.rel, error.message()),
                }
                if is_project_file(&op.rel) && base.get(&op.rel).and_then(Value::str) == op.base.as_deref() {
                    held.push(format!("{}/pages/", dirname(&op.rel)));
                }
            }
            left -= 1;
            self.status.change(|now| now.pending = left);
        }
        // Without a change it is as it was, so the disk can rest.
        if (total > 0 || is_new)
            && let Err(error) = make_dirs(&self.dir).and_then(|()| write_json(&self.base_path(), &base.into()))
        {
            return self.status.fail("error", error.message());
        }
        if let Some(failure) = offline {
            return self.status.fail_with(&failure);
        }
        self.status.change(|now| {
            now.state = "ok";
            now.message = Value::Null;
            now.last_ok = js::now_iso().into();
            now.pending = left;
        });
    }

    /// Sends a file, or its delete; false when it changed there: the next round sees it.
    async fn send(&mut self, op: &Op, upload: Upload) -> Outcome<bool> {
        let method = if matches!(upload, Upload::Nothing) { "DELETE" } else { "PUT" };
        let query = js::write_query(&[("path", &op.rel), ("expect", op.there.as_deref().unwrap_or("none"))], "+");
        let answer = self.client.call(method, &format!("/sync/file?{query}"), upload).await?;
        let changed = answer.status == 409;
        let _ = answer.text().await;
        Ok(!changed)
    }

    /// Gets the server's file next to where it will be; None when it changed again while it came over.
    async fn fetch(&mut self, op: &Op, dir: &str) -> Outcome<Option<Incoming>> {
        let query = js::write_query(&[("path", &op.rel)], "+");
        let mut answer: Answer = self.client.call("GET", &format!("/sync/file?{query}"), Upload::Nothing).await?;
        let mut incoming = ours(Incoming::new(dir))?;
        while let Some(piece) = ours(answer.piece().await)? {
            ours(incoming.add(&piece))?;
        }
        Ok(Some(incoming).filter(|i| Some(i.hash()) == op.there))
    }

    async fn push(&mut self, op: &Op, base: &mut Obj) -> Outcome<()> {
        let rel = &op.rel;
        if op.here.is_none() {
            if self.send(op, Upload::Nothing).await? {
                ours(self.keep_base(base, rel, None, None))?;
            }
            return Ok(());
        }
        let path = ours(inside(&self.scanner.library, rel))?;
        if is_json(rel) {
            let Some(bytes) = ours(or_none(read_bytes(&path)))? else { return Ok(()) };
            if self.send(op, Upload::Bytes(Bytes::copy_from_slice(&bytes))).await? {
                // What was sent, also when it is newer than what this round saw.
                ours(self.keep_base(base, rel, Some(&hash_bytes(&bytes)), Some(&bytes)))?;
            }
        } else if ours(or_none(lstat(&path)))?.is_some() && self.send(op, Upload::File(path)).await? {
            ours(self.keep_base(base, rel, op.here.as_deref(), None))?;
        }
        Ok(())
    }

    async fn pull(&mut self, op: &Op, base: &mut Obj) -> Outcome<()> {
        let library = self.scanner.library.clone();
        let incoming = match op.there {
            Some(_) => match self.fetch(op, &library).await? {
                Some(incoming) => Some(incoming),
                None => return Ok(()),
            },
            None => None,
        };
        let bytes = incoming.as_ref().filter(|_| is_json(&op.rel)).map(|i| read_bytes(&i.path)).transpose();
        let bytes = ours(bytes)?;
        // Only if the file here is still what this round saw, so a change made a moment ago is not overwritten.
        let (scanner, rel, here) = (self.scanner.clone(), op.rel.clone(), op.here.clone());
        let change = move || {
            scanner.change(&rel, here.as_deref(), |path| match incoming {
                Some(incoming) => incoming.put(path),
                None => delete(&library, path),
            })
        };
        if ours(blocking(change).await)? {
            ours(self.keep_base(base, &op.rel, op.there.as_deref(), bytes.as_deref()))?;
        }
        Ok(())
    }

    async fn apply(&mut self, op: &Op, base: &mut Obj) -> Outcome<()> {
        let rel = &op.rel;
        if op.here == op.there {
            return ours(self.keep_base(base, rel, op.here.as_deref(), None)); // Both sides already agree.
        }
        if op.here == op.base {
            return self.pull(op, base).await; // Changed on the server only.
        }
        if op.there == op.base {
            return self.push(op, base).await; // Changed here only.
        }

        // Changed on both sides.
        if op.here.is_none() {
            return self.pull(op, base).await; // Deleted here, changed there: the change stays.
        }
        if op.there.is_none() {
            return self.push(op, base).await; // Changed here, deleted there.
        }
        ours(make_dirs(&self.dir))?;
        let dir = self.dir.clone();
        let Some(theirs) = self.fetch(op, &dir).await? else { return Ok(()) };
        if is_json(rel) {
            let copy = ours(or_none(read_bytes(&self.base_copy(rel))))?;
            let their_bytes = ours(read_bytes(&theirs.path))?;
            let (store, name) = (self.store.clone(), rel.clone());
            let path = ours(inside(&self.scanner.library, rel))?;
            // What is here now, also when that is newer than what this round saw.
            let merge = move || {
                store.alone(&name, || {
                    let Some(mine) = or_none(read_bytes(&path))? else { return Ok(Merged::Gone) };
                    let Some(merged) = merge_json(&name, copy, mine, their_bytes) else { return Ok(Merged::Not) };
                    write_atomic(&path, &merged).map(|()| Merged::Into(merged))
                })
            };
            match ours(blocking(merge).await)? {
                Merged::Gone => return Ok(()),
                Merged::Into(merged) => {
                    self.store.notice_change(rel);
                    if self.send(op, Upload::Bytes(Bytes::copy_from_slice(&merged))).await? {
                        ours(self.keep_base(base, rel, Some(&hash_bytes(&merged)), Some(&merged)))?;
                    }
                    return Ok(());
                }
                Merged::Not => {}
            }
        }
        // Not mergeable: this computer's copy wins, and the server's is kept aside.
        let aside = format!("{}/conflicts/{}/{rel}", self.dir, js::now_iso().replace(':', "-"));
        ours(theirs.put(&aside))?;
        self.status.change(|now| now.conflicts += 1);
        log_error!("Sync: {rel} changed on both sides. This computer's copy was kept; the server's is in {aside}.");
        self.push(op, base).await
    }
}

// ---- Daily snapshots, on the server ----

const KEEP: usize = 14;

/// Once a day, a copy of the library made of hard links (files are only ever replaced whole, never edited in place).
pub async fn snapshots(library: String, folder: String) {
    loop {
        if let Err(error) = snapshot(&library, &folder).await {
            log_error!("The daily snapshot failed: {}", error.message());
        }
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

fn is_day(name: &str) -> bool {
    name.len() == 10 && name.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

async fn snapshot(library: &str, folder: &str) -> Result<()> {
    make_dirs(folder)?;
    let today = &js::now_iso()[..10];
    let mut names: Vec<String> = read_dir(folder)?.into_iter().map(|e| e.name).filter(|n| is_day(n)).collect();
    let remove = |path: String| async move {
        blocking(move || or_none(fs::remove_dir_all(on_disk(&path)).map_err(at("rm", &path)))).await
    };
    if !names.iter().any(|n| n == today) {
        let part = format!("{folder}/.{today}.part");
        remove(part.clone()).await?;
        run("cp", &["-al", library, &part]).await?;
        run("mv", &[&part, &format!("{folder}/{today}")]).await?;
        names.push(today.to_owned());
        log!("Snapshot {today} made.");
    }
    names.sort();
    for old in &names[..names.len().saturating_sub(KEEP)] {
        remove(format!("{folder}/{old}")).await?;
    }
    Ok(())
}

async fn run(program: &str, parts: &[&str]) -> Result<()> {
    let done = tokio::process::Command::new(program)
        .args(parts.iter().map(|part| on_disk(part)))
        .kill_on_drop(true)
        .output()
        .await
        .map_err(at("spawn", program))?;
    let said = utf8(done.stderr);
    if done.status.success() { Ok(()) } else { Err(other(format!("Command failed: {program} {}\n{said}", parts.join(" ")))) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::tests::TempDir;

    fn merged(base: &str, mine: &str, theirs: &str) -> String {
        let read = |text: &str| json::parse(text).unwrap();
        merge3(Some(&read(base)), Some(&read(mine)), Some(&read(theirs))).unwrap().text()
    }

    #[test]
    fn keeps_what_each_side_changed_and_the_computer_wins() {
        let base = r#"{"name":"P","boards":["a","b"],"pages":{"p1":{"x":0,"y":0},"p2":{"x":5,"y":5}}}"#;
        let mine = r#"{"name":"P2","boards":["a","b","c"],"pages":{"p1":{"x":10,"y":0},"p2":{"x":5,"y":5},"p3":{"x":1,"y":1}}}"#;
        let theirs = r#"{"name":"P3","boards":["b","d"],"pages":{"p1":{"x":0,"y":20}}}"#;
        assert_eq!(
            merged(base, mine, theirs),
            r#"{"name":"P2","boards":["b","c","d"],"pages":{"p1":{"x":10,"y":20},"p3":{"x":1,"y":1}}}"#
        );
    }

    #[test]
    fn merges_lists_of_things_with_ids_item_by_item() {
        assert_eq!(
            merged(
                r#"[{"id":"t1","body":"a","replies":[]}]"#,
                r#"[{"id":"t1","body":"a","replies":[{"id":"r1"}]},{"id":"t2","body":"mine"}]"#,
                r#"[{"id":"t1","body":"a","replies":[{"id":"r2"}]},{"id":"t3","body":"theirs"}]"#
            ),
            r#"[{"id":"t1","body":"a","replies":[{"id":"r1"},{"id":"r2"}]},{"id":"t2","body":"mine"},{"id":"t3","body":"theirs"}]"#
        );
        assert_eq!(
            merged(r#"[{"id":"a"},{"id":"b"}]"#, r#"[{"id":"a"},{"id":"c"}]"#, r#"[{"id":"a"},{"id":"b"},{"id":"d"}]"#),
            r#"[{"id":"a"},{"id":"c"},{"id":"d"}]"#
        );
    }

    #[test]
    fn which_files_count() {
        for yes in ["p/.review/threads.json", "g/p/pages/home.html", "p/assets/שלום 😀.png"] {
            assert!(is_synced(yes), "{yes}");
        }
        for no in
            ["p/.DS_Store", "p/pages/.home.html.ab12.tmp", "p/../x", "p/.review", "", "/p", "p/x~", "p/node_modules/x", "p/./x"]
        {
            assert!(!is_synced(no), "{no}");
        }
    }

    #[test]
    fn two_new_comments_never_share_a_number() {
        let side = |id: &str, at: &str| {
            format!(r#"{{"next":2,"threads":[{{"id":"{id}","number":1,"createdAt":"{at}"}}]}}"#).into_bytes()
        };
        let bytes = merge_json("p/.review/threads.json", None, side("a", "2026-01-02"), side("b", "2026-01-01")).unwrap();
        let out = json::parse(&utf8(bytes)).unwrap();
        assert_eq!(
            out.text(),
            r#"{"next":3,"threads":[{"id":"a","number":2,"createdAt":"2026-01-02"},{"id":"b","number":1,"createdAt":"2026-01-01"}]}"#
        );
        assert!(merge_json("p/project.json", None, b"{".to_vec(), b"{}".to_vec()).is_none());
    }

    /// A library with one project, p, and what lists its files.
    fn library() -> (TempDir, Arc<FileStore>, Arc<Scanner>) {
        let dir = TempDir::new();
        fs::create_dir_all(format!("{}/p/pages", dir.0)).unwrap();
        fs::write(format!("{}/p/project.json", dir.0), r#"{"id":"p1","name":"P"}"#).unwrap();
        let store = Arc::new(FileStore::new(&dir.0));
        let scanner = Arc::new(Scanner::new(&store));
        scanner.scan().unwrap();
        (dir, store, scanner)
    }

    /// Holds the project for a moment, and changes a file at the end of it.
    fn busy(store: &Arc<FileStore>, path: String) -> std::thread::JoinHandle<()> {
        let (store, (sender, started)) = (store.clone(), std::sync::mpsc::channel());
        let work = move || {
            sender.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(150));
            fs::write(path, "new").unwrap();
        };
        let thread = std::thread::spawn(move || store.alone("p/pages/x.html", work));
        started.recv().unwrap();
        thread
    }

    #[test]
    fn sync_waits_for_who_writes_in_the_project_and_then_looks_again() {
        let (dir, store, scanner) = library();
        let path = format!("{}/p/notes.txt", dir.0);
        fs::write(&path, "old").unwrap();
        let was = scanner.hash("p/notes.txt").unwrap();
        let other = busy(&store, path.clone());
        let done = scanner.change("p/notes.txt", was.as_deref(), |path| delete(&dir.0, path)).unwrap();
        other.join().unwrap();
        assert!(!done);
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        assert!(
            scanner.change("p/notes.txt", scanner.hash("p/notes.txt").unwrap().as_deref(), |path| delete(&dir.0, path)).unwrap()
        );
        assert!(!fs::exists(&path).unwrap());
    }

    #[test]
    fn a_project_is_listed_while_nobody_writes_in_it() {
        let (dir, store, scanner) = library();
        let other = busy(&store, format!("{}/p/pages/new.html", dir.0));
        let files = scanner.scan().unwrap();
        other.join().unwrap();
        assert!(files.has("p/pages/new.html"));
    }

    #[test]
    fn the_real_project_file_that_arrives_during_a_look_stays() {
        let (dir, store, _) = library();
        fs::create_dir_all(format!("{}/q/pages", dir.0)).unwrap();
        let file = format!("{}/q/project.json", dir.0);
        let (sender, started) = std::sync::mpsc::channel();
        let (held, to) = (store.clone(), file.clone());
        let arriving = std::thread::spawn(move || {
            held.alone("q/project.json", || {
                sender.send(()).unwrap();
                // Long enough for the look below to see a folder without project.json.
                std::thread::sleep(Duration::from_millis(150));
                fs::write(to, r#"{"id":"real","name":"Q"}"#).unwrap();
            });
        });
        started.recv().unwrap();
        store.scan().unwrap();
        arriving.join().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), r#"{"id":"real","name":"Q"}"#);
        assert!(store.get_project("real", crate::store::Version::Draft).is_ok());
    }

    #[test]
    fn what_a_project_is_comes_before_its_pages() {
        for (rel, is) in [
            ("p/project.json", true),
            ("g/p/project.json", true),
            ("project.json", false),
            ("p/.review/versions/1/project.json", false),
            ("g/p/assets/project.json", false),
            ("p/pages/home.html", false),
        ] {
            assert_eq!(is_project_file(rel), is, "{rel}");
        }
    }
}
