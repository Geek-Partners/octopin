//! The core of Octopin as one small program. Settings come from the environment, the same as for the Node core.

mod app;
mod client;
mod collate;
mod config;
mod devtools;
mod http;
mod js;
mod json;
mod mcp;
mod pages;
mod schema;
mod shots;
mod start;
mod store;
mod sync;
mod util;
mod watch;

use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tokio::signal::unix::{SignalKind, signal};

use crate::shots::{BrowserShots, Limits, Shots};
use crate::start::{Options, start};
use crate::util::{Result, normalize, open_random, other, say};

/// A setting; an empty one is no setting, as in the Node core.
fn setting(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty()).map(js::keep)
}

fn port(name: &str, usual: u16) -> Result<u16> {
    setting(name).map_or(Ok(usual), |text| text.trim().parse().map_err(|_| other(format!("{name} is not a port: {text}"))))
}

/// A path as Node's `join` makes it: from the folder the program was started in, when it does not start with "/".
fn full(path: &str) -> String {
    if path.starts_with('/') {
        normalize(path)
    } else {
        normalize(&format!("{}/{path}", std::env::current_dir().unwrap_or_default().display()))
    }
}

/// The folder with dist/ui and samples in it: the package's own, or the repository's during development.
fn root() -> String {
    let program = std::env::current_exe().and_then(std::fs::canonicalize).unwrap_or_default();
    let holds = |dir: &&Path| dir.join("dist/ui").is_dir() || dir.join("samples/demo-project").is_dir();
    program.ancestors().skip(1).find(holds).unwrap_or(Path::new("/")).display().to_string()
}

fn options(shots: Option<Arc<Shots>>) -> Result<Options> {
    let home = setting("HOME").unwrap_or_else(|| "/".into());
    let root = root();
    let library = full(&setting("OCTOPIN_LIBRARY").unwrap_or_else(|| format!("{home}/Octopin")));
    let tailwind =
        [format!("{root}/dist/core/tailwind.js"), format!("{root}/node_modules/@tailwindcss/browser/dist/index.global.js")];
    Ok(Options {
        library_label: setting("OCTOPIN_LIBRARY_LABEL").or_else(|| setting("OCTOPIN_LIBRARY")).unwrap_or_else(|| library.clone()),
        library,
        data_dir: full(&setting("OCTOPIN_DATA").unwrap_or_else(|| format!("{home}/.octopin"))),
        // These two are for tests, which bring their own window and want no sample project.
        ui_dir: setting("OCTOPIN_UI").unwrap_or_else(|| format!("{root}/dist/ui")),
        sample_dir: std::env::var("OCTOPIN_SAMPLES")
            .ok()
            .or_else(|| Some(format!("{root}/samples/demo-project")))
            .filter(|s| !s.is_empty()),
        tailwind: tailwind.into_iter().find(|path| Path::new(path).exists()),
        bind: setting("OCTOPIN_BIND").unwrap_or_else(|| "127.0.0.1".into()),
        app_port: port("OCTOPIN_APP_PORT", 4860)?,
        pages_port: port("OCTOPIN_PAGES_PORT", 4861)?,
        shots,
        poll: setting("OCTOPIN_POLL").as_deref() == Some("1"),
        snapshots_dir: setting("OCTOPIN_SNAPSHOTS"),
        link_base: setting("OCTOPIN_LINK_BASE"),
    })
}

/// What takes the pictures. A test may ask for none, or for one that only says what it was asked.
fn find_shots() -> Option<Arc<Shots>> {
    match setting("OCTOPIN_TEST_SCREENSHOTS").as_deref() {
        Some("off") => None,
        Some("echo") => Some(Arc::new(Shots::Echo)),
        _ => find_browser().map(|program| Arc::new(Shots::Browser(Arc::new(BrowserShots::new(program, Limits::default()))))),
    }
}

