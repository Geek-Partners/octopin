// What only a core that is a program of its own can go through: a log that is gone, no more files to open.
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { SyncStatus } from '../../src/shared/types.ts';
import { send, tempDir } from './harness.ts';
import { coreEnv, coreProgram } from './outside.ts';

/** The program with a library of its own; `limit` is the number of files it may open, and `log` whether there is one. */
async function start({ limit, log = true, sync }: { limit?: number; log?: boolean; sync?: object }) {
  const root = await tempDir();
  await mkdir(join(root, 'data'));
  await mkdir(join(root, 'ui'));
  await writeFile(join(root, 'ui/index.html'), '<title>UI</title>');
  if (sync) await writeFile(join(root, 'data/sync.json'), JSON.stringify(sync));
  const env = coreEnv({ libraryPath: join(root, 'library'), dataDir: join(root, 'data'), uiDir: join(root, 'ui'), bind: '127.0.0.1', appPort: 0, pagesPort: 0 });
  const child = spawn('/bin/sh', ['-c', `${limit ? `ulimit -n ${limit}; ` : ''}exec "$0"`, coreProgram!], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise((done) => child.once('exit', done));
  onTestFinished(async () => { child.kill('SIGTERM'); await ended; });
  let said = '';
  // Nobody reads it: from now on every line the core writes there fails.
  if (!log) child.stderr.destroy();
  else child.stderr.setEncoding('utf8').on('data', (text) => { said += text; });
  const url = await new Promise<string>((ready) => child.stdout.setEncoding('utf8').on('data', (text) => {
    const found = /running at (\S+)/.exec(text)?.[1];
    if (found) ready(found);
  }));
  const cookie = String((await send(url, '/')).headers['set-cookie']).split(';')[0]!;
  const headers = { cookie, origin: url, 'content-type': 'application/json' };
  const ask = (method: string, path: string, body?: unknown) => send(url, `/api/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { root, url, headers, ask, log: () => said };
}

describe.runIf(coreProgram)('a core that is a program', { timeout: 20_000 }, () => {
  it('goes on when its log cannot be written, and sync says what is wrong', async () => {
    const t = await start({ log: false, sync: { server: 'http://127.0.0.1:9', token: 'x'.repeat(40) } });
    const state = async () => (JSON.parse((await t.ask('GET', 'sync')).text) as SyncStatus).state;
    await expect.poll(state, { timeout: 3_000 }).toBe('offline');
    // An error on the way to an answer writes a line too.
    await mkdir(join(t.root, 'library/broken/pages'), { recursive: true });
    await writeFile(join(t.root, 'library/broken/project.json'), '{ nope');
    expect((await t.ask('GET', 'projects')).status).toBe(200);
  });

  it('has random numbers also when it cannot open one more file', async () => {
    const t = await start({ limit: 40 });
    const body = JSON.stringify({ name: 'Full' });
    const { hostname, port } = new URL(t.url);
    const open = () => new Promise<Socket>((done, fail) => { const socket = connect(Number(port), hostname, () => done(socket)); socket.on('error', fail); });
    const first = await open();
    const others = await Promise.all(Array.from({ length: 60 }, open));
    others.forEach((socket) => socket.on('error', () => {}));
    await new Promise((done) => setTimeout(done, 300));
    // On a connection that is there already: a new project needs a random id, and then files that cannot be opened.
    const answer = new Promise<string>((done) => first.setEncoding('utf8').once('data', done));
    const head = Object.entries({ ...t.headers, host: `${hostname}:${port}`, 'content-length': body.length }).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    first.write(`POST /api/projects HTTP/1.1\r\n${head}\r\n${body}`);
    expect(await answer).toMatch(/^HTTP\/1.1 500 /);
    for (const socket of [first, ...others]) socket.destroy();
    await expect.poll(async () => (await t.ask('POST', 'projects', { name: 'Again' })).status, { timeout: 5_000 }).toBe(200);
    expect(t.log()).not.toContain('panicked');
  });
});
