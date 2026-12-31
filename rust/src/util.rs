//! Errors, files that are never half written, paths that cannot lead out of a folder, and the sizes of pictures.

use std::any::Any;
use std::collections::HashMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::task::JoinSet;

use crate::js;
use crate::json::{self, Value};

/// An error, with the message for the person or the AI that made the request.
#[derive(Clone, Debug)]
pub enum Error {
    /// One of ours: a status, a code and a text that say what to do.
    App { status: u16, code: &'static str, message: String },
    /// Anything else. Only the log says more, and `gone` tells whether it was that a file is not there.
    Other { message: String, gone: bool },
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn app_error(status: u16, code: &'static str, message: impl Into<String>) -> Error {
    Error::App { status, code, message: message.into() }
}
pub fn not_found(what: &str) -> Error {
    app_error(404, "not_found", format!("{what} was not found."))
}
pub fn invalid(message: impl Into<String>) -> Error {
    app_error(400, "invalid", message)
}
pub fn other(message: impl Into<String>) -> Error {
    Error::Other { message: message.into(), gone: false }
}

impl Error {
    pub fn message(&self) -> &str {
        match self {
            Error::App { message, .. } | Error::Other { message, .. } => message,
        }
    }

    pub fn is_gone(&self) -> bool {
        matches!(self, Error::Other { gone: true, .. })
    }
}

/// The words Node has for a system error, since Claude sees them: "ENOENT: no such file or directory, open '/x'".
pub fn system_words(error: &io::Error) -> (String, String) {
    let words = match error.raw_os_error() {
        Some(libc::ENOENT) => ("ENOENT", "no such file or directory"),
        Some(libc::EACCES) => ("EACCES", "permission denied"),
        Some(libc::EPERM) => ("EPERM", "operation not permitted"),
        Some(libc::EEXIST) => ("EEXIST", "file already exists"),
        Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
        Some(libc::EISDIR) => ("EISDIR", "illegal operation on a directory"),
        Some(libc::ENOTEMPTY) => ("ENOTEMPTY", "directory not empty"),
        Some(libc::ENOSPC) => ("ENOSPC", "no space left on device"),
        Some(libc::EROFS) => ("EROFS", "read-only file system"),
        Some(libc::ELOOP) => ("ELOOP", "too many symbolic links encountered"),
        Some(libc::EMFILE) => ("EMFILE", "too many open files"),
        Some(libc::ENAMETOOLONG) => ("ENAMETOOLONG", "name too long"),
        Some(libc::EIO) => ("EIO", "i/o error"),
        _ => return ("EIO".into(), error.to_string()),
    };
    (words.0.into(), words.1.into())
}

/// Says what was tried on which file when it fails.
pub fn at<'a>(call: &'a str, path: &'a str) -> impl Fn(io::Error) -> Error + 'a {
    move |error| {
        let (code, words) = system_words(&error);
        Error::Other {
            message: format!("{code}: {words}, {call} '{path}'"),
            gone: matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory),
        }
    }
}

/// Makes "it does not exist" a None; every other failure stays one.
pub fn or_none<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_gone() => Ok(None),
        Err(error) => Err(error),
    }
}

/// A lock that outlives a panic in another thread: the data behind these is a hint or a counter, never half changed.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Writes a line. When that is not possible, a full disk or a log that is gone, the line is lost and the work goes on:
/// `println!` would end it.
pub fn say(mut to: impl Write, line: std::fmt::Arguments) {
    let _ = to.write_all(format!("{line}\n").as_bytes()).and_then(|()| to.flush());
}

/// A line in the log. Neither launchd nor a container writes the time beside it.
#[macro_export]
macro_rules! log {
    ($($part:tt)*) => { $crate::util::say(std::io::stdout(), format_args!("{} {}", $crate::js::now_iso(), format_args!($($part)*))) };
}
#[macro_export]
macro_rules! log_error {
    ($($part:tt)*) => { $crate::util::say(std::io::stderr(), format_args!("{} {}", $crate::js::now_iso(), format_args!($($part)*))) };
}

// ---- Work that goes on for as long as the core runs ----

/// How long after a fault the work starts again.
const PAUSE: Duration = Duration::from_secs(1);

/// What a panic said.
fn words_of(fault: &(dyn Any + Send)) -> &str {
    let owned = fault.downcast_ref::<String>().map(String::as_str);
    owned.or(fault.downcast_ref::<&str>().copied()).unwrap_or("no reason given")
}

