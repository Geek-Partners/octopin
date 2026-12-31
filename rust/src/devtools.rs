//! A headless Chrome, and the DevTools protocol to talk to it through a pipe. The switches and the settings of a page
//! are those of Playwright 1.66, which the Node core uses, so that both cores draw the same picture.

use std::os::unix::fs::DirBuilderExt;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use crate::js;
use crate::json::{self, Obj, Value};
use crate::util::{Result, at, new_id, other, utf8};
use crate::{log_error, object};

const START_LIMIT: Duration = Duration::from_secs(30);

const SWITCHES: &str = "--disable-field-trial-config --disable-background-networking --disable-background-timer-throttling \
--disable-backgrounding-occluded-windows --disable-back-forward-cache --disable-breakpad --disable-component-extensions-with-background-pages \
--disable-component-update --no-default-browser-check --disable-default-apps --disable-dev-shm-usage --disable-edgeupdater --disable-extensions \
--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,\
MediaRouter,PaintHolding,SuppressFullscreenFromUnfocusedView,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,\
TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,\
msEdgeUpdateLaunchServicesPreferredVersion --enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies \
--allow-pre-commit-input --disable-hang-monitor --disable-ipc-flooding-protection --disable-popup-blocking --disable-prompt-on-repost \
--disable-renderer-backgrounding --disable-updater-scheduler --force-color-profile=srgb --metrics-recording-only \
--optimization-guide-performance-class=8 --no-first-run --password-store=basic --use-mock-keychain --no-service-autorun \
--disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings --enable-unsafe-swiftshader \
--edge-skip-compat-layer-relaunch --disable-stack-profiler --disable-infobars --disable-sync --do-not-de-elevate --headless --hide-scrollbars \
--mute-audio --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";

/// The browser takes its commands from file 3 and answers on file 4. The shell puts our two pipes there.
const LAUNCH: &str = r#"exec "$0" "$@" 3<&0 4>&1 </dev/null >/dev/null 2>/dev/null"#;

/// The start of a profile's name. The number of the core that made it follows, and something random.
const PROFILE: &str = "octopin-chrome-";

fn temp_dir() -> String {
    std::env::temp_dir().display().to_string().trim_end_matches('/').to_owned()
}

/// A process that has just ended may still write a file, hence more than one try.
fn remove_profile(path: &str) {
    for _ in 0..20 {
        match std::fs::remove_dir_all(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => std::thread::sleep(Duration::from_millis(25)),
            _ => return,
        }
    }
}

fn kill(who: &str) {
    let _ = std::process::Command::new("/bin/kill").args(["-KILL", "--", who]).stderr(Stdio::null()).status();
}

/// The core that made a profile, by the profile's name.
fn owner(profile: &str) -> Option<u32> {
    profile.strip_prefix(PROFILE)?.split_once('-')?.0.parse().ok()
}

/// Ends the browsers, and removes the profiles, that a core left behind when it was killed. One that was busy with a page
/// does not notice that its pipe has closed. Only what carries the name of a profile of ours counts, and only when the
/// core in that name runs no more. To be called before this core opens a browser of its own.
pub fn clear_left() {
    let dir = temp_dir();
    let names = std::fs::read_dir(&dir).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok());
    let mut profiles: Vec<String> = names.filter(|name| owner(name).is_some()).collect();
    if profiles.is_empty() {
        return;
    }
    let Ok(said) = std::process::Command::new("/bin/ps").args(["-axww", "-o", "pid=,command="]).output() else { return };
    let said = utf8(said.stdout);
    let running: Vec<(u32, &str)> = said
        .lines()
        .filter_map(|line| line.trim_start().split_once(' '))
        .filter_map(|(id, command)| Some((id.parse().ok()?, command)))
        .collect();
    let program = std::env::current_exe().ok().and_then(|p| Some(p.file_name()?.to_str()?.to_owned())).unwrap_or_default();
    profiles.retain(|profile| {
        let alive = |(id, command): &(u32, &str)| Some(*id) == owner(profile) && command.contains(&program);
        // This one has none yet: a profile with its number is from an earlier process that had the same.
        owner(profile) == Some(std::process::id()) || !running.iter().any(alive)
    });
    for profile in &profiles {
        let switch = format!(" --user-data-dir={dir}/{profile}");
        for (id, command) in &running {
            let after = command.split_once(&switch).map(|(_, after)| after);
            if !after.is_some_and(|after| after.is_empty() || after.starts_with(' ')) {
                continue;
            }
            if command.contains(" --remote-debugging-pipe") {
                kill(&format!("-{id}")); // The browser itself, which has a process group of its own.
            } else if command.contains(" --type=") {
                kill(&id.to_string());
            }
        }
        remove_profile(&format!("{dir}/{profile}"));
    }
    if !profiles.is_empty() {
        log_error!("Removed what {} browser(s) for screenshots left behind.", profiles.len());
    }
}

