import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { AppConfig, ServerEvent, SyncStatus, VersionRef } from '../shared/types.ts';
import type { Config } from './config.ts';
import { extraHosts, localServer, parseVersion, pathOf, readJsonBody, sendFile, sendJson } from './http.ts';
import { handleMcp, type McpContext } from './mcp.ts';
import type { Store } from './store.ts';
import { handleSync, type Scanner } from './sync.ts';
import { AppError, invalid, notFound, resolveInside, sameSecret } from './util.ts';

export interface AppOptions {
  store: Store;
  config: Config;
  uiDir: string;
  libraryLabel: string;
  pagesPort: number;
  version: string;
  mcp: McpContext;
  /** What the sync with the server copy is doing, on the computer. */
  syncStatus?: () => SyncStatus;
  /** On the server: answers the computer's sync at /sync/... */
  syncServe?: { scanner: Scanner; token: string };
}

// ---- What the API accepts ----

const name = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(10_000);
const position = z.number().min(-1e6).max(1e6).transform(Math.round);
const percent = z.number().min(0).max(100);

const Name = z.object({ name });
const groupId = z.string().max(200);
const NewProject = z.object({ name, group: groupId.optional() });
const Move = z.object({ group: groupId });
const PageChanges = z.object({
  name: name.optional(), x: position.optional(), y: position.optional(), width: z.number().int().min(240).max(10_000).optional(),
  board: z.string().trim().max(120).optional(),
});
const NewThread = z.object({
  version: z.union([z.literal('draft'), z.number().int().positive()]),
  pageId: z.string(), x: percent, y: percent, body: text,
  target: z.object({ selector: z.string().max(2000), tag: z.string().max(100), text: z.string().max(1000) }).nullable(),
});
const Reply = z.object({ body: text });
const ThreadChanges = z.object({ status: z.enum(['open', 'resolved']).optional(), body: text.optional(), unread: z.literal(false).optional() });
const Publish = z.object({ label: z.string().trim().max(120).optional(), carryOpen: z.boolean() });

// ---- Routes ----

interface Call { ids: string[]; version: VersionRef; body: unknown }
type Route = [method: string, path: string, run: (call: Call) => Promise<unknown>];

function routes({ store, config }: AppOptions): Route[] {
  const me = () => config.settings.me;
  const ok = { ok: true };
  return [
    ['PATCH', 'me', ({ body }) => config.rename(Name.parse(body).name)],
    ['GET', 'projects', () => store.listProjects()],
    ['POST', 'projects', ({ body }) => { const { name, group } = NewProject.parse(body); return store.createProject(name, group); }],
    ['POST', 'projects/*/move', ({ ids: [id], body }) => store.moveProject(id!, Move.parse(body).group)],
    ['GET', 'groups', () => store.listGroups()],
    ['POST', 'groups', ({ body }) => store.createGroup(Name.parse(body).name)],
    ['GET', 'projects/*', ({ ids: [id], version }) => store.getProject(id!, version)],
    ['PATCH', 'projects/*', ({ ids: [id], body }) => store.renameProject(id!, Name.parse(body).name)],
    ['PATCH', 'projects/*/pages/*', ({ ids: [id, page], body }) => store.updatePage(id!, page!, PageChanges.parse(body))],
    ['DELETE', 'projects/*/pages/*', ({ ids: [id, page] }) => store.deletePage(id!, page!).then(() => ok)],
    ['GET', 'projects/*/pages/*/past', ({ ids: [id, page] }) => store.listPast(id!, page!)],
    ['GET', 'projects/*/threads', ({ ids: [id], version }) => store.listThreads(id!, version)],
    ['POST', 'projects/*/threads', ({ ids: [id], body }) => store.addThread(id!, NewThread.parse(body), me())],
    ['POST', 'projects/*/threads/*/replies', ({ ids: [id, thread], body }) => store.addReply(id!, thread!, Reply.parse(body).body, me())],
    ['PATCH', 'projects/*/threads/*', ({ ids: [id, thread], body }) => store.updateThread(id!, thread!, ThreadChanges.parse(body), me())],
    ['DELETE', 'projects/*/threads/*', ({ ids: [id, thread] }) => store.deleteThread(id!, thread!).then(() => ok)],
    ['POST', 'projects/*/publish', ({ ids: [id], body }) => store.publish(id!, Publish.parse(body))],
  ];
}

/** The values in the places of "*", or null when the path is another one. */
function match(pattern: string, path: string[]): string[] | null {
  const steps = pattern.split('/');
  if (steps.length !== path.length || !steps.every((step, i) => step === '*' || step === path[i])) return null;
  return path.filter((_, i) => steps[i] === '*');
}