fn find_browser() -> Option<String> {
    let places = ["/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
    setting("OCTOPIN_CHROMIUM").or_else(|| places.into_iter().find(|p| Path::new(p).exists()).map(str::to_owned))
}

async fn run() -> Result<()> {
    // Asked for before anything starts, so that no stop is missed.
    let failed = |e: std::io::Error| other(e.to_string());
    let (mut term, mut int) =
        (signal(SignalKind::terminate()).map_err(failed)?, signal(SignalKind::interrupt()).map_err(failed)?);

    let shots = find_shots();
    if matches!(shots.as_deref(), Some(Shots::Browser(_))) {
        devtools::clear_left();
    }
    let core = start(options(shots.clone())?).await?;
    log!("Octopin is running at {}", core.url);
    if shots.is_none() {
        log!("No Chrome or Chromium was found, so Claude cannot take screenshots. OCTOPIN_CHROMIUM can point to one.");
    }
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
    drop(core);
    if let Some(shots) = shots {
        shots.close().await;
    }
    Ok(())
}

/// For tests: one round of sync between OCTOPIN_LIBRARY and the server in OCTOPIN_DATA/sync.json, and what came of it.
async fn sync_once() -> Result<()> {
    let options = options(None)?;
    let settings = sync::Settings::read(&options.data_dir);
    let (Some(server), Some(token)) = (settings.server, settings.token) else { return Err(other("sync.json has no server.")) };
    let store = Arc::new(store::FileStore::new(&options.library));
    let mut client = sync::SyncClient::new(&store, &options.data_dir, &server, &token, settings.name.as_deref())?;
    client.cycle().await;
    say(std::io::stdout(), format_args!("{}", client.status.json().text()));
    Ok(())
}

/// For tests: takes pictures without a library. Reads `<number> <width> <address>` lines and answers in lines of JSON;
/// the two limits come as arguments, in milliseconds.
async fn screenshots() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let limit = |n: usize| std::env::args().nth(n).and_then(|t| t.parse().ok()).map(Duration::from_millis);
    let usual = Limits::default();
    let limits = Limits { picture: limit(2).unwrap_or(usual.picture), idle: limit(3).unwrap_or(usual.idle) };
    let program = find_browser().ok_or_else(|| other("There is no browser."))?;
    devtools::clear_left();
    let mut shots = BrowserShots::new(program, limits);
    shots.watch = Some(|running| say(std::io::stdout(), format_args!("{{\"running\":{running}}}")));
    let shots = Arc::new(shots);
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let mut parts = line.splitn(3, ' ').map(str::to_owned);
        let (Some(number), Some(width), Some(url)) =
            (parts.next().and_then(|n| n.parse::<usize>().ok()), parts.next().and_then(|w| w.parse().ok()), parts.next())
        else {
            continue;
        };
        let shots = shots.clone();
        tokio::spawn(async move {
            let (key, value) = match shots.capture(&url, width).await {
                Ok(picture) => ("picture", picture),
                Err(error) => ("error", error.message().to_owned()),
            };
            let answer = json::Value::from(object! { "number" => number, key => value }).text();
            say(std::io::stdout(), format_args!("{answer}"));
        });
    }
    shots.close().await;
    Ok(())
}

fn main() -> ExitCode {
    if let Err(error) = open_random() {
        log_error!("{}", error.message());
        return ExitCode::FAILURE;
    }
    // One thread for the network, and a few that come and go for the disk.
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(8).build();
    let runtime = match runtime {
        Ok(runtime) => runtime,
        Err(error) => {
            log_error!("{error}");
            return ExitCode::FAILURE;
        }
    };
    let done = match std::env::args().nth(1).as_deref() {
        Some("sync-once") => runtime.block_on(sync_once()),
        Some("screenshots") => runtime.block_on(screenshots()),
        Some("--version") => {
            say(std::io::stdout(), format_args!("{}", env!("CARGO_PKG_VERSION")));
            Ok(())
        }
        _ => runtime.block_on(run()),
    };
    // Work for a request that nobody waits for any more does not hold up the end.
    runtime.shutdown_timeout(Duration::from_secs(2));
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            log_error!("{}", error.message());
            ExitCode::FAILURE
        }
    }
}
