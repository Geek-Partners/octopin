// The desktop app: one window on the Octopin core. On a Mac the core is inside this app and launchd runs it;
// on Linux it runs in Docker. The window has no logic of its own; closing it leaves the core running,
// so Claude can keep working.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from 'electron';
import { APP_URL, bringUp, CONTAINER, type Docker } from './container.ts';
import { busyPort, dockerAt, findBinary, health, sleep, thisHost, thisMac } from './host.ts';
import { bringUpNative, stopNative } from './native.ts';
import { actionOf, renderStatus, type Status } from './status.ts';
import { isApp, isPage, isWeb, MIN_SIZE, savedSize } from './window.ts';

const isMac = process.platform === 'darwin';
// For checks that must not put a window on the screen.
const hidden = process.env.OCTOPIN_DESKTOP_HIDDEN === '1';
const sizeFile = () => join(app.getPath('userData'), 'window.json');

let win: BrowserWindow | null = null;
let busy = false;

function show(status: Status) {
  const html = renderStatus(status);
  // Rejects when a newer page replaces this one while it loads, which is fine.
  win?.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
}

/** Runs one task at a time, so a second click on a button does nothing. */
async function once(task: () => Promise<void>) {
  if (busy) return;
  busy = true;
  try {
    await task();
  } catch (error) {
    show({ kind: 'start-failed', log: String(error) });
  } finally {
    busy = false;
  }
}

function docker(): Docker | null {
  const binary = findBinary('docker');
  return binary ? dockerAt(binary) : null;
}

const mac = () => thisMac(app.getPath('exe'), app.getVersion());
const onStarting = () => show({ kind: 'starting' });

async function start(): Promise<Status | { kind: 'ready' }> {
  if (isMac) return bringUpNative({ ...mac(), onStarting });
  if ((await health()) === 'ours') return { kind: 'ready' };
  const cli = docker();
  if (!cli) return { kind: 'docker-missing' };
  return bringUp({ docker: cli, host: thisHost(), health, busyPort, sleep, onStarting });
}

async function open() {
  show({ kind: 'checking' });
  const result = await start();
  if (result.kind !== 'ready') return show(result);
  await win?.loadURL(APP_URL).catch(() => {}); // did-fail-load tells the person
}

async function stop() {
  const result = isMac ? await stopNative(mac()) : await docker()?.(['stop', CONTAINER], 30_000);
  // Docker says "No such container" when there was nothing to stop.
  if (result && !result.ok && !/no such container/i.test(result.err)) {
    return show({ kind: 'start-failed', log: `Could not stop Octopin.\n${result.err}` });
  }
  show({ kind: 'stopped' });
}

function createWindow() {
  let saved = '';
  try {
    saved = readFileSync(sizeFile(), 'utf8');
  } catch {
    // First run.
  }
  win = new BrowserWindow({
    ...savedSize(saved),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: !hidden,
    title: 'Octopin',
    backgroundColor: '#0c0c0d',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const page = win.webContents;

  page.setWindowOpenHandler(({ url }) => {
    if (isWeb(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  page.on('will-frame-navigate', (event) => {
    const { url, isMainFrame } = event;
    if (isMainFrame ? isApp(url) : isPage(url)) return;
    event.preventDefault();
    if (!isMainFrame) return;
    const action = page.getURL().startsWith('data:') ? actionOf(url) : null;
    if (action === 'retry') void once(open);
    else if (action === 'get-docker') void shell.openExternal('https://docs.docker.com/get-started/get-docker/');
    else if (isWeb(url)) void shell.openExternal(url);
  });
  page.on('did-fail-load', (_event, code, _text, url, isMainFrame) => {
    const replacedByAnotherLoad = code === -3;
    if (isMainFrame && !replacedByAnotherLoad && isApp(url)) show({ kind: 'lost' });
  });
  // The only thing the app's page may ask the system for is to copy text, for "Connect Claude".
  const allowed = (permission: string, url: string) => permission === 'clipboard-sanitized-write' && isApp(url);
  page.session.setPermissionRequestHandler((_page, permission, answer, details) =>
    answer(allowed(permission, details.requestingUrl)),
  );
  page.session.setPermissionCheckHandler((_page, permission, origin) => allowed(permission, origin));

  win.on('close', () => {
    const { width, height } = win!.getNormalBounds();
    try {
      writeFileSync(sizeFile(), JSON.stringify({ width, height }));
    } catch {
      // The next window opens at its usual size.
    }
  });
  win.on('closed', () => (win = null));
}

/** Closes the open project's tab, or the window when no project is open. */
async function closeTab(): Promise<void> {
  const unhandled = await win?.webContents
    .executeJavaScript("window.dispatchEvent(new Event('close-tab', { cancelable: true }))")
    .catch(() => true);
  if (unhandled) win?.close();
}

/** No zoom items: Cmd/Ctrl with + and - belong to the canvas. */
function menu(): Menu {
  const stopItem: MenuItemConstructorOptions = { label: 'Stop Octopin', click: () => void once(stop) };
  const closeItem: MenuItemConstructorOptions = { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => void closeTab() };
  const separator: MenuItemConstructorOptions = { type: 'separator' };
  return Menu.buildFromTemplate([
    ...(isMac
      ? [{
          label: 'Octopin',
          submenu: [
            { role: 'about' }, separator, stopItem, separator,
            { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, separator, { role: 'quit' },
          ],
        }, { label: 'File', submenu: [closeItem] }] satisfies MenuItemConstructorOptions[]
      : [{ label: 'File', submenu: [closeItem, separator, stopItem, separator, { role: 'quit' }] }] satisfies MenuItemConstructorOptions[]),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' } as const])],
    },
    // Not the standard one: its Close has the key that closes a tab here.
    { role: 'window', submenu: [{ role: 'minimize' }, ...(isMac ? [{ role: 'zoom' }, { role: 'front' }] as const : [])] },
  ]);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (hidden) app.dock?.hide();
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(() => {
    Menu.setApplicationMenu(menu());
    createWindow();
    void once(open);
  });
}