/// A running browser with a profile of its own. Both are gone when this is dropped. When the core is killed nothing drops
/// it: an idle browser then stops because the pipe closes, a busy one stays until the next start; see `clear_left`.
pub struct Chrome {
    child: Child,
    to: ChildStdin,
    from: ChildStdout,
    profile: String,
    last_id: u64,
    /// What was read and not looked at yet; the first `searched` bytes hold no end of a message.
    buffer: Vec<u8>,
    searched: usize,
}

impl Drop for Chrome {
    fn drop(&mut self) {
        // The whole group: a page that hangs keeps its own process busy.
        if let Some(group) = self.child.id() {
            kill(&format!("-{group}"));
        }
        let _ = self.child.start_kill();
        remove_profile(&self.profile);
    }
}

/// An answer or an event.
pub struct Message(Obj);

impl Message {
    pub fn method(&self) -> &str {
        self.0.get("method").and_then(Value::str).unwrap_or("")
    }
    pub fn session(&self) -> &str {
        self.0.get("sessionId").and_then(Value::str).unwrap_or("")
    }
    /// The answer to the command with this id; None when this is something else.
    pub fn answer(&self, id: u64, method: &str) -> Option<Result<Value>> {
        if self.0.get("id").and_then(Value::num) != Some(id as f64) {
            return None;
        }
        Some(match self.0.get("error") {
            Some(error) => Err(other(format!("{method}: {}", error.get("message").and_then(Value::str).unwrap_or("it failed")))),
            None => Ok(self.0.get("result").cloned().unwrap_or(Value::Null)),
        })
    }
    /// Something in the parameters, by the names that lead to it.
    pub fn get(&self, path: &[&str]) -> Option<&Value> {
        path.iter().try_fold(self.0.get("params")?, |value, name| value.get(name))
    }
    pub fn text(&self, path: &[&str]) -> &str {
        self.get(path).and_then(Value::str).unwrap_or("")
    }
}

