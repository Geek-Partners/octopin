// The octopin container: its settings, and how to bring it up with the plain docker CLI.
// Used by the desktop app and by scripts/docker-up.mjs, so both make exactly the same container.
// compose.yaml repeats these settings for people who prefer compose.
// Node runs this file directly in the script, so it holds only types that can be stripped.

export const CONTAINER = 'octopin';
export const IMAGE = 'octopin:latest';
export const APP_PORT = 4860;
export const PAGES_PORT = 4861;
export const APP_URL = `http://127.0.0.1:${APP_PORT}/`;

/** The person's computer, as far as the container needs to know it. */
export interface Host {
  /** Folder with the projects, for example "/Users/dana/Octopin". */
  library: string;
  uid: number;
  gid: number;
}

export interface RunResult {
  ok: boolean;
  /** stdout and stderr, trimmed. */
  out: string;
  err: string;
}

/** Runs `docker <args>`. Never throws: a timeout or a missing binary is a failed result. */
export type Docker = (args: string[], timeoutMs?: number) => Promise<RunResult>;

/** Who answers on the app's port: our own core, some other program, or nobody. */
export type Health = 'ours' | 'other' | 'none';

export type UpResult =
  | { kind: 'ready' }
  | { kind: 'docker-not-running' }
  | { kind: 'docker-denied' }
  | { kind: 'image-missing' }
  | { kind: 'port-taken'; port: number }
  | { kind: 'start-failed'; log: string };

export interface UpDeps {
  docker: Docker;
  host: Host;
  health(): Promise<Health>;
  /** The first of our ports that some program on this computer already uses, or null. */
  busyPort(): Promise<number | null>;
  sleep(ms: number): Promise<void>;
  /** Called once, just before the container is made or started. */
  onStarting?(): void;
}

export function runArgs(host: Host): string[] {
  return [
    'run', '--detach',
    '--name', CONTAINER,
    '--user', `${host.uid}:${host.gid}`,
    '--init',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--shm-size', '512m',
    '--restart', 'unless-stopped',
    '--publish', `127.0.0.1:${APP_PORT}:${APP_PORT}`,
    '--publish', `127.0.0.1:${PAGES_PORT}:${PAGES_PORT}`,
    '--env', 'OCTOPIN_POLL=1',
    '--env', `OCTOPIN_LIBRARY_LABEL=${host.library}`,
    '--mount', `type=bind,source=${host.library},target=/library`,
    '--mount', 'type=volume,source=octopin-data,target=/data',
    IMAGE,
  ];
}

/** Turns docker's own words about a failed start into one of our states. */
export function explainFailure(message: string): UpResult {
  if (/port is already allocated|address already in use|ports are not available/i.test(message)) {
    const port = [APP_PORT, PAGES_PORT].find((p) => message.includes(`:${p}`)) ?? APP_PORT;
    return { kind: 'port-taken', port };
  }
  if (/no such image|unable to find image|pull access denied/i.test(message)) return { kind: 'image-missing' };
  return { kind: 'start-failed', log: message };
}

interface Found {
  status: string;
  image: string;
}

async function findContainer(docker: Docker): Promise<Found | null> {
  const res = await docker(['container', 'inspect', '--format', '{{.State.Status}} {{.Image}}', CONTAINER]);
  if (!res.ok) return null;
  const [status = '', image = ''] = res.out.split(' ');
  return { status, image };
}

async function lastLog(docker: Docker): Promise<string> {
  const res = await docker(['logs', '--tail', '20', CONTAINER]);
  return [res.out, res.err].filter(Boolean).join('\n') || 'The container wrote nothing to its log.';
}

/**
 * Makes sure the container runs and answers. Safe to call at any time: a running, current container is left alone.
 * A container made from an older image is replaced; everything a person made lives in the library and the volume.
 */
export async function bringUp(deps: UpDeps): Promise<UpResult> {
  const { docker } = deps;

  const server = await docker(['version', '--format', '{{.Server.Version}}'], 15_000);
  if (!server.ok) {
    return { kind: /permission denied/i.test(server.err) ? 'docker-denied' : 'docker-not-running' };
  }

  let found = await findContainer(docker);
  const image = await docker(['image', 'inspect', '--format', '{{.Id}}', IMAGE]);
  if (!found && !image.ok) return { kind: 'image-missing' };

  const outdated = found !== null && image.ok && found.image !== image.out;
  const running = found?.status === 'running' && !outdated;

  if (!running) {
    deps.onStarting?.();
    if (found && outdated) {
      const removed = await docker(['rm', '--force', CONTAINER], 30_000);
      if (!removed.ok) return { kind: 'start-failed', log: removed.err };
      found = null;
    } else if (found?.status === 'paused' || found?.status === 'restarting') {
      await docker(['stop', CONTAINER], 30_000);
    }
    // A published port that another program holds does not always fail in docker: with a virtual machine in
    // between, as on a Mac, the container starts and is simply never reached. So look first,
    // for a few seconds, since our own ports can take a moment to close after the container has gone.
    let busy = await deps.busyPort();
    for (let i = 0; busy !== null && i < 10; i++) {
      await deps.sleep(500);
      busy = await deps.busyPort();
    }
    if (busy !== null) return { kind: 'port-taken', port: busy };

    const started = await docker(found ? ['start', CONTAINER] : runArgs(deps.host), 60_000);
    if (!started.ok) return explainFailure(started.err);
  }

  let health: Health = 'none';
  for (let i = 0; i < 80; i++) {
    health = await deps.health();
    if (health === 'ours') return { kind: 'ready' };
    // Once every two seconds, see whether it is still alive; no point in waiting for a crashed one.
    if (i % 4 === 3 && (await findContainer(docker))?.status !== 'running') break;
    await deps.sleep(500);
  }
  if (health === 'other') return { kind: 'port-taken', port: APP_PORT };
  return { kind: 'start-failed', log: await lastLog(docker) };
}
