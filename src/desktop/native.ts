// Octopin on a Mac without Docker: the core ships inside the app, and launchd keeps it running.
// It starts at login and again after a crash, and it stays up when the window is closed, so Claude can keep working.
// It is one small program, octopin-core. The older core, on the Node inside Electron, ships too, as a way back: this app
// uses it as long as the plist has OCTOPIN_NODE_CORE=1 (the README has the command).

import { join } from 'node:path';
import { APP_PORT, type Health, type RunResult } from './container.ts';

export const LABEL = 'partners.geek.octopin';

export interface Agent {
  label: string;
  /** The app's own program. */
  app: string;
  /** What launchd runs, outside the asar file: the core, or the app's program as plain Node with the older core. */
  program: string[];
  dataDir: string;
  logPath: string;
  /** More settings for the core. */
  env: Record<string, string>;
}

/** Where everything is for an app at `app`, for the person whose home folder is `home`. */
export function agentFor(app: string, home: string, nodeCore = false): Agent {
  const core = join(app, '../../Resources/core');
  return {
    label: LABEL,
    app,
    program: nodeCore ? [app, join(core, 'dist/core/main.js')] : [join(core, 'octopin-core')],
    // Not "Application Support/Octopin": that one is the window's, and Electron fills it with its caches.
    dataDir: join(home, 'Library/Application Support/Octopin Core'),
    logPath: join(home, 'Library/Logs/Octopin.log'),
    // Written again with every plist, so that the choice stays through updates.
    env: nodeCore ? { ELECTRON_RUN_AS_NODE: '1', OCTOPIN_NODE_CORE: '1' } : {},
  };
}

/** Whether a plist, the app's own or one that the person changed, asks for the older core. */
export const wantsNodeCore = (plist: string) => /<key>OCTOPIN_NODE_CORE<\/key>\s*<string>1<\/string>/.test(plist);

/** What the person runs in a terminal to go back to the older core. The same line is in the README. */
export const WAY_BACK = `osascript -e 'quit app "Octopin"'; /usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables:OCTOPIN_NODE_CORE string 1' ~/Library/LaunchAgents/${LABEL}.plist; sleep 2; open -a Octopin`;

export const plistPath = (agent: Pick<Agent, 'label'>, home: string) => join(home, 'Library/LaunchAgents', `${agent.label}.plist`);

/** launchd must find the app in the same place at every login: not on a disk image, nor in a build folder. */
export const isInstalled = (program: string, home: string) =>
  program.startsWith('/Applications/') || program.startsWith(`${home}/Applications/`);

const xml = (text: string) => text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
const string = (text: string) => `<string>${xml(text)}</string>`;

export function plist(agent: Agent): string {
  const env = { NODE_ENV: 'production', OCTOPIN_DATA: agent.dataDir, ...agent.env };
  // launchd gives a program 256 open files at first. Node raises that by itself, the core does not.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(agent.label)}
  <key>ProgramArguments</key>
  <array>${agent.program.map(string).join('')}</array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>${string(value)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>SoftResourceLimits</key>
  <dict><key>NumberOfFiles</key><integer>4096</integer></dict>
  <key>StandardOutPath</key>${string(agent.logPath)}
  <key>StandardErrorPath</key>${string(agent.logPath)}
</dict>
</plist>
`;
}

export type NativeResult =
  | { kind: 'ready' }
  | { kind: 'not-installed' }
  | { kind: 'port-taken'; port: number }
  /** `wayBack`: the command for the older core, when it is this one that does not start. */
  | { kind: 'start-failed'; log: string; wayBack?: string };

export interface NativeDeps {
  /** The plist this app wants, and where it goes. */
  plist: string;
  plistPath: string;
  label: string;
  uid: number;
  version: string;
  installed: boolean;
  launchctl(args: string[]): Promise<RunResult>;
  probe(): Promise<{ health: Health; version: string }>;
  busyPort(): Promise<number | null>;
  readPlist(): string;
  writePlist(): void;
  lastLog(): string;
  sleep(ms: number): Promise<void>;
  /** Called once, just before the core is started. */
  onStarting?(): void;
}

/** Unloads the core. It comes back at the next login, or when the person starts it. */
export async function stopNative(deps: Pick<NativeDeps, 'launchctl' | 'label' | 'uid' | 'sleep'>): Promise<RunResult> {
  const target = `gui/${deps.uid}/${deps.label}`;
  const loaded = async () => (await deps.launchctl(['print', target])).ok;
  if (!(await loaded())) return { ok: true, out: '', err: '' };
  const result = await deps.launchctl(['bootout', target]);
  // launchd answers before the program has ended.
  for (let i = 0; i < 40; i++) {
    if (!(await loaded())) return { ok: true, out: '', err: '' };
    await deps.sleep(250);
  }
  return { ok: false, out: '', err: result.err || 'Octopin did not stop within ten seconds.' };
}

/**
 * Makes sure this app's own core runs and answers. Safe to call at any time: a running, current one is left alone.
 * After an update, or when the app has moved, the old one is replaced.
 */
export async function bringUpNative(deps: NativeDeps): Promise<NativeResult> {
  const { launchctl, probe, sleep } = deps;
  const loaded = (await launchctl(['print', `gui/${deps.uid}/${deps.label}`])).ok;
  const current = loaded && deps.readPlist() === deps.plist;

  let now = await probe();
  // Just after login launchd may still be starting it.
  for (let i = 0; current && now.health === 'none' && i < 10; i++) {
    await sleep(500);
    now = await probe();
  }
  // An Octopin that launchd does not run was started by hand, for example in Docker; it is not ours to replace.
  if (now.health === 'ours' && (!loaded || !deps.installed || (current && now.version === deps.version))) return { kind: 'ready' };
  if (!deps.installed) return { kind: 'not-installed' };

  deps.onStarting?.();
  const stopped = await stopNative(deps);
  if (!stopped.ok) return { kind: 'start-failed', log: stopped.err };
  // Our own ports can take a moment to close.
  let busy = await deps.busyPort();
  for (let i = 0; busy !== null && i < 10; i++) {
    await sleep(500);
    busy = await deps.busyPort();
  }
  if (busy !== null) return { kind: 'port-taken', port: busy };

  deps.writePlist();
  const domain = `gui/${deps.uid}`;
  await launchctl(['enable', `${domain}/${deps.label}`]);
  let started = await launchctl(['bootstrap', domain, deps.plistPath]);
  // Right after a stop launchd can refuse for a moment.
  for (let i = 0; !started.ok && i < 5; i++) {
    await sleep(1000);
    started = await launchctl(['bootstrap', domain, deps.plistPath]);
  }
  if (!started.ok) return { kind: 'start-failed', log: started.err };

  for (let i = 0; i < 60; i++) {
    const { health } = await probe();
    if (health === 'ours') return { kind: 'ready' };
    if (health === 'other') return { kind: 'port-taken', port: APP_PORT };
    await sleep(500);
  }
  return { kind: 'start-failed', log: deps.lastLog(), ...(wantsNodeCore(deps.plist) ? {} : { wayBack: WAY_BACK }) };
}
