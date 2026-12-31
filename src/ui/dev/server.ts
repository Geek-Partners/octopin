// Development only: the UI with hot reload, an in-memory fake of the core's API and five sample pages.
// Run: node src/ui/dev/server.ts. Nothing here is part of the production build.
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';
import { bridgeScript } from '../../core/bridge.ts';
import type {
  AppConfig, Group, Author, PageMeta, PastPage, Project, ProjectSummary, ServerEvent, Thread, VersionMeta, VersionRef,
} from '../../shared/types.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const ui = fileURLToPath(new URL('..', import.meta.url));
const viteConfig = fileURLToPath(new URL('../../../vite.config.ts', import.meta.url));
const tailwind = createRequire(import.meta.url).resolve('@tailwindcss/browser');

interface FakeProject {
  id: string;
  name: string;
  group?: string;
  pages: PageMeta[];
  html: Map<string, string>;
  /** Earlier HTML of the pages, by the id of the copy. */
  past?: Map<string, PastPage & { pageId: string; html: string }>;
  threads: Thread[];
  versions: Array<VersionMeta & { pages: PageMeta[]; html: Map<string, string> }>;
}

const me: Author = { id: 'me', name: 'Dana Levi', kind: 'person' };
export const claude: Author = { id: 'claude', name: 'Claude', kind: 'ai' };
export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });

async function sampleProject(): Promise<FakeProject> {
  const html = new Map<string, string>();
  const page = async (id: string, name: string, x: number, width: number): Promise<PageMeta> => {
    html.set(id, await readFile(`${here}pages/${id}.html`, 'utf8'));
    return { id, name, x, y: 0, width, rev: '1' };
  };
  const pages = [
    await page('home', 'Home', 0, 1440),
    await page('pricing', 'Pricing', 1560, 1440),
    await page('dashboard', 'Dashboard', 3120, 1440),
    await page('welcome', 'עמוד הבית', 4680, 768),
    await page('mobile', 'Home, mobile', 5568, 390),
  ];
  const thread = (number: number, pageId: string, x: number, y: number, body: string, more: Partial<Thread> = {}): Thread => ({
    id: `t${number}`, number, version: 'draft', pageId, x, y, target: null, author: me, body, status: 'open',
    resolvedBy: null, createdAt: ago(200 - number * 30), updatedAt: ago(200 - number * 30), replies: [], ...more,
  });
  return {
    id: 'sample', name: 'Orchard website', pages, html, versions: [],
    threads: [
      thread(1, 'home', 11.5, 13, 'The headline can be shorter. Two lines at most.', {
        replies: [{ id: 'r1', author: claude, body: 'Cut to five words. It now fits on two lines.', createdAt: ago(20) }],
      }),
      thread(2, 'pricing', 50, 36, 'Make the middle plan stand out more.'),
      thread(3, 'welcome', 70, 30, 'הכותרת יפה, אבל הכפתור צריך להיות קרוב יותר לטקסט.'),
      thread(4, 'home', 80, 62, 'These cards need more space between them.', { status: 'resolved', resolvedBy: claude }),
    ],
  };
}

/** The same pages on two boards, as a design with two pages comes in. */
async function projectWithBoards(): Promise<FakeProject> {
  const { pages, html, threads } = await sampleProject();
  return {
    id: 'boards', name: 'Orchard on boards', html, versions: [],
    pages: pages.map((page) => (page.id === 'home' || page.id === 'mobile' ? { ...page, board: 'Home flow' } : { ...page, board: 'Shop and orders' })),
    threads,
  };
}

