import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { Project, Thread } from '../../src/shared/types.ts';
import { FileStore } from '../../src/core/file-store.ts';
import { isSynced, merge3, SyncClient } from '../../src/core/sync.ts';
import { page, send, startTestCore, tempDir } from './harness.ts';
import { OutsideSync, syncProgram } from './outside.ts';

describe('merge3', () => {
  it('keeps what each side changed, and the computer wins where both changed one value', () => {
    const base = { name: 'P', boards: ['a', 'b'], pages: { p1: { x: 0, y: 0 }, p2: { x: 5, y: 5 } } };
    const mine = { name: 'P2', boards: ['a', 'b', 'c'], pages: { p1: { x: 10, y: 0 }, p2: { x: 5, y: 5 }, p3: { x: 1, y: 1 } } };
    const theirs = { name: 'P3', boards: ['b', 'd'], pages: { p1: { x: 0, y: 20 } } };
    expect(merge3(base, mine, theirs)).toEqual({
      name: 'P2', boards: ['b', 'c', 'd'], pages: { p1: { x: 10, y: 20 }, p3: { x: 1, y: 1 } },
    });
  });

  it('merges lists of things with ids item by item', () => {
    const base = { threads: [{ id: 't1', body: 'a', replies: [] }] };
    const mine = { threads: [{ id: 't1', body: 'a', replies: [{ id: 'r1' }] }, { id: 't2', body: 'mine' }] };
    const theirs = { threads: [{ id: 't1', body: 'a', replies: [{ id: 'r2' }] }, { id: 't3', body: 'theirs' }] };
    expect(merge3(base, mine, theirs)).toEqual({
      threads: [{ id: 't1', body: 'a', replies: [{ id: 'r1' }, { id: 'r2' }] }, { id: 't2', body: 'mine' }, { id: 't3', body: 'theirs' }],
    });
  });

  it('leaves out what one side deleted and the other did not touch', () => {
    expect(merge3([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'c' }], [{ id: 'a' }, { id: 'b' }, { id: 'd' }]))
      .toEqual([{ id: 'a' }, { id: 'c' }, { id: 'd' }]);
  });

  it('syncs comments and versions but not other hidden files', () => {
    expect(isSynced('p/.review/threads.json')).toBe(true);
    expect(isSynced('g/p/pages/home.html')).toBe(true);
    expect(isSynced('p/.DS_Store')).toBe(false);
    expect(isSynced('p/pages/.home.html.ab12.tmp')).toBe(false);
    expect(isSynced('p/../x')).toBe(false);
  });
});

/** The computer's side of the sync, of the core we test. */
function syncClient(library: string, dataDir: string, server: string) {
  const settings = { server, token: 'x'.repeat(40) };
  return syncProgram ? new OutsideSync(syncProgram, library, dataDir, settings) : new SyncClient(new FileStore(library), dataDir, settings);
}

/** A server Octopin that answers sync, a computer Octopin, and a sync client between their libraries. */
async function pair() {
  const serverData = join(await tempDir(), 'data');
  await mkdir(serverData, { recursive: true });
  await writeFile(join(serverData, 'sync.json'), JSON.stringify({ serveToken: 'x'.repeat(40) }));
  const server = await startTestCore({ dataDir: serverData });
  const mac = await startTestCore();
  const client = syncClient(mac.library, join(mac.root, 'data'), server.core.appUrl);
  return { server, mac, client };
}