fn after_fault(what: &str, fault: &(dyn Any + Send)) {
    log_error!("{what} stopped by a fault in Octopin and starts again: {}", words_of(fault));
}

/// Keeps a task alive: when a panic ends it, that is logged and the task starts again. `work` is told whether it does.
pub async fn for_life<F: Future<Output = ()> + Send + 'static>(what: &str, mut work: impl FnMut(bool) -> F) {
    let mut again = false;
    loop {
        // In a set, so that the task ends with this one.
        let mut one = JoinSet::new();
        one.spawn(work(again));
        let Some(Err(end)) = one.join_next().await else { return };
        let Ok(fault) = end.try_into_panic() else { return };
        after_fault(what, &*fault);
        again = true;
        tokio::time::sleep(PAUSE).await;
    }
}

/// The same for a thread of its own.
pub fn thread_for_life(what: &'static str, mut work: impl FnMut(bool) + Send + 'static) {
    std::thread::spawn(move || {
        let mut again = false;
        while let Err(fault) = catch_unwind(AssertUnwindSafe(|| work(again))) {
            after_fault(what, &*fault);
            again = true;
            std::thread::sleep(PAUSE);
        }
    });
}

// ---- Secrets and ids ----

/// Where random numbers come from. It stays open, so that they do not run out together with the files we may open.
static RANDOM: OnceLock<File> = OnceLock::new();

/// To be called before anything else, so that a core without random numbers does not start.
pub fn open_random() -> Result<()> {
    if RANDOM.get().is_none() {
        let _ = RANDOM.set(File::open("/dev/urandom").map_err(at("open", "/dev/urandom"))?);
    }
    Ok(())
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    let read = open_random().and_then(|()| {
        let mut source = RANDOM.get().ok_or_else(|| other("not open"))?;
        source.read_exact(&mut bytes).map_err(at("read", "/dev/urandom"))
    });
    // Never go on with tokens that can be guessed. After the start this cannot happen.
    if let Err(error) = read {
        panic!("No random numbers: {}", error.message());
    }
    bytes
}

/// A short random id that starts with a letter, so it is never mistaken for a number.
pub fn new_id(prefix: &str) -> String {
    format!("{prefix}{}", js::hex(&random::<6>()))
}

pub fn new_token() -> String {
    js::base64url(&random::<32>())
}

/// Compares two secrets without telling, through timing, how much of them matched.
pub fn same_secret(given: &str, expected: &str) -> bool {
    let (a, b) = (Sha256::digest(given.as_bytes()), Sha256::digest(expected.as_bytes()));
    a.iter().zip(b.iter()).fold(0, |all, (x, y)| std::hint::black_box(all | (x ^ y))) == 0
}

/// Twelve characters that change when the text does.
pub fn hash(text: &str) -> String {
    let mut short = js::base64url(&Sha256::digest(js::to_utf8(text).as_bytes()));
    short.truncate(12);
    short
}

// ---- Files ----

/// A path as the disk has it; see `js` for the characters that are kept in another way in here.
pub fn on_disk(path: &str) -> PathBuf {
    PathBuf::from(js::to_utf8(path).as_ref())
}

pub fn dirname(path: &str) -> &str {
    path.rsplit_once('/').map_or(".", |(dir, _)| if dir.is_empty() { "/" } else { dir })
}

pub fn basename(path: &str) -> &str {
    path.rsplit_once('/').map_or(path, |(_, name)| name)
}

/// `path.normalize`, without a "/" at the end.
pub fn normalize(path: &str) -> String {
    let mut names: Vec<&str> = vec![];
    for name in path.split('/') {
        match name {
            "" | "." => {}
            ".." if names.last().is_some_and(|n| *n != "..") => drop(names.pop()),
            ".." if path.starts_with('/') => {}
            _ => names.push(name),
        }
    }
    let joined = names.join("/");
    if path.starts_with('/') {
        format!("/{joined}")
    } else if joined.is_empty() {
        ".".into()
    } else {
        joined
    }
}

/// The name of a file that is being written. It starts with a dot, which the watcher ignores.
pub fn temp_beside(path: &str) -> String {
    format!("{}/.{}.{}.tmp", dirname(path), basename(path), js::hex(&random::<4>()))
}

pub fn create_new(path: &str, mode: u32) -> Result<File> {
    OpenOptions::new().write(true).create_new(true).mode(mode).open(on_disk(path)).map_err(at("open", path))
}

