//! Projects as plain folders in the library. The disk is the only truth: nothing read from it is kept in memory.
//!
//! Everything here blocks, so the servers call it on a thread of its own. The locks keep the order of changes per project.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::sync::Mutex;

use tokio::sync::mpsc;

use crate::collate;
use crate::js;
use crate::json::{Obj, Value};
use crate::util::{
    IMAGE_TYPES, Locks, Result, app_error, at, hash, image_size, invalid, is_file, lock, lstat, make_dirs, mtime_ms, mtime_ns,
    new_id, nfc, normalize, not_found, on_disk, or_none, other, read_dir, read_json, read_text, real_path, remove_file, rename,
    resolve_inside, stat, write_atomic, write_json,
};
use crate::{log_error, object};

include!("../gen/letters.rs");

const GAP: f64 = 120.0;
const DEFAULT_WIDTH: f64 = 1440.0;
/// Kept copies per page. Copies a comment points to stay on top of these.
const MAX_PAST: usize = 100;
/// Largest picture a page may be.
const MAX_IMAGE_BYTES: usize = 40 * 1024 * 1024;
/// A project folder's logo, the first of these that exists.
const LOGOS: [&str; 4] = ["logo.svg", "logo.png", "logo.jpg", "logo.webp"];
const GROUP_FILE: &str = "folder.json";
/// Messages that a window has not taken yet. One that is further behind is cut off, and opens the stream again.
const MAX_WAITING: usize = 1000;

/// "draft", or the number of a published version.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Version {
    Draft,
    Number(f64),
}

impl Version {
    pub fn text(self) -> String {
        match self {
            Version::Draft => "draft".into(),
            Version::Number(n) => js::number(n),
        }
    }

    /// Reads "draft" or a number from 1; anything else is None.
    pub fn parse(text: &str) -> Option<Version> {
        if text == "draft" {
            return Some(Version::Draft);
        }
        let is = (1..=9).contains(&text.len()) && !text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit());
        is.then(|| text.parse().ok().map(Version::Number)).flatten()
    }

    pub fn json(self) -> Value {
        match self {
            Version::Draft => "draft".into(),
            Version::Number(n) => n.into(),
        }
    }
}

/// `board` as "" is the main board.
#[derive(Clone, Debug, Default)]
pub struct PageChanges {
    pub name: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: Option<f64>,
    pub board: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
struct PageEntry {
    name: String,
    x: f64,
    y: f64,
    width: f64,
    board: Option<String>,
}

impl PageEntry {
    fn board(&self) -> &str {
        self.board.as_deref().unwrap_or("")
    }

    fn write(&self, out: &mut Obj) {
        out.set("name", self.name.as_str());
        out.set("x", self.x);
        out.set("y", self.y);
        out.set("width", self.width);
        if let Some(board) = &self.board {
            out.set("board", board.as_str());
        }
    }

    fn json(&self) -> Value {
        let mut out = Obj::new();
        self.write(&mut out);
        out.into()
    }

    fn read(value: &Value) -> Option<PageEntry> {
        let number = |key: &str| value.get(key)?.num().filter(|n| n.is_finite());
        Some(PageEntry {
            name: value.get("name")?.str().filter(|n| !n.is_empty())?.to_owned(),
            x: number("x")?,
            y: number("y")?,
            width: number("width").filter(|w| (240.0..=10_000.0).contains(w))?,
            board: trimmed(value.get("board")),
        })
    }
}

#[derive(Clone, Debug)]
pub struct Page {
    pub id: String,
    entry: PageEntry,
    pub rev: String,
    /// For a page that is a picture instead of HTML: its file in pages/.
    pub file: Option<String>,
}

impl Page {
    pub fn name(&self) -> &str {
        &self.entry.name
    }
    pub fn width(&self) -> f64 {
        self.entry.width
    }
    pub fn board(&self) -> &str {
        self.entry.board()
    }

    /// Without `rev`, which only the window needs.
    pub fn plain(&self) -> Obj {
        let mut out = object! { "id" => self.id.as_str() };
        self.entry.write(&mut out);
        if let Some(file) = &self.file {
            out.set("file", file.as_str());
        }
        out
    }

    pub fn json(&self) -> Value {
        let mut out = object! { "id" => self.id.as_str() };
        self.entry.write(&mut out);
        out.set("rev", self.rev.as_str());
        if let Some(file) = &self.file {
            out.set("file", file.as_str());
        }
        out.into()
    }
}

pub struct Project {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub version: Version,
    pub pages: Vec<Page>,
    pub boards: Vec<String>,
    pub versions: Vec<Value>,
}

impl Project {
    pub fn json(&self) -> Value {
        object! {
            "id" => self.id.as_str(), "name" => self.name.as_str(), "folder" => self.folder.as_str(), "version" => self.version.json(),
            "pages" => self.pages.iter().map(Page::json).collect::<Vec<_>>(), "boards" => self.boards.clone(), "versions" => self.versions.clone(),
        }
        .into()
    }
}

pub struct Summary {
    pub id: String,
    pub name: String,
    pub folder: String,
    group: String,
    page_count: usize,
    open: usize,
    unread: usize,
    updated_at: String,
}

impl Summary {
    pub fn json(&self) -> Value {
        object! {
            "id" => self.id.as_str(), "name" => self.name.as_str(), "folder" => self.folder.as_str(), "group" => self.group.as_str(),
            "pageCount" => self.page_count, "openThreads" => self.open, "unreadThreads" => self.unread, "updatedAt" => self.updated_at.as_str(),
        }
        .into()
    }
}

/// A folder in the library that holds projects.
#[derive(Clone)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub logo: bool,
    logo_rev: String,
}

impl Group {
    pub fn json(&self) -> Value {
        object! { "id" => self.id.as_str(), "name" => self.name.as_str(), "logo" => self.logo, "logoRev" => self.logo_rev.as_str() }.into()
    }
}

/// A page that is a picture. `natural` is the size the file has, when it says.
pub struct ImagePage {
    pub file: String,
    pub width: f64,
    pub natural: Option<(f64, f64)>,
}

struct ProjectData {
    id: String,
    name: String,
    /// Only the order of the boards; a board exists while a page is on it.
    boards: Vec<String>,
    pages: Vec<(String, PageEntry)>,
    /// Unknown fields are kept, so a hand-edited file loses nothing.
    rest: Obj,
}

impl ProjectData {
    fn page(&self, id: &str) -> Option<&PageEntry> {
        self.pages.iter().find(|(known, _)| known == id).map(|(_, entry)| entry)
    }
    fn page_mut(&mut self, id: &str) -> Option<&mut PageEntry> {
        self.pages.iter_mut().find(|(known, _)| known == id).map(|(_, entry)| entry)
    }
    fn boards_in_use(&self) -> Vec<String> {
        boards_of(self.pages.iter().map(|(_, entry)| entry.board()), &self.boards)
    }
    fn named_boards(&self) -> Vec<String> {
        self.boards_in_use().into_iter().filter(|b| !b.is_empty()).collect()
    }
    fn find_board(&self, wanted: &str) -> Result<String> {
        let from = js::trim(wanted);
        let known = self.boards_in_use();
        let found = known.iter().find(|b| *b == from).or_else(|| known.iter().find(|b| b.to_lowercase() == from.to_lowercase()));
        found.cloned().ok_or_else(|| not_found(&format!("Board \"{wanted}\"")))
    }
}

struct Threads {
    next: f64,
    list: Vec<Value>,
}

