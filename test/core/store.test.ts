import { cp, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { FileStore } from '../../src/core/file-store.ts';
import type { PastPage, Project, ProjectSummary, ServerEvent, Thread, VersionMeta } from '../../src/shared/types.ts';
import { makeProject, page, pin, send, startTestCore, tempDir } from './harness.ts';

const threads = (t: Awaited<ReturnType<typeof startTestCore>>, id: string, version: 'draft' | number) =>
  t.api<Thread[]>('GET', `projects/${id}/threads?version=${version}`);

test('publish: resolved comments go to the version, open ones stay on the draft or go along', async () => {
  const t = await startTestCore();
  const { id } = await makeProject(t, { home: page('One') });
  const done = await pin(t, id, 'done');
  await pin(t, id, 'still open');
  await t.api('PATCH', `projects/${id}/threads/${done.id}`, { status: 'resolved' });

  const v1 = await t.api<VersionMeta>('POST', `projects/${id}/publish`, { label: 'First', carryOpen: true });
  expect(v1).toMatchObject({ number: 1, label: 'First' });
  expect((await threads(t, id, 'draft')).map((x) => x.body)).toEqual(['still open']);
  expect((await threads(t, id, 1)).map((x) => x.body)).toEqual(['done']);

  await t.api('POST', `projects/${id}/publish`, { carryOpen: false });
  expect(await threads(t, id, 'draft')).toEqual([]);
  expect((await threads(t, id, 2)).map((x) => [x.number, x.body, x.status])).toEqual([[2, 'still open', 'open']]);
  expect((await pin(t, id, 'on a version', 1)).number).toBe(3);
});

test('a published version never changes', async () => {
  const t = await startTestCore();
  const project = await makeProject(t, { home: page('Before'), about: page('About') });
  const dir = join(t.library, project.folder);
  await writeFile(join(dir, 'assets/a.css'), 'old');
  await t.api('POST', `projects/${project.id}/publish`, { carryOpen: true });
  const frozen = await t.api<Project>('GET', `projects/${project.id}?version=1`);

  await writeFile(join(dir, 'pages/home.html'), page('After'));
  await writeFile(join(dir, 'assets/a.css'), 'new');
  await t.api('PATCH', `projects/${project.id}/pages/home`, { x: 5000, width: 390, name: 'Moved' });
  await t.api('DELETE', `projects/${project.id}/pages/about`);
  await t.api('PATCH', `projects/${project.id}`, { name: 'Renamed' });

  const now = await t.api<Project>('GET', `projects/${project.id}?version=1`);
  expect(now.pages).toEqual(frozen.pages);
  expect(now.pages).toHaveLength(2);
  const base = new URL(t.config.pagesBaseUrl);
  const get = async (path: string) => (await send(base.origin, `${base.pathname}${project.id}/${path}`)).text;
  expect(await get('1/pages/home.html')).toContain('Before');
  expect(await get('1/assets/a.css')).toBe('old');
  expect(await get('draft/pages/home.html')).toContain('After');

  await t.api('POST', `projects/${project.id}/publish`, { carryOpen: true });
  expect(await get('1/pages/home.html')).toContain('Before');
  expect(await get('2/pages/home.html')).toContain('After');
});

test('writes at the same moment lose nothing', async () => {
  const t = await startTestCore();
  const { id } = await makeProject(t, { home: page('x') });
  const numbers = Array.from({ length: 40 }, (_, i) => i);
  const store = new FileStore(t.library);
  await Promise.all(numbers.flatMap((i) => [
    pin(t, id, `c${i}`),
    t.api('PATCH', `projects/${id}/pages/home`, i % 2 ? { x: i } : { y: i }),
    ...(i < 10 ? [t.api('GET', `projects/${id}`)] : []),
  ]));
  const all = await threads(t, id, 'draft');
  expect(new Set(all.map((x) => x.body)).size).toBe(40);
  expect(all.map((x) => x.number).sort((a, b) => a - b)).toEqual(numbers.map((i) => i + 1));

  await Promise.all(numbers.map((i) => store.writePage(id, `p${i}`, page(String(i)))));
  const project = await store.getProject(id);
  expect(project.pages).toHaveLength(41);
  expect(new Set(project.pages.map((p) => p.x)).size).toBe(41); // Each got a place of its own.

  const replies = await Promise.all(numbers.map((i) => t.api<Thread>('POST', `projects/${id}/threads/${all[0]!.id}/replies`, { body: `r${i}` })));
  expect(Math.max(...replies.map((x) => x.replies.length))).toBe(40);
  const left = await readdir(join(t.library, project.folder), { recursive: true });
  expect(left.filter((f) => f.endsWith('.tmp'))).toEqual([]);
});

test('characters at the very end of Unicode stay what they are, everywhere', async () => {
  const last = '\u{10F800}x\u{10FFFF}';
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page(last) });
  await t.api('PATCH', `projects/${id}`, { name: last });
  const thread = await pin(t, id, `a ${last}`);
  await t.api('POST', `projects/${id}/threads/${thread.id}/replies`, { body: last });
  const at = (name: string) => join(t.library, folder, name);
  const project = JSON.parse(await readFile(at('project.json'), 'utf8')) as Project;
  expect(project.name).toBe(last);
  // Someone else's field, a file with such a name, and a change that writes the file again.
  await writeFile(at('project.json'), JSON.stringify({ ...project, note: last }));
  await writeFile(at('assets/\u{10F800}.txt'), last); // macOS takes no name with U+10FFFF in it.
  await t.api('PATCH', `projects/${id}/pages/home`, { name: `${last} page` });
  expect(JSON.parse(await readFile(at('project.json'), 'utf8'))).toMatchObject({ name: last, note: last, pages: { home: { name: `${last} page` } } });
  expect(await readFile(at('.review/threads.json'), 'utf8')).toContain(`"a ${last}"`);
  const [read] = await t.api<Thread[]>('GET', `projects/${id}/threads`);
  expect([read!.body, read!.replies[0]!.body]).toEqual([`a ${last}`, last]);
  const served = (path: string) => send(t.config.pagesBaseUrl, `${new URL(t.config.pagesBaseUrl).pathname}${id}/draft/${path}`);
  expect((await served('pages/home.html')).text).toContain(last);
  expect(await served(`assets/${encodeURIComponent('\u{10F800}')}.txt`)).toMatchObject({ status: 200, text: last });
});

