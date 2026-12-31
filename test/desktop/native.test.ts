import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Health, RunResult } from '../../src/desktop/container.ts';
import { thisMac } from '../../src/desktop/host.ts';
import { agentFor, bringUpNative, isInstalled, plist, plistPath, stopNative, WAY_BACK, wantsNodeCore, type NativeDeps } from '../../src/desktop/native.ts';

const ok: RunResult = { ok: true, out: '', err: '' };
const no = (err = ''): RunResult => ({ ok: false, out: '', err });

/** A launchd with one program in it, and a core that answers once it is loaded. */
function fake(start: { loaded: boolean; health?: Health; version?: string; saved?: string }, more: Partial<NativeDeps> = {}) {
  let { loaded, saved = 'new', health = loaded ? 'ours' : 'none', version = '2' } = start;
  const calls: string[] = [];
  const deps: NativeDeps = {
    plist: 'new', plistPath: '/p.plist', label: 'x', uid: 501, version: '2', installed: true,
    launchctl: async ([verb]) => {
      if (verb === 'print') return loaded ? ok : no();
      calls.push(verb!);
      if (verb === 'bootout') [loaded, health] = [false, 'none'];
      if (verb === 'bootstrap') [loaded, health, version] = [true, 'ours', '2'];
      return ok;
    },
    probe: async () => ({ health, version }),
    busyPort: async () => null,
    readPlist: () => saved,
    writePlist: () => { calls.push('write'); saved = 'new'; },
    lastLog: () => 'the log',
    sleep: async () => {},
    ...more,
  };
  return { deps, calls };
}

const APP = '/Applications/Octopin.app/Contents/MacOS/Octopin';

test('the plist names the core inside the app and the person’s folders', () => {
  const agent = agentFor(APP, '/Users/d&d');
  const text = plist(agent);
  expect(text).toContain('<array><string>/Applications/Octopin.app/Contents/Resources/core/octopin-core</string></array>');
  expect(text).not.toContain('ELECTRON_RUN_AS_NODE');
  expect(wantsNodeCore(text)).toBe(false);
  expect(text).toContain('<string>/Users/d&amp;d/Library/Application Support/Octopin Core</string>');
  expect(text).toMatch(/<key>SoftResourceLimits<\/key>\s*<dict><key>NumberOfFiles<\/key><integer>4096<\/integer><\/dict>/);
  expect(plistPath(agent, '/Users/d')).toBe('/Users/d/Library/LaunchAgents/partners.geek.octopin.plist');
});

test('the way back runs the older core on the app’s own Node', () => {
  const text = plist(agentFor(APP, '/Users/d', true));
  expect(text).toContain(`<array><string>${APP}</string><string>/Applications/Octopin.app/Contents/Resources/core/dist/core/main.js</string></array>`);
  expect(text).toContain('<key>ELECTRON_RUN_AS_NODE</key><string>1</string>');
  expect(wantsNodeCore(text)).toBe(true);
});

