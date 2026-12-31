//! Pictures of pages, for Claude: one browser, started at the first picture and kept until none is asked for in a while;
//! one picture at a time.

use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::task::AbortHandle;
use tokio::time::timeout;

use crate::devtools::{Chrome, FONTS, Message};
use crate::js;
use crate::json::{self, Obj, Value};
use crate::util::{Error, Result, app_error, lock, other};
use crate::{log_error, object};

/// The same viewport height as on the canvas, so 100vh looks the same in both.
const VIEWPORT_HEIGHT: f64 = 900.0;
const MAX_HEIGHT: f64 = 20_000.0;
/// Claude cannot read a picture with a side over 8000 px, so a taller page is scaled down to it.
const MAX_IMAGE_SIDE: f64 = 8_000.0;
/// What a headless window has besides the page, in Playwright's count.
const WINDOW_TOP: f64 = 87.0;
/// The name of our own world in every frame: it sees the page, and the page's scripts do not see it.
const WORLD: &str = "octopin";

pub struct Limits {
    pub picture: Duration,
    /// An idle browser holds some 400 MB, so it is closed after this. The next picture starts a new one.
    pub idle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { picture: Duration::from_secs(15), idle: Duration::from_secs(5 * 60) }
    }
}

pub enum Shots {
    Browser(Arc<BrowserShots>),
    /// For tests: a "picture" that says what was asked for.
    Echo,
}

impl Shots {
    /// A PNG in base64.
    pub async fn capture(&self, url: &str, width: f64) -> Result<String> {
        match self {
            Shots::Echo => Ok(js::base64(format!("{} {url}", js::number(width)).as_bytes())),
            Shots::Browser(browser) => browser.capture(url, width).await,
        }
    }

    pub async fn close(&self) {
        if let Shots::Browser(browser) = self {
            browser.close().await;
        }
    }
}

pub struct BrowserShots {
    program: String,
    limits: Limits,
    /// Whoever holds it is the one who takes a picture. It is given in the order it was asked for.
    chrome: tokio::sync::Mutex<Option<Chrome>>,
    /// Counts the pictures, so that the wait after one ends when there was another.
    count: AtomicU64,
    working: Mutex<Vec<AbortHandle>>,
    /// Told whether a browser is open; for tests.
    pub watch: Option<fn(bool)>,
}

impl BrowserShots {
    pub fn new(program: String, limits: Limits) -> BrowserShots {
        BrowserShots {
            program,
            limits,
            chrome: tokio::sync::Mutex::new(None),
            count: AtomicU64::new(0),
            working: Mutex::default(),
            watch: None,
        }
    }

    /// It goes on when nobody waits for it any more: half a conversation with the browser is of no use to the next picture.
    pub async fn capture(self: &Arc<Self>, url: &str, width: f64) -> Result<String> {
        let (shots, url) = (self.clone(), url.to_owned());
        let task = tokio::spawn(async move { shots.take_turn(&url, width).await });
        {
            let mut working = lock(&self.working);
            working.retain(|t| !t.is_finished());
            working.push(task.abort_handle());
        }
        task.await.unwrap_or_else(|_| Err(other("The picture was given up.")))
    }

    fn tell(&self, running: bool) {
        if let Some(watch) = self.watch {
            watch(running);
        }
    }

