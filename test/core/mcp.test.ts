import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Project, Thread } from '../../src/shared/types.ts';
import { linkBases } from '../../src/core/start.ts';
import { page, pin, startTestCore } from './harness.ts';

type Content = { type: string; text?: string; data?: string; mimeType?: string }[];

async function connect(t: Awaited<ReturnType<typeof startTestCore>>) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(t.core.mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${t.config.mcp.token}` } },
  }));
  onTestFinished(() => client.close());
  const raw = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, content: result.content as Content };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args?: Record<string, unknown>): Promise<any> => {
    const { isError, content } = await raw(name, args);
    if (isError) throw new Error(content[0]!.text);
    return JSON.parse(content[0]!.text!);
  };
  return { client, raw, call };
}

test('the comment loop: write, read comments, fix, reply, resolve', async () => {
  const t = await startTestCore({ screenshotter: { capture: async (url, width) => Buffer.from(`${width} ${url}`) } });
  const { client, raw, call } = await connect(t);

  const { tools } = await client.listTools();
  expect(tools.map((x) => x.name).sort()).toEqual([
    'change_board', 'create_folder', 'create_project', 'delete_board', 'delete_page', 'list_comments', 'list_folders', 'list_pages', 'list_projects', 'move_page',
    'move_project', 'open_link', 'read_page', 'reply_comment', 'resolve_comment', 'screenshot_page', 'write_file_page', 'write_page',
  ]);
  expect(client.getInstructions()).toContain('list_comments, read_page, write_page');

  await call('create_folder', { name: 'Shop' });
  expect(await call('list_folders', {})).toMatchObject([{ id: 'shop', name: 'Shop', hasLogo: false }]);
  const { id } = await call('create_project', { name: 'Landing', folder: 'shop' });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48"/></svg>').toString('base64');
  expect(await call('write_file_page', { project: id, page: 'icon-box', type: 'svg', base64: svg })).toMatchObject({ id: 'icon-box', file: 'icon-box.svg', width: 240 });
  expect((await raw('read_page', { project: id, page: 'icon-box' })).content[0]!.text).toMatch(/is a picture, not HTML/);
  await call('delete_page', { project: id, page: 'icon-box' });
  const home = await call('write_page', { project: 'landing', page: 'home', html: page('<h1>Old title</h1>') });
  expect(home).toEqual({ id: 'home', name: 'Home', x: 0, y: 0, width: 1440, link: expect.any(String) });
  // The link opens the app at the frame; with no home server, on this computer.
  expect(home.link).toBe(`http://127.0.0.1:0/#/p/${id}?frame=home`);
  expect(await call('write_page', { project: id, page: 'phone.html', html: page('p'), width: 390, name: 'Phone' })).toMatchObject({ id: 'phone', x: 1560, width: 390 });

  // People pin three comments: two on the draft, and one on a version they published.
  await pin(t, id, 'Make the title better');
  await pin(t, id, 'לא אוהב את הצבע');
  await t.api('POST', `projects/${id}/publish`, { carryOpen: true });
  await pin(t, id, 'On the published one', 1);

  const open = await call('list_comments', { project: 'Landing' });
  expect(open.map((c: { link: string }) => c.link.replace(/^.*#/, '#'))).toEqual([`#/p/${id}?comment=1`, `#/p/${id}?comment=2`, `#/p/${id}/1?comment=3`]);
  expect(open.map((c: { number: number; version: unknown; text: string }) => [c.number, c.version, c.text])).toEqual([
    [1, 'draft', 'Make the title better'], [2, 'draft', 'לא אוהב את הצבע'], [3, 1, 'On the published one'],
  ]);
  expect(open[0]).toMatchObject({ page: 'home', pin: { xPercent: 10, yPercent: 20 }, element: { selector: 'h1', tag: 'h1' }, author: 'Reviewer' });

  expect((await raw('read_page', { project: id, page: 'home' })).content[0]!.text).toContain('Old title');
  await call('write_page', { project: id, page: 'home', html: page('<h1>New title</h1>') });
  const { folder } = await t.api<Project>('GET', `projects/${id}`);
  expect(await readFile(join(t.library, folder, 'pages/home.html'), 'utf8')).toContain('New title');

  const shot = (await raw('screenshot_page', { project: id, page: 'home', width: 768 })).content[0]!;
  expect(shot).toMatchObject({ type: 'image', mimeType: 'image/png' });
  expect(Buffer.from(shot.data!, 'base64').toString()).toMatch(/^768 http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/p\w+\/draft\/pages\/home\.html$/);

  await call('reply_comment', { project: id, comment: 2, body: 'Which colour do you prefer?' });
  await call('resolve_comment', { project: id, comment: '#1', body: 'New title is in.' });
  await call('resolve_comment', { project: id, comment: 2, body: 'Done.' });
  await call('resolve_comment', { project: id, comment: open[2].id, body: 'Done too.' });
  expect(await call('list_comments', { project: id })).toEqual([]);

  const draft = await t.api<Thread[]>('GET', `projects/${id}/threads`);
  const claude = { id: 'claude', name: 'Claude', kind: 'ai' };
  expect(draft[0]).toMatchObject({ status: 'resolved', resolvedBy: claude, replies: [{ author: claude, body: 'New title is in.' }] });
  expect(draft[1]).toMatchObject({ status: 'resolved', replies: [{ body: 'Which colour do you prefer?' }, { body: 'Done.' }] });
  expect(await call('list_comments', { project: id, status: 'resolved', version: 1 })).toHaveLength(1);
});

test('errors say what is wrong and what to do', async () => {
  const t = await startTestCore();
  const { raw, call } = await connect(t);
  const error = async (name: string, args: Record<string, unknown>) => {
    const { isError, content } = await raw(name, args);
    expect(isError, name).toBe(true);
    return content[0]!.text;
  };
  expect(await error('list_pages', { project: 'nope' })).toContain('create_project');
  await call('create_project', { name: 'Twin' });
  await call('create_project', { name: 'Twin' });
  expect(await error('list_pages', { project: 'Twin' })).toContain('Use an id');
  const { id } = await call('create_project', { name: 'One' });
  await call('write_page', { project: id, page: 'home', html: page('x') });
  expect(await error('read_page', { project: id, page: '../project' })).toContain('Pages: home');
  expect(await error('write_page', { project: id, page: '../../x', html: 'x' })).toContain('page id');
  expect(await error('screenshot_page', { project: id, page: 'home' })).toContain('OCTOPIN_CHROMIUM');
  expect(await error('resolve_comment', { project: id, comment: 9, body: 'Done.' })).toContain('not found');
  expect(await error('resolve_comment', { project: id, comment: 1 })).toContain('body');

  await call('move_page', { project: id, page: 'home', x: 300, width: 390 });
  expect((await call('list_pages', { project: id })).pages).toEqual([{ id: 'home', name: 'Home', x: 300, y: 0, width: 390 }]);
  await call('delete_page', { project: id, page: 'home' });
  expect((await call('list_pages', { project: id })).pages).toEqual([]);
});

test('a design with two pages becomes one project with two boards', async () => {
  const t = await startTestCore();
  const { call } = await connect(t);
  await call('create_project', { name: 'Two boards' });
  const write = (id: string, board: string, more = {}) => call('write_page', { project: 'Two boards', page: id, html: page(id), board, ...more });
  expect(await write('welcome', '01 Onboarding', { x: 400, width: 390 })).toMatchObject({ board: '01 Onboarding', x: 400, width: 390 });
  await write('sign-up', '01 Onboarding', { width: 390 });
  await write('orders', '02 Orders');
  const project = await call('list_pages', { project: 'Two boards' });
  expect(project.boards).toEqual(['01 Onboarding', '02 Orders']);
  expect(project.pages.map((p: any) => [p.id, p.board, p.x])).toEqual([['orders', '02 Orders', 0], ['sign-up', '01 Onboarding', 910], ['welcome', '01 Onboarding', 400]]);
  // Writing a page again leaves it where it is.
  expect(await call('write_page', { project: 'Two boards', page: 'welcome', html: page('again') })).toMatchObject({ board: '01 Onboarding', x: 400 });
});

test('boards: rename, reorder and delete a whole board', async () => {
  const t = await startTestCore();
  const { call, raw } = await connect(t);
  const { id } = await call('create_project', { name: 'Boards' });
  await call('write_page', { project: id, page: 'home', html: page('h'), board: 'Web' });
  await call('write_page', { project: id, page: 'cart', html: page('c'), board: 'Web' });
  await call('write_page', { project: id, page: 'phone', html: page('p'), board: 'Mobile' });
  await call('write_page', { project: id, page: 'old', html: page('o'), board: 'Archive' });
  expect((await call('list_pages', { project: id })).boards).toEqual(['Web', 'Mobile', 'Archive']);

  expect(await call('change_board', { project: id, board: 'web', name: '01 Web' })).toEqual({ boards: ['01 Web', 'Mobile', 'Archive'], link: `http://127.0.0.1:0/#/p/${id}?board=01%20Web` });
  const pages = (await call('list_pages', { project: id })).pages;
  expect(pages.filter((p: { board?: string }) => p.board === '01 Web').map((p: { id: string }) => p.id).sort()).toEqual(['cart', 'home']);

  expect(await call('change_board', { project: id, board: 'Archive', position: 1 })).toMatchObject({ boards: ['Archive', '01 Web', 'Mobile'] });
  expect(await call('change_board', { project: id, board: 'Mobile', name: '02 Mobile', position: 2 })).toMatchObject({ boards: ['Archive', '02 Mobile', '01 Web'] });
  expect((await raw('change_board', { project: id, board: 'Archive', name: '01 Web' })).isError).toBe(true);
  expect((await raw('change_board', { project: id, board: 'Nope', position: 1 })).isError).toBe(true);
  expect((await raw('change_board', { project: id, board: 'Archive' })).isError).toBe(true);

  expect(await call('delete_board', { project: id, board: 'Archive' })).toEqual({ deleted: ['old'], boards: ['02 Mobile', '01 Web'] });
  expect((await call('list_pages', { project: id })).pages.map((p: { id: string }) => p.id).sort()).toEqual(['cart', 'home', 'phone']);
  const project = await t.api<Project>('GET', `projects/${id}`);
  const trash = await import('node:fs/promises').then((fs) => fs.readdir(join(t.library, project.folder, '.review/trash')));
  expect(trash.some((f) => f.startsWith('old-') && f.endsWith('.html'))).toBe(true);
});

test('links go to this computer, with a second one for the home server when there is one', () => {
  const main = 'http://127.0.0.1:4860';
  expect(linkBases(4860)).toEqual({ main });
  expect(linkBases(4860, 'http://192.0.2.10:4860', 'homeserver')).toEqual({ main, server: 'http://homeserver:4860' });
  expect(linkBases(4860, 'http://192.0.2.10:4860')).toEqual({ main, server: 'http://192.0.2.10:4860' });
  expect(linkBases(4860, undefined, undefined, 'http://homeserver:4860/')).toEqual({ main: 'http://homeserver:4860' });
});

test('a link the person pastes: open_link finds the frame, the board or the comment, and every tool takes it', async () => {
  const t = await startTestCore();
  const { call, raw } = await connect(t);
  const { id } = await call('create_project', { name: 'Links' });
  const home = await call('write_page', { project: id, page: 'home', html: page('<h1>Home</h1>'), board: '01 Web' });
  await call('write_page', { project: id, page: 'cart', html: page('c'), board: '01 Web' });
  await pin(t, id, 'Bigger title please');

  const frame = await call('open_link', { link: home.link });
  expect(frame).toMatchObject({ project: { id, name: 'Links' }, version: 'draft', board: '01 Web', frame: { id: 'home', name: 'Home' }, openComments: [1] });

  const comment = await call('open_link', { link: `http://homeserver:4860/#/p/${id}?comment=1` });
  expect(comment).toMatchObject({ board: '01 Web', frame: { id: 'home' }, comment: { number: 1, text: 'Bigger title please' } });

  const board = await call('open_link', { link: `http://homeserver:4860/#/p/${id}?board=01%20Web` });
  expect(board.frames.map((f: { id: string }) => f.id).sort()).toEqual(['cart', 'home']);

  // The link also works where a project or a page is asked for.
  expect((await raw('read_page', { project: home.link, page: home.link })).content[0]!.text).toContain('<h1>Home</h1>');
  expect((await raw('open_link', { link: 'http://homeserver:4860/' })).isError).toBe(true);
  expect((await raw('open_link', { link: `http://homeserver:4860/#/p/${id}?frame=nope` })).isError).toBe(true);
});
