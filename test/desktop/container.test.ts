import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { bringUp, explainFailure, runArgs, type Docker, type RunResult, type UpDeps } from '../../src/desktop/container.ts';

const host = { library: '/Users/dana/Octopin', uid: 501, gid: 20 };
const ok = (out = ''): RunResult => ({ ok: true, out, err: '' });
const no = (err: string): RunResult => ({ ok: false, out: '', err });

/** A docker that answers from a table and remembers what it was asked. The key is the start of the command. */
function fake(answers: Record<string, RunResult | RunResult[]>) {
  const calls: string[] = [];
  const docker: Docker = async (args) => {
    const line = args.join(' ');
    calls.push(line);
    const key = Object.keys(answers).find((k) => line.startsWith(k));
    const answer = key ? answers[key]! : ok();
    return Array.isArray(answer) ? (answer.length > 1 ? answer.shift()! : answer[0]!) : answer;
  };
  return { docker, changes: () => calls.filter((c) => /^(run|start|stop|rm)\b/.test(c)).map((c) => c.split(' ')[0]), calls };
}

const deps = (docker: Docker, more: Partial<UpDeps> = {}): UpDeps => ({
  docker,
  host,
  health: async () => 'ours',
  busyPort: async () => null,
  sleep: async () => {},
  ...more,
});

const current = { 'container inspect': ok('running sha256:a'), 'image inspect': ok('sha256:a') };

test('makes the container when there is none', async () => {
  const d = fake({ 'container inspect': no('No such container'), 'image inspect': ok('sha256:a') });
  let starting = 0;
  expect(await bringUp(deps(d.docker, { onStarting: () => starting++ }))).toEqual({ kind: 'ready' });
  expect(d.calls).toContain(runArgs(host).join(' '));
  expect(starting).toBe(1);
});

test('leaves a running, current container alone', async () => {
  const d = fake(current);
  expect(await bringUp(deps(d.docker, { busyPort: async () => 4860 }))).toEqual({ kind: 'ready' });
  expect(d.changes()).toEqual([]);
});

test('starts a stopped container', async () => {
  const d = fake({ ...current, 'container inspect': ok('exited sha256:a') });
  expect(await bringUp(deps(d.docker))).toEqual({ kind: 'ready' });
  expect(d.changes()).toEqual(['start']);
});

test('replaces a container made from an older image', async () => {
  const d = fake({ ...current, 'image inspect': ok('sha256:b') });
  expect(await bringUp(deps(d.docker))).toEqual({ kind: 'ready' });
  expect(d.changes()).toEqual(['rm', 'run']);
});

test('starts the old container when the image is gone', async () => {
  const d = fake({ 'container inspect': ok('exited sha256:a'), 'image inspect': no('No such image') });
  expect(await bringUp(deps(d.docker))).toEqual({ kind: 'ready' });
  expect(d.changes()).toEqual(['start']);
});

test('says when Docker is off, closed to this user, or the image is missing', async () => {
  const off = fake({ version: no('Cannot connect to the Docker daemon') });
  expect(await bringUp(deps(off.docker))).toEqual({ kind: 'docker-not-running' });
  const denied = fake({ version: no('permission denied while trying to connect to the Docker daemon socket') });
  expect(await bringUp(deps(denied.docker))).toEqual({ kind: 'docker-denied' });
  const bare = fake({ 'container inspect': no('No such container'), 'image inspect': no('No such image') });
  expect(await bringUp(deps(bare.docker))).toEqual({ kind: 'image-missing' });
  for (const d of [off, denied, bare]) expect(d.changes()).toEqual([]);
});

test('says which port is taken, before starting anything', async () => {
  const d = fake({ ...current, 'container inspect': ok('exited sha256:a') });
  expect(await bringUp(deps(d.docker, { busyPort: async () => 4861 }))).toEqual({ kind: 'port-taken', port: 4861 });
  expect(d.changes()).toEqual([]);
});

test('gives a port that is just closing a moment', async () => {
  const d = fake({ ...current, 'container inspect': ok('exited sha256:a') });
  const answers = [4860, 4860, null];
  expect(await bringUp(deps(d.docker, { busyPort: async () => answers.shift() ?? null }))).toEqual({ kind: 'ready' });
});

test('reads docker’s own words for a taken port', () => {
  const words = (p: number) => `Bind for 127.0.0.1:${p} failed: port is already allocated`;
  expect(explainFailure(words(4861))).toEqual({ kind: 'port-taken', port: 4861 });
  expect(explainFailure(words(4860))).toEqual({ kind: 'port-taken', port: 4860 });
  expect(explainFailure('mounts denied')).toEqual({ kind: 'start-failed', log: 'mounts denied' });
});

test('shows the last log lines of a container that crashes, without waiting for the full time', async () => {
  const d = fake({
    ...current,
    'container inspect': [ok('exited sha256:a'), ok('restarting sha256:a')],
    logs: { ok: true, out: 'starting', err: 'Error: boom' },
  });
  let slept = 0;
  const result = await bringUp(deps(d.docker, { health: async () => 'none', sleep: async (ms) => void (slept += ms) }));
  expect(result).toEqual({ kind: 'start-failed', log: 'starting\nError: boom' });
  expect(slept).toBeLessThan(3000);
});

test('another program answering on our port is a taken port', async () => {
  const d = fake(current);
  expect(await bringUp(deps(d.docker, { health: async () => 'other' }))).toEqual({ kind: 'port-taken', port: 4860 });
});

test('compose.yaml has the same settings', () => {
  const yaml = readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8');
  const args = runArgs({ library: '${HOME}/Octopin', uid: 1, gid: 1 });
  const values = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));
  const list = (key: string) => yaml.split(`${key}:\n`)[1]!.match(/^(?: +- .+\n)+/)![0].match(/(?<=- ).+/g);

  expect(yaml).toContain(`container_name: ${values('--name')[0]}\n`);
  expect(yaml).toContain(`image: ${args.at(-1)}\n`);
  expect(yaml).toContain(`cap_drop: [${values('--cap-drop')[0]}]\n`);
  expect(yaml).toContain(`security_opt: [${values('--security-opt')[0]}]\n`);
  expect(yaml).toContain(`shm_size: ${values('--shm-size')[0]}\n`);
  expect(yaml).toContain(`restart: ${values('--restart')[0]}\n`);
  expect(yaml).toContain('init: true\n');
  expect(list('ports')).toEqual(values('--publish'));
  for (const pair of values('--env')) {
    const [key, value] = pair.split('=');
    expect(yaml).toContain(`${key}: "${value}"\n`);
  }
  expect(values('--mount')).toEqual([
    'type=bind,source=${HOME}/Octopin,target=/library',
    'type=volume,source=octopin-data,target=/data',
  ]);
  expect(yaml).toContain('source: "${HOME}/Octopin"\n        target: /library\n');
  expect(yaml).toContain('target: /data\n');
  expect(yaml).toContain('name: octopin-data\n');
});