    async fn take_turn(self: &Arc<Self>, url: &str, width: f64) -> Result<String> {
        let mut turn = self.chrome.lock().await;
        self.count.fetch_add(1, SeqCst);
        if turn.as_mut().is_some_and(|c| !c.is_running()) {
            *turn = None;
        }
        let chrome = match &mut *turn {
            Some(chrome) => chrome,
            none => none.insert(Chrome::launch(&self.program).await.map_err(|error| {
                log_error!("The screenshot browser did not start: {}", error.message());
                app_error(502, "screenshot_failed", "The browser for screenshots did not start. Octopin's log has the details.")
            })?),
        };
        self.tell(true);
        let result = timeout(self.limits.picture, draw(chrome, url, width)).await.unwrap_or_else(|_| {
            let seconds = js::number(self.limits.picture.as_millis() as f64 / 1000.0);
            Err(app_error(
                504,
                "timeout",
                format!("The page took more than {seconds} seconds to draw. A script in it may never finish."),
            ))
        });
        if result.is_err() {
            // A page that hangs takes its browser with it; the next picture gets a fresh one.
            *turn = None;
            self.tell(false);
        }
        drop(turn);
        tokio::spawn(self.clone().rest(self.count.load(SeqCst)));
        result.map_err(|error| {
            let Error::Other { message, .. } = &error else { return error };
            log_error!("Screenshot: {}", message.replace(url, "the page"));
            app_error(502, "screenshot_failed", "The browser could not draw the page. Try again.")
        })
    }

    /// Closes the browser when no picture was asked for in a while.
    async fn rest(self: Arc<Self>, count: u64) {
        tokio::time::sleep(self.limits.idle).await;
        let mut turn = self.chrome.lock().await;
        if self.count.load(SeqCst) == count && turn.take().is_some() {
            self.tell(false);
        }
    }

    pub async fn close(&self) {
        lock(&self.working).drain(..).for_each(|task| task.abort());
        self.count.fetch_add(1, SeqCst);
        if self.chrome.lock().await.take().is_some() {
            self.tell(false);
        }
    }
}

/// What the browser has told about the page we draw.
#[derive(Default)]
struct Seen {
    session: String,
    frame: String,
    /// Our world in each frame: the session, the number of the world, and the frame.
    worlds: Vec<(String, f64, String)>,
    url: String,
    /// The document that is shown now.
    loader: String,
    loaded: bool,
    /// How many times the page lost everything that ran in it, because another one took its place.
    emptied: usize,
    /// From here on that is a failure, whatever we are waiting for. Chrome may never answer about a page that is gone.
    settled: bool,
    /// The status of each document that was asked for.
    answers: Vec<(String, f64)>,
    crashed: bool,
    /// Frames and workers that wait for us, and questions a page asks.
    waiting: Vec<(String, bool)>,
    dialogs: Vec<String>,
}

impl Seen {
    fn note(&mut self, message: &Message) {
        let session = message.session();
        let main = session == self.session;
        match message.method() {
            "Runtime.executionContextCreated" if message.text(&["context", "name"]) == WORLD => {
                let id = message.get(&["context", "id"]).and_then(Value::num).unwrap_or(0.0);
                self.worlds.push((session.to_owned(), id, message.text(&["context", "auxData", "frameId"]).to_owned()));
            }
            "Runtime.executionContextDestroyed" => {
                let id = message.get(&["executionContextId"]).and_then(Value::num);
                self.worlds.retain(|(s, i, _)| s != session || Some(*i) != id);
            }
            "Runtime.executionContextsCleared" => {
                self.worlds.retain(|(s, ..)| s != session);
                self.emptied += usize::from(main);
            }
            "Target.attachedToTarget" => {
                self.waiting.push((message.text(&["sessionId"]).to_owned(), message.text(&["targetInfo", "type"]) == "iframe"));
            }
            "Target.detachedFromTarget" => {
                let gone = message.text(&["sessionId"]);
                self.worlds.retain(|(s, ..)| s != gone);
            }
            "Page.javascriptDialogOpening" => self.dialogs.push(session.to_owned()),
            "Page.frameNavigated" if main && message.text(&["frame", "id"]) == self.frame => {
                self.url = format!("{}{}", message.text(&["frame", "url"]), message.text(&["frame", "urlFragment"]));
                self.loader = message.text(&["frame", "loaderId"]).to_owned();
                self.loaded = false;
            }
            "Page.navigatedWithinDocument" if main && message.text(&["frameId"]) == self.frame => {
                self.url = message.text(&["url"]).to_owned()
            }
            "Page.lifecycleEvent" if main && message.text(&["frameId"]) == self.frame && message.text(&["name"]) == "load" => {
                self.loaded = self.loaded || message.text(&["loaderId"]) == self.loader;
            }
            "Network.responseReceived" if main && message.text(&["type"]) == "Document" => {
                let status = message.get(&["response", "status"]).and_then(Value::num).unwrap_or(0.0);
                self.answers.push((message.text(&["loaderId"]).to_owned(), status));
            }
            "Inspector.targetCrashed" if main => self.crashed = true,
            _ => {}
        }
    }
}