describe('sync', () => {
  it('needs the token', async () => {
    const { server } = await pair();
    expect((await send(server.core.appUrl, '/sync/manifest')).status).toBe(401);
    expect((await send(server.core.appUrl, '/sync/manifest', { headers: { authorization: `Bearer ${'y'.repeat(40)}` } })).status).toBe(401);
  });

  it('copies new work both ways, merges comments made on both sides, and passes deletes on', async () => {
    const { server, mac, client } = await pair();
    const project = await mac.api<Project>('POST', 'projects', { name: 'Shared' });
    await mac.api('PATCH', `projects/${project.id}`, { name: 'Shared' });
    await writeFile(join(mac.library, project.folder, 'pages', 'home.html'), page('<h1>Home</h1>'));
    await client.cycle();
    expect(client.status.state).toBe('ok');
    expect(await readFile(join(server.library, project.folder, 'pages', 'home.html'), 'utf8')).toContain('Home');

    // A comment on the server comes back to the computer.
    await new Promise((r) => setTimeout(r, 300));
    const fromServer = await server.api<Thread>('POST', `projects/${project.id}/threads`, {
      version: 'draft', pageId: 'home', x: 10, y: 10, body: 'From the phone', target: null,
    });
    await client.cycle();
    const macThreads = await mac.api<Thread[]>('GET', `projects/${project.id}/threads`);
    expect(macThreads.map((t) => t.body)).toEqual(['From the phone']);

    // Both sides comment before the next sync: both comments stay, with different numbers.
    await mac.api('POST', `projects/${project.id}/threads`, { version: 'draft', pageId: 'home', x: 1, y: 1, body: 'On the Mac', target: null });
    await server.api('POST', `projects/${project.id}/threads/${fromServer.id}/replies`, { body: 'A reply on the server' });
    await server.api('POST', `projects/${project.id}/threads`, { version: 'draft', pageId: 'home', x: 2, y: 2, body: 'On the server', target: null });
    await client.cycle();
    await client.cycle();
    for (const side of [mac, server]) {
      const threads = await side.api<Thread[]>('GET', `projects/${project.id}/threads`);
      expect(threads.map((t) => t.body).sort()).toEqual(['From the phone', 'On the Mac', 'On the server']);
      expect(new Set(threads.map((t) => t.number)).size).toBe(3);
      expect(threads.find((t) => t.id === fromServer.id)!.replies.map((r) => r.body)).toEqual(['A reply on the server']);
    }

    // A page deleted on the computer goes on the server too.
    await mac.api('DELETE', `projects/${project.id}/pages/home`);
    await client.cycle();
    expect(existsSync(join(server.library, project.folder, 'pages', 'home.html'))).toBe(false);
  });

  it('stops instead of emptying the server when the library on the computer is gone', async () => {
    const { server, mac, client } = await pair();
    const project = await mac.api<Project>('POST', 'projects', { name: 'Keep me' });
    await client.cycle();
    await rm(join(mac.library, project.folder), { recursive: true });
    await client.cycle();
    expect(client.status.state).toBe('paused');
    expect(existsSync(join(server.library, project.folder, 'project.json'))).toBe(true);
  });

  it('says offline when the server cannot be reached', async () => {
    const mac = await startTestCore();
    const client = syncClient(mac.library, join(mac.root, 'data'), 'http://127.0.0.1:9');
    await client.cycle();
    expect(client.status.state).toBe('offline');
  });

  /** Every synced file in a library, with what is in it. */
  async function contents(library: string): Promise<Record<string, string>> {
    const files = (await readdir(library, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name)).filter((path) => isSynced(path.slice(library.length + 1)));
    return Object.fromEntries(await Promise.all(files.sort().map(async (path) => [path.slice(library.length + 1), (await readFile(path)).toString('latin1')])));
  }

  it('unusual names, empty and large files, and a file that both sides changed', async () => {
    const { server, mac, client } = await pair();
    const project = await mac.api<Project>('POST', 'projects', { name: 'דף "נחיתה" 😀' });
    const assets = (side: typeof mac, name: string) => join(side.library, project.folder, 'assets', name);
    const names = ['שלום עולם.png', 'a b+c&d=e#f?g%20.txt', '😀.svg', "it's \"quoted\".css", 'deep/er/x.txt', 'e\u0301.txt'];
    await mkdir(assets(mac, 'deep/er'), { recursive: true });
    for (const name of names) await writeFile(assets(mac, name), `content of ${name}`);
    await writeFile(assets(mac, 'empty.txt'), '');
    await writeFile(assets(mac, 'large.bin'), Buffer.alloc(5_000_000, 'octopin'));
    await client.cycle();
    expect(client.status).toMatchObject({ state: 'ok', pending: 0 });
    expect(await contents(server.library)).toEqual(await contents(mac.library));

    // The same size and an older time: only the hash tells that it is another file.
    await writeFile(assets(mac, names[1]!), 'content of A b+c&d=e#f?g%20.txt');
    await utimes(assets(mac, names[1]!), 1_700_000_000, 1_700_000_000);
    await writeFile(assets(mac, names[0]!), 'from the Mac');
    await writeFile(assets(server, names[0]!), 'from the server');
    await writeFile(assets(server, 'large.bin'), Buffer.alloc(5_000_001, 'server'));
    await rm(assets(server, 'deep/er/x.txt'));
    await client.cycle();
    await client.cycle();
    expect(client.status).toMatchObject({ state: 'ok', pending: 0 });
    const now = await contents(mac.library);
    expect(await contents(server.library)).toEqual(now);
    expect(await readFile(assets(server, names[0]!), 'utf8')).toBe('from the Mac');
    expect((await readFile(assets(mac, 'large.bin'))).length).toBe(5_000_001);
    expect(existsSync(assets(mac, 'deep'))).toBe(false);
    const aside = (await readdir(join(mac.root, 'data/sync/conflicts'), { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
    expect(aside).toHaveLength(1);
    expect(await readFile(join(aside[0]!.parentPath, aside[0]!.name), 'utf8')).toBe('from the server');
  });

  it('a page deleted on one side and changed on the other stays', async () => {
    const { server, mac, client } = await pair();
    const project = await mac.api<Project>('POST', 'projects', { name: 'P' });
    const file = (side: typeof mac, id: string) => join(side.library, project.folder, `pages/${id}.html`);
    for (const id of ['one', 'two', 'three', 'four', 'five']) await writeFile(file(mac, id), page(id));
    await client.cycle();
    await rm(file(mac, 'one'));
    await writeFile(file(server, 'one'), page('changed there'));
    await writeFile(file(mac, 'two'), page('changed here'));
    await rm(file(server, 'two'));
    await client.cycle();
    await client.cycle();
    for (const side of [mac, server]) {
      expect(await readFile(file(side, 'one'), 'utf8')).toContain('changed there');
      expect(await readFile(file(side, 'two'), 'utf8')).toContain('changed here');
    }
  });

  type Side = Awaited<ReturnType<typeof startTestCore>>;

  /** Stands between the two and passes everything on. `before` may do something first, or cut the connection. */
  async function between(server: Side, before: (method: string, path: string) => Promise<'cut' | void> | 'cut' | void, half = () => false) {
    const { port } = new URL(server.core.appUrl);
    const middle = createServer(async (req, res) => {
      req.pause();
      if (await before(req.method!, new URL(req.url!, 'http://x').searchParams.get('path') ?? '') === 'cut') return void res.destroy();
      const headers = { ...req.headers, host: `127.0.0.1:${port}` };
      req.pipe(request({ port, method: req.method, path: req.url, headers }, (answer) => {
        res.writeHead(answer.statusCode!, answer.headers);
        if (req.url!.includes('/file') && half()) {
          answer.once('data', (part: Buffer) => { res.write(part.subarray(0, 100)); setTimeout(() => res.destroy(), 20); });
        } else answer.pipe(res);
      }));
    });
    await new Promise<void>((ready) => middle.listen(0, '127.0.0.1', ready));
    onTestFinished(() => { middle.closeAllConnections(); middle.close(); });
    return `http://127.0.0.1:${(middle.address() as AddressInfo).port}`;
  }

  it('a connection that breaks in the middle loses nothing and leaves nothing half done', async () => {
    const { server, mac } = await pair();
    // Cuts the connection in the middle of the answers for a while.
    let cut = 0;
    const client = syncClient(mac.library, join(mac.root, 'data'), await between(server, () => {}, () => cut-- > 0));

    const project = await server.api<Project>('POST', 'projects', { name: 'Far' });
    for (let i = 0; i < 8; i++) await writeFile(join(server.library, project.folder, 'assets', `${i}.bin`), Buffer.alloc(300_000, String(i)));
    cut = 5;
    await client.cycle();
    const left = await readdir(mac.library, { recursive: true });
    expect(left.filter((name) => name.includes('.tmp'))).toEqual([]);
    for (const [name, content] of Object.entries(await contents(mac.library))) expect(content, name).toBe((await contents(server.library))[name]);
    cut = 0;
    await client.cycle();
    await client.cycle();
    expect(client.status.state).toBe('ok');
    expect(await contents(mac.library)).toEqual(await contents(server.library));
  });

  /** A project as someone made it elsewhere, put in a library at once. */
  async function arrive(side: Side, folder: string) {
    const ids = Array.from({ length: 6 }, (_, i) => `page-${i}`);
    const project = {
      id: 'preal', name: 'The real name', boards: ['One', 'Two'],
      pages: Object.fromEntries(ids.map((id, i) => [id, { name: `Name ${i}`, x: 1000 + i, y: 77, width: 500, board: i % 2 ? 'One' : 'Two' }])),
    };
    const at = join(side.library, folder);
    await mkdir(join(at, 'pages'), { recursive: true });
    await writeFile(join(at, 'project.json'), JSON.stringify(project));
    for (const id of ids) await writeFile(join(at, 'pages', `${id}.html`), page(id));
    return project;
  }
  const projectFile = async (side: Side, folder: string) => JSON.parse(await readFile(join(side.library, folder, 'project.json'), 'utf8')) as object;

  it.each(['arrived', 'group/arrived'])('a project that arrives whole keeps its id, names and places: %s', async (folder) => {
    for (const way of ['to the computer', 'to the server'] as const) {
      const { server, mac } = await pair();
      const [from, to] = way === 'to the computer' ? [server, mac] : [mac, server];
      const project = await arrive(from, folder);
      // The other side is looked at all the time, and once the connection breaks right after project.json.
      let healed = false;
      let wasThere = false;
      const client = syncClient(mac.library, join(mac.root, 'data'), await between(server, async (_, path) => {
        await to.api('GET', 'projects');
        if (wasThere && !healed) return 'cut';
        wasThere ||= path === `${folder}/project.json`;
      }));
      await client.cycle();
      expect(client.status.state, way).toBe('offline');
      healed = true;
      // In between: looking at the project, and a change in it.
      expect((await to.api<{ id: string }[]>('GET', 'projects')).map((p) => p.id), way).toEqual(['preal']);
      await to.api('GET', 'projects/preal');
      await to.api('PATCH', 'projects/preal', { name: 'A newer name' });
      expect(await projectFile(to, folder), way).toEqual({ ...project, name: 'A newer name' });
      await client.cycle();
      await client.cycle();
      expect(client.status, way).toMatchObject({ state: 'ok', pending: 0 });
      for (const side of [mac, server]) expect(await projectFile(side, folder), way).toEqual({ ...project, name: 'A newer name' });
      expect(await contents(mac.library)).toEqual(await contents(server.library));
    }
  });

  it('a page waits for its place when project.json changes again on its way', async () => {
    const { server, mac, client } = await pair();
    await arrive(server, 'arrived');
    await client.cycle();
    await writeFile(join(server.library, 'arrived/pages/new.html'), page('new'));
    await server.api('PATCH', 'projects/preal/pages/new', { name: 'Given', x: 1234, board: 'Two' });
    let changes = 0;
    const looked = syncClient(mac.library, join(mac.root, 'data'), await between(server, async (_, path) => {
      if (path === 'arrived/project.json' && changes < 2) await server.api('PATCH', 'projects/preal/pages/new', { y: 50 + ++changes });
      await mac.api('GET', 'projects');
    }));
    for (let i = 0; i < 4; i++) await looked.cycle();
    expect(changes).toBe(2);
    for (const side of [mac, server]) {
      expect(await projectFile(side, 'arrived')).toMatchObject({ pages: { new: { name: 'Given', x: 1234, y: 52, board: 'Two' } } });
    }
  });

  it('a project that moves into a folder is the same one on the other side', async () => {
    const { server, mac, client } = await pair();
    const project = await arrive(mac, 'moving');
    await client.cycle();
    await mac.api('POST', 'groups', { name: 'Team' });
    await mac.api('POST', 'projects/preal/move', { group: 'team' });
    const looked = syncClient(mac.library, join(mac.root, 'data'), await between(server, async () => { await server.api('GET', 'projects'); }));
    await looked.cycle();
    await looked.cycle();
    for (const side of [mac, server]) {
      expect((await side.api<Project[]>('GET', 'projects')).map((p) => [p.id, p.folder, p.name])).toEqual([['preal', 'team/moving', project.name]]);
      expect(await projectFile(side, 'team/moving')).toEqual(project);
    }
  });

  /** A project that both sides have, with one comment. */
  async function withComment() {
    const both = await pair();
    const project = await both.mac.api<Project>('POST', 'projects', { name: 'Talk' });
    await writeFile(join(both.mac.library, project.folder, 'pages/home.html'), page('Home'));
    const comment = (side: Side, body: string) =>
      side.api<Thread>('POST', `projects/${project.id}/threads`, { version: 'draft', pageId: 'home', x: 1, y: 1, body, target: null });
    const comments = async (side: Side) => (await side.api<Thread[]>('GET', `projects/${project.id}/threads`)).map((t) => t.body).sort();
    await comment(both.mac, 'first');
    await both.client.cycle();
    return { ...both, comment, comments, threads: `${project.folder}/.review/threads.json` };
  }

  it('a comment made here while the comments of the server come over stays', async () => {
    const { server, mac, comment, comments, threads } = await withComment();
    let during = 0;
    const client = syncClient(mac.library, join(mac.root, 'data'), await between(server, async (method, path) => {
      if (method === 'GET' && path === threads && during < 2) await comment(mac, `here ${++during}`);
    }));
    await comment(server, 'there');
    for (let i = 0; i < 4; i++) await client.cycle();
    expect(during).toBe(2);
    for (const side of [mac, server]) expect(await comments(side)).toEqual(['first', 'here 1', 'here 2', 'there']);
  });

  it('a comment made on the server while the comments of the computer arrive there stays', async () => {
    const { server, comment, comments, threads } = await withComment();
    const file = await readFile(join(server.library, threads));
    const query = new URLSearchParams({ path: threads, expect: createHash('sha1').update(file).digest('hex') });
    const status = await new Promise<number>((done, fail) => {
      const put = request(`${server.core.appUrl}/sync/file?${query}`, {
        method: 'PUT', headers: { authorization: `Bearer ${'x'.repeat(40)}`, 'content-length': file.length },
      }, (answer) => { answer.resume(); done(answer.statusCode!); });
      put.on('error', fail).write(file.subarray(0, 10));
      setTimeout(() => void comment(server, 'in between').then(() => put.end(file.subarray(10)), fail), 200);
    });
    expect(status).toBe(409);
    expect(await comments(server)).toEqual(['first', 'in between']);
  });
});