// ---- Server ----

/** The app's own origin: the UI, the API behind it, and MCP. */
export function createAppServer(options: AppOptions): Server {
  const { config, store, uiDir, libraryLabel, pagesPort } = options;
  const table = routes(options);
  const secrets = config.settings;

  function appConfig(req: IncomingMessage): AppConfig {
    const hostname = req.headers.host!.split(':')[0];
    return {
      pagesBaseUrl: `http://${hostname}:${pagesPort}/${secrets.pageKey}/`,
      me: config.settings.me,
      mcp: { url: `http://127.0.0.1:${req.socket.localPort}/mcp`, token: secrets.mcpToken },
      libraryLabel,
      linkBase: options.mcp.links?.main ?? `http://${req.headers.host}`,
    };
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string[]): Promise<void> {
    const cookie = /(?:^|;\s*)octopin_session=([^;]*)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    if (!sameSecret(cookie, secrets.sessionToken)) throw new AppError(401, 'no_session', 'Reload the Octopin window.');

    const reading = req.method === 'GET';
    if (!reading) {
      if (!req.headers.origin) throw new AppError(403, 'bad_origin', 'This request did not come from the Octopin window.');
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
        throw new AppError(415, 'not_json', 'Requests must be sent as application/json.');
      }
    }
    if (reading && path.join('/') === 'config') return sendJson(res, appConfig(req));
    if (reading && path.join('/') === 'events') return streamEvents(res, store);
    if (reading && path.join('/') === 'sync') {
      return sendJson(res, options.syncStatus?.() ?? { state: 'off', server: null, lastOk: null, pending: 0, message: null, conflicts: 0 });
    }
    if (reading && path.length === 3 && path[0] === 'groups' && path[2] === 'logo') {
      const file = await store.groupLogo(path[1]!);
      if (!file) throw notFound('The logo');
      res.setHeader('Cache-Control', 'no-cache');
      return sendFile(req, res, file);
    }

    for (const [method, pattern, run] of table) {
      const ids = method === req.method && match(pattern, path);
      if (!ids) continue;
      const version = parseVersion(new URLSearchParams(req.url!.split('?')[1]).get('version') ?? 'draft');
      if (!version) throw invalid('version must be "draft" or a number.');
      return sendJson(res, await run({ ids, version, body: reading ? {} : await readJsonBody(req, 1e6) }));
    }
    throw notFound('The address');
  }

  async function ui(req: IncomingMessage, res: ServerResponse, path: string[]): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new AppError(405, 'method', 'This address can only be read.');
    const isPage = path.join('') === '' || path.join('/') === 'index.html';
    const file = await resolveInside(uiDir, isPage ? ['index.html'] : path);
    if (!file) throw notFound(isPage ? 'The built user interface (npm run build:ui)' : 'The file');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
      `frame-src ${['127.0.0.1', 'localhost', ...extraHosts].map((h) => `http://${h}:${pagesPort}`).join(' ')}`, "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
    ].join('; '));
    res.setHeader('Referrer-Policy', 'same-origin');
    if (isPage) res.setHeader('Set-Cookie', `octopin_session=${secrets.sessionToken}; HttpOnly; SameSite=Strict; Path=/api`);
    if (path[0] === 'assets') res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); // Vite puts a hash in these names.
    await sendFile(req, res, file);
  }

  return localServer(async (req, res) => {
    const path = pathOf(req);
    if (!path) throw invalid('The address is malformed.');
    if (path[0] === 'healthz') return sendJson(res, { ok: true, app: 'octopin', version: options.version });
    if (path[0] === 'sync' && options.syncServe) return handleSync(req, res, path.slice(1), options.syncServe);
    if (path[0] !== 'api' && path[0] !== 'mcp') return ui(req, res, path);

    const { origin } = req.headers;
    const site = req.headers['sec-fetch-site'];
    if ((origin !== undefined && origin !== `http://${req.headers.host}`) || site === 'cross-site' || site === 'same-site') {
      throw new AppError(403, 'bad_origin', 'This request came from another website.');
    }
    if (path[0] === 'api') return api(req, res, path.slice(1));

    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!sameSecret(token, secrets.mcpToken)) {
      throw new AppError(401, 'bad_token', 'Wrong or missing token. Copy the command again from "Connect Claude" in Octopin.');
    }
    return handleMcp(req, res, options.mcp);
  });
}

function streamEvents(res: ServerResponse, store: Store): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  res.write('retry: 1000\n\n');
  const stop = store.onEvent((event: ServerEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`));
  const beat = setInterval(() => res.write(': still here\n\n'), 20_000);
  res.on('close', () => { stop(); clearInterval(beat); });
}