struct Tab<'a> {
    chrome: &'a mut Chrome,
    seen: Seen,
}

impl Tab<'_> {
    async fn call(&mut self, method: &str, params: Obj) -> Result<Value> {
        let session = self.seen.session.clone();
        self.call_in(&session, method, params).await
    }

    async fn call_in(&mut self, session: &str, method: &str, params: Obj) -> Result<Value> {
        self.call_while(session, method, params, |_| true).await
    }

    /// Gives up when it is not of use any more: Chrome may never answer for a script whose page is gone.
    async fn call_while(&mut self, session: &str, method: &str, params: Obj, useful: impl Fn(&Seen) -> bool) -> Result<Value> {
        self.help().await?;
        let id = self.chrome.post(session, method, params).await?;
        loop {
            let message = self.chrome.event().await?;
            if let Some(answer) = message.answer(id, method) {
                return answer;
            }
            self.look(&message).await?;
            if !useful(&self.seen) {
                return Err(other(format!("{method}: another page took the place of this one.")));
            }
        }
    }

    async fn look(&mut self, message: &Message) -> Result<()> {
        self.seen.note(message);
        self.help().await?;
        if self.seen.crashed {
            return Err(other("The page crashed."));
        }
        if self.seen.settled && self.seen.emptied > 0 {
            return Err(other("Another page took the place of this one."));
        }
        Ok(())
    }

    /// Lets new frames and workers go on, and closes the questions a page asks.
    async fn help(&mut self) -> Result<()> {
        for (session, is_frame) in std::mem::take(&mut self.seen.waiting) {
            if is_frame {
                self.prepare_frame(&session).await?;
            }
            self.chrome.post(&session, "Runtime.runIfWaitingForDebugger", Obj::new()).await?;
        }
        for session in std::mem::take(&mut self.seen.dialogs) {
            self.chrome.post(&session, "Page.handleJavaScriptDialog", object! { "accept" => false }).await?;
        }
        Ok(())
    }

    /// Asks for what we need to know of a frame, and for a world of our own in it.
    async fn prepare_frame(&mut self, session: &str) -> Result<()> {
        let attach = object! { "autoAttach" => true, "waitForDebuggerOnStart" => true, "flatten" => true };
        for (method, params) in [
            ("Page.enable", Obj::new()),
            ("Page.setLifecycleEventsEnabled", object! { "enabled" => true }),
            ("Runtime.enable", Obj::new()),
            ("Page.addScriptToEvaluateOnNewDocument", object! { "source" => "", "worldName" => WORLD }),
            ("Network.enable", Obj::new()),
            ("Target.setAutoAttach", attach),
            ("Emulation.setFocusEmulationEnabled", object! { "enabled" => true }),
        ] {
            self.chrome.post(session, method, params).await?;
        }
        Ok(())
    }

    /// Runs JavaScript in the page, or in our own world of a frame, and waits for what it promises.
    async fn run(&mut self, script: &str, world: Option<(String, f64)>) -> Result<Value> {
        let mut params =
            object! { "expression" => script, "awaitPromise" => true, "returnByValue" => true, "userGesture" => true };
        if let Some((_, id)) = &world {
            params.set("contextId", *id);
        }
        let session = world.as_ref().map_or(self.seen.session.clone(), |(session, _)| session.clone());
        let emptied = self.seen.emptied;
        let useful = |seen: &Seen| match &world {
            Some((session, id)) => seen.worlds.iter().any(|(s, i, _)| s == session && i == id),
            None => seen.emptied == emptied,
        };
        let mut answer = match self.call_while(&session, "Runtime.evaluate", params, useful).await? {
            Value::Obj(answer) => answer,
            _ => Obj::new(),
        };
        if let Some(problem) = answer.get("exceptionDetails") {
            let about = problem.get("exception").and_then(|e| e.get("description")?.str()).unwrap_or("a script failed");
            return Err(other(about.to_owned()));
        }
        let value = answer.remove("result").and_then(|r| r.get("value").cloned());
        Ok(value.unwrap_or(Value::Null))
    }

    async fn number(&mut self, script: &str) -> Result<f64> {
        Ok(self.run(script, None).await?.num().unwrap_or(0.0))
    }

    /// Waits until what was seen is enough.
    async fn until(&mut self, enough: impl Fn(&Seen) -> bool) -> Result<()> {
        while !enough(&self.seen) {
            let message = self.chrome.event().await?;
            self.look(&message).await?;
        }
        Ok(())
    }

    async fn picture(&mut self, params: Obj) -> Result<String> {
        let (session, method) = (self.seen.session.clone(), "Page.captureScreenshot");
        let id = self.chrome.post(&session, method, params).await?;
        loop {
            match self.chrome.event_or_picture(id).await? {
                Ok(picture) => return Ok(picture),
                Err(message) => match message.answer(id, method) {
                    Some(answer) => return answer.and(Err(other(format!("{method}: there is no picture")))),
                    None => self.look(&message).await?,
                },
            }
        }
    }

    /// `page.screenshot` with `animations: 'disabled'`.
    async fn still_picture(&mut self, width: f64, height: Option<f64>) -> Result<String> {
        for (session, id, _) in self.seen.worlds.clone() {
            // A frame that went away in the meantime needs none of this.
            let _ = self.run(HOLD_STILL, Some((session, id))).await;
        }
        let main = |seen: &Seen| {
            seen.worlds.iter().find(|(s, _, f)| *s == seen.session && *f == seen.frame).map(|(s, i, _)| (s.clone(), *i))
        };
        let world = main(&self.seen);
        let _ = self.run("document.fonts.ready.then(() => 0)", world.clone()).await;
        let size = if let Some(height) = height {
            object! { "width" => width, "height" => height }.into()
        } else {
            self.run(FULL_SIZE, world).await?
        };
        let side = |name: &str| size.get(name).and_then(Value::num).unwrap_or(0.0);
        let (wide, high) = (side("width"), side("height"));
        self.call("Page.getLayoutMetrics", Obj::new()).await?;
        let clip = object! { "x" => 0.0, "y" => 0.0, "width" => wide, "height" => high, "scale" => 1.0 };
        let beyond = height.is_none() && (wide > width || high > VIEWPORT_HEIGHT);
        self.picture(object! { "format" => "png", "clip" => clip, "captureBeyondViewport" => beyond }).await
    }
}

