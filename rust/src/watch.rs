//! Sees changes made in the library outside the app, and tells the store.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until};

use crate::js;
use crate::store::FileStore;
use crate::util::{for_life, lstat, mtime_ns, read_dir, thread_for_life};

/// A folder counts as changed once it has been quiet for this long.
const QUIET: Duration = Duration::from_millis(50);
const POLL_EVERY: Duration = Duration::from_millis(400);

/// Hidden files, files that an editor is writing, and packages.
fn is_ignored(rel: &str) -> bool {
    rel.split('/').any(|name| name.starts_with('.') || name.ends_with('~') || name == "node_modules")
}

pub struct Watcher {
    stopped: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    events: Option<fsevent::FsEvent>,
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.stopped.store(true, Relaxed);
        #[cfg(target_os = "macos")]
        if let Some(events) = &mut self.events {
            events.shutdown_observe();
        }
    }
}

/// `poll` is for Docker mounts, where file events are not reliable. It is also the only way outside macOS.
pub fn watch(store: &Arc<FileStore>, poll: bool) -> Watcher {
    let (sender, receiver) = mpsc::unbounded_channel();
    store.send_changes_to(Some(sender));
    let (waiting, for_store) = (Arc::new(tokio::sync::Mutex::new(receiver)), store.clone());
    let work = move |again| {
        if again {
            for_store.notice_everything();
        }
        settle(for_store.clone(), waiting.clone())
    };
    tokio::spawn(for_life("Watching the library", work));
    let stopped = Arc::new(AtomicBool::new(false));
    #[cfg(target_os = "macos")]
    if !poll {
        return Watcher { stopped, events: file_events(store) };
    }
    let _ = poll;
    let (store, flag) = (store.clone(), stopped.clone());
    thread_for_life("Watching the library", move |again| {
        if again {
            store.notice_everything();
        }
        look_again_and_again(&store, &flag);
    });
    Watcher {
        stopped,
        #[cfg(target_os = "macos")]
        events: None,
    }
}

async fn settle(store: Arc<FileStore>, changes: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<String>>>) {
    let mut changes = changes.lock().await;
    let mut waiting: HashMap<String, Instant> = HashMap::new();
    loop {
        let first = waiting.values().min().copied();
        tokio::select! {
            change = changes.recv() => match change {
                Some(folder) => drop(waiting.insert(folder, Instant::now() + QUIET)),
                None => return,
            },
            () = sleep_until(first.unwrap_or_else(Instant::now)), if first.is_some() => {
                let now = Instant::now();
                let due: Vec<String> = waiting.iter().filter(|(_, at)| **at <= now).map(|(folder, _)| folder.clone()).collect();
                for folder in due {
                    waiting.remove(&folder);
                    store.outside_change(&folder);
                }
            }
        }
    }
}

/// Publishing copies files as clones, and macOS then calls the original renamed too. A file that really got its name just
/// now has a new change time.
#[cfg(target_os = "macos")]
fn is_only_copied(path: &str) -> bool {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    lstat(path).is_ok_and(|info| std::os::unix::fs::MetadataExt::ctime(&info).unsigned_abs() + 2 < now)
}

#[cfg(target_os = "macos")]
fn file_events(store: &Arc<FileStore>) -> Option<fsevent::FsEvent> {
    use fsevent::StreamFlags as Flags;
    let library = crate::util::real_path(&store.library).ok()?;
    let (sender, receiver) = std::sync::mpsc::channel::<fsevent::Event>();
    let mut events = fsevent::FsEvent::new(vec![library.clone()]);
    if let Err(error) = events.observe_async(sender) {
        crate::log_error!("Watching the library: {error}");
        return None;
    }
    let store = store.clone();
    thread_for_life("Watching the library", move |again| {
        if again {
            store.notice_everything();
        }
        let real = Flags::ITEM_CREATED | Flags::ITEM_REMOVED | Flags::ITEM_RENAMED | Flags::ITEM_MODIFIED | Flags::INODE_META_MOD;
        for event in &receiver {
            if event.flag.contains(Flags::MUST_SCAN_SUBDIRS) {
                store.notice_everything();
                continue;
            }
            // Labels, and marks that other programs leave on a file, are no change to it.
            let path = js::keep(event.path);
            let Some(rel) = path.strip_prefix(&library).filter(|_| event.flag.intersects(real)) else { continue };
            let rel = rel.trim_matches('/');
            let source = event.flag.contains(Flags::ITEM_CLONED | Flags::ITEM_RENAMED) && is_only_copied(&path);
            if !rel.is_empty() && !is_ignored(rel) && !source {
                store.notice_change(rel);
            }
        }
    });
    Some(events)
}

type Seen = HashMap<String, (bool, u64, i128)>;

fn look(dir: &str, prefix: &str, seen: &mut Seen) {
    for entry in read_dir(dir).unwrap_or_default() {
        if is_ignored(&entry.name) {
            continue;
        }
        let (path, rel) = (format!("{dir}/{}", entry.name), format!("{prefix}{}", entry.name));
        if let Ok(info) = lstat(&path) {
            // A folder's own time changes with every hidden file in it.
            seen.insert(rel.clone(), if entry.is_dir { (true, 0, 0) } else { (false, info.len(), mtime_ns(&info)) });
        }
        if entry.is_dir {
            look(&path, &format!("{rel}/"), seen);
        }
    }
}

fn look_again_and_again(store: &FileStore, stopped: &AtomicBool) {
    let mut before = Seen::new();
    look(&store.library, "", &mut before);
    while !stopped.load(Relaxed) {
        std::thread::sleep(POLL_EVERY);
        let mut now = Seen::with_capacity(before.len());
        look(&store.library, "", &mut now);
        now.iter().filter(|(rel, info)| before.get(*rel) != Some(info)).for_each(|(rel, _)| store.notice_change(rel));
        before.keys().filter(|rel| !now.contains_key(*rel)).for_each(|rel| store.notice_change(rel));
        before = now;
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::util::tests::TempDir;

    async fn changes(poll: bool) {
        let dir = TempDir::new();
        fs::create_dir_all(format!("{}/p/pages", dir.0)).unwrap();
        let store = Arc::new(FileStore::new(&dir.0));
        store.scan().unwrap();
        let watcher = watch(&store, poll);
        tokio::time::sleep(Duration::from_millis(700)).await;
        let mut events = store.listen();
        fs::write(format!("{}/p/pages/.home.html.tmp", dir.0), "x").unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(events.try_recv().is_err());
        fs::write(format!("{}/p/pages/home.html", dir.0), "x").unwrap();
        let first = tokio::time::timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
        assert!(first.starts_with(r#"{"type":"project","projectId":"p"#), "{first}");
        assert_eq!(events.recv().await.unwrap(), r#"{"type":"projects"}"#);
        drop(watcher);
        store.close();
    }

    #[tokio::test]
    async fn a_file_dropped_in_is_an_event_and_a_hidden_one_is_not() {
        changes(false).await;
    }

    #[tokio::test]
    async fn also_by_looking_again_and_again() {
        changes(true).await;
    }
}