fn trimmed(value: Option<&Value>) -> Option<String> {
    value?.str().map(js::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

pub fn is_page_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// "<time in ms>-<hash of the HTML>"
fn past_parts(id: &str) -> Option<(f64, &str)> {
    let (time, hash) = id.split_at_checked(13)?;
    let hash = hash.strip_prefix('-')?;
    let right =
        time.bytes().all(|b| b.is_ascii_digit()) && hash.len() == 12 && hash.chars().all(|c| c == '-' || crate::util::is_word(c));
    right.then(|| time.parse().ok().map(|t| (t, hash))).flatten()
}

/// The name of a page file without its extension; None for a file that is not a page.
fn stem_of(file: &str) -> Option<&str> {
    let (stem, ext) = file.rsplit_once('.')?;
    let ext = ext.to_ascii_lowercase();
    (ext == "html" || IMAGE_TYPES.contains(&ext.as_str())).then_some(stem)
}

fn is_html(file: &str) -> bool {
    file.len() >= 5 && file.as_bytes()[file.len() - 5..].eq_ignore_ascii_case(b".html")
}

fn extension(file: &str) -> &str {
    file.rsplit_once('.').map_or(file, |(_, ext)| ext)
}

fn is_letter(c: char) -> bool {
    LETTERS
        .binary_search_by(|(from, to)| {
            if *to < c as u32 {
                std::cmp::Ordering::Less
            } else if *from > c as u32 {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// A folder name made from a name people gave.
fn slug(name: &str, fallback: &str) -> String {
    let mut out = String::new();
    for c in nfc(name).to_lowercase().chars() {
        if is_letter(c) && js::lone_unit(c).is_none() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let short = js::to_utf8(&js::slice_to(out.trim_matches('-'), 60)).into_owned();
    if short.is_empty() { fallback.to_owned() } else { short }
}

/// "home copy" becomes "home-copy".
fn legal_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if crate::util::is_word(c) {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let base: String = out.trim_start_matches(['-', '_']).trim_end_matches('-').chars().take(50).collect();
    if base.is_empty() { "page".into() } else { base }
}

fn title_from(id: &str) -> String {
    let words = id.split(['-', '_']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => id.to_owned(),
    }
}

/// The place right of the last of these pages.
fn next_to<'a>(pages: impl Iterator<Item = &'a PageEntry>) -> (f64, f64) {
    let last = pages.reduce(|a, b| if a.x + a.width >= b.x + b.width { a } else { b });
    last.map_or((0.0, 0.0), |last| (last.x + last.width + GAP, last.y))
}

/// The main board first, then the others in their saved order; new ones go last.
fn boards_of<'a>(pages: impl Iterator<Item = &'a str>, order: &[String]) -> Vec<String> {
    let used: Vec<&str> = pages.collect();
    let mut out: Vec<String> = vec![];
    for board in std::iter::once("").chain(order.iter().map(String::as_str)).chain(used.iter().copied()) {
        if used.contains(&board) && !out.iter().any(|b| b == board) {
            out.push(board.to_owned());
        }
    }
    out
}

/// A page that comes to another board without a place there goes right of the last one on it.
fn change_page(data: &mut ProjectData, page_id: &str, changes: &PageChanges, is_new: bool) {
    let current = data.page(page_id).map(|e| e.board().to_owned()).unwrap_or_default();
    if let Some(board) = changes.board.as_ref().filter(|b| is_new || **b != current) {
        let (x, y) = next_to(data.pages.iter().filter(|(id, e)| id != page_id && e.board() == board).map(|(_, e)| e));
        if let Some(entry) = data.page_mut(page_id) {
            (entry.x, entry.y) = (x, y);
            entry.board = Some(board.clone()).filter(|b| !b.is_empty());
        }
        data.boards = data.named_boards();
    }
    if let Some(entry) = data.page_mut(page_id) {
        if let Some(name) = &changes.name {
            entry.name.clone_from(name);
        }
        entry.x = changes.x.unwrap_or(entry.x);
        entry.y = changes.y.unwrap_or(entry.y);
        entry.width = changes.width.unwrap_or(entry.width);
    }
}

/// A new picture page is as wide as the picture, within the widths a page may have.
fn frame_width(natural: f64) -> f64 {
    js::round(natural).clamp(240.0, 10_000.0)
}

fn read_head(path: &str) -> Result<Vec<u8>> {
    let file = fs::File::open(on_disk(path)).map_err(at("open", path))?;
    let mut head = Vec::new();
    file.take(64 * 1024).read_to_end(&mut head).map_err(at("read", path))?;
    Ok(head)
}

/// Changes whenever a file here is added, removed, replaced or edited.
fn fingerprint(path: &str, out: &mut String) -> Result<()> {
    let Some(info) = or_none(lstat(path))? else { return Ok(()) };
    if !info.is_dir() {
        use std::fmt::Write;
        use std::os::unix::fs::MetadataExt;
        let _ = write!(out, "{path}:{}:{}:{};", info.ino(), info.size(), mtime_ns(&info));
        return Ok(());
    }
    let mut names: Vec<String> =
        or_none(read_dir(path))?.unwrap_or_default().into_iter().map(|e| e.name).filter(|n| !n.starts_with('.')).collect();
    names.sort_by(|a, b| js::cmp_units(a, b));
    names.iter().try_for_each(|name| fingerprint(&format!("{path}/{name}"), out))
}

/// Copies real files and folders only: no symlinks, no hidden files.
fn copy_plain(from: &str, to: &str) -> Result<()> {
    fs::create_dir(on_disk(to)).map_err(at("mkdir", to))?;
    let Some(info) = or_none(lstat(from))?.filter(fs::Metadata::is_dir) else { return Ok(()) };
    for entry in read_dir(from)? {
        if entry.name.starts_with('.') || entry.name.contains("\\.") {
            continue;
        }
        let (from, to) = (format!("{from}/{}", entry.name), format!("{to}/{}", entry.name));
        if entry.is_dir {
            copy_plain(&from, &to)?;
        } else if entry.is_file {
            fs::copy(on_disk(&from), on_disk(&to)).map_err(at("copyfile", &from))?;
        }
    }
    fs::set_permissions(on_disk(to), info.permissions()).map_err(at("chmod", to))
}

/// A folder with everything in it, for the sample project.
pub fn copy_all(from: &str, to: &str) -> Result<()> {
    make_dirs(to)?;
    for entry in read_dir(from)? {
        let (from, to) = (format!("{from}/{}", entry.name), format!("{to}/{}", entry.name));
        if entry.is_dir {
            copy_all(&from, &to)?;
        } else {
            fs::copy(on_disk(&from), on_disk(&to)).map_err(at("copyfile", &from))?;
        }
    }
    Ok(())
}

/// Makes a folder; false when there is one already.
fn make_dir(path: &str) -> Result<bool> {
    match fs::create_dir(on_disk(path)) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(at("mkdir", path)(e)),
    }
}

/// `base`, or `base-2`, `base-3`… for the first that `is_free`.
fn first_free<T>(base: &str, mut take: impl FnMut(&str) -> Result<Option<T>>) -> Result<T> {
    let mut n = 1;
    loop {
        let name = if n == 1 { base.to_owned() } else { format!("{base}-{n}") };
        if let Some(taken) = take(&name)? {
            return Ok(taken);
        }
        n += 1;
    }
}

// ---- Comments, as they are in the file ----

fn thread_mut<'a>(data: &'a mut Threads, id: &str) -> Result<&'a mut Obj> {
    let found = data.list.iter_mut().find_map(|t| match t {
        Value::Obj(t) if t.get("id").and_then(Value::str) == Some(id) => Some(t),
        _ => None,
    });
    found.ok_or_else(|| not_found("The comment"))
}

/// What Claude does is new to the person; what the person does shows they have looked.
fn mark_for(thread: &mut Obj, author: &Value) {
    if author.get("kind").and_then(Value::str) == Some("ai") {
        thread.set("unread", true);
    } else {
        thread.remove("unread");
    }
}

fn add_reply(thread: &mut Obj, body: &str, author: &Value) -> Result<()> {
    let created_at = js::now_iso();
    let reply = object! { "id" => new_id("r"), "author" => author.clone(), "body" => body, "createdAt" => created_at.as_str() };
    let Some(Value::Arr(replies)) = thread.get_mut("replies") else { return Err(other("The comment has no list of replies.")) };
    replies.push(reply.into());
    thread.set("updatedAt", created_at);
    mark_for(thread, author);
    Ok(())
}

/// What a request changes in a comment. `seen` means the person has looked at it.
#[derive(Default)]
pub struct ThreadChanges {
    pub status: Option<String>,
    pub body: Option<String>,
    pub reply: Option<String>,
    pub seen: bool,
}

pub struct FileStore {
    pub library: String,
    locks: Locks,
    /// Where each project was last seen. Only a hint, checked on every use.
    folders: Mutex<Vec<(String, String)>>,
    /// Project folders found by the last scan.
    groups: Mutex<Vec<Group>>,
    listeners: Mutex<Vec<mpsc::Sender<String>>>,
    /// Where changes made outside the app go, by folder; see `watch`.
    outside: Mutex<Option<mpsc::UnboundedSender<String>>>,
}

type Folder = String;

impl FileStore {
    pub fn new(library: &str) -> Self {
        FileStore {
            library: normalize(library),
            locks: Locks::default(),
            folders: Mutex::default(),
            groups: Mutex::default(),
            listeners: Mutex::default(),
            outside: Mutex::default(),
        }
    }

    fn path(&self, folder: &str, name: &str) -> String {
        if name.is_empty() { format!("{}/{folder}", self.library) } else { format!("{}/{folder}/{name}", self.library) }
    }

    fn folders(&self) -> Vec<(String, Folder)> {
        lock(&self.folders).clone()
    }

    fn folder_hint(&self, id: &str) -> Option<Folder> {
        lock(&self.folders).iter().find(|(known, _)| known == id).map(|(_, folder)| folder.clone())
    }

    fn set_folder(&self, id: &str, folder: &str) {
        let mut folders = lock(&self.folders);
        match folders.iter_mut().find(|(known, _)| known == id) {
            Some(entry) => entry.1 = folder.to_owned(),
            None => folders.push((id.to_owned(), folder.to_owned())),
        }
    }

    // ---- Projects ----

    pub fn list_projects(&self) -> Result<Vec<Summary>> {
        self.scan()?;
        let mut summaries = vec![];
        for (id, folder) in self.folders() {
            match self.summary(&id, &folder) {
                Ok(summary) => summaries.push(summary),
                Err(error) => log_error!("Project folder \"{folder}\" could not be read: {}", error.message()),
            }
        }
        summaries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(summaries)
    }

    fn summary(&self, id: &str, folder: &str) -> Result<Summary> {
        let (data, pages) = self.draft(id, folder)?;
        let latest = self.versions(folder)?.last().and_then(|v| v.get("number")?.num());
        let ids: Vec<&str> = pages.iter().map(|p| p.id.as_str()).collect();
        let mut threads = self.visible_threads(folder, Version::Draft, Some(&ids))?;
        if let Some(latest) = latest {
            threads.extend(self.visible_threads(folder, Version::Number(latest), None)?);
        }
        let changed = |name: &str| stat(&self.path(folder, name)).map_or(0.0, |info| mtime_ms(&info));
        let mut updated = changed("project.json").max(changed(".review/threads.json"));
        for page in &pages {
            updated =
                updated.max(changed(&format!("pages/{}", page.file.clone().unwrap_or_else(|| format!("{}.html", page.id)))));
        }
        Ok(Summary {
            id: id.to_owned(),
            name: data.name,
            folder: folder.to_owned(),
            group: folder.split_once('/').map_or("", |(group, _)| group).to_owned(),
            page_count: pages.len(),
            open: threads.iter().filter(|t| t.get("status").and_then(Value::str) == Some("open")).count(),
            unread: threads.iter().filter(|t| t.get("unread") == Some(&Value::Bool(true))).count(),
            updated_at: js::iso(updated),
        })
    }

    /// `group` is the id of a project folder, or "" for none.
    pub fn create_project(&self, name: &str, group: &str) -> Result<Project> {
        let base = slug(name, "project");
        let id = new_id("p");
        if !group.is_empty() {
            self.must_group(group)?;
        }
        let within = if group.is_empty() { String::new() } else { format!("{group}/") };
        self.locks.run("", || {
            first_free(&format!("{within}{base}"), |folder| {
                if !make_dir(&self.path(folder, ""))? {
                    return Ok(None);
                }
                self.save_project(
                    folder,
                    &ProjectData { id: id.clone(), name: name.to_owned(), boards: vec![], pages: vec![], rest: Obj::new() },
                )?;
                for name in ["pages", "assets"] {
                    let path = self.path(folder, name);
                    fs::create_dir(on_disk(&path)).map_err(at("mkdir", &path))?;
                }
                self.set_folder(&id, folder);
                Ok(Some(()))
            })
        })?;
        self.emit_projects();
        self.get_project(&id, Version::Draft)
    }

    pub fn get_project(&self, id: &str, version: Version) -> Result<Project> {
        let folder = self.folder_of(id)?;
        let (data, pages, name) = match version {
            Version::Draft => {
                let (data, pages) = self.draft(id, &folder)?;
                (data, pages, None)
            }
            Version::Number(n) => {
                let (data, pages) = self.frozen(&folder, n)?;
                (data, pages, self.load_project(&folder)?.map(|now| now.name))
            }
        };
        Ok(Project {
            id: id.to_owned(),
            name: name.unwrap_or(data.name),
            version,
            boards: boards_of(pages.iter().map(Page::board), &data.boards),
            pages,
            versions: self.versions(&folder)?,
            folder,
        })
    }

    pub fn rename_project(&self, id: &str, name: &str) -> Result<Project> {
        self.change(id, |data, _| {
            data.name = name.to_owned();
            Ok(())
        })?;
        self.get_project(id, Version::Draft)
    }

    // ---- Pages ----

    pub fn read_page(&self, project: &str, page: &str, version: Version) -> Result<String> {
        let missing = || not_found(&format!("Page \"{page}\""));
        if !is_page_id(page) {
            return Err(missing());
        }
        if let Some(path) = self.resolve_file(project, version, &["pages", &format!("{page}.html")])? {
            return read_text(&path);
        }
        Ok(image_page_html(&self.image_page(project, version, page)?.ok_or_else(missing)?))
    }

    /// A page that is a picture: its file, the width it is shown at and the size it has. None for an HTML page.
    pub fn image_page(&self, project: &str, version: Version, page: &str) -> Result<Option<ImagePage>> {
        let found = self.get_project(project, version)?.pages.into_iter().find(|p| p.id == page);
        let Some((file, width)) = found.and_then(|p| Some((p.file.clone()?, p.width()))) else { return Ok(None) };
        let Some(path) = self.resolve_file(project, version, &["pages", &file])? else { return Ok(None) };
        let natural = image_size(&read_head(&path)?, extension(&file));
        Ok(Some(ImagePage { file, width, natural }))
    }

    /// Creates a page that is a picture, or replaces its file.
    pub fn write_file_page(&self, project: &str, page: &str, kind: &str, bytes: &[u8], changes: &PageChanges) -> Result<Page> {
        if !is_page_id(page) {
            return Err(invalid(
                "A page id may hold only English letters, digits, \"-\" and \"_\", for example \"logo\" or \"icon-search\".",
            ));
        }
        let ext = kind.to_lowercase();
        let ext = ext.strip_prefix('.').unwrap_or(&ext);
        if !IMAGE_TYPES.contains(&ext) {
            return Err(invalid(format!("A file page is one of: {}.", IMAGE_TYPES.join(", "))));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(invalid("The file is larger than 40 MB."));
        }
        let Some(natural) = image_size(bytes, ext) else {
            return Err(invalid(format!("This does not look like a {} file, or it does not say its size.", ext.to_uppercase())));
        };
        let mut id = page.to_owned();
        self.change(project, |data, folder| {
            self.own_dir(folder, &["pages"])?;
            id = self.known_id(folder, page)?;
            let file = format!("{id}.{ext}");
            if let Some(old) = self.file_of(folder, &id)? {
                if is_html(&old) {
                    return Err(invalid(format!(
                        "\"{id}\" is an HTML page. Give the file another page id, or delete that page first."
                    )));
                }
                if old != file {
                    remove_file(&self.path(folder, &format!("pages/{old}")))?;
                }
            }
            write_atomic(&self.path(folder, &format!("pages/{file}")), bytes)?;
            let is_new = data.page(&id).is_none();
            self.place(folder, data)?;
            if is_new
                && changes.width.is_none()
                && let Some(entry) = data.page_mut(&id)
            {
                entry.width = frame_width(natural.0);
            }
            change_page(data, &id, changes, is_new);
            Ok(())
        })?;
        self.page(project, &id)
    }

    /// Creates the page or replaces its HTML, always in the draft.
    pub fn write_page(&self, project: &str, page: &str, html: &str, changes: &PageChanges) -> Result<Page> {
        if !is_page_id(page) {
            return Err(invalid(
                "A page id may hold only English letters, digits, \"-\" and \"_\", for example \"home\" or \"about-us\".",
            ));
        }
        let mut id = page.to_owned();
        self.change(project, |data, folder| {
            self.own_dir(folder, &["pages"])?;
            id = self.known_id(folder, page)?;
            self.keep_past(folder, &id, Some(html))?;
            write_atomic(&self.path(folder, &format!("pages/{id}.html")), js::to_utf8(html).as_bytes())?;
            let is_new = data.page(&id).is_none();
            self.place(folder, data)?;
            change_page(data, &id, changes, is_new);
            Ok(())
        })?;
        self.page(project, &id)
    }

    /// "Home" and "home" are one file on a Mac and two on Linux. Here they are always one page.
    fn known_id(&self, folder: &str, page: &str) -> Result<String> {
        Ok(self.page_ids(folder)?.into_iter().find(|known| known.eq_ignore_ascii_case(page)).unwrap_or_else(|| page.to_owned()))
    }

    pub fn update_page(&self, project: &str, page: &str, changes: &PageChanges) -> Result<Page> {
        self.change(project, |data, folder| {
            self.place(folder, data)?;
            if data.page(page).is_none() || !self.page_ids(folder)?.iter().any(|id| id == page) {
                return Err(not_found(&format!("Page \"{page}\"")));
            }
            change_page(data, page, changes, false);
            Ok(())
        })?;
        self.page(project, page)
    }

    pub fn delete_page(&self, project: &str, page: &str) -> Result<()> {
        self.change(project, |data, folder| {
            if self.trash_page(folder, data, page)? { Ok(()) } else { Err(not_found(&format!("Page \"{page}\""))) }
        })
    }

    /// Moves a page's file to the trash with its place, and takes it out of the project. False when there is no such page.
    fn trash_page(&self, folder: &str, data: &mut ProjectData, page: &str) -> Result<bool> {
        let Some(file) = self.file_of(folder, page)? else { return Ok(false) };
        let trash = self.own_dir(folder, &[".review", "trash"])?;
        let kept = format!("{trash}/{page}-{}", js::now_iso().replace([':', '.'], "-"));
        let mut about = object! { "id" => page };
        if let Some(entry) = data.page(page) {
            entry.write(&mut about);
        }
        write_json(&format!("{kept}.json"), &about.into())?;
        let path = self.path(folder, &format!("pages/{file}"));
        rename(&path, &format!("{kept}{}", &file[page.len()..]))?;
        data.pages.retain(|(id, _)| id != page);
        Ok(true)
    }

    /// Renames a board ("" is the main board) or moves it to another place in the order, counted from 1 after the main board.
    pub fn change_board(&self, project: &str, board: &str, name: Option<&str>, position: Option<f64>) -> Result<Project> {
        self.change(project, |data, folder| {
            self.place(folder, data)?;
            let mut current = data.find_board(board)?;
            if let Some(to) = name.map(js::trim).filter(|to| *to != current) {
                if data.boards_in_use().iter().any(|b| b == to) {
                    let shown = if to.is_empty() { "main" } else { to };
                    return Err(invalid(format!(
                        "There is already a board \"{shown}\". Move pages there one by one with move_page instead."
                    )));
                }
                for (_, entry) in data.pages.iter_mut().filter(|(_, e)| e.board() == current) {
                    entry.board = Some(to.to_owned()).filter(|b| !b.is_empty());
                }
                for known in data.boards.iter_mut().filter(|b| **b == current) {
                    *known = to.to_owned();
                }
                current = to.to_owned();
            }
            let mut boards = data.named_boards();
            if let Some(position) = position {
                if current.is_empty() {
                    return Err(invalid("The main board is always first."));
                }
                boards.retain(|b| *b != current);
                let at = position.max(1.0).min(boards.len() as f64 + 1.0) as usize - 1;
                boards.insert(at, current);
            }
            data.boards = boards;
            Ok(())
        })?;
        self.get_project(project, Version::Draft)
    }

    /// Takes every page of a board out of the draft, into the trash; returns their ids.
    pub fn delete_board(&self, project: &str, board: &str) -> Result<Vec<String>> {
        let mut gone = vec![];
        self.change(project, |data, folder| {
            self.place(folder, data)?;
            let found = data.find_board(board)?;
            let on_it: Vec<String> = data.pages.iter().filter(|(_, e)| e.board() == found).map(|(id, _)| id.clone()).collect();
            for id in on_it {
                if self.trash_page(folder, data, &id)? {
                    gone.push(id);
                }
            }
            data.boards = data.named_boards();
            Ok(())
        })?;
        Ok(gone)
    }

    fn page(&self, project: &str, page: &str) -> Result<Page> {
        let found = self.get_project(project, Version::Draft)?.pages.into_iter().find(|p| p.id == page);
        found.ok_or_else(|| not_found(&format!("Page \"{page}\"")))
    }

    /// The real path of a file in pages/ or assets/, or None when it may not or cannot be served.
    pub fn resolve_file(&self, project: &str, version: Version, segments: &[&str]) -> Result<Option<String>> {
        if segments.len() < 2 || !["pages", "assets"].contains(&segments[0]) {
            return Ok(None);
        }
        let folder = self.folder_of(project)?;
        let root = match version {
            Version::Draft => self.path(&folder, ""),
            Version::Number(n) => self.path(&folder, &format!(".review/versions/{}", js::number(n))),
        };
        plain_file(resolve_inside(&root, segments)?)
    }

    // ---- Earlier states of a page ----

    /// Earlier states of a draft page that differ from now, newest first.
    pub fn list_past(&self, project: &str, page_id: &str) -> Result<Value> {
        let Project { folder, pages, versions, .. } = self.get_project(project, Version::Draft)?;
        let page = pages.iter().find(|p| p.id == page_id).ok_or_else(|| not_found(&format!("Page \"{page_id}\"")))?;
        let now = hash(&self.read_page(project, page_id, Version::Draft)?);
        let past = |id: &str, at: &str, version: Value, width: f64| {
            (at.to_owned(), object! { "id" => id, "at" => at, "version" => version, "width" => width })
        };
        let mut out = vec![];
        for id in self.past_ids(&folder, page_id)? {
            if let Some((time, _)) = past_parts(&id).filter(|(_, kept)| *kept != now) {
                out.push(past(&id, &js::iso(time), Value::Null, page.width()));
            }
        }
        for version in &versions {
            let (Some(number), Some(published)) =
                (version.get("number").and_then(Value::num), version.get("publishedAt").and_then(Value::str))
            else {
                continue;
            };
            let Some(frozen) = self.frozen(&folder, number)?.1.into_iter().find(|p| p.id == page_id) else { continue };
            let Some(path) = self.resolve_file(project, Version::Number(number), &["pages", &format!("{page_id}.html")])? else {
                continue;
            };
            if hash(&read_text(&path)?) != now {
                out.push(past(&format!("v{}", js::number(number)), published, number.into(), frozen.width()));
            }
        }
        out.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(out.into_iter().map(|(_, past)| past).collect::<Vec<_>>().into())
    }

    /// The real path of a kept copy, or None.
    pub fn resolve_past(&self, project: &str, page: &str, past: &str) -> Result<Option<String>> {
        if !is_page_id(page) || past_parts(past).is_none() {
            return Ok(None);
        }
        let folder = self.folder_of(project)?;
        plain_file(resolve_inside(&self.path(&folder, ".review/past"), &[page, &format!("{past}.html")])?)
    }

    /// Oldest first.
    fn past_ids(&self, folder: &str, page: &str) -> Result<Vec<String>> {
        let entries = or_none(read_dir(&self.path(folder, &format!(".review/past/{page}"))))?.unwrap_or_default();
        Ok(entries
            .iter()
            .filter_map(|e| e.name.strip_suffix(".html"))
            .filter(|id| past_parts(id).is_some())
            .map(str::to_owned)
            .collect())
    }

    /// Keeps a copy of the page as it is, unless `next` is the same or the last copy is. Call it with the project locked.
    fn keep_past(&self, folder: &str, page: &str, next: Option<&str>) -> Result<Option<String>> {
        let Some(path) = resolve_inside(&self.path(folder, "pages"), &[&format!("{page}.html")])? else { return Ok(None) };
        let html = read_text(&path)?;
        if next == Some(html.as_str()) {
            return Ok(None);
        }
        let ids = self.past_ids(folder, page)?;
        let now = hash(&html);
        if let Some(last) = ids.last().filter(|last| past_parts(last).is_some_and(|(_, kept)| kept == now)) {
            return Ok(Some(last.clone()));
        }
        let dir = self.own_dir(folder, &[".review", "past", page])?;
        let id = format!("{}-{now}", js::now_ms());
        write_atomic(&format!("{dir}/{id}.html"), js::to_utf8(&html).as_bytes())?;
        if ids.len() >= MAX_PAST {
            let threads = self.load_threads(folder)?.list;
            let used: HashSet<&str> = threads.iter().filter_map(|t| t.get("before")?.str()).collect();
            for old in ids.iter().filter(|id| !used.contains(id.as_str())).take(ids.len() + 1 - MAX_PAST) {
                remove_file(&format!("{dir}/{old}.html"))?;
            }
        }
        Ok(Some(id))
    }

    // ---- Comments ----

    pub fn list_threads(&self, project: &str, version: Version) -> Result<Vec<Value>> {
        self.visible_threads(&self.folder_of(project)?, version, None)
    }

    /// `input` has version, pageId, x, y, body and target, in this order.
    pub fn add_thread(&self, project: &str, version: Version, input: &Obj, author: &Value) -> Result<Value> {
        let Project { folder, pages, .. } = self.get_project(project, version)?;
        let page = input.get("pageId").and_then(Value::str).unwrap_or("");
        if !pages.iter().any(|p| p.id == page) {
            return Err(not_found(&format!("Page \"{page}\"")));
        }
        let before = match version {
            Version::Draft => self.locks.run(&folder, || self.keep_past(&folder, page, None))?,
            Version::Number(n) => Some(format!("v{}", js::number(n))),
        };
        self.change_threads(project, |data| {
            let now = js::now_iso();
            let mut thread = object! { "id" => new_id("t"), "number" => data.next };
            data.next += 1.0;
            input.iter().for_each(|(key, value)| thread.set(key, value.clone()));
            for (key, value) in [
                ("author", author.clone()),
                ("status", "open".into()),
                ("resolvedBy", Value::Null),
                ("createdAt", now.as_str().into()),
                ("updatedAt", now.as_str().into()),
                ("replies", Value::Arr(vec![])),
            ] {
                thread.set(key, value);
            }
            if let Some(before) = before {
                thread.set("before", before);
            }
            data.list.push(thread.clone().into());
            Ok(thread.into())
        })
    }

    pub fn add_reply(&self, project: &str, thread: &str, body: &str, author: &Value) -> Result<Value> {
        self.change_threads(project, |data| {
            let thread = thread_mut(data, thread)?;
            add_reply(thread, body, author)?;
            Ok(thread.clone().into())
        })
    }

    /// `reply` is added together with the change, so nobody sees one without the other.
    pub fn update_thread(&self, project: &str, thread: &str, changes: &ThreadChanges, author: &Value) -> Result<Value> {
        self.change_threads(project, |data| {
            let thread = thread_mut(data, thread)?;
            if let Some(body) = &changes.body {
                thread.set("body", body.as_str());
            }
            if let Some(reply) = &changes.reply {
                add_reply(thread, reply, author)?;
            }
            if let Some(status) = changes.status.as_deref().filter(|s| thread.get("status").and_then(Value::str) != Some(s)) {
                thread.set("status", status);
                thread.set("resolvedBy", if status == "resolved" { author.clone() } else { Value::Null });
                mark_for(thread, author);
            }
            if changes.seen {
                thread.remove("unread");
            }
            if changes.status.is_some() || changes.body.is_some() || changes.reply.is_some() {
                thread.set("updatedAt", js::now_iso());
            }
            Ok(thread.clone().into())
        })
    }

    pub fn delete_thread(&self, project: &str, thread: &str) -> Result<()> {
        self.change_threads(project, |data| {
            thread_mut(data, thread)?;
            if let Some(at) = data.list.iter().position(|t| t.get("id").and_then(Value::str) == Some(thread)) {
                data.list.remove(at);
            }
            Ok(())
        })
    }

    // ---- Versions ----

    /// Freezes the draft as the next version. `carry_open` keeps open comments on the draft.
    pub fn publish(&self, project: &str, label: &str, carry_open: bool) -> Result<Value> {
        let folder = &self.folder_of(project)?;
        let meta = self.locks.run(folder, || {
            let mut data = self.must_load(folder)?;
            let ids = self.place(folder, &mut data)?;
            if ids.is_empty() {
                return Err(invalid("There is nothing to publish yet: the project has no pages."));
            }
            let mut threads = self.load_threads(folder)?;
            let of_versions = self.versions(folder)?.into_iter().filter_map(|v| v.get("number")?.num());
            let of_threads = threads.list.iter().filter_map(|t| t.get("version")?.num());
            let number = of_threads.chain(of_versions).fold(0.0, f64::max) + 1.0;
            let version: Value = object! { "number" => number, "label" => label, "publishedAt" => js::now_iso() }.into();

            // Built next to its final place and renamed in one step, so a half-copied version never exists.
            let versions = self.own_dir(folder, &[".review", "versions"])?;
            let temp = format!("{versions}/.new");
            or_none(fs::remove_dir_all(on_disk(&temp)).map_err(at("rm", &temp)))?;
            fs::create_dir(on_disk(&temp)).map_err(at("mkdir", &temp))?;
            for name in ["pages", "assets"] {
                copy_plain(&self.path(folder, name), &format!("{temp}/{name}"))?;
            }
            let mut pages = Obj::new();
            for id in &ids {
                if let Some(entry) = data.page(id) {
                    pages.set(id, entry.json());
                }
            }
            let frozen = object! { "id" => data.id.as_str(), "name" => data.name.as_str(), "boards" => data.boards.clone(), "pages" => pages };
            write_json(&format!("{temp}/project.json"), &frozen.into())?;
            write_json(&format!("{temp}/version.json"), &version)?;
            let place = format!("{versions}/{}", js::number(number));
            rename(&temp, &place)?;

            for thread in &mut threads.list {
                let text = |key: &str| thread.get(key).and_then(Value::str).unwrap_or("");
                let belongs = text("version") == "draft" && ids.iter().any(|id| id == text("pageId"));
                if belongs
                    && (text("status") == "resolved" || !carry_open)
                    && let Value::Obj(thread) = thread
                {
                    thread.set("version", number);
                }
            }
            self.save_threads(folder, threads)?;
            Ok(version)
        })?;
        self.emit("project", Some(project));
        self.emit("threads", Some(project));
        self.emit_projects();
        Ok(meta)
    }

    fn versions(&self, folder: &str) -> Result<Vec<Value>> {
        let dir = self.path(folder, ".review/versions");
        let mut metas = vec![];
        for entry in or_none(read_dir(&dir))?.unwrap_or_default() {
            if entry.name.starts_with('0') || !entry.name.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let number: f64 = entry.name.parse().unwrap_or(f64::MAX);
            let mut meta = match read_json(&format!("{dir}/{}/version.json", entry.name)) {
                Ok(Some(Value::Obj(meta))) => meta,
                _ => continue,
            };
            meta.set("number", number);
            metas.push((number, meta));
        }
        metas.sort_by(|a, b| a.0.total_cmp(&b.0));
        Ok(metas.into_iter().map(|(_, meta)| meta.into()).collect())
    }

    // ---- Reading a project folder ----

    /// The live pages. Files without a place on the canvas yet get one, and that is saved.
    fn draft(&self, id: &str, folder: &str) -> Result<(ProjectData, Vec<Page>)> {
        self.locks.run(folder, || {
            let mut data = self.must_load(folder)?;
            if data.id != id {
                return Err(not_found("The project"));
            }
            let before = data.pages.clone();
            let ids = self.place(folder, &mut data)?;
            if data.pages != before {
                self.save_project(folder, &data)?;
            }
            let mut assets = String::new();
            fingerprint(&self.path(folder, "assets"), &mut assets)?;
            let files: HashMap<String, String> = self.files_by_id(folder)?.into_iter().collect();
            let mut pages = vec![];
            for id in ids {
                // Gone since a moment ago: the next look sees it.
                let (Some(file), Some(entry)) = (files.get(&id), data.page(&id)) else { continue };
                let mut marks = assets.clone();
                fingerprint(&self.path(folder, &format!("pages/{file}")), &mut marks)?;
                let file = Some(file.clone()).filter(|f| !is_html(f));
                pages.push(Page { entry: entry.clone(), rev: hash(&marks), file, id });
            }
            Ok((data, pages))
        })
    }

    fn frozen(&self, folder: &str, version: f64) -> Result<(ProjectData, Vec<Page>)> {
        let number = js::number(version);
        let root = format!("{folder}/.review/versions/{number}");
        let data = self.load_project(&root)?.ok_or_else(|| not_found(&format!("Version {number}")))?;
        let files: HashMap<String, String> = self.files_by_id(&root)?.into_iter().collect();
        let page = |(id, entry): &(String, PageEntry)| Page {
            id: id.clone(),
            entry: entry.clone(),
            rev: format!("v{number}"),
            file: files.get(id).filter(|f| !is_html(f)).cloned(),
        };
        let pages = data.pages.iter().map(page).collect();
        Ok((data, pages))
    }

    /// Gives every page file without an entry a place to the right of the last page. Returns the ids of the pages that exist.
    fn place(&self, folder: &str, data: &mut ProjectData) -> Result<Vec<String>> {
        let titles = self.adopt_odd_names(folder, data)?;
        let files = self.files_by_id(folder)?;
        let mut ids: Vec<String> = files.iter().map(|(id, _)| id.clone()).collect();
        ids.sort();
        let mut placed: Vec<PageEntry> = ids.iter().filter_map(|id| data.page(id).cloned()).collect();
        for id in &ids {
            if data.page(id).is_some() {
                continue;
            }
            let file = files.iter().find(|(known, _)| known == id).map_or("", |(_, file)| file);
            let natural = if is_html(file) {
                None
            } else {
                image_size(&read_head(&self.path(folder, &format!("pages/{file}")))?, extension(file))
            };
            let (x, y) = next_to(placed.iter().filter(|p| p.board.is_none()));
            let name = titles.get(id).cloned().unwrap_or_else(|| title_from(id));
            let entry = PageEntry { name, x, y, width: natural.map_or(DEFAULT_WIDTH, |n| frame_width(n.0)), board: None };
            data.pages.push((id.clone(), entry.clone()));
            placed.push(entry);
        }
        Ok(ids)
    }

    /// Page files: HTML pages and pictures.
    fn page_files(&self, folder: &str) -> Result<Vec<String>> {
        let entries = or_none(read_dir(&self.path(folder, "pages")))?.unwrap_or_default();
        let mut files: Vec<String> = entries
            .into_iter()
            .filter(|e| e.is_file && !e.name.starts_with('.') && stem_of(&e.name).is_some())
            .map(|e| e.name)
            .collect();
        files.sort_by(|a, b| js::cmp_units(a, b));
        Ok(files)
    }

    /// The file of each page. When a page has HTML and a picture, the HTML is the page.
    fn files_by_id(&self, folder: &str) -> Result<Vec<(String, String)>> {
        let mut files: Vec<(String, String)> = vec![];
        for file in self.page_files(folder)? {
            let id = stem_of(&file).unwrap_or("").to_owned();
            if !is_page_id(&id) || !extension(&file).bytes().all(|b| b.is_ascii_lowercase()) {
                continue;
            }
            // The files come in order, so those of one page are not always side by side: "a-b.html" is before "a.html".
            match files.iter_mut().find(|(known, _)| *known == id) {
                Some(known) if is_html(&file) => known.1 = file,
                Some(_) => {}
                None => files.push((id, file)),
            }
        }
        Ok(files)
    }

    fn file_of(&self, folder: &str, page: &str) -> Result<Option<String>> {
        Ok(self.files_by_id(folder)?.into_iter().find(|(id, _)| id == page).map(|(_, file)| file))
    }

    fn page_ids(&self, folder: &str) -> Result<Vec<String>> {
        let mut ids: Vec<String> = self.files_by_id(folder)?.into_iter().map(|(id, _)| id).collect();
        ids.sort();
        Ok(ids)
    }

    /// "home copy.html", made by duplicating in Finder, becomes the page "home-copy". Returns the names the files had, by page id.
    fn adopt_odd_names(&self, folder: &str, data: &ProjectData) -> Result<HashMap<String, String>> {
        let mut titles = HashMap::new();
        let files = self.page_files(folder)?;
        let stems = files.iter().filter_map(|f| stem_of(f)).chain(data.pages.iter().map(|(id, _)| id.as_str()));
        let mut taken: HashSet<String> = stems.map(str::to_lowercase).collect();
        for file in &files {
            let name = stem_of(file).unwrap_or("");
            let ext = &file[name.len()..];
            let low = ext.to_ascii_lowercase();
            if is_page_id(name) && ext == low {
                continue;
            }
            let path = self.path(folder, &format!("pages/{file}"));
            let rename = |to: &str| rename(&path, &self.path(folder, &format!("pages/{to}{low}")));
            // "logo.PNG" only needs its extension in small letters.
            if is_page_id(name) {
                rename(name)?;
                continue;
            }
            let id = first_free(&legal_name(name), |id| Ok((!taken.contains(&id.to_ascii_lowercase())).then(|| id.to_owned())))?;
            rename(&id)?;
            taken.insert(id.to_ascii_lowercase());
            titles.insert(id, name.to_owned());
        }
        Ok(titles)
    }

    fn load_project(&self, folder: &str) -> Result<Option<ProjectData>> {
        let path = self.path(folder, "project.json");
        let mut raw = match read_json(&path)? {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::Obj(raw)) => raw,
            Some(_) => return Err(other(format!("{path} does not hold a project"))),
        };
        let id = raw.remove("id").and_then(|v| v.str().filter(|id| is_page_id(id)).map(str::to_owned));
        let name = trimmed(raw.remove("name").as_ref());
        let boards = raw.remove("boards");
        let boards = boards
            .as_ref()
            .and_then(Value::arr)
            .and_then(|all| all.iter().map(|b| b.str().map(str::to_owned)).collect::<Option<Vec<_>>>());
        let pages = match raw.remove("pages") {
            Some(Value::Obj(pages)) => pages
                .iter()
                .filter(|(id, _)| is_page_id(id))
                .filter_map(|(id, v)| Some((id.to_owned(), PageEntry::read(v)?)))
                .collect(),
            _ => vec![],
        };
        raw.remove("__proto__");
        Ok(Some(ProjectData {
            id: id.unwrap_or_default(),
            name: name.unwrap_or_else(|| folder.to_owned()),
            boards: boards.unwrap_or_default(),
            pages,
            rest: raw,
        }))
    }

    fn must_load(&self, folder: &str) -> Result<ProjectData> {
        let damaged = |_| {
            let message = format!(
                "project.json in the folder \"{folder}\" is not valid, so it was left alone. Fix it or put back an older copy."
            );
            app_error(500, "damaged", message)
        };
        self.load_project(folder).map_err(damaged)?.ok_or_else(|| not_found("The project"))
    }

    fn save_project(&self, folder: &str, data: &ProjectData) -> Result<()> {
        let mut out = object! { "id" => data.id.as_str(), "name" => data.name.as_str() };
        data.rest.iter().for_each(|(key, value)| out.set(key, value.clone()));
        if !data.boards.is_empty() {
            out.set("boards", data.boards.clone());
        }
        let mut pages = Obj::new();
        data.pages.iter().for_each(|(id, entry)| pages.set(id, entry.json()));
        out.set("pages", pages);
        write_json(&self.path(folder, "project.json"), &out.into())
    }

    /// Makes a folder to write in, and refuses one that a symlink has moved out of the project.
    fn own_dir(&self, folder: &str, names: &[&str]) -> Result<String> {
        let refuse = |names: &[&str]| app_error(409, "not_a_folder", format!("\"{}\" is not a plain folder.", names.join("/")));
        let dir = self.path(folder, &names.join("/"));
        let real = format!("{}/{}", real_path(&self.path(folder, ""))?, names.join("/"));
        for i in 1..=names.len() {
            if or_none(lstat(&self.path(folder, &names[..i].join("/"))))?.is_some_and(|info| !info.is_dir()) {
                return Err(refuse(&names[..i]));
            }
        }
        make_dirs(&dir)?;
        if real_path(&dir)? == real { Ok(dir) } else { Err(refuse(names)) }
    }

    // ---- Project folders ----

    pub fn list_groups(&self) -> Result<Vec<Group>> {
        self.scan()?;
        Ok(lock(&self.groups).clone())
    }

    pub fn create_group(&self, name: &str) -> Result<Group> {
        let id = self.locks.run("", || {
            first_free(&slug(name, "folder"), |folder| {
                if !make_dir(&self.path(folder, ""))? {
                    return Ok(None);
                }
                write_json(&self.path(folder, GROUP_FILE), &object! { "name" => name }.into())?;
                Ok(Some(folder.to_owned()))
            })
        })?;
        self.emit_projects();
        self.must_group(&id)
    }

    /// The real path of a group's logo, or None.
    pub fn group_logo(&self, id: &str) -> Result<Option<String>> {
        let Some(group) = self.list_groups()?.into_iter().find(|g| g.id == id && g.logo) else { return Ok(None) };
        for name in LOGOS {
            if let Some(path) = resolve_inside(&self.path(&group.id, ""), &[name])? {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    /// Moves a project into a project folder, or out of all of them with "".
    pub fn move_project(&self, project: &str, group: &str) -> Result<Summary> {
        if !group.is_empty() {
            self.must_group(group)?;
        }
        let from = &self.folder_of(project)?;
        let (now, base) = from.rsplit_once('/').unwrap_or(("", from));
        if now != group {
            let within = if group.is_empty() { String::new() } else { format!("{group}/") };
            self.locks.run("", || {
                self.locks.run(from, || {
                    first_free(&format!("{within}{base}"), |to| {
                        if lstat(&self.path(to, "")).is_ok() {
                            return Ok(None);
                        }
                        let path = self.path(from, "");
                        rename(&path, &self.path(to, ""))?;
                        self.set_folder(project, to);
                        Ok(Some(()))
                    })
                })
            })?;
        }
        self.emit_projects();
        self.emit("project", Some(project));
        self.summary(project, &self.folder_of(project)?)
    }

    fn must_group(&self, id: &str) -> Result<Group> {
        self.list_groups()?.into_iter().find(|g| g.id == id).ok_or_else(|| not_found(&format!("The project folder \"{id}\"")))
    }

    // ---- Finding project folders ----

    /// Whether this folder is a project, by what is in it.
    pub fn is_project(&self, folder: &str) -> bool {
        stat(&self.path(folder, "project.json")).is_ok() || stat(&self.path(folder, "pages")).is_ok_and(|info| info.is_dir())
    }

    /// Runs `work` on a file, by its path in the library, while nobody else writes in its project. For sync, which
    /// knows files and not projects. Waits for a thread's turn, so not for the thread that serves the network.
    pub fn alone<T>(&self, rel: &str, work: impl FnOnce() -> T) -> T {
        let mut names = rel.splitn(3, '/');
        let top = names.next().unwrap_or_default();
        match (names.next(), names.next()) {
            // In a project folder, the project is one level down.
            (Some(inner), Some(_)) if !self.is_project(top) => self.locks.run(&format!("{top}/{inner}"), work),
            _ => self.locks.run(top, work),
        }
    }

    fn folder_of(&self, id: &str) -> Result<Folder> {
        if let Some(known) = self.folder_hint(id)
            && self.load_project(&known).is_ok_and(|data| data.is_some_and(|d| d.id == id))
        {
            return Ok(known);
        }
        self.scan()?;
        self.folder_hint(id).ok_or_else(|| not_found("The project"))
    }

    /// The project in this folder: its data, `Some(None)` for one without project.json yet, None for no project.
    fn project_in(&self, folder: &str) -> Option<Option<ProjectData>> {
        match self.load_project(folder) {
            Ok(Some(data)) => Some(Some(data)),
            Ok(None) => stat(&self.path(folder, "pages")).is_ok_and(|info| info.is_dir()).then_some(None),
            Err(_) => {
                log_error!("Skipped the folder \"{folder}\": its project.json is not valid.");
                None
            }
        }
    }

    fn dirs(&self, path: &str) -> Result<Vec<String>> {
        Ok(read_dir(path)?.into_iter().filter(|e| e.is_dir && !e.name.starts_with('.')).map(|e| e.name).collect())
    }

    /// Finds every project folder. A folder with pages/ but no id, or with a copied id, gets an id of its own.
    pub fn scan(&self) -> Result<()> {
        self.locks.run("", || {
            let mut found: Vec<(Folder, Option<ProjectData>)> = vec![];
            // A folder is a project, or a project folder: one with folder.json or with projects in it.
            let mut groups: Vec<Group> = vec![];
            for top in self.dirs(&self.library)? {
                if let Some(data) = self.project_in(&top) {
                    found.push((top, data));
                    continue;
                }
                let mut inside = vec![];
                for name in self.dirs(&self.path(&top, "")).unwrap_or_default() {
                    let folder = format!("{top}/{name}");
                    if let Some(data) = self.project_in(&folder) {
                        inside.push((folder, data));
                    }
                }
                let raw = read_json(&self.path(&top, GROUP_FILE))
                    .unwrap_or_else(|_| Some(Obj::new().into()))
                    .filter(|v| *v != Value::Null);
                if raw.is_none() && inside.is_empty() {
                    continue;
                }
                found.append(&mut inside);
                let changed = LOGOS.map(|name| stat(&self.path(&top, name)).map_or(0.0, |info| mtime_ms(&info)));
                let logo_rev = js::number(changed.into_iter().fold(0.0, f64::max));
                let name = raw.as_ref().and_then(|file| trimmed(file.get("name"))).unwrap_or_else(|| top.clone());
                groups.push(Group { id: top, name, logo: logo_rev != "0", logo_rev });
            }
            groups.sort_by(|a, b| collate::compare(&a.name, &b.name));
            *lock(&self.groups) = groups;

            // A folder that had this id before keeps it; the copy is the one that changes.
            let before: HashMap<String, Folder> = self.folders().into_iter().collect();
            let is_new = |folder: &str, data: &Option<ProjectData>| {
                !data.as_ref().is_some_and(|d| !d.id.is_empty() && before.get(&d.id).is_some_and(|f| f == folder))
            };
            found.sort_by(|a, b| is_new(&a.0, &a.1).cmp(&is_new(&b.0, &b.1)).then_with(|| collate::compare(&a.0, &b.0)));

            let mut next: Vec<(String, Folder)> = vec![];
            for (folder, data) in found {
                let own_id = |data: &Option<ProjectData>| {
                    let id = data.as_ref().map(|d| d.id.clone()).filter(|id| !id.is_empty())?;
                    (!next.iter().any(|(other, _)| *other == id)).then_some(id)
                };
                let give_one = || {
                    // Sync may have put the real project.json there since it was looked for.
                    let data = self.load_project(&folder)?;
                    if let Some(id) = own_id(&data) {
                        return Ok(id);
                    }
                    let id = new_id("p");
                    let own = match data {
                        // A copy is called after its folder.
                        Some(data) => ProjectData {
                            id: id.clone(),
                            name: if data.id.is_empty() { data.name.clone() } else { folder.clone() },
                            ..data
                        },
                        None => {
                            ProjectData { id: id.clone(), name: folder.clone(), boards: vec![], pages: vec![], rest: Obj::new() }
                        }
                    };
                    self.save_project(&folder, &own).map(|()| id)
                };
                let id = own_id(&data).map_or_else(|| self.locks.run(&folder, give_one), Ok)?;
                next.push((id, folder));
            }
            *lock(&self.folders) = next;
            Ok(())
        })
    }

    // ---- Changing things ----

    /// Reads project.json, lets `work` change it, and writes it back, with nobody else in between.
    fn change(&self, project: &str, work: impl FnOnce(&mut ProjectData, &str) -> Result<()>) -> Result<()> {
        let folder = &self.folder_of(project)?;
        self.locks.run(folder, || {
            let mut data = self.must_load(folder)?;
            work(&mut data, folder)?;
            self.save_project(folder, &data)
        })?;
        self.emit("project", Some(project));
        self.emit_projects();
        Ok(())
    }

    fn change_threads<T>(&self, project: &str, work: impl FnOnce(&mut Threads) -> Result<T>) -> Result<T> {
        let folder = &self.folder_of(project)?;
        let result = self.locks.run(folder, || {
            let mut data = self.load_threads(folder)?;
            let value = work(&mut data)?;
            self.save_threads(folder, data)?;
            Ok(value)
        })?;
        self.emit("threads", Some(project));
        self.emit_projects();
        Ok(result)
    }

    fn load_threads(&self, folder: &str) -> Result<Threads> {
        let mut raw = read_json(&self.path(folder, ".review/threads.json")).map_err(|_| {
            app_error(
                500,
                "damaged",
                format!(".review/threads.json in the folder \"{folder}\" is not valid, so it was left alone."),
            )
        })?;
        let list = match raw.as_mut().and_then(|r| if let Value::Obj(r) = r { r.remove("threads") } else { None }) {
            None | Some(Value::Null) => vec![],
            Some(Value::Arr(list)) if list.iter().all(|t| t.obj().is_some()) => list,
            Some(_) => return Err(other(format!("The comments of \"{folder}\" are not a list."))),
        };
        let saved = raw.as_ref().and_then(|r| r.get("next")?.num()).unwrap_or(1.0);
        let next = list.iter().filter_map(|t| t.get("number")?.num()).fold(saved, |next, n| next.max(n + 1.0));
        Ok(Threads { next, list })
    }

    fn save_threads(&self, folder: &str, data: Threads) -> Result<()> {
        let dir = self.own_dir(folder, &[".review"])?;
        write_json(&format!("{dir}/threads.json"), &object! { "next" => data.next, "threads" => data.list }.into())
    }

    /// Comments on a deleted page stay in the file, out of sight, and come back if the page does.
    fn visible_threads(&self, folder: &str, version: Version, known: Option<&[&str]>) -> Result<Vec<Value>> {
        let ids: Vec<String> = match (known, version) {
            (Some(ids), _) => ids.iter().map(|id| (*id).to_owned()).collect(),
            (None, Version::Draft) => self.page_ids(folder)?,
            (None, Version::Number(n)) => self.frozen(folder, n)?.1.into_iter().map(|p| p.id).collect(),
        };
        let version = version.json();
        let mut list = self.load_threads(folder)?.list;
        list.retain(|t| {
            t.get("version") == Some(&version)
                && t.get("pageId").and_then(Value::str).is_some_and(|page| ids.iter().any(|id| id == page))
        });
        Ok(list)
    }

    // ---- Events ----

    /// The events from now on, one JSON text each. It ends when the listener does not keep up.
    pub fn listen(&self) -> mpsc::Receiver<String> {
        let (sender, receiver) = mpsc::channel(MAX_WAITING);
        lock(&self.listeners).push(sender);
        receiver
    }

    fn emit(&self, kind: &str, project: Option<&str>) {
        let mut event = object! { "type" => kind };
        if let Some(project) = project {
            event.set("projectId", project);
        }
        let text = Value::Obj(event).text();
        lock(&self.listeners).retain(|sender| sender.try_send(text.clone()).is_ok());
    }

    fn emit_projects(&self) {
        self.emit("projects", None);
    }

    /// Something in the library changed outside the app: a file, by its path in the library, or one that sync wrote.
    pub fn notice_change(&self, rel: &str) {
        let mut names = rel.split('/').filter(|n| !n.is_empty());
        let Some(top) = names.next() else { return };
        // In a project folder, the project is one level down.
        let folder = match names.next() {
            Some(inner) if lock(&self.groups).iter().any(|g| g.id == top) => format!("{top}/{inner}"),
            _ => top.to_owned(),
        };
        if let Some(outside) = &*lock(&self.outside) {
            let _ = outside.send(folder);
        }
    }

    /// The system lost count of the changes: any project may be different.
    pub fn notice_everything(&self) {
        for (_, folder) in self.folders() {
            self.notice_change(&folder);
        }
    }

    /// Where `notice_change` sends the folders. The one who gets them waits until a folder is quiet, then calls `outside_change`.
    pub fn send_changes_to(&self, sender: Option<mpsc::UnboundedSender<String>>) {
        *lock(&self.outside) = sender;
    }

    pub fn outside_change(&self, folder: &str) {
        for (id, known) in self.folders() {
            if known == folder {
                self.emit("project", Some(&id));
            }
        }
        self.emit_projects();
    }

    pub fn close(&self) {
        self.send_changes_to(None);
        lock(&self.listeners).clear();
    }
}

fn plain_file(path: Option<String>) -> Result<Option<String>> {
    match path {
        Some(path) if is_file(&path)? => Ok(Some(path)),
        _ => Ok(None),
    }
}

/// The page shown for a picture: the picture as wide as the frame (never larger than it is), on a check pattern
/// where it is see-through, and a height of its own so the frame fits it.
pub fn image_page_html(ImagePage { file, width, natural }: &ImagePage) -> String {
    let shown = natural.map_or(*width, |n| width.min(n.0));
    let height = natural.map_or(900.0, |n| {
        let height = js::round(n.1 * shown / n.0);
        if height.is_nan() { height } else { height.max(40.0) }
    });
    let name: String = file.chars().filter(|c| !matches!(c, '&' | '<' | '>' | '"')).collect();
    let (width, shown, height) = (js::number(*width), js::number(shown), js::number(height));
    format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width={width}, height={height}">
<title>{name}</title>
<style>
  html, body {{ margin: 0; height: {height}px; overflow: hidden }}
  body {{ display: flex; align-items: center; justify-content: center;
    background: repeating-conic-gradient(#e9e9ec 0% 25%, #ffffff 0% 50%) 0 0 / 16px 16px }}
  img {{ display: block; width: {shown}px; height: auto }}
</style></head>
<body><img src="{}" alt="{name}" data-file="{name}"></body></html>
"#,
        js::encode_component(file)
    )
}