/// Draws the page in a context of its own, which is like a new private window.
async fn draw(chrome: &mut Chrome, url: &str, width: f64) -> Result<String> {
    let text = |value: &Value, name: &str| value.get(name).and_then(Value::str).unwrap_or("").to_owned();
    let mut tab = Tab { chrome, seen: Seen::default() };
    let made = tab.call_in("", "Target.createBrowserContext", object! { "disposeOnDetach" => true }).await?;
    let context = text(&made, "browserContextId");
    tab.call_in("", "Browser.setDownloadBehavior", object! { "behavior" => "deny", "browserContextId" => context.as_str() })
        .await?;
    let made = tab
        .call_in("", "Target.createTarget", object! { "url" => "about:blank", "browserContextId" => context.as_str() })
        .await?;
    let target = text(&made, "targetId");
    let made = tab.call_in("", "Target.attachToTarget", object! { "targetId" => target.as_str(), "flatten" => true }).await?;
    tab.seen.session = text(&made, "sessionId");
    tab.seen.frame = target; // The main frame has the name of its target.

    let session = tab.seen.session.clone();
    let window = tab.call("Browser.getWindowForTarget", Obj::new()).await?;
    tab.prepare_frame(&session).await?;
    let bounds = object! { "width" => width, "height" => VIEWPORT_HEIGHT + WINDOW_TOP };
    let window_id = window.get("windowId").cloned().unwrap_or(Value::Null);
    tab.call("Browser.setWindowBounds", object! { "windowId" => window_id, "bounds" => bounds }).await?;
    let screen = object! {
        "mobile" => false, "width" => width, "height" => VIEWPORT_HEIGHT, "screenWidth" => width, "screenHeight" => VIEWPORT_HEIGHT,
        "deviceScaleFactor" => 1.0, "screenOrientation" => object! { "angle" => 0.0, "type" => "landscapePrimary" },
    };
    tab.call("Emulation.setDeviceMetricsOverride", screen).await?;
    if cfg!(target_os = "macos")
        && let Ok(Value::Obj(fonts)) = json::parse(FONTS)
    {
        tab.call("Page.setFontFamilies", fonts).await?;
    }
    let feature = |name: &str, value: &str| Value::from(object! { "name" => name, "value" => value });
    let features = vec![
        feature("prefers-color-scheme", "light"),
        feature("prefers-reduced-motion", "no-preference"),
        feature("forced-colors", "none"),
        feature("prefers-contrast", "no-preference"),
    ];
    tab.call("Emulation.setEmulatedMedia", object! { "media" => "", "features" => features }).await?;
    tab.call("Page.addScriptToEvaluateOnNewDocument", object! { "source" => NO_SERVICE_WORKERS, "runImmediately" => true })
        .await?;

    let picture = visit(&mut tab, url, width).await?;
    tab.call_in("", "Target.disposeBrowserContext", object! { "browserContextId" => context }).await?;
    Ok(picture)
}