export async function startDevServer({ port = 4870 } = {}) {
  const groups: Group[] = [{ id: 'saltspoke', name: 'Saltspoke', logo: false, logoRev: '0' }];
  const projects = [
    await sampleProject(),
    { id: 'empty', name: 'Summer campaign', pages: [], html: new Map(), threads: [], versions: [] } as FakeProject,
    await projectWithBoards(),
  ];
  const streams = new Set<ServerResponse>();
  const emit = (event: ServerEvent) => {
    for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const find = (id: string | undefined) => {
    const project = projects.find((p) => p.id === id);
    if (!project) throw failure(404, 'This project does not exist.');
    return project;
  };
  const refOf = (value: string | null | undefined): VersionRef => (!value || value === 'draft' ? 'draft' : Number(value));
  const contentOf = (project: FakeProject, ref: VersionRef) => {
    const content = ref === 'draft' ? project : project.versions.find((v) => v.number === ref);
    if (!content) throw failure(404, 'This version does not exist.');
    return content;
  };
  const view = (project: FakeProject, ref: VersionRef): Project => ({
    id: project.id, name: project.name, folder: project.id, version: ref, pages: contentOf(project, ref).pages,
    boards: [...new Set(contentOf(project, ref).pages.map((p) => p.board ?? ''))],
    versions: project.versions.map(({ number, label, publishedAt }) => ({ number, label, publishedAt })),
  });

  const keepPast = (project: FakeProject, pageId: string) => {
    const copy = { id: `past${crypto.randomUUID().slice(0, 8)}`, at: new Date().toISOString(), version: null, width: project.pages.find((p) => p.id === pageId)!.width };
    (project.past ??= new Map()).set(copy.id, { ...copy, pageId, html: project.html.get(pageId)! });
    return copy.id;
  };

  // ---- The API ----

  function answer(method: string, url: URL, body: any): unknown {
    const [, , area, id, kind, item, extra] = url.pathname.split('/').map(decodeURIComponent);
    const version = refOf(url.searchParams.get('version'));
    const now = new Date().toISOString();

    if (area === 'config') {
      const mcp = { url: `${appUrl}/mcp`, token: 'sample-token-for-development-only' };
      return { pagesBaseUrl, me, mcp, libraryLabel: '~/Octopin', linkBase: appUrl } satisfies AppConfig;
    }
    if (area === 'me') return Object.assign(me, { name: body.name });
    if (area === 'groups') {
      if (method === 'POST') {
        groups.push({ id: body.name.toLowerCase().replace(/\W+/g, '-'), name: body.name, logo: false, logoRev: '0' });
        emit({ type: 'projects' });
        return groups.at(-1);
      }
      return groups;
    }
    if (area !== 'projects') throw failure(404, 'Not found.');

    if (!id && method === 'GET') {
      return projects.map((p): ProjectSummary => ({
        id: p.id, name: p.name, folder: p.id, group: p.group ?? '', pageCount: p.pages.length,
        openThreads: p.threads.filter((t) => t.status === 'open').length,
        unreadThreads: p.threads.filter((t) => t.unread).length, updatedAt: ago(12),
      }));
    }
    if (!id) {
      const made: FakeProject = { id: crypto.randomUUID(), name: body.name, group: body.group || undefined, pages: [], html: new Map(), threads: [], versions: [] };
      projects.push(made);
      emit({ type: 'projects' });
      return view(made, 'draft');
    }

    const project = find(id);
    const changed = (type: 'project' | 'threads') => {
      emit({ type, projectId: project.id });
      emit({ type: 'projects' });
    };
    if (!kind) return view(project, version);
    if (kind === 'pages' && extra === 'past') {
      const now = project.html.get(item!);
      const published = project.versions.filter((v) => v.html.has(item!) && v.html.get(item!) !== now)
        .map((v): PastPage => ({ id: `v${v.number}`, at: v.publishedAt, version: v.number, width: v.pages.find((p) => p.id === item)!.width }));
      const kept = [...(project.past?.values() ?? [])].filter((p) => p.pageId === item && p.html !== now);
      return [...kept, ...published].sort((a, b) => b.at.localeCompare(a.at));
    }
    if (kind === 'pages') {
      project.pages = project.pages.map((p) => (p.id === item ? { ...p, ...body } : p));
      changed('project');
      return project.pages.find((p) => p.id === item);
    }
    if (kind === 'move') {
      project.group = body.group || undefined;
      emit({ type: 'projects' });
      return { id: project.id };
    }
    if (kind === 'publish') {
      const meta: VersionMeta = { number: project.versions.length + 1, label: body.label ?? '', publishedAt: now };
      project.versions.push({ ...meta, pages: project.pages, html: new Map(project.html) });
      for (const thread of project.threads) {
        if (thread.version === 'draft' && (thread.status === 'resolved' || !body.carryOpen)) thread.version = meta.number;
      }
      changed('project');
      changed('threads');
      return meta;
    }
    if (kind !== 'threads') throw failure(404, 'Not found.');
    if (!item && method === 'GET') return project.threads.filter((t) => t.version === version);
    if (!item) {
      const made: Thread = {
        ...body, id: crypto.randomUUID(), number: Math.max(0, ...project.threads.map((t) => t.number)) + 1, author: { ...me },
        status: 'open', resolvedBy: null, createdAt: now, updatedAt: now, replies: [],
        before: body.version === 'draft' ? keepPast(project, body.pageId) : `v${body.version}`,
      };
      project.threads.push(made);
      changed('threads');
      return made;
    }
    const thread = project.threads.find((t) => t.id === item);
    if (!thread) throw failure(404, 'This comment does not exist.');
    if (method === 'DELETE') project.threads = project.threads.filter((t) => t !== thread);
    else if (extra === 'replies') thread.replies.push({ id: crypto.randomUUID(), author: { ...me }, body: body.body, createdAt: now });
    else if (body.unread === false) delete thread.unread;
    else Object.assign(thread, body, body.status && { resolvedBy: body.status === 'resolved' ? { ...me } : null });
    changed('threads');
    return method === 'DELETE' ? { ok: true } : thread;
  }

  const readBody = async (request: IncomingMessage) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    return text ? JSON.parse(text) : {};
  };

  const app = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return vite.middlewares(request, response);
    if (url.pathname === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }).write(':\n\n');
      streams.add(response);
      request.on('close', () => streams.delete(response));
      return;
    }
    let status = 200;
    let result: unknown;
    try {
      result = answer(request.method!, url, await readBody(request));
    } catch (error) {
      status = (error as { status?: number }).status ?? 500;
      result = { error: { code: 'failed', message: (error as Error).message } };
    }
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  });

  const vite = await createVite({
    configFile: viteConfig,
    root: ui,
    server: { middlewareMode: true, hmr: { server: app } },
    appType: 'spa',
    logLevel: 'warn',
  });

  // ---- The pages origin: /key/<project>/<version>/pages/<page>.html ----

  const pagesServer = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    const [, , id, ref, , file] = url.pathname.split('/').map(decodeURIComponent);
    const script = id === 'bridge.js' ? bridgeScript : id === 'tailwind.js' ? await readFile(tailwind) : null;
    if (script) return void response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(script);
    const project = projects.find((p) => p.id === id);
    const past = url.searchParams.get('past');
    const html = project && past ? project.past?.get(past)?.html : project && contentOf(project, refOf(ref)).html.get(file?.replace(/\.html$/, '') ?? '');
    if (!html) return void response.writeHead(404).end('Not found');
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': 'sandbox allow-scripts allow-forms',
    });
    response.end(
      html
        .replace('<head>', '<head><script src="/key/bridge.js"></script>')
        .replace('https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4', '/key/tailwind.js'),
    );
  });

  const listen = (server: typeof app, at: number) =>
    new Promise<number>((resolve) => {
      server.listen(at, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  const appUrl = `http://127.0.0.1:${await listen(app, port)}`;
  const pagesBaseUrl = `http://127.0.0.1:${await listen(pagesServer, port && port + 1)}/key/`;

  return {
    url: appUrl,
    projects,
    emit,
    /** What Claude's write_page does: new HTML for a page, or a new page right of the last one. */
    writePage(projectId: string, page: Partial<PageMeta> & { id: string }, html: string) {
      const project = find(projectId);
      const old = project.pages.find((p) => p.id === page.id);
      const right = Math.max(0, ...project.pages.map((p) => p.x + p.width + 120));
      if (old) keepPast(project, old.id);
      const next = { name: page.id, x: right, y: 0, width: 1440, ...old, ...page, rev: crypto.randomUUID() };
      project.pages = [...project.pages.filter((p) => p !== old), next];
      project.html.set(page.id, html);
      emit({ type: 'project', projectId });
    },
    async close() {
      for (const server of [app, pagesServer]) {
        server.close();
        server.closeAllConnections();
      }
      await vite.close();
    },
  };
}

if (import.meta.main) {
  const { url } = await startDevServer();
  console.log(`Octopin UI with sample data: ${url}`);
}