test('the choice of the older core is read from the plist, and stays after an update', async () => {
  const home = await mkdtemp(join(tmpdir(), 'octopin-home-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const program = () => /<array><string>(.*?)<\/string>/.exec(thisMac(APP, '2', home).plist)![1];
  const core = '/Applications/Octopin.app/Contents/Resources/core/octopin-core';
  expect(program()).toBe(core);

  const path = plistPath({ label: 'partners.geek.octopin' }, home);
  await mkdir(join(path, '..'), { recursive: true });
  thisMac(APP, '2', home).writePlist();
  const written = await readFile(path, 'utf8');
  expect(program()).toBe(core);
  // As PlistBuddy writes it, with a new line and tabs between the two.
  await writeFile(path, written.replace('<key>NODE_ENV</key>', '<key>OCTOPIN_NODE_CORE</key>\n\t\t<string>1</string>\n\t\t<key>NODE_ENV</key>'));
  expect(program()).toBe(APP);
  const changed = thisMac(APP, '3', home);
  expect(changed.readPlist()).not.toBe(changed.plist);
  changed.writePlist();
  expect(thisMac(APP, '3', home).readPlist()).toBe(thisMac(APP, '3', home).plist);
  expect(program()).toBe(APP);
  // Taking the setting out of the plist brings the new core back.
  await writeFile(path, (await readFile(path, 'utf8')).replace(/.*OCTOPIN_NODE_CORE.*\n/, ''));
  expect(program()).toBe(core);
});

test('the README has the same way back as the window', async () => {
  expect(await readFile(join(import.meta.dirname, '../../README.md'), 'utf8')).toContain(`\n${WAY_BACK}\n`);
});

test('only an app in Applications is started at login', () => {
  expect(isInstalled('/Applications/Octopin.app/Contents/MacOS/Octopin', '/Users/d')).toBe(true);
  expect(isInstalled('/Users/d/Applications/Octopin.app/Contents/MacOS/Octopin', '/Users/d')).toBe(true);
  expect(isInstalled('/Volumes/Octopin/Octopin.app/Contents/MacOS/Octopin', '/Users/d')).toBe(false);
});

test('sets it up the first time', async () => {
  const f = fake({ loaded: false, saved: '' });
  expect(await bringUpNative(f.deps)).toEqual({ kind: 'ready' });
  expect(f.calls).toEqual(['write', 'enable', 'bootstrap']);
});

test('leaves a running, current core alone', async () => {
  const f = fake({ loaded: true });
  expect(await bringUpNative(f.deps)).toEqual({ kind: 'ready' });
  expect(f.calls).toEqual([]);
});

test('replaces the core of an older version, and one whose app has moved', async () => {
  for (const f of [fake({ loaded: true, version: '1' }), fake({ loaded: true, saved: 'old' })]) {
    expect(await bringUpNative(f.deps)).toEqual({ kind: 'ready' });
    expect(f.calls).toEqual(['bootout', 'write', 'enable', 'bootstrap']);
  }
});

test('an Octopin that launchd does not run is left alone', async () => {
  const f = fake({ loaded: false, health: 'ours', version: '1' });
  expect(await bringUpNative(f.deps)).toEqual({ kind: 'ready' });
  expect(f.calls).toEqual([]);
});

test('waits for a core that launchd is still starting', async () => {
  const answers: Health[] = ['none', 'none', 'ours'];
  const f = fake({ loaded: true }, { probe: async () => ({ health: answers.shift() ?? 'ours', version: '2' }) });
  expect(await bringUpNative(f.deps)).toEqual({ kind: 'ready' });
  expect(f.calls).toEqual([]);
});

test('changes nothing when the app is not in Applications or a port is taken', async () => {
  const outside = fake({ loaded: false }, { installed: false });
  expect(await bringUpNative(outside.deps)).toEqual({ kind: 'not-installed' });
  expect(outside.calls).toEqual([]);
  const busy = fake({ loaded: false }, { busyPort: async () => 4861 });
  expect(await bringUpNative(busy.deps)).toEqual({ kind: 'port-taken', port: 4861 });
  expect(busy.calls).toEqual([]);
});

test('shows the log of a core that never answers, and launchd’s words when it refuses', async () => {
  const silent = fake({ loaded: false }, { probe: async () => ({ health: 'none', version: '' }) });
  expect(await bringUpNative(silent.deps)).toEqual({ kind: 'start-failed', log: 'the log', wayBack: WAY_BACK });
  // With the older core there is nothing to go back to.
  const older = fake({ loaded: false }, { probe: async () => ({ health: 'none', version: '' }), plist: plist(agentFor(APP, '/Users/d', true)) });
  expect(await bringUpNative(older.deps)).toEqual({ kind: 'start-failed', log: 'the log' });
  const refused = fake({ loaded: false }, { launchctl: async ([verb]) => (verb === 'enable' ? ok : no('Bootstrap failed: 5')) });
  expect(await bringUpNative(refused.deps)).toEqual({ kind: 'start-failed', log: 'Bootstrap failed: 5' });
});

test('stopping what is not loaded is fine', async () => {
  const f = fake({ loaded: false });
  expect((await stopNative(f.deps)).ok).toBe(true);
  expect(f.calls).toEqual([]);
});