test('files dropped in by hand get a place, a legal name and a live event', async () => {
  const t = await startTestCore();
  const project = await makeProject(t, { home: page('x') });
  expect(project.pages).toMatchObject([{ id: 'home', name: 'Home', x: 0, y: 0, width: 1440 }]);

  const events: ServerEvent[] = [];
  const stream = await fetch(`${t.core.appUrl}/api/events`, { headers: { cookie: t.headers.cookie } });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: '', done: true }));
      if (done) return;
      for (const line of value!.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
    }
  })();

  const start = Date.now();
  await writeFile(join(t.library, project.folder, 'pages/home copy.html'), page('copy'));
  await expect.poll(() => events, { timeout: 2000, interval: 20 }).toContainEqual({ type: 'project', projectId: project.id });
  expect(Date.now() - start).toBeLessThan(1000);
  const after = await t.api<Project>('GET', `projects/${project.id}`);
  expect(after.pages.map((p) => [p.id, p.name, p.x])).toEqual([['home', 'Home', 0], ['home-copy', 'home copy', 1560]]);
  await reader.cancel();
});

test('rev changes with the page and with its assets, and not by itself', async () => {
  const t = await startTestCore();
  const project = await makeProject(t, { home: page('x') });
  const rev = async () => (await t.api<Project>('GET', `projects/${project.id}`)).pages[0]!.rev;
  const first = await rev();
  expect(await rev()).toBe(first);
  await writeFile(join(t.library, project.folder, 'assets/a.txt'), 'a');
  const second = await rev();
  expect(second).not.toBe(first);
  await writeFile(join(t.library, project.folder, 'pages/home.html'), page('y'));
  expect(await rev()).not.toBe(second);
});

test('a deleted page goes to the trash, and its comments wait for it', async () => {
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page('keep me'), about: page('x') });
  await pin(t, id, 'hello');
  await t.api('DELETE', `projects/${id}/pages/home`);
  expect(await threads(t, id, 'draft')).toEqual([]);
  expect((await t.api<ProjectSummary[]>('GET', 'projects'))[0]).toMatchObject({ pageCount: 1, openThreads: 0 });
  const trash = join(t.library, folder, '.review/trash');
  const file = (await readdir(trash)).find((f) => f.endsWith('.html'))!;
  expect(await readFile(join(trash, file), 'utf8')).toContain('keep me');
  await rename(join(trash, file), join(t.library, folder, 'pages/home.html'));
  expect(await threads(t, id, 'draft')).toHaveLength(1);
});