impl Chrome {
    pub async fn launch(program: &str) -> Result<Chrome> {
        let profile = format!("{}/{}", temp_dir(), new_id(&format!("{PROFILE}{}-", std::process::id())));
        std::fs::DirBuilder::new().mode(0o700).create(&profile).map_err(at("mkdir", &profile))?;
        let mut command = Command::new("/bin/sh");
        command.args(["-c", LAUNCH, program]).args(SWITCHES.split_whitespace());
        if cfg!(not(target_os = "macos")) {
            // In a container Chromium's own sandbox cannot start: it needs rights the container gives up on purpose.
            command.arg("--no-sandbox");
        }
        command.args([&format!("--user-data-dir={profile}"), "--remote-debugging-pipe", "--no-startup-window"]);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0).kill_on_drop(true);
        let clean = |error| {
            let _ = std::fs::remove_dir_all(&profile);
            error
        };
        let mut child = command.spawn().map_err(at("spawn", program)).map_err(clean)?;
        let (Some(to), Some(from)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(clean(other("The browser has no pipes.")));
        };
        let mut chrome = Chrome { child, to, from, profile, last_id: 0, buffer: vec![], searched: 0 };
        let hello = async {
            let id = chrome.post("", "Browser.getVersion", Obj::new()).await?;
            chrome.event().await?.answer(id, "Browser.getVersion").unwrap_or(Ok(Value::Null))
        };
        tokio::time::timeout(START_LIMIT, hello)
            .await
            .unwrap_or_else(|_| Err(other("It took more than 30 seconds to start.")))?;
        Ok(chrome)
    }

    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Sends a command without waiting for its answer; the answer's id. `session` is a page, or "" for the browser itself.
    pub async fn post(&mut self, session: &str, method: &str, params: Obj) -> Result<u64> {
        self.last_id += 1;
        let mut message = object! { "id" => self.last_id as usize, "method" => method, "params" => params };
        if !session.is_empty() {
            message.set("sessionId", session);
        }
        let mut bytes = js::into_utf8(Value::from(message).text());
        bytes.push(0);
        self.to.write_all(&bytes).await.map_err(|_| other("The browser is gone."))?;
        Ok(self.last_id)
    }

    /// The next message, as it came. Nothing is lost when the wait for it is given up.
    async fn next(&mut self) -> Result<Vec<u8>> {
        loop {
            if let Some(end) = self.buffer[self.searched..].iter().position(|b| *b == 0) {
                let rest = self.buffer.split_off(self.searched + end + 1);
                let mut message = std::mem::replace(&mut self.buffer, rest);
                message.pop();
                self.searched = 0;
                return Ok(message);
            }
            self.searched = self.buffer.len();
            self.buffer.reserve(64 * 1024);
            if self.from.read_buf(&mut self.buffer).await.map_err(|_| other("The browser is gone."))? == 0 {
                return Err(other("The browser closed."));
            }
        }
    }

    /// Waits for one message; an answer to `post` counts as one too.
    pub async fn event(&mut self) -> Result<Message> {
        read(self.next().await?)
    }

    /// The same, but the answer to the `Page.captureScreenshot` with this number comes as only the picture, in base64.
    /// It is cut out of the message as it is, since it can be large.
    pub async fn event_or_picture(&mut self, id: u64) -> Result<std::result::Result<String, Message>> {
        let start = format!("{{\"id\":{id},\"result\":{{\"data\":\"");
        let mut message = self.next().await?;
        if !message.starts_with(start.as_bytes()) {
            return read(message).map(Err);
        }
        message.drain(..start.len());
        let end = message.iter().position(|b| *b == b'"').ok_or_else(|| other("The picture has no end."))?;
        message.truncate(end);
        Ok(Ok(utf8(message)))
    }
}

fn read(message: Vec<u8>) -> Result<Message> {
    match json::parse(&utf8(message)) {
        Ok(Value::Obj(message)) => Ok(Message(message)),
        _ => Err(other("The browser said something that is not JSON.")),
    }
}

/// The fonts a page gets when it names none, on a Mac. Playwright sets them because a headless Chrome has others.
pub const FONTS: &str = r#"{"fontFamilies":{"standard":"Times","fixed":"Courier","serif":"Times","sansSerif":"Helvetica","cursive":"Apple Chancery","fantasy":"Papyrus"},"forScripts":[{"script":"jpan","fontFamilies":{"standard":"Hiragino Kaku Gothic ProN","fixed":"Osaka-Mono","serif":"Hiragino Mincho ProN","sansSerif":"Hiragino Kaku Gothic ProN"}},{"script":"hang","fontFamilies":{"standard":"Apple SD Gothic Neo","serif":"AppleMyungjo","sansSerif":"Apple SD Gothic Neo"}},{"script":"hans","fontFamilies":{"standard":",PingFang SC,STHeiti","serif":"Songti SC","sansSerif":",PingFang SC,STHeiti","cursive":"Kaiti SC"}},{"script":"hant","fontFamilies":{"standard":",PingFang TC,Heiti TC","serif":"Songti TC","sansSerif":",PingFang TC,Heiti TC","cursive":"Kaiti TC"}}]}"#;
