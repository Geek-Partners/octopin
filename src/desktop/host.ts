// What this computer has: launchd or the docker command line, the person's folder and ids, and the two ports.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { APP_PORT, APP_URL, PAGES_PORT, type Docker, type Health, type Host, type RunResult } from './container.ts';
import { agentFor, isInstalled, LABEL, plist, plistPath, wantsNodeCore, type NativeDeps } from './native.ts';

// An app opened from the Finder or a Linux launcher does not get the PATH a terminal has.
const BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/opt/local/bin',
  '/snap/bin',
  join(homedir(), '.docker/bin'),
  join(homedir(), '.orbstack/bin'),
  join(homedir(), '.rd/bin'),
  '/Applications/Docker.app/Contents/Resources/bin',
];

const PATH = [...new Set([...(process.env.PATH ?? '').split(delimiter), ...BIN_DIRS])].filter(Boolean).join(delimiter);

export function findBinary(name: string, dirs = PATH.split(delimiter), exists = existsSync): string | null {
  return dirs.map((dir) => join(dir, name)).find((path) => exists(path)) ?? null;
}

export function run(binary: string, args: string[], timeoutMs = 10_000): Promise<RunResult> {
  return new Promise((resolve) => {
    const options = { timeout: timeoutMs, env: { ...process.env, PATH }, maxBuffer: 4 << 20 };
    execFile(binary, args, options, (error, stdout, stderr) => {
      const err = stderr.trim() || (error?.killed ? `${args[0]} took longer than ${timeoutMs / 1000} seconds` : error?.message);
      resolve({ ok: !error, out: stdout.trim(), err: err ?? '' });
    });
  });
}

export const dockerAt = (binary: string): Docker => (args, timeoutMs) => run(binary, args, timeoutMs);

/** Makes the library folder when it is missing, so docker never creates it as root. */
export function thisHost(): Host {
  const library = join(homedir(), 'Octopin');
  mkdirSync(library, { recursive: true });
  return { library, uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
}

/** Who answers on the app's port, and which version it is when it is ours. */
export async function probe(url = APP_URL): Promise<{ health: Health; version: string }> {
  try {
    const res = await fetch(new URL('healthz', url), { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    const body = (await res.json().catch(() => null)) as { app?: unknown; version?: unknown } | null;
    return { health: body?.app === 'octopin' ? 'ours' : 'other', version: String(body?.version ?? '') };
  } catch {
    return { health: 'none', version: '' };
  }
}

export const health = async (): Promise<Health> => (await probe()).health;

function listens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1', timeout: 1000 });
    const done = (answer: boolean) => {
      socket.destroy();
      resolve(answer);
    };
    socket.once('connect', () => done(true)).once('error', () => done(false)).once('timeout', () => done(false));
  });
}

export async function busyPort(ports = [APP_PORT, PAGES_PORT]): Promise<number | null> {
  for (const port of ports) if (await listens(port)) return port;
  return null;
}

/** What the native core needs from this Mac. `program` is the app's own executable. */
export function thisMac(program: string, version: string, home = homedir()): NativeDeps {
  const path = plistPath({ label: LABEL }, home);
  const read = (file: string) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const agent = agentFor(program, home, wantsNodeCore(read(path)));
  return {
    plist: plist(agent), plistPath: path, label: agent.label, uid: process.getuid!(), version,
    installed: isInstalled(agent.app, home),
    launchctl: (args) => run('/bin/launchctl', args, 15_000),
    probe, busyPort, sleep,
    readPlist: () => read(path),
    writePlist: () => {
      for (const file of [path, agent.logPath]) mkdirSync(dirname(file), { recursive: true });
      writeFileSync(path, plist(agent));
    },
    lastLog: () => read(agent.logPath).trimEnd().split('\n').slice(-20).join('\n') || 'Octopin wrote nothing to its log.',
  };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