test('project folders copied into the library show up, and a copy gets an id of its own', async () => {
  const library = await tempDir();
  const store = new FileStore(library);
  const { id, folder } = await store.createProject('דף נחיתה');
  expect(folder).toBe('דף-נחיתה');
  await store.writePage(id, 'home', page('x'));
  await cp(join(library, folder), join(library, 'a copy'), { recursive: true });
  await mkdir(join(library, 'loose/pages'), { recursive: true });
  await writeFile(join(library, 'loose/pages/home.html'), page('y'));
  await mkdir(join(library, 'holiday photos'));
  await mkdir(join(library, 'broken'));
  await writeFile(join(library, 'broken/project.json'), '{ "id": ');

  const list = await store.listProjects();
  expect(list.map((p) => [p.folder, p.name]).sort()).toEqual([['a copy', 'a copy'], ['loose', 'loose'], [folder, 'דף נחיתה']].sort());
  expect(list.find((p) => p.folder === folder)!.id).toBe(id);
  expect(new Set(list.map((p) => p.id)).size).toBe(3);
  expect(await readFile(join(library, 'broken/project.json'), 'utf8')).toBe('{ "id": '); // Left alone.
  expect((await new FileStore(library).listProjects()).map((p) => p.id).sort()).toEqual(list.map((p) => p.id).sort());
});

test('the sample project is copied once, into an empty library only', async () => {
  const sampleDir = await tempDir();
  await mkdir(join(sampleDir, 'pages'));
  await writeFile(join(sampleDir, 'pages/home.html'), page('sample'));
  const t = await startTestCore({ sampleDir });
  expect(await t.api('GET', 'projects')).toMatchObject([{ folder: 'demo-project', pageCount: 1 }]);
});

test('serving a page adds the bridge and the local Tailwind, and leaves the file alone', async () => {
  const t = await startTestCore();
  const html = page('x', '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>');
  const project = await makeProject(t, { home: html });
  const base = new URL(t.config.pagesBaseUrl);
  const url = `${base.pathname}${project.id}/draft/pages/home.html`;
  const served = await send(base.origin, url);
  expect(served.text).toMatch(/^<!doctype html><script src="[^"]+\/_dr\/bridge\.js"><\/script>/);
  expect(served.text).toContain(`src="${base.pathname}_dr/tailwind.js"`);
  expect(served.text).not.toContain('jsdelivr');
  expect((await send(base.origin, `${base.pathname}_dr/tailwind.js`)).text.length).toBeGreaterThan(100_000);
  expect((await send(base.origin, url, { headers: { 'if-none-match': String(served.headers.etag) } })).status).toBe(304);
  expect(await readFile(join(t.library, project.folder, 'pages/home.html'), 'utf8')).toBe(html);
});

test('boards: pages keep to their own canvas, in order, also in a published version', async () => {
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page('Home') });
  const get = (version: string = 'draft') => t.api<Project>('GET', `projects/${id}?version=${version}`);
  const spots = (p: Project) => Object.fromEntries(p.pages.map((x) => [x.id, [x.board ?? '', x.x]]));
  expect((await get()).boards).toEqual(['']);

  await cp(join(t.library, folder, 'pages/home.html'), join(t.library, folder, 'pages/cart.html'));
  await cp(join(t.library, folder, 'pages/home.html'), join(t.library, folder, 'pages/about.html'));
  await get();
  await t.api('PATCH', `projects/${id}/pages/cart`, { board: 'Shop' });
  await t.api('PATCH', `projects/${id}/pages/about`, { board: 'About us' });
  expect((await get()).boards).toEqual(['', 'Shop', 'About us']);
  expect(spots(await get())).toEqual({ home: ['', 0], cart: ['Shop', 0], about: ['About us', 0] });

  // A new file lands on the main board; a page that changes board goes right of the pages there.
  await cp(join(t.library, folder, 'pages/home.html'), join(t.library, folder, 'pages/new.html'));
  expect(spots(await get()).new).toEqual(['', 1560]);
  await t.api('PATCH', `projects/${id}/pages/new`, { board: 'Shop' });
  expect(spots(await get()).new).toEqual(['Shop', 1560]);

  await t.api('POST', `projects/${id}/publish`, { carryOpen: true });
  await t.api('PATCH', `projects/${id}/pages/cart`, { board: '' });
  await t.api('PATCH', `projects/${id}/pages/new`, { board: '' });
  expect((await get()).boards).toEqual(['', 'About us']);
  expect((await get('1')).boards).toEqual(['', 'Shop', 'About us']);
});