/// Puts a finished temporary file in its place, so that readers see the old file or the new one, never half of one.
pub fn put_in_place(file: File, temp: &str, path: &str) -> Result<()> {
    file.sync_all().map_err(at("fsync", temp))?;
    drop(file);
    rename(temp, path)
}

pub fn rename(from: &str, to: &str) -> Result<()> {
    fs::rename(on_disk(from), on_disk(to)).map_err(|e| {
        let (code, words) = system_words(&e);
        other(format!("{code}: {words}, rename '{from}' -> '{to}'"))
    })
}

pub fn write_atomic_mode(path: &str, data: &[u8], mode: u32) -> Result<()> {
    let temp = temp_beside(path);
    let write = || {
        let mut file = create_new(&temp, mode)?;
        file.write_all(data).map_err(at("write", &temp))?;
        put_in_place(file, &temp, path)
    };
    write().inspect_err(|_| {
        let _ = fs::remove_file(on_disk(&temp));
    })
}

pub fn write_atomic(path: &str, data: &[u8]) -> Result<()> {
    write_atomic_mode(path, data, 0o644)
}

pub fn write_json(path: &str, value: &Value) -> Result<()> {
    write_atomic(path, &to_file(value))
}

/// JSON the way our files hold it.
pub fn to_file(value: &Value) -> Vec<u8> {
    let mut text = value.pretty(2);
    text.push('\n');
    js::into_utf8(text)
}

pub fn read_bytes(path: &str) -> Result<Vec<u8>> {
    let mut file = File::open(on_disk(path)).map_err(at("open", path))?;
    let mut bytes = Vec::with_capacity(file.metadata().map_or(0, |m| m.len() as usize + 1));
    file.read_to_end(&mut bytes).map_err(|e| {
        let (code, words) = system_words(&e);
        other(format!("{code}: {words}, read"))
    })?;
    Ok(bytes)
}

pub fn utf8(bytes: Vec<u8>) -> String {
    js::keep(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

pub fn read_text(path: &str) -> Result<String> {
    read_bytes(path).map(utf8)
}

/// None when the file does not exist. Does not follow a symlink, and fails when the JSON is damaged.
pub fn read_json(path: &str) -> Result<Option<Value>> {
    let open = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(on_disk(path)).map_err(at("open", path));
    let Some(mut file) = or_none(open)? else { return Ok(None) };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(at("read", path))?;
    json::parse(&utf8(bytes)).map(Some).map_err(|_| other(format!("{path} is not valid JSON")))
}

pub fn lstat(path: &str) -> Result<Metadata> {
    fs::symlink_metadata(on_disk(path)).map_err(at("lstat", path))
}

pub fn stat(path: &str) -> Result<Metadata> {
    fs::metadata(on_disk(path)).map_err(at("stat", path))
}

pub fn is_file(path: &str) -> Result<bool> {
    stat(path).map(|info| info.is_file())
}

/// `mtimeMs`: milliseconds with a fraction.
pub fn mtime_ms(info: &Metadata) -> f64 {
    info.mtime() as f64 * 1000.0 + info.mtime_nsec() as f64 / 1e6
}

/// `mtimeNs`
pub fn mtime_ns(info: &Metadata) -> i128 {
    i128::from(info.mtime()) * 1_000_000_000 + i128::from(info.mtime_nsec())
}

pub fn real_path(path: &str) -> Result<String> {
    fs::canonicalize(on_disk(path)).map(|p| js::keep(p.to_string_lossy().into_owned())).map_err(at("realpath", path))
}

pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub is_file: bool,
}

/// What a folder holds, in the order Node gives it: by the bytes of the names.
pub fn read_dir(path: &str) -> Result<Vec<Entry>> {
    let mut entries = vec![];
    for entry in fs::read_dir(on_disk(path)).map_err(at("scandir", path))? {
        let entry = entry.map_err(at("scandir", path))?;
        let kind = entry.file_type().map_err(at("scandir", path))?;
        entries.push(Entry {
            name: js::keep(entry.file_name().to_string_lossy().into_owned()),
            is_dir: kind.is_dir(),
            is_file: kind.is_file(),
        });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

pub fn make_dirs(path: &str) -> Result<()> {
    fs::create_dir_all(on_disk(path)).map_err(at("mkdir", path))
}

/// `rm` with `force`: a file that is not there is fine.
pub fn remove_file(path: &str) -> Result<()> {
    or_none(fs::remove_file(on_disk(path)).map_err(at("rm", path))).map(|_| ())
}

fn composed(text: &str) -> std::borrow::Cow<'_, str> {
    icu_normalizer::ComposingNormalizer::new_nfc().normalize(text)
}

/// `text.normalize('NFC')`
pub fn nfc(text: &str) -> String {
    composed(text).into_owned()
}

/// The real path of `segments` below `root`, or None when it does not exist or the way there is not plain:
/// "..", hidden names, separators inside a name and symlinks are all refused.
pub fn resolve_inside(root: &str, segments: &[&str]) -> Result<Option<String>> {
    let plain = segments.iter().all(|name| !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', '\0']));
    if !plain {
        return Ok(None);
    }
    let Some(real_root) = or_none(real_path(root))? else { return Ok(None) };
    let wanted = normalize(&format!("{real_root}/{}", segments.join("/")));
    let real = or_none(real_path(&wanted))?;
    Ok(real.filter(|real| composed(real) == composed(&wanted)))
}

// ---- One at a time ----

#[derive(Default)]
struct Turns {
    /// The next number to hand out, and the one whose turn it is.
    numbers: Mutex<(u64, u64)>,
    changed: Condvar,
}

/// Runs work one at a time per key, in the order it was asked for. Not re-entrant.
#[derive(Default)]
pub struct Locks {
    keys: Mutex<HashMap<String, Arc<Turns>>>,
}

struct Turn<'a> {
    locks: &'a Locks,
    key: &'a str,
    turns: Arc<Turns>,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut keys = lock(&self.locks.keys);
        let mut numbers = lock(&self.turns.numbers);
        numbers.1 += 1;
        if numbers.0 == numbers.1 {
            keys.remove(self.key);
        }
        self.turns.changed.notify_all();
    }
}

impl Locks {
    pub fn run<T>(&self, key: &str, work: impl FnOnce() -> T) -> T {
        let (turns, mine) = {
            let mut keys = lock(&self.keys);
            let turns = keys.entry(key.to_owned()).or_default().clone();
            let mut numbers = lock(&turns.numbers);
            numbers.0 += 1;
            let mine = numbers.0 - 1;
            drop(numbers);
            (turns, mine)
        };
        let turn = Turn { locks: self, key, turns };
        let numbers = lock(&turn.turns.numbers);
        drop(turn.turns.changed.wait_while(numbers, |n| n.1 != mine));
        work()
    }
}

// ---- Pictures ----

/// File types a page can be instead of HTML: a picture, shown as it is.
pub const IMAGE_TYPES: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "svg"];

