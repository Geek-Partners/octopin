//! Puts the parts together: the library, its two servers, sync and the snapshots.

use std::sync::Arc;

use tokio::task::AbortHandle;

use crate::app::App;
use crate::client::Address;
use crate::config::Config;
use crate::http::{Server, bind, serve};
use crate::log_error;
use crate::mcp::{Links, Mcp};
use crate::pages::Pages;
use crate::shots::Shots;
use crate::store::{FileStore, copy_all};
use crate::sync::{Scanner, Serve, Settings, SyncClient, snapshots};
use crate::util::{Result, for_life, make_dirs, read_dir};
use crate::watch::{Watcher, watch};

pub struct Options {
    pub library: String,
    /// The library's path as the person knows it, which in a container is not `library`.
    pub library_label: String,
    pub data_dir: String,
    pub ui_dir: String,
    /// Tailwind's own script, for pages that use it.
    pub tailwind: Option<String>,
    pub bind: String,
    pub app_port: u16,
    pub pages_port: u16,
    pub shots: Option<Arc<Shots>>,
    /// Copied into the library on the very first start, if the library is empty.
    pub sample_dir: Option<String>,
    /// Look for outside changes on a timer instead of waiting for file events.
    pub poll: bool,
    /// On a server: where the daily snapshots of the library go.
    pub snapshots_dir: Option<String>,
    /// Where people open this Octopin, for Claude's links to a frame, when it is not http://127.0.0.1:<app_port>.
    pub link_base: Option<String>,
}

/// The address in Claude's links: this computer's own Octopin. With a copy on a home server there is a second link to it,
/// which opens on any device on the private network.
fn link_bases(app_port: u16, server: Option<&str>, name: Option<&str>, link_base: Option<&str>) -> Result<Links> {
    if let Some(base) = link_base {
        return Ok(Links { main: base.trim_end_matches('/').to_owned(), server: None });
    }
    let mut server = server.map(Address::parse).transpose()?;
    let is_name = |name: &&str| !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if let (Some(address), Some(name)) = (&mut server, name.filter(is_name)) {
        address.host = name.to_lowercase();
    }
    Ok(Links { main: format!("http://127.0.0.1:{app_port}"), server: server.map(|s| s.origin()) })
}

/// Everything stops when this is dropped.
pub struct Core {
    pub url: String,
    store: Arc<FileStore>,
    tasks: Vec<AbortHandle>,
    _servers: [Server; 2],
    _watcher: Watcher,
}

impl Drop for Core {
    fn drop(&mut self) {
        self.tasks.iter().for_each(AbortHandle::abort);
        self.store.close();
    }
}

fn open_library(options: &Options) -> Result<(Arc<Config>, Arc<FileStore>)> {
    make_dirs(&options.library)?;
    let config = Config::open(&options.data_dir)?;
    if !config.started() {
        let is_empty = read_dir(&options.library)?.iter().all(|e| e.name.starts_with('.'));
        if let Some(sample) = options.sample_dir.as_ref().filter(|_| is_empty)
            && let Err(error) = copy_all(sample, &format!("{}/demo-project", options.library))
        {
            log_error!("The sample project was not copied: {}", error.message());
        }
        config.set_started()?;
    }
    let store = Arc::new(FileStore::new(&options.library));
    store.scan()?;
    Ok((Arc::new(config), store))
}

pub async fn start(options: Options) -> Result<Core> {
    let (config, store) = open_library(&options)?;
    let watcher = watch(&store, options.poll);
    let sync = Settings::read(&options.data_dir);
    let mut tasks = vec![];
    let client = match (&sync.server, &sync.token) {
        (Some(server), Some(token)) => Some(SyncClient::new(&store, &options.data_dir, server, token, sync.name.as_deref())?),
        _ => None,
    };
    if let (Some(_), Some(folder)) = (&sync.serve_token, options.snapshots_dir) {
        let library = store.library.clone();
        let work = move |_| snapshots(library.clone(), folder.clone());
        tasks.push(tokio::spawn(for_life("The daily snapshot", work)).abort_handle());
    }

    let (listener, address) = bind(&options.bind, options.pages_port).await?;
    let pages_port = address.port();
    let pages = Pages {
        store: store.clone(),
        page_key: config.page_key.clone(),
        tag: env!("CARGO_PKG_VERSION"),
        tailwind: options.tailwind,
    };
    let pages = serve(listener, address, Arc::new(pages));

    let (listener, address) = bind(&options.bind, options.app_port).await?;
    let mcp = Mcp {
        store: store.clone(),
        library_label: options.library_label.clone(),
        shots: options.shots,
        links: link_bases(options.app_port, sync.server.as_deref(), sync.name.as_deref(), options.link_base.as_deref())?,
        pages: format!("http://127.0.0.1:{pages_port}/{}", config.page_key),
    };
    let app = App {
        store: store.clone(),
        config,
        ui_dir: options.ui_dir,
        library_label: options.library_label,
        pages_port,
        mcp: Arc::new(mcp),
        sync_status: client.as_ref().map(|c| c.status.clone()),
        sync_serve: sync.serve_token.map(|token| Arc::new(Serve { scanner: Scanner::new(&store), token })),
    };
    let app = serve(listener, address, Arc::new(app));
    if let Some(client) = client {
        let work = move |again| {
            if again {
                client.status.fail("error", "Sync stopped by a fault in Octopin. It starts again.");
            }
            client.again().run()
        };
        tasks.push(tokio::spawn(for_life("Sync", work)).abort_handle());
    }
    Ok(Core { url: format!("http://127.0.0.1:{}", app.port), store, tasks, _servers: [pages, app], _watcher: watcher })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_go_to_this_computer_and_to_the_home_server() {
        let links = |main: &str, server: Option<&str>| Links { main: main.into(), server: server.map(str::to_owned) };
        let main = "http://127.0.0.1:4860";
        let server = Some("http://192.0.2.10:4860");
        assert_eq!(link_bases(4860, None, None, None).unwrap(), links(main, None));
        assert_eq!(link_bases(4860, server, Some("homeserver"), None).unwrap(), links(main, Some("http://homeserver:4860")));
        assert_eq!(link_bases(4860, server, None, None).unwrap(), links(main, server));
        assert_eq!(link_bases(4860, server, Some("My server"), None).unwrap(), links(main, server));
        assert_eq!(link_bases(4860, None, None, Some("http://homeserver:4860/")).unwrap(), links("http://homeserver:4860", None));
    }
}