test('earlier states: kept at each comment and before each rewrite, listed while they differ from now', async () => {
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page('One') });
  const store = new FileStore(t.library);
  const past = () => t.api<PastPage[]>('GET', `projects/${id}/pages/home/past`);
  const base = new URL(t.config.pagesBaseUrl);
  const read = async (pastId: string, name = 'home') => send(base.origin, `${base.pathname}${id}/draft/pages/${name}.html?past=${encodeURIComponent(pastId)}`);

  const first = await pin(t, id, 'a');
  const second = await pin(t, id, 'b');
  expect(first.before).toBeTruthy();
  expect(second.before).toBe(first.before); // Nothing changed in between.
  expect(await past()).toEqual([]);

  // Changed by hand, so only the comment has kept the state before it.
  await writeFile(join(t.library, folder, 'pages/home.html'), page('Two'));
  expect((await past()).map((p) => p.id)).toEqual([first.before]);
  const shown = await read(first.before!);
  expect(shown.text).toContain('One');
  expect(shown.text).toContain('bridge.js');

  await store.writePage(id, 'home', page('Three'));
  await t.api('POST', `projects/${id}/publish`, { carryOpen: true });
  await store.writePage(id, 'home', page('Three')); // The same again keeps nothing.
  expect(await past()).toHaveLength(2);
  expect((await pin(t, id, 'c', 1)).before).toBe('v1');
  await store.writePage(id, 'home', page('Four'));
  const all = await past();
  expect(all.map((p) => p.version).sort()).toEqual([1, null, null, null].sort());
  expect(all.map((p) => p.at)).toEqual(all.map((p) => p.at).sort().reverse());

  for (const wrong of ['../../threads', 'v1', '', `${first.before}x`]) expect((await read(wrong)).status).toBe(404);
  expect((await read(first.before!, '..%2fhome')).status).toBe(404);
  await expect(t.api('GET', `projects/${id}/pages/none/past`)).rejects.toThrow('404');
});

test('a page keeps its last 100 states, and those that comments point to', async () => {
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page('0') });
  const { before } = await pin(t, id, 'first');
  const store = new FileStore(t.library);
  for (let i = 1; i <= 104; i++) await store.writePage(id, 'home', page(String(i)));
  const kept = await readdir(join(t.library, folder, '.review/past/home'));
  expect(kept).toHaveLength(100);
  expect(kept).toContain(`${before}.html`);
});

test('what Claude does is unread until the person opens it or answers', async () => {
  const t = await startTestCore();
  const { id } = await makeProject(t, { home: page('One') });
  const store = new FileStore(t.library);
  const claude = { id: 'claude', name: 'Claude', kind: 'ai' } as const;
  const { id: thread } = await pin(t, id, 'a');
  const state = async () => ({ thread: (await threads(t, id, 'draft'))[0]!, project: (await t.api<ProjectSummary[]>('GET', 'projects'))[0]! });
  expect((await state()).thread.unread).toBeUndefined();

  await store.updateThread(id, thread, { status: 'resolved', reply: 'Done' }, claude);
  const before = await state();
  expect(before.thread.unread).toBe(true);
  expect(before.project).toMatchObject({ openThreads: 0, unreadThreads: 1 });
  await t.api('PATCH', `projects/${id}/threads/${thread}`, { unread: false });
  const after = await state();
  expect(after.thread).toEqual({ ...before.thread, unread: undefined });
  expect(after.project.unreadThreads).toBe(0);

  await store.addReply(id, thread, 'One more thing', claude);
  expect((await state()).thread.unread).toBe(true);
  await t.api('POST', `projects/${id}/threads/${thread}/replies`, { body: 'Thanks' });
  expect((await state()).thread.unread).toBeUndefined();
});