async fn visit(tab: &mut Tab<'_>, url: &str, width: f64) -> Result<String> {
    let asked = object! { "url" => url, "frameId" => tab.seen.frame.as_str(), "referrerPolicy" => "unsafeUrl" };
    let going = tab.call("Page.navigate", asked).await?;
    if let Some(problem) = going.get("errorText").and_then(Value::str) {
        return Err(other(format!("{problem} at {url}")));
    }
    let loader = going.get("loaderId").and_then(Value::str).unwrap_or("").to_owned();
    tab.until(|seen| {
        seen.answers.iter().any(|(l, _)| *l == loader)
            && (seen.loader == loader || seen.url != "about:blank" && !seen.url.is_empty())
    })
    .await?;
    if !tab.seen.answers.iter().any(|(l, status)| *l == loader && (200.0..300.0).contains(status)) {
        return Err(app_error(404, "not_found", "The page was not found."));
    }
    // Offline, or with a slow image: a picture without it is worth more than no picture.
    let _ = timeout(Duration::from_secs(6), tab.until(|seen| seen.loaded)).await;

    // Tailwind writes its CSS a moment after the page has loaded.
    let _ = timeout(Duration::from_secs(4), tab.run(TAILWIND_IS_DONE, None)).await;

    // A page that sends the browser elsewhere as soon as it has loaded gets the time to do so, as it does with Node.
    let _ = timeout(Duration::from_millis(10), tab.until(|_| false)).await;
    (tab.seen.emptied, tab.seen.settled) = (0, true);

    // Scroll through once, so that images and effects that wait to be seen are there.
    tab.run(&format!("({SCROLL_THROUGH})({MAX_HEIGHT})"), None).await?;

    // A page can send the browser elsewhere; a picture of that is not a picture of the page.
    if tab.seen.url != url {
        return Err(app_error(422, "left_page", "The page moved itself to another address, so there is nothing to show."));
    }

    // A page that says how tall it is (see ownHeight in bridge.ts) is drawn at that height, as on the canvas.
    let own = tab.number(OWN_HEIGHT).await?;
    if own != 0.0 && own < VIEWPORT_HEIGHT {
        return tab.still_picture(width, Some(own)).await;
    }
    let full = if own == 0.0 { tab.number("document.documentElement.scrollHeight").await? } else { own };
    let height = full.min(MAX_HEIGHT);
    if height <= MAX_IMAGE_SIDE && width <= MAX_IMAGE_SIDE && own == 0.0 {
        return tab.still_picture(width, None).await;
    }
    let clip = object! { "x" => 0.0, "y" => 0.0, "width" => width, "height" => height, "scale" => (MAX_IMAGE_SIDE / width.max(height)).min(1.0) };
    tab.picture(object! { "format" => "png", "captureBeyondViewport" => true, "clip" => clip }).await
}

