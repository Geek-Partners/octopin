import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { startCore, type CoreOptions } from '../../src/core/start.ts';
import type { AppConfig, Project, Thread } from '../../src/shared/types.ts';
import { coreProgram, startOutside } from './outside.ts';

export interface Answer { status: number; headers: Record<string, string | string[] | undefined>; text: string }

/** Plain node:http, because fetch() cleans up the very paths and headers these tests need to send. */
export function send(url: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: options.method ?? 'GET', headers: options.headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject).end(options.body);
  });
}

export async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'octopin-')));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A running core on free ports with its own library, and a signed-in way to call its API. */
export async function startTestCore(extra: Partial<CoreOptions> = {}) {
  const root = await tempDir();
  const library = join(root, 'library');
  const uiDir = join(root, 'ui');
  await mkdir(uiDir);
  await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>UI</title>');
  const core = await (coreProgram ? startOutside.bind(null, coreProgram) : startCore)({
    libraryPath: library, libraryLabel: '~/Octopin', dataDir: join(root, 'data'), uiDir,
    bind: '127.0.0.1', appPort: 0, pagesPort: 0, ...extra,
  });
  onTestFinished(() => core.close());

  const cookie = String((await send(core.appUrl, '/')).headers['set-cookie']).split(';')[0]!;
  const headers = { cookie, origin: core.appUrl, 'content-type': 'application/json' };
  const api = async <T = unknown>(method: string, path: string, body?: unknown): Promise<T> => {
    const answer = await send(core.appUrl, `/api/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (answer.status !== 200) throw new Error(`${answer.status} ${answer.text}`);
    return JSON.parse(answer.text) as T;
  };
  const config = await api<AppConfig>('GET', 'config');
  return { core, root, library, headers, api, config };
}

export const page = (body: string, head = '') =>
  `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>T</title>${head}</head><body>${body}</body></html>`;

/** Creates a project with the given pages by putting files in its folder, as a person would. */
export async function makeProject(t: Awaited<ReturnType<typeof startTestCore>>, pages: Record<string, string>): Promise<Project> {
  const project = await t.api<Project>('POST', 'projects', { name: 'My project' });
  for (const [id, html] of Object.entries(pages)) await writeFile(join(t.library, project.folder, 'pages', `${id}.html`), html);
  return t.api<Project>('GET', `projects/${project.id}`);
}

export const pin = (t: Awaited<ReturnType<typeof startTestCore>>, projectId: string, body: string, version: 'draft' | number = 'draft', pageId = 'home') =>
  t.api<Thread>('POST', `projects/${projectId}/threads`, { version, pageId, x: 10, y: 20, body, target: { selector: 'h1', tag: 'h1', text: 'Hi' } });