/// Width and height a picture says it has, read from its first bytes; None when it does not say.
pub fn image_size(bytes: &[u8], kind: &str) -> Option<(f64, f64)> {
    let be16 = |at: usize| Some(f64::from(u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?)));
    let le = |at: usize, count: usize| Some(bytes.get(at..at + count)?.iter().rev().fold(0u32, |n, b| n << 8 | u32::from(*b)));
    match kind.to_ascii_lowercase().as_str() {
        "png" if bytes.len() >= 24 && &bytes[12..16] == b"IHDR" => {
            let be32 = |at: usize| Some(f64::from(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?)));
            Some((be32(16)?, be32(20)?))
        }
        "gif" if bytes.len() >= 10 => Some((f64::from(le(6, 2)?), f64::from(le(8, 2)?))),
        "webp" if bytes.len() >= 30 && &bytes[8..12] == b"WEBP" => match &bytes[12..16] {
            b"VP8X" => Some((f64::from(1 + le(24, 3)?), f64::from(1 + le(27, 3)?))),
            b"VP8L" => {
                let bits = le(21, 4)?;
                Some((f64::from(1 + (bits & 0x3fff)), f64::from(1 + ((bits >> 14) & 0x3fff))))
            }
            b"VP8 " => Some((f64::from(le(26, 2)? & 0x3fff), f64::from(le(28, 2)? & 0x3fff))),
            _ => None,
        },
        "jpg" | "jpeg" => {
            let mut at = 2;
            while at + 9 < bytes.len() && bytes[at] == 0xff {
                let marker = bytes[at + 1];
                if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
                    return Some((be16(at + 7)?, be16(at + 5)?));
                }
                at += 2 + usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
            }
            None
        }
        "svg" => svg_size(&String::from_utf8_lossy(&bytes[..bytes.len().min(4096)])),
        _ => None,
    }
}

/// Goes through a text the way a simple regular expression does.
struct Scan<'a>(&'a str);