// ---- What runs in the page ----

const NO_SERVICE_WORKERS: &str = "if (self.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => { console.warn('Service Worker registration blocked by Octopin'); };";

const TAILWIND_IS_DONE: &str = r#"new Promise((done) => {
  const look = () => {
    const ready = !document.querySelector('script[src$="/_dr/tailwind.js"]')
      || [...document.querySelectorAll('style:not([type])')].some((style) => style.textContent?.includes('tailwindcss v'));
    if (ready) done(); else requestAnimationFrame(look);
  };
  look();
})"#;

const SCROLL_THROUGH: &str = r"async (max) => {
  const { scrollingElement } = document;
  for (let y = 0; scrollingElement && y < Math.min(scrollingElement.scrollHeight, max); y += innerHeight) {
    scrollTo({ top: y, behavior: 'instant' });
    await new Promise((done) => setTimeout(done, 40));
  }
  scrollTo({ top: 0, behavior: 'instant' });
  const images = [...document.images].filter((image) => !image.complete).map((image) => new Promise((done) => {
    image.addEventListener('load', done);
    image.addEventListener('error', done);
  }));
  await Promise.race([Promise.all([document.fonts.ready, ...images]), new Promise((done) => setTimeout(done, 2_000))]);
}";

const OWN_HEIGHT: &str = r#"Number(/(?:^|[\s,;])height\s*=\s*(\d+)/i
  .exec(document.querySelector('meta[name="viewport" i]')?.getAttribute('content') ?? '')?.[1] ?? 0)"#;

/// Hides the caret and brings every animation to its end, or back to its start when it has none, as Playwright does.
const HOLD_STILL: &str = r"(() => {
  const roots = [];
  const collect = (root) => {
    roots.push(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    do {
      const node = walker.currentNode;
      if (node instanceof Element && node.shadowRoot) collect(node.shadowRoot);
    } while (walker.nextNode());
  };
  collect(document);
  const stopped = new Set();
  for (const root of roots) {
    root.querySelectorAll('input,textarea,[contenteditable]').forEach((element) => element.style.setProperty('caret-color', 'transparent', 'important'));
  }
  for (const root of roots) {
    const stop = () => {
      for (const animation of root.getAnimations()) {
        if (!animation.effect || animation.playbackRate === 0 || stopped.has(animation)) continue;
        if (typeof ScrollTimeline !== 'undefined' && animation.timeline instanceof ScrollTimeline) continue;
        try {
          if (Number.isFinite(animation.effect.getComputedTiming().endTime)) animation.finish();
          else { animation.cancel(); stopped.add(animation); }
        } catch {}
      }
    };
    stop();
    root.addEventListener('transitionrun', stop);
    root.addEventListener('animationstart', stop);
  }
})()";

const FULL_SIZE: &str = r"(() => {
  const { body, documentElement: root } = document;
  const most = (side) => Math.max(...['scroll', 'offset', 'client'].flatMap((kind) => [body?.[kind + side] ?? 0, root[kind + side] ?? 0]));
  return { width: most('Width'), height: most('Height') };
})()";