test('project folders: made in the app or by hand, with a logo, and projects move in and out of them', async () => {
  const t = await startTestCore();
  const made = await t.api<{ id: string; name: string; logo: boolean }>('POST', 'groups', { name: 'Book Club' });
  expect(made).toMatchObject({ id: 'book-club', name: 'Book Club', logo: false });

  // A project made in the folder lives inside it.
  const inside = await t.api<Project>('POST', 'projects', { name: 'Site', group: 'book-club' });
  expect(inside.folder).toBe('book-club/site');

  // A folder dropped in by hand, with projects and a logo, is a project folder too.
  const loose = await makeProject(t, { home: page('Loose') });
  await mkdir(join(t.library, 'Acme'));
  await cp(join(t.library, loose.folder), join(t.library, 'Acme/web'), { recursive: true });
  await rename(join(t.library, loose.folder), join(t.library, 'Acme/mobile'));
  await writeFile(join(t.library, 'Acme/logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

  const groups = await t.api<{ id: string; name: string; logo: boolean }[]>('GET', 'groups');
  expect(groups.map((g) => [g.id, g.name, g.logo])).toEqual([['Acme', 'Acme', true], ['book-club', 'Book Club', false]]);
  const logo = await send(t.core.appUrl, '/api/groups/Acme/logo', { headers: t.headers });
  expect([logo.status, logo.text]).toEqual([200, '<svg xmlns="http://www.w3.org/2000/svg"/>']);

  const list = await t.api<ProjectSummary[]>('GET', 'projects');
  expect(list.filter((p) => p.group).map((p) => [p.folder, p.group]).sort()).toEqual([['Acme/mobile', 'Acme'], ['Acme/web', 'Acme'], ['book-club/site', 'book-club']]);
  // The copy got an id of its own; both still open.
  const web = list.find((p) => p.folder === 'Acme/web')!;
  expect(web.id).not.toBe(loose.id);
  expect((await t.api<Project>('GET', `projects/${loose.id}`)).pages.map((p) => p.id)).toEqual(['home']);

  // Moving keeps the id, the pages and the comments.
  await pin(t, loose.id, 'still here');
  await t.api('POST', `projects/${loose.id}/move`, { group: 'book-club' });
  await t.api('POST', `projects/${loose.id}/move`, { group: '' });
  const moved = await t.api<Project>('GET', `projects/${loose.id}`);
  expect([moved.folder, moved.pages.length]).toEqual(['mobile', 1]);
  expect((await threads(t, loose.id, 'draft')).map((x) => x.body)).toEqual(['still here']);
  expect(await readdir(join(t.library, 'Acme'))).toEqual(['logo.svg', 'web']);

  await expect(t.api('POST', `projects/${loose.id}/move`, { group: 'nope' })).rejects.toThrow(/nope/);
  await expect(t.api('POST', `projects/${loose.id}/move`, { group: '../x' })).rejects.toThrow();
});

test('a frame can be up to 10,000 px wide', async () => {
  const t = await startTestCore();
  const { id } = await makeProject(t, { home: page('Wide') });
  expect((await t.api<{ width: number }>('PATCH', `projects/${id}/pages/home`, { width: 8464 })).width).toBe(8464);
  await expect(t.api('PATCH', `projects/${id}/pages/home`, { width: 10_001 })).rejects.toThrow(/400/);
});

test('a page can be a picture: PNG or SVG dropped in, shown at its size, commented on, written by Claude', async () => {
  const t = await startTestCore();
  const { id, folder } = await makeProject(t, { home: page('Home') });
  // A 1x1 PNG, said to be 600x300 in its header.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAlgAAAEsCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await writeFile(join(t.library, folder, 'pages', 'Logo Dark.PNG'), png);
  await writeFile(join(t.library, folder, 'pages', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');

  const project = await t.api<Project>('GET', `projects/${id}`);
  const byId = Object.fromEntries(project.pages.map((p) => [p.id, p]));
  expect(byId['Logo-Dark']).toMatchObject({ name: 'Logo Dark', file: 'Logo-Dark.png', width: 600 });
  expect(byId.icon).toMatchObject({ file: 'icon.svg', width: 240 });
  expect(byId.home!.file).toBeUndefined();

  // The pages server shows it through a page of its own, at the height the picture needs.
  const base = new URL(t.config.pagesBaseUrl);
  const shown = await send(base.href, `${base.pathname}${id}/draft/pages/Logo-Dark.html`);
  expect(shown.status).toBe(200);
  expect(shown.text).toContain('content="width=600, height=300"');
  expect(shown.text).toContain('src="Logo-Dark.png"');
  const file = await send(base.href, `${base.pathname}${id}/draft/pages/Logo-Dark.png`);
  expect(file.status).toBe(200);

  expect((await pin(t, id, 'make it bigger', 'draft', 'Logo-Dark')).pageId).toBe('Logo-Dark');
  await t.api('DELETE', `projects/${id}/pages/icon`);
  expect((await t.api<Project>('GET', `projects/${id}`)).pages.map((p) => p.id).sort()).toEqual(['Logo-Dark', 'home']);
});