impl<'a> Scan<'a> {
    fn spaces(self) -> Self {
        Scan(self.0.trim_start_matches(js::is_space))
    }
    fn one(self, wanted: &[char]) -> Option<Self> {
        self.0.strip_prefix(wanted).map(Scan)
    }
    /// At least one of these.
    fn some(self, wanted: impl Fn(char) -> bool) -> Option<(&'a str, Self)> {
        let end = self.0.find(|c| !wanted(c)).unwrap_or(self.0.len());
        (end > 0).then(|| (&self.0[..end], Scan(&self.0[end..])))
    }
}

/// Every place where `name` is, in small or capital letters.
pub fn find_all<'a>(text: &'a str, name: &'a str) -> impl Iterator<Item = usize> + 'a {
    let (bytes, first) = (text.as_bytes(), name.as_bytes()[0]);
    (0..(bytes.len() + 1).saturating_sub(name.len())).filter(move |&at| {
        bytes[at].eq_ignore_ascii_case(&first) && bytes[at..at + name.len()].eq_ignore_ascii_case(name.as_bytes())
    })
}

pub fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn svg_size(head: &str) -> Option<(f64, f64)> {
    let tag = find_all(head, "<svg").find_map(|at| {
        let rest = &head[at + 4..];
        let ends = rest.chars().next().is_some_and(|c| !is_word(c));
        (ends).then(|| rest.find('>').map(|end| &head[at..at + 5 + end])).flatten()
    });
    let tag = tag.unwrap_or("");
    let digits = |c: char| c.is_ascii_digit() || c == '.';
    let quote = &['"', '\''][..];
    let attribute = |name: &str| {
        let value = find_all(tag, name).find_map(|at| {
            if !tag[..at].ends_with(js::is_space) {
                return None;
            }
            let (value, rest) = Scan(&tag[at + name.len()..]).spaces().one(&['='])?.spaces().one(quote)?.spaces().some(digits)?;
            let unit = rest.0.get(..2).is_some_and(|u| u.eq_ignore_ascii_case("px"));
            Scan(if unit { &rest.0[2..] } else { rest.0 }).spaces().one(quote)?;
            Some(value)
        });
        value.and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0)
    };
    let view = find_all(tag, "viewBox").find_map(|at| {
        let any = |c: char| digits(c) || c == '-';
        let gap = |c: char| js::is_space(c) || c == ',';
        let start = Scan(&tag[at + 7..]).spaces().one(&['='])?.spaces().one(quote)?.spaces();
        let rest = start.some(any)?.1.some(gap)?.1.some(any)?.1.some(gap)?.1;
        let (width, rest) = rest.some(digits)?;
        let (height, _) = rest.some(gap)?.1.some(digits)?;
        Some((width, height))
    });
    let boxed = |text: Option<&str>| text.and_then(|t| t.parse::<f64>().ok()).unwrap_or(0.0);
    let or = |own: f64, view: f64| if own == 0.0 { view } else { own };
    let width = or(attribute("width"), boxed(view.map(|v| v.0)));
    let height = or(attribute("height"), boxed(view.map(|v| v.1)));
    (width > 0.0 && height > 0.0).then(|| (js::round(width), js::round(height)))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A folder that goes away with the test.
    pub struct TempDir(pub String);
    impl TempDir {
        pub fn new() -> Self {
            let path = format!("{}/octopin-test-{}", real_path(std::env::temp_dir().to_str().unwrap()).unwrap(), new_id(""));
            fs::create_dir(&path).unwrap();
            TempDir(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_plain_paths_resolve() {
        let dir = TempDir::new();
        let root = format!("{}/root", dir.0);
        fs::create_dir_all(format!("{root}/assets")).unwrap();
        fs::write(format!("{root}/assets/ok.txt"), "x").unwrap();
        fs::write(format!("{root}/assets/.hidden"), "x").unwrap();
        fs::write(format!("{}/secret.txt", dir.0), "x").unwrap();
        std::os::unix::fs::symlink(format!("{}/secret.txt", dir.0), format!("{root}/assets/link.txt")).unwrap();
        std::os::unix::fs::symlink(&dir.0, format!("{root}/assets/folder")).unwrap();
        assert_eq!(resolve_inside(&root, &["assets", "ok.txt"]).unwrap(), Some(format!("{root}/assets/ok.txt")));
        for wrong in [
            &["assets", ".hidden"][..],
            &["assets", "link.txt"],
            &["assets", "folder", "secret.txt"],
            &["..", "secret.txt"],
            &["assets/ok.txt"],
            &["assets", ""],
            &["assets", "a\0"],
            &["nope"],
            &["assets", "..\\x"],
        ] {
            assert_eq!(resolve_inside(&root, wrong).unwrap(), None, "{wrong:?}");
        }
    }

    #[test]
    fn writes_whole_files_and_reads_no_links() {
        let dir = TempDir::new();
        let path = format!("{}/a.json", dir.0);
        write_json(&path, &json::parse(r#"{"a":[1]}"#).unwrap()).unwrap();
        assert_eq!(read_text(&path).unwrap(), "{\n  \"a\": [\n    1\n  ]\n}\n");
        std::os::unix::fs::symlink(&path, format!("{}/link.json", dir.0)).unwrap();
        assert!(read_json(&format!("{}/link.json", dir.0)).is_err());
        assert!(read_json(&format!("{}/none.json", dir.0)).unwrap().is_none());
        let failed = write_atomic(&format!("{}/none/x", dir.0), b"").unwrap_err();
        assert!(failed.message().starts_with("ENOENT: no such file or directory, open '"), "{}", failed.message());
        assert_eq!(read_dir(&dir.0).unwrap().len(), 2);
    }

    /// A log that cannot be written, as on a full disk.
    struct Full;
    impl Write for Full {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(ErrorKind::StorageFull.into())
        }
        fn flush(&mut self) -> io::Result<()> {
            Err(ErrorKind::StorageFull.into())
        }
    }

    #[test]
    fn a_log_that_cannot_be_written_stops_nothing() {
        say(Full, format_args!("lost"));
        let mut kept = vec![];
        say(&mut kept, format_args!("{} kept", 1));
        assert_eq!(kept, b"1 kept\n");
    }

    #[tokio::test(start_paused = true)]
    async fn a_fault_does_not_end_work_that_goes_on_for_life() {
        let runs = Arc::new(Mutex::new(vec![]));
        let seen = runs.clone();
        let work = for_life("A test", move |again| {
            let seen = seen.clone();
            async move {
                lock(&seen).push(again);
                assert!(lock(&seen).len() > 2, "a fault for the test");
            }
        });
        work.await;
        assert_eq!(*lock(&runs), [false, true, true]);
    }

    #[test]
    fn nor_that_of_a_thread() {
        let (sender, runs) = std::sync::mpsc::channel();
        thread_for_life("A test", move |again| {
            sender.send(again).unwrap();
            assert!(again, "a fault for the test");
        });
        assert_eq!(runs.iter().collect::<Vec<_>>(), [false, true]);
    }

    #[test]
    fn locks_keep_the_order() {
        let (locks, seen) = (Arc::new(Locks::default()), Arc::new(Mutex::new(vec![])));
        let threads: Vec<_> = (0..20)
            .map(|i| {
                let (locks, seen) = (locks.clone(), seen.clone());
                let thread = std::thread::spawn(move || {
                    locks.run("k", || {
                        std::thread::sleep(std::time::Duration::from_millis(3));
                        lock(&seen).push(i);
                    });
                });
                std::thread::sleep(std::time::Duration::from_millis(1));
                thread
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(*lock(&seen), (0..20).collect::<Vec<_>>());
        assert!(lock(&locks.keys).is_empty());
    }

    #[test]
    fn sizes_of_pictures() {
        let svg = |text: &str| image_size(text.as_bytes(), "SVG");
        assert_eq!(svg(r#"<svg xmlns="x" viewBox="0 0 24 24">"#), Some((24.0, 24.0)));
        assert_eq!(svg(r#"<?xml?><SVG width = "48.5px" height='20'>"#), Some((49.0, 20.0)));
        assert_eq!(svg(r#"<svg width="100%" height="100%" viewBox="-1,-1, 30.4 , 10">"#), Some((30.0, 10.0)));
        assert_eq!(svg(r#"<svg stroke-width="3" viewBox="0 0 1 2">"#), Some((1.0, 2.0)));
        assert_eq!(svg("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), None);
        assert_eq!(svg("<svgs width='1' height='1'>"), None);
        assert_eq!(image_size(&[0; 40], "png"), None);
        assert_eq!(image_size(b"GIF89a\x02\x01\x03\x00", "gif"), Some((258.0, 3.0)));
    }

    #[test]
    fn paths() {
        assert_eq!(["/a//b/", "/a/../b", "a/./b", "/", "../a", ""].map(normalize), ["/a/b", "/b", "a/b", "/", "../a", "."]);
        assert_eq!((dirname("/a/b"), dirname("/a"), basename("/a/b")), ("/a", "/", "b"));
    }
}
