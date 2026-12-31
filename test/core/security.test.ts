import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { makeProject, page, send, startTestCore } from './harness.ts';

test('pages server: no path leaves pages/ and assets/, not even through a symlink', async () => {
  const t = await startTestCore();
  const project = await makeProject(t, { home: page('Hello') });
  const dir = join(t.library, project.folder);
  await writeFile(join(t.root, 'secret.txt'), 'SECRET');
  await writeFile(join(dir, 'assets/ok.txt'), 'fine');
  await writeFile(join(dir, 'assets/.hidden'), 'SECRET');
  await mkdir(join(t.root, 'outside'));
  await writeFile(join(t.root, 'outside/x.html'), 'SECRET');
  await symlink(join(t.root, 'secret.txt'), join(dir, 'assets/link.txt'));
  await symlink(join(t.root, 'outside'), join(dir, 'assets/folder'));
  await symlink(join(dir, 'project.json'), join(dir, 'assets/project.txt'));

  const base = new URL(t.config.pagesBaseUrl);
  const get = (path: string) => send(base.origin, `${base.pathname}${project.id}/draft/${path}`);
  expect((await get('pages/home.html')).status).toBe(200);
  expect((await get('assets/ok.txt')).text).toBe('fine');

  for (const path of [
    'assets/link.txt', 'assets/folder/x.html', 'assets/project.txt', 'assets/.hidden', 'project.json', '.review/threads.json',
    'assets/../project.json', 'assets/../../../secret.txt', 'assets/%2e%2e/project.json', 'assets/..%2f..%2f..%2fsecret.txt',
    'assets/..%5c..%5csecret.txt', 'assets/%00', 'assets//ok.txt', 'assets/%', 'pages', 'assets/', '/etc/passwd',
  ]) {
    const answer = await get(path);
    expect(answer.status, path).toBe(404);
    expect(answer.text, path).not.toContain('SECRET');
  }
});

test('pages server: needs the key, and sandboxes every answer', async () => {
  const t = await startTestCore();
  const project = await makeProject(t, { home: page('Hello') });
  const base = new URL(t.config.pagesBaseUrl);
  const path = `${project.id}/draft/pages/home.html`;
  expect((await send(base.origin, `/wrong/${path}`)).status).toBe(404);
  expect((await send(base.origin, `/${path}`)).status).toBe(404);
  const answer = await send(base.origin, base.pathname + path);
  expect(answer.headers['content-security-policy']).toBe('sandbox allow-scripts allow-forms');
  expect(answer.headers['access-control-allow-origin']).toBeUndefined();
  expect((await send(base.origin, base.pathname + path, { method: 'POST' })).status).toBe(405);
});

test('a symlinked pages folder is not written through', async () => {
  const t = await startTestCore();
  await mkdir(join(t.library, 'evil'));
  await mkdir(join(t.root, 'outside'));
  await writeFile(join(t.library, 'evil/project.json'), JSON.stringify({ id: 'evil', name: 'Evil', pages: {} }));
  await symlink(join(t.root, 'outside'), join(t.library, 'evil/pages'));
  const { FileStore } = await import('../../src/core/file-store.ts');
  await expect(new FileStore(t.library).writePage('evil', 'home', '<p>')).rejects.toThrow('not a plain folder');
  await expect(stat(join(t.root, 'outside/home.html'))).rejects.toThrow();
});

test('both servers refuse a foreign Host', async () => {
  const t = await startTestCore();
  const { port } = new URL(t.core.appUrl);
  const pages = new URL(t.config.pagesBaseUrl);
  for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', '127.0.0.1:1', `0.0.0.0:${port}`]) {
    for (const path of ['/', '/healthz', '/api/config', '/mcp']) {
      expect((await send(t.core.appUrl, path, { headers: { ...t.headers, host } })).status, `${host} ${path}`).toBe(403);
    }
    expect((await send(pages.origin, `${pages.pathname}_dr/bridge.js`, { headers: { host } })).status).toBe(403);
  }
  const named = await send(t.core.appUrl, '/api/config', { headers: { cookie: t.headers.cookie, host: `localhost:${port}` } });
  expect(JSON.parse(named.text).pagesBaseUrl).toContain('http://localhost:');
});

test('API: session cookie, own Origin and JSON are all required', async () => {
  const t = await startTestCore();
  const status = async (method: string, headers: Record<string, string>) =>
    (await send(t.core.appUrl, '/api/projects', { method, headers, body: method === 'POST' ? '{"name":"X"}' : undefined })).status;
  const { cookie, origin } = t.headers;
  const json = { 'content-type': 'application/json' };

  expect(await status('GET', { cookie })).toBe(200);
  expect(await status('GET', {})).toBe(401);
  expect(await status('GET', { cookie: 'octopin_session=guess' })).toBe(401);
  expect(await status('GET', { cookie, origin: 'https://evil.example' })).toBe(403);
  expect(await status('GET', { cookie, origin: 'null' })).toBe(403);
  expect(await status('GET', { cookie, 'sec-fetch-site': 'cross-site' })).toBe(403);

  expect(await status('POST', { cookie, ...json })).toBe(403);
  expect(await status('POST', { cookie, ...json, origin: new URL(t.config.pagesBaseUrl).origin })).toBe(403);
  expect(await status('POST', { cookie, origin })).toBe(415);
  expect(await status('POST', { cookie, origin, 'content-type': 'text/plain' })).toBe(415);
  expect(await status('POST', { origin, ...json })).toBe(401);
  expect(await status('GET', { cookie })).toBe(200);
  expect(await t.api('GET', 'projects')).toEqual([]);
  expect(await status('POST', { cookie, origin, ...json })).toBe(200);
});

test('MCP: needs its own token and refuses a foreign Origin', async () => {
  const t = await startTestCore();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const status = async (headers: Record<string, string>) => (await send(t.core.appUrl, '/mcp', {
    method: 'POST', body, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  })).status;
  const authorization = `Bearer ${t.config.mcp.token}`;
  expect(await status({ authorization })).toBe(200);
  expect(await status({})).toBe(401);
  expect(await status({ authorization: 'Bearer wrong' })).toBe(401);
  expect(await status({ cookie: t.headers.cookie })).toBe(401);
  expect(await status({ authorization, origin: 'https://evil.example' })).toBe(403);
});

test('secrets: cookie flags, file mode, and they survive a restart', async () => {
  const t = await startTestCore();
  expect(String((await send(t.core.appUrl, '/')).headers['set-cookie'])).toMatch(/; HttpOnly; SameSite=Strict/);
  const file = join(t.root, 'data/config.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const before = await readFile(file, 'utf8');
  await startTestCore({ dataDir: join(t.root, 'data') });
  expect(await readFile(file, 'utf8')).toBe(before);
});

test('the UI folder is not a way out either', async () => {
  const t = await startTestCore();
  for (const path of ['/../data/config.json', '/%2e%2e/data/config.json', '/..%2fdata%2fconfig.json', '//etc/passwd']) {
    expect((await send(t.core.appUrl, path)).status, path).toBe(404);
  }
});
