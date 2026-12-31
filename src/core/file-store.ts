import { watch, type FSWatcher } from 'chokidar';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import type {
  Author, Group, PageMeta, PastPage, Project, ProjectSummary, ServerEvent, Thread, VersionMeta, VersionRef,
} from '../shared/types.ts';
import type { BoardChanges, NewThread, PageChanges, Store, ThreadChanges } from './store.ts';
import {
  AppError, errorCode, IMAGE_TYPES, imageSize, invalid, Locks, newId, notFound, orNull, readJson, resolveInside, writeAtomic, writeJson,
} from './util.ts';

export const PAGE_ID = /^[a-z0-9][a-z0-9-_]{0,63}$/i;
const GAP = 120;
const DEFAULT_WIDTH = 1440;
/** "<time in ms>-<hash of the HTML>" */
const PAST_ID = /^(\d{13})-([\w-]{12})$/;
/** Kept copies per page. Copies a comment points to stay on top of these. */
const MAX_PAST = 100;
/** A page file: HTML, or a picture shown as it is. */
const PAGE_FILE = new RegExp(`\\.(html|${IMAGE_TYPES.join('|')})$`, 'i');
const stemOf = (file: string) => file.replace(PAGE_FILE, '');
const isHtml = (file: string) => /\.html$/i.test(file);
/** Largest picture a page may be. */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

/** A project folder's logo, the first of these that exists. */
const LOGOS = ['logo.svg', 'logo.png', 'logo.jpg', 'logo.webp'];
const GROUP_FILE = 'folder.json';
const GroupFile = z.looseObject({ name: z.string().trim().min(1).optional().catch(undefined) });

/** A folder name made from a name people gave. */
function slug(name: string, fallback: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || fallback;
}

const PageEntry = z.object({
  name: z.string().min(1), x: z.number(), y: z.number(), width: z.number().min(240).max(10_000),
  board: z.string().trim().min(1).optional().catch(undefined),
});
type PageEntry = z.infer<typeof PageEntry>;

/** Unknown fields are kept, so a hand-edited file loses nothing. */
const ProjectFile = z.looseObject({
  id: z.string().regex(PAGE_ID).optional().catch(undefined),
  name: z.string().trim().min(1).optional().catch(undefined),
  /** Only the order of the boards; a board exists while a page is on it. */
  boards: z.array(z.string()).optional().catch(undefined),
  pages: z.record(z.string(), z.unknown()).catch({}),
});

interface ProjectData {
  id: string;
  name: string;
  boards: string[];
  pages: Map<string, PageEntry>;
  rest: Record<string, unknown>;
}

interface ThreadsData { next: number; threads: Thread[] }

/** The place right of the last of these pages. */
function nextTo(pages: PageEntry[]): { x: number; y: number } {
  const last = pages.reduce<PageEntry | null>((a, b) => (a && a.x + a.width >= b.x + b.width ? a : b), null);
  return last ? { x: last.x + last.width + GAP, y: last.y } : { x: 0, y: 0 };
}

/** The main board first, then the others in their saved order; new ones go last. */
function boardsOf(pages: Iterable<{ board?: string }>, order: string[]): string[] {
  const used = new Set([...pages].map((page) => page.board ?? ''));
  return [...new Set(['', ...order, ...used])].filter((board) => used.has(board));
}

/** A page that comes to another board without a place there goes right of the last one on it. */
function changePage(data: ProjectData, pageId: string, { board, ...changes }: PageChanges, isNew = false): void {
  const entry = data.pages.get(pageId)!;
  if (board !== undefined && (isNew || board !== (entry.board ?? ''))) {
    const others = [...data.pages.values()].filter((page) => page !== entry && (page.board ?? '') === board);
    Object.assign(entry, nextTo(others), { board: board || undefined });
    data.boards = boardsOf(data.pages.values(), data.boards).filter(Boolean);
  }
  Object.assign(entry, defined(changes));
}

/** Projects as plain folders in the library. The disk is the only truth: nothing read from it is kept in memory. */
export class FileStore implements Store {
  #locks = new Locks();
  /** Where each project was last seen. Only a hint, checked on every use. */
  #folders = new Map<string, string>();
  /** Project folders found by the last scan. */
  #groups: Group[] = [];
  #listeners = new Set<(event: ServerEvent) => void>();
  #watcher: FSWatcher | null = null;
  #timers = new Map<string, NodeJS.Timeout>();

  constructor(readonly library: string) {}

  // ---- Projects ----

  async listProjects(): Promise<ProjectSummary[]> {
    await this.#scan();
    const summaries = await Promise.all([...this.#folders].map(async ([id, folder]) => {
      try {
        return await this.#summary(id, folder);
      } catch (error) {
        console.error(`Project folder "${folder}" could not be read: ${(error as Error).message}`);
        return null;
      }
    }));
    return summaries.filter((s) => s !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async #summary(id: string, folder: string): Promise<ProjectSummary> {
    const { data, pages } = await this.#draft(id, folder);
    const latest = (await this.#versions(folder)).at(-1);
    const threads = (await Promise.all([
      this.#visibleThreads(folder, 'draft', pages),
      latest ? this.#visibleThreads(folder, latest.number) : [],
    ])).flat();

    const files = ['project.json', '.review/threads.json', ...pages.map((p) => `pages/${p.file ?? `${p.id}.html`}`)];
    const times = await Promise.all(files.map((f) => stat(this.#path(folder, f)).then((s) => s.mtimeMs, () => 0)));
    return {
      id, name: data.name, folder, group: folder.includes('/') ? folder.split('/')[0]! : '', pageCount: pages.length,
      openThreads: threads.filter((t) => t.status === 'open').length, unreadThreads: threads.filter((t) => t.unread).length,
      updatedAt: new Date(Math.max(...times)).toISOString(),
    };
  }

  async createProject(name: string, group = ''): Promise<Project> {
    const base = slug(name, 'project');
    const id = newId('p');
    if (group) await this.#mustGroup(group);
    await this.#locks.run('', async () => {
      for (let n = 1; ; n++) {
        const folder = (group ? `${group}/` : '') + (n === 1 ? base : `${base}-${n}`);
        try {
          await mkdir(join(this.library, folder));
        } catch (error) {
          if (errorCode(error) === 'EEXIST') continue;
          throw error;
        }
        await this.#saveProject(folder, { id, name, boards: [], pages: new Map(), rest: {} });
        await mkdir(this.#path(folder, 'pages'));
        await mkdir(this.#path(folder, 'assets'));
        this.#folders.set(id, folder);
        return;
      }
    });
    this.#emit({ type: 'projects' });
    return this.getProject(id);
  }

  async getProject(projectId: string, version: VersionRef = 'draft'): Promise<Project> {
    const folder = await this.#folderOf(projectId);
    const { data, pages } = version === 'draft' ? await this.#draft(projectId, folder) : await this.#frozen(folder, version);
    const current = version === 'draft' ? data : await this.#loadProject(folder);
    return {
      id: projectId, name: current?.name ?? data.name, folder, version, pages, boards: boardsOf(pages, data.boards),
      versions: await this.#versions(folder),
    };
  }

  async renameProject(projectId: string, name: string): Promise<Project> {
    await this.#change(projectId, (data) => { data.name = name; });
    return this.getProject(projectId);
  }

  // ---- Pages ----

  async readPage(projectId: string, pageId: string, version: VersionRef = 'draft'): Promise<string> {
    if (!PAGE_ID.test(pageId)) throw notFound(`Page "${pageId}"`);
    const path = await this.resolveFile(projectId, version, ['pages', `${pageId}.html`]);
    if (path) return readFile(path, 'utf8');
    const picture = await this.imagePage(projectId, version, pageId);
    if (!picture) throw notFound(`Page "${pageId}"`);
    return imagePageHtml(picture);
  }

  /** A page that is a picture: its file, the width it is shown at and the size it has. Null for an HTML page. */
  async imagePage(projectId: string, version: VersionRef, pageId: string): Promise<ImagePage | null> {
    const { pages } = await this.getProject(projectId, version);
    const page = pages.find((p) => p.id === pageId);
    if (!page?.file) return null;
    const path = await this.resolveFile(projectId, version, ['pages', page.file]);
    if (!path) return null;
    const head = await readHead(path);
    const type = page.file.split('.').pop()!;
    return { file: page.file, width: page.width, natural: imageSize(head, type) };
  }

  async writeFilePage(projectId: string, pageId: string, type: string, bytes: Buffer, changes: PageChanges = {}): Promise<PageMeta> {
    if (!PAGE_ID.test(pageId)) {
      throw invalid('A page id may hold only English letters, digits, "-" and "_", for example "logo" or "icon-search".');
    }
    const ext = type.toLowerCase().replace(/^\./, '');
    if (!(IMAGE_TYPES as readonly string[]).includes(ext)) throw invalid(`A file page is one of: ${IMAGE_TYPES.join(', ')}.`);
    if (bytes.length > MAX_IMAGE_BYTES) throw invalid('The file is larger than 40 MB.');
    const natural = imageSize(bytes, ext);
    if (!natural) throw invalid(`This does not look like a ${ext.toUpperCase()} file, or it does not say its size.`);
    let id = pageId;
    await this.#change(projectId, async (data, folder) => {
      await this.#ownDir(folder, 'pages');
      id = (await this.#pageIds(folder)).find((known) => known.toLowerCase() === pageId.toLowerCase()) ?? pageId;
      const old = await this.#fileOf(folder, id);
      if (old && isHtml(old)) throw invalid(`"${id}" is an HTML page. Give the file another page id, or delete that page first.`);
      if (old && old !== `${id}.${ext}`) await rm(this.#path(folder, 'pages', old), { force: true });
      await writeAtomic(this.#path(folder, 'pages', `${id}.${ext}`), bytes);
      const isNew = !data.pages.has(id);
      await this.#place(folder, data);
      if (isNew && changes.width === undefined) data.pages.get(id)!.width = frameWidth(natural.width);
      changePage(data, id, changes, isNew);
    });
    return this.#page(projectId, id);
  }

  async writePage(projectId: string, pageId: string, html: string, changes: PageChanges = {}): Promise<PageMeta> {
    if (!PAGE_ID.test(pageId)) {
      throw invalid('A page id may hold only English letters, digits, "-" and "_", for example "home" or "about-us".');
    }
    let id = pageId;
    await this.#change(projectId, async (data, folder) => {
      await this.#ownDir(folder, 'pages');
      // "Home" and "home" are one file on a Mac and two on Linux. Here they are always one page.
      id = (await this.#pageIds(folder)).find((known) => known.toLowerCase() === pageId.toLowerCase()) ?? pageId;
      await this.#keepPast(folder, id, html);
      await writeAtomic(this.#path(folder, 'pages', `${id}.html`), html);
      const isNew = !data.pages.has(id);
      await this.#place(folder, data);
      changePage(data, id, changes, isNew);
    });
    return this.#page(projectId, id);
  }

  async updatePage(projectId: string, pageId: string, changes: PageChanges): Promise<PageMeta> {
    await this.#change(projectId, async (data, folder) => {
      await this.#place(folder, data);
      if (!data.pages.has(pageId) || !(await this.#pageIds(folder)).includes(pageId)) throw notFound(`Page "${pageId}"`);
      changePage(data, pageId, changes);
    });
    return this.#page(projectId, pageId);
  }

  async deletePage(projectId: string, pageId: string): Promise<void> {
    await this.#change(projectId, async (data, folder) => {
      if (!(await this.#trashPage(folder, data, pageId))) throw notFound(`Page "${pageId}"`);
    });
  }

  /** Moves a page's file to the trash with its place, and takes it out of the project. False when there is no such page. */
  async #trashPage(folder: string, data: ProjectData, pageId: string): Promise<boolean> {
    const file = (await this.#pageIds(folder)).includes(pageId) && await this.#fileOf(folder, pageId);
    if (!file) return false;
    const trash = await this.#ownDir(folder, '.review', 'trash');
    const kept = `${pageId}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await writeJson(join(trash, `${kept}.json`), { id: pageId, ...data.pages.get(pageId) });
    await rename(this.#path(folder, 'pages', file), join(trash, `${kept}${file.slice(pageId.length)}`));
    data.pages.delete(pageId);
    return true;
  }

  async changeBoard(projectId: string, board: string, { name, position }: BoardChanges): Promise<Project> {
    await this.#change(projectId, async (data, folder) => {
      await this.#place(folder, data);
      const from = board.trim();
      const known = boardsOf(data.pages.values(), data.boards);
      const found = known.find((b) => b === from) ?? known.find((b) => b.toLowerCase() === from.toLowerCase());
      if (found === undefined) throw notFound(`Board "${board}"`);
      let current = found;
      const to = name?.trim();
      if (to !== undefined && to !== current) {
        if (known.some((b) => b === to)) throw invalid(`There is already a board "${to || 'main'}". Move pages there one by one with move_page instead.`);
        for (const entry of data.pages.values()) if ((entry.board ?? '') === current) entry.board = to || undefined;
        data.boards = data.boards.map((b) => (b === current ? to : b));
        current = to;
      }
      const named = boardsOf(data.pages.values(), data.boards).filter(Boolean);
      if (position !== undefined) {
        if (!current) throw invalid('The main board is always first.');
        const rest = named.filter((b) => b !== current);
        rest.splice(Math.min(Math.max(position, 1), rest.length + 1) - 1, 0, current);
        data.boards = rest;
      } else data.boards = named;
    });
    return this.getProject(projectId);
  }

  async deleteBoard(projectId: string, board: string): Promise<string[]> {
    const gone: string[] = [];
    await this.#change(projectId, async (data, folder) => {
      await this.#place(folder, data);
      const from = board.trim();
      const known = boardsOf(data.pages.values(), data.boards);
      const found = known.find((b) => b === from) ?? known.find((b) => b.toLowerCase() === from.toLowerCase());
      if (found === undefined) throw notFound(`Board "${board}"`);
      for (const [id, entry] of [...data.pages]) {
        if ((entry.board ?? '') === found && await this.#trashPage(folder, data, id)) gone.push(id);
      }
      data.boards = boardsOf(data.pages.values(), data.boards).filter(Boolean);
    });
    return gone;
  }

  async #page(projectId: string, pageId: string): Promise<PageMeta> {
    const page = (await this.getProject(projectId)).pages.find((p) => p.id === pageId);
    if (!page) throw notFound(`Page "${pageId}"`);
    return page;
  }

  async resolveFile(projectId: string, version: VersionRef, segments: string[]): Promise<string | null> {
    if (segments.length < 2 || !['pages', 'assets'].includes(segments[0]!)) return null;
    const folder = await this.#folderOf(projectId);
    const path = await resolveInside(this.#root(folder, version), segments);
    return path && (await stat(path)).isFile() ? path : null;
  }

  // ---- Earlier states of a page ----

  async listPast(projectId: string, pageId: string): Promise<PastPage[]> {
    const { folder, pages, versions } = await this.getProject(projectId);
    const page = pages.find((p) => p.id === pageId);
    if (!page) throw notFound(`Page "${pageId}"`);
    const now = hash(await this.readPage(projectId, pageId));
    const kept = (await this.#pastIds(folder, pageId)).filter((id) => PAST_ID.exec(id)![2] !== now)
      .map((id): PastPage => ({ id, at: new Date(Number(PAST_ID.exec(id)![1])).toISOString(), version: null, width: page.width }));
    const published = await Promise.all(versions.map(async ({ number, publishedAt }): Promise<PastPage | null> => {
      const frozen = (await this.#frozen(folder, number)).pages.find((p) => p.id === pageId);
      const path = frozen && await this.resolveFile(projectId, number, ['pages', `${pageId}.html`]);
      if (!path || hash(await readFile(path, 'utf8')) === now) return null;
      return { id: `v${number}`, at: publishedAt, version: number, width: frozen.width };
    }));
    return [...kept, ...published.filter((p) => p !== null)].sort((a, b) => b.at.localeCompare(a.at));
  }

  async resolvePast(projectId: string, pageId: string, pastId: string): Promise<string | null> {
    if (!PAGE_ID.test(pageId) || !PAST_ID.test(pastId)) return null;
    const folder = await this.#folderOf(projectId);
    const path = await resolveInside(this.#path(folder, '.review/past'), [pageId, `${pastId}.html`]);
    return path && (await stat(path)).isFile() ? path : null;
  }

  /** Oldest first. */
  async #pastIds(folder: string, pageId: string): Promise<string[]> {
    const names = await readdir(this.#path(folder, '.review/past', pageId)).catch(orNull) ?? [];
    return names.filter((name) => name.endsWith('.html')).map((name) => name.slice(0, -5)).filter((id) => PAST_ID.test(id)).sort();
  }

  /** Keeps a copy of the page as it is, unless `next` is the same or the last copy is. Call it with the project locked. */
  async #keepPast(folder: string, pageId: string, next?: string): Promise<string | undefined> {
    const path = await resolveInside(this.#path(folder, 'pages'), [`${pageId}.html`]);
    const html = path && await readFile(path, 'utf8');
    if (html === null || html === next) return undefined;
    const ids = await this.#pastIds(folder, pageId);
    const last = ids.at(-1);
    if (last && PAST_ID.exec(last)![2] === hash(html)) return last;

    const dir = await this.#ownDir(folder, '.review', 'past', pageId);
    const id = `${Date.now()}-${hash(html)}`;
    await writeAtomic(join(dir, `${id}.html`), html);
    if (ids.length >= MAX_PAST) {
      const used = new Set((await this.#loadThreads(folder)).threads.map((t) => t.before));
      for (const old of ids.filter((past) => !used.has(past)).slice(0, ids.length + 1 - MAX_PAST)) await rm(join(dir, `${old}.html`), { force: true });
    }
    return id;
  }

  // ---- Comments ----

  async listThreads(projectId: string, version: VersionRef): Promise<Thread[]> {
    return this.#visibleThreads(await this.#folderOf(projectId), version);
  }

  async addThread(projectId: string, input: NewThread, author: Author): Promise<Thread> {
    const { folder, pages } = await this.getProject(projectId, input.version);
    if (!pages.some((p) => p.id === input.pageId)) throw notFound(`Page "${input.pageId}"`);
    const before = input.version === 'draft'
      ? await this.#locks.run(folder, () => this.#keepPast(folder, input.pageId)) : `v${input.version}`;
    return this.#changeThreads(projectId, (data) => {
      const now = new Date().toISOString();
      const thread: Thread = {
        id: newId('t'), number: data.next++, ...input, author,
        status: 'open', resolvedBy: null, createdAt: now, updatedAt: now, replies: [], before,
      };
      data.threads.push(thread);
      return thread;
    });
  }

  async addReply(projectId: string, threadId: string, body: string, author: Author): Promise<Thread> {
    return this.#changeThreads(projectId, (data) => {
      const thread = findThread(data, threadId);
      reply(thread, body, author);
      return thread;
    });
  }

  async updateThread(
    projectId: string, threadId: string, changes: ThreadChanges, author: Author,
  ): Promise<Thread> {
    return this.#changeThreads(projectId, (data) => {
      const thread = findThread(data, threadId);
      if (changes.body !== undefined) thread.body = changes.body;
      if (changes.reply !== undefined) reply(thread, changes.reply, author);
      if (changes.status && changes.status !== thread.status) {
        thread.status = changes.status;
        thread.resolvedBy = changes.status === 'resolved' ? author : null;
        markFor(thread, author);
      }
      if (changes.unread === false) delete thread.unread;
      if (changes.status || changes.body !== undefined || changes.reply !== undefined) thread.updatedAt = new Date().toISOString();
      return thread;
    });
  }

  async deleteThread(projectId: string, threadId: string): Promise<void> {
    await this.#changeThreads(projectId, (data) => {
      data.threads.splice(data.threads.indexOf(findThread(data, threadId)), 1);
    });
  }

  // ---- Versions ----

  async publish(projectId: string, options: { label?: string; carryOpen: boolean }): Promise<VersionMeta> {
    const folder = await this.#folderOf(projectId);
    const meta = await this.#locks.run(folder, async () => {
      const data = await this.#mustLoad(folder);
      const ids = await this.#place(folder, data);
      if (ids.length === 0) throw invalid('There is nothing to publish yet: the project has no pages.');
      const threads = await this.#loadThreads(folder);

      const used = [...(await this.#versions(folder)).map((v) => v.number), ...threads.threads.map((t) => Number(t.version) || 0)];
      const version: VersionMeta = {
        number: Math.max(0, ...used) + 1, label: options.label ?? '', publishedAt: new Date().toISOString(),
      };

      // Built next to its final place and renamed in one step, so a half-copied version never exists.
      const versions = await this.#ownDir(folder, '.review', 'versions');
      const temp = join(versions, '.new');
      await rm(temp, { recursive: true, force: true });
      await mkdir(temp);
      for (const name of ['pages', 'assets']) await copyPlain(this.#path(folder, name), join(temp, name));
      const pages = Object.fromEntries(ids.map((id) => [id, data.pages.get(id)]));
      await writeJson(join(temp, 'project.json'), { id: data.id, name: data.name, boards: data.boards, pages });
      await writeJson(join(temp, 'version.json'), version);
      await rename(temp, join(versions, String(version.number)));

      for (const thread of threads.threads) {
        const belongs = thread.version === 'draft' && ids.includes(thread.pageId);
        if (belongs && (thread.status === 'resolved' || !options.carryOpen)) thread.version = version.number;
      }
      await this.#saveThreads(folder, threads);
      return version;
    });
    this.#emit({ type: 'project', projectId }, { type: 'threads', projectId }, { type: 'projects' });
    return meta;
  }

  async #versions(folder: string): Promise<VersionMeta[]> {
    const dir = this.#path(folder, '.review/versions');
    const names = (await readdir(dir).catch(orNull) ?? []).filter((name) => /^[1-9]\d*$/.test(name));
    const metas = await Promise.all(names.map(async (name): Promise<VersionMeta | null> => {
      const meta = await readJson(join(dir, name, 'version.json')).catch(() => null) as VersionMeta | null;
      return meta && { ...meta, number: Number(name) };
    }));
    return metas.filter((m) => m !== null).sort((a, b) => a.number - b.number);
  }

  // ---- Reading a project folder ----

  #path = (folder: string, ...names: string[]) => join(this.library, folder, ...names);

  #root(folder: string, version: VersionRef): string {
    return version === 'draft' ? this.#path(folder) : this.#path(folder, '.review/versions', String(version));
  }

  /** The live pages. Files without a place on the canvas yet get one, and that is saved. */
  async #draft(projectId: string, folder: string): Promise<{ data: ProjectData; pages: PageMeta[] }> {
    return this.#locks.run(folder, async () => {
      const data = await this.#mustLoad(folder);
      if (data.id !== projectId) throw notFound('The project');
      const before = JSON.stringify([...data.pages]);
      const ids = await this.#place(folder, data);
      if (JSON.stringify([...data.pages]) !== before) await this.#saveProject(folder, data);

      const assets = await fingerprint(this.#path(folder, 'assets'));
      const files = await this.#filesById(folder);
      const pages = await Promise.all(ids.map(async (id) => {
        const file = files.get(id)!;
        const rev = hash(assets + await fingerprint(this.#path(folder, 'pages', file)));
        return { id, ...data.pages.get(id)!, rev, ...(isHtml(file) ? {} : { file }) };
      }));
      return { data, pages };
    });
  }

  async #frozen(folder: string, version: number): Promise<{ data: ProjectData; pages: PageMeta[] }> {
    const root = join(folder, '.review/versions', String(version));
    const data = await this.#loadProject(root);
    if (!data) throw notFound(`Version ${version}`);
    const files = await this.#filesById(root);
    return {
      data,
      pages: [...data.pages].map(([id, entry]) => {
        const file = files.get(id);
        return { id, ...entry, rev: `v${version}`, ...(file && !isHtml(file) ? { file } : {}) };
      }),
    };
  }

  /** Gives every page file without an entry a place to the right of the last page. Returns the ids of the pages that exist. */
  async #place(folder: string, data: ProjectData): Promise<string[]> {
    const titles = await this.#adoptOddNames(folder, data);
    const ids = await this.#pageIds(folder);
    const placed = ids.flatMap((id) => data.pages.get(id) ?? []);
    const files = await this.#filesById(folder);
    for (const id of ids) {
      if (data.pages.has(id)) continue;
      const file = files.get(id)!;
      const natural = isHtml(file) ? null : imageSize(await readHead(this.#path(folder, 'pages', file)), file.split('.').pop()!);
      const width = natural ? frameWidth(natural.width) : DEFAULT_WIDTH;
      const entry = { name: titles.get(id) ?? titleFrom(id), ...nextTo(placed.filter((p) => !p.board)), width };
      data.pages.set(id, entry);
      placed.push(entry);
    }
    return ids;
  }

  /** Page files: HTML pages and pictures. */
  async #htmlFiles(folder: string): Promise<string[]> {
    const entries = await readdir(this.#path(folder, 'pages'), { withFileTypes: true }).catch(orNull) ?? [];
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.') && PAGE_FILE.test(e.name)).map((e) => e.name).sort();
  }

  /** The file of each page. When a page has HTML and a picture, the HTML is the page. */
  async #filesById(folder: string): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const file of await this.#htmlFiles(folder)) {
      const id = stemOf(file);
      if (!PAGE_ID.test(id) || !/^\.[a-z]+$/.test(file.slice(id.length))) continue;
      if (!files.has(id) || isHtml(file)) files.set(id, file);
    }
    return files;
  }

  async #fileOf(folder: string, pageId: string): Promise<string | null> {
    return (await this.#filesById(folder)).get(pageId) ?? null;
  }

  async #pageIds(folder: string): Promise<string[]> {
    return [...(await this.#filesById(folder)).keys()].sort();
  }

  /** "home copy.html", made by duplicating in Finder, becomes the page "home-copy". Returns the names the files had, by page id. */
  async #adoptOddNames(folder: string, data: ProjectData): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    const files = await this.#htmlFiles(folder);
    const taken = new Set([...files.map(stemOf), ...data.pages.keys()].map((f) => f.toLowerCase()));
    for (const file of files) {
      const name = stemOf(file);
      const ext = file.slice(name.length);
      if (PAGE_ID.test(name) && ext === ext.toLowerCase()) continue;
      // "logo.PNG" only needs its extension in small letters.
      if (PAGE_ID.test(name)) {
        await rename(this.#path(folder, 'pages', file), this.#path(folder, 'pages', `${name}${ext.toLowerCase()}`));
        continue;
      }
      const base = name.replace(/[^a-z0-9_]+/gi, '-').replace(/^[-_]+|-+$/g, '').slice(0, 50) || 'page';
      let id = base;
      for (let n = 2; taken.has(id.toLowerCase()); n++) id = `${base}-${n}`;
      await rename(this.#path(folder, 'pages', file), this.#path(folder, 'pages', `${id}${ext.toLowerCase()}`));
      taken.add(id.toLowerCase());
      titles.set(id, name);
    }
    return titles;
  }

  async #loadProject(folder: string): Promise<ProjectData | null> {
    const raw = await readJson(this.#path(folder, 'project.json'));
    if (raw === null) return null;
    const { id, name, boards, pages, ...rest } = ProjectFile.parse(raw);
    const entries = Object.entries(pages).flatMap(([pageId, value]): [string, PageEntry][] => {
      const entry = PageEntry.safeParse(value);
      return entry.success && PAGE_ID.test(pageId) ? [[pageId, entry.data]] : [];
    });
    return { id: id ?? '', name: name ?? folder, boards: boards ?? [], pages: new Map(entries), rest };
  }

  async #mustLoad(folder: string): Promise<ProjectData> {
    const data = await this.#loadProject(folder).catch(() => {
      throw new AppError(500, 'damaged', `project.json in the folder "${folder}" is not valid, so it was left alone. Fix it or put back an older copy.`);
    });
    if (!data) throw notFound('The project');
    return data;
  }

  #saveProject(folder: string, { id, name, boards, pages, rest }: ProjectData): Promise<void> {
    return writeJson(this.#path(folder, 'project.json'), {
      id, name, ...rest, boards: boards.length ? boards : undefined, pages: Object.fromEntries(pages),
    });
  }

  /** Makes a folder to write in, and refuses one that a symlink has moved out of the project. */
  async #ownDir(folder: string, ...names: string[]): Promise<string> {
    const dir = this.#path(folder, ...names);
    const real = join(await realpath(this.#path(folder)), ...names);
    for (let i = 1; i <= names.length; i++) {
      const info = await lstat(this.#path(folder, ...names.slice(0, i))).catch(orNull);
      if (info && !info.isDirectory()) throw new AppError(409, 'not_a_folder', `"${names.slice(0, i).join('/')}" is not a plain folder.`);
    }
    await mkdir(dir, { recursive: true });
    if ((await realpath(dir)) !== real) throw new AppError(409, 'not_a_folder', `"${names.join('/')}" is not a plain folder.`);
    return dir;
  }

  // ---- Project folders ----

  async listGroups(): Promise<Group[]> {
    await this.#scan();
    return this.#groups;
  }

  async createGroup(name: string): Promise<Group> {
    const base = slug(name, 'folder');
    const id = await this.#locks.run('', async () => {
      for (let n = 1; ; n++) {
        const folder = n === 1 ? base : `${base}-${n}`;
        try {
          await mkdir(join(this.library, folder));
        } catch (error) {
          if (errorCode(error) === 'EEXIST') continue;
          throw error;
        }
        await writeJson(join(this.library, folder, GROUP_FILE), { name });
        return folder;
      }
    });
    this.#emit({ type: 'projects' });
    return this.#mustGroup(id);
  }

  async groupLogo(groupId: string): Promise<string | null> {
    const group = (await this.listGroups()).find((g) => g.id === groupId);
    if (!group?.logo) return null;
    for (const name of LOGOS) {
      const path = await resolveInside(join(this.library, group.id), [name]);
      if (path) return path;
    }
    return null;
  }

  async moveProject(projectId: string, group: string): Promise<ProjectSummary> {
    if (group) await this.#mustGroup(group);
    const from = await this.#folderOf(projectId);
    const base = from.split('/').at(-1)!;
    await this.#locks.run('', () => this.#locks.run(from, async () => {
      if ((from.includes('/') ? from.split('/')[0] : '') === group) return;
      for (let n = 1; ; n++) {
        const to = (group ? `${group}/` : '') + (n === 1 ? base : `${base}-${n}`);
        if (await lstat(join(this.library, to)).then(() => true, () => false)) continue;
        await rename(join(this.library, from), join(this.library, to));
        this.#folders.set(projectId, to);
        return;
      }
    }));
    this.#emit({ type: 'projects' }, { type: 'project', projectId });
    return this.#summary(projectId, await this.#folderOf(projectId));
  }

  async #mustGroup(groupId: string): Promise<Group> {
    const group = (await this.listGroups()).find((g) => g.id === groupId);
    if (!group) throw notFound(`The project folder "${groupId}"`);
    return group;
  }

  // ---- Finding project folders ----

  /** Whether this folder is a project, by what is in it. */
  async isProject(folder: string): Promise<boolean> {
    const there = (name: string, isDir: boolean) => stat(this.#path(folder, name)).then((s) => !isDir || s.isDirectory(), () => false);
    return await there('project.json', false) || there('pages', true);
  }

  /** Runs `work` on a file, by its path in the library, while nobody else writes in its project. For sync, which knows files and not projects. */
  async alone<T>(rel: string, work: () => Promise<T>): Promise<T> {
    const [top = '', inner, ...rest] = rel.split('/');
    // In a project folder, the project is one level down.
    return this.#locks.run(rest.length && !await this.isProject(top) ? `${top}/${inner}` : top, work);
  }

  async #folderOf(projectId: string): Promise<string> {
    const known = this.#folders.get(projectId);
    if (known !== undefined) {
      const data = await this.#loadProject(known).catch(() => null);
      if (data?.id === projectId) return known;
    }
    await this.#scan();
    const folder = this.#folders.get(projectId);
    if (folder === undefined) throw notFound('The project');
    return folder;
  }

  /** Finds every project folder. A folder with pages/ but no id, or with a copied id, gets an id of its own. */
  async #scan(): Promise<void> {
    await this.#locks.run('', async () => {
      const found: { folder: string; data: ProjectData | null }[] = [];
      /** The project in this folder: its data, null for one without project.json yet, undefined for no project. */
      const project = async (folder: string) => {
        try {
          const data = await this.#loadProject(folder);
          const isProject = data ?? await stat(this.#path(folder, 'pages')).then((s) => s.isDirectory(), () => false);
          return isProject ? data : undefined;
        } catch {
          console.error(`Skipped the folder "${folder}": its project.json is not valid.`);
          return undefined;
        }
      };
      const dirs = async (path: string) =>
        (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);

      // A folder is a project, or a project folder: one with folder.json or with projects in it.
      const groups: Group[] = [];
      for (const top of await dirs(this.library)) {
        const data = await project(top);
        if (data !== undefined) {
          found.push({ folder: top, data });
          continue;
        }
        const inside: typeof found = [];
        for (const name of await dirs(join(this.library, top)).catch(() => [])) {
          const folder = `${top}/${name}`;
          const data = await project(folder);
          if (data !== undefined) inside.push({ folder, data });
        }
        const raw = await readJson(join(this.library, top, GROUP_FILE)).catch(() => ({}));
        const file = raw === null ? null : GroupFile.safeParse(raw).data ?? {};
        if (!file && !inside.length) continue;
        found.push(...inside);
        const logos = await Promise.all(LOGOS.map((name) => stat(join(this.library, top, name)).then((s) => s.mtimeMs, () => 0)));
        const logoRev = String(Math.max(...logos));
        groups.push({ id: top, name: file?.name ?? top, logo: logoRev !== '0', logoRev });
      }
      this.#groups = groups.sort((a, b) => a.name.localeCompare(b.name));
      // A folder that had this id before keeps it; the copy is the one that changes.
      const isKnown = (f: (typeof found)[number]) => (f.data?.id && this.#folders.get(f.data.id) === f.folder ? 0 : 1);
      found.sort((a, b) => isKnown(a) - isKnown(b) || a.folder.localeCompare(b.folder));

      const next = new Map<string, string>();
      for (const { folder, data } of found) {
        const isOwn = (id?: string): id is string => !!id && !next.has(id);
        const id = isOwn(data?.id) ? data.id : await this.#locks.run(folder, async () => {
          // Sync may have put the real project.json there since it was looked for.
          const now = await this.#loadProject(folder);
          if (isOwn(now?.id)) return now.id;
          const own = { id: newId('p'), name: now?.id ? folder : now?.name ?? folder, boards: now?.boards ?? [], pages: now?.pages ?? new Map(), rest: now?.rest ?? {} };
          await this.#saveProject(folder, own);
          return own.id;
        });
        next.set(id, folder);
      }
      this.#folders = next;
    });
  }

  // ---- Changing things ----

  /** Reads project.json, lets `work` change it, and writes it back, with nobody else in between. */
  async #change(projectId: string, work: (data: ProjectData, folder: string) => void | Promise<void>): Promise<void> {
    const folder = await this.#folderOf(projectId);
    await this.#locks.run(folder, async () => {
      const data = await this.#mustLoad(folder);
      await work(data, folder);
      await this.#saveProject(folder, data);
    });
    this.#emit({ type: 'project', projectId }, { type: 'projects' });
  }

  async #changeThreads<T>(projectId: string, work: (data: ThreadsData) => T): Promise<T> {
    const folder = await this.#folderOf(projectId);
    const result = await this.#locks.run(folder, async () => {
      const data = await this.#loadThreads(folder);
      const value = work(data);
      await this.#saveThreads(folder, data);
      return value;
    });
    this.#emit({ type: 'threads', projectId }, { type: 'projects' });
    return result;
  }

  async #loadThreads(folder: string): Promise<ThreadsData> {
    const raw = await readJson(this.#path(folder, '.review/threads.json')).catch(() => {
      throw new AppError(500, 'damaged', `.review/threads.json in the folder "${folder}" is not valid, so it was left alone.`);
    }) as Partial<ThreadsData> | null;
    const threads = raw?.threads ?? [];
    return { next: Math.max(raw?.next ?? 1, ...threads.map((t) => t.number + 1)), threads };
  }

  async #saveThreads(folder: string, data: ThreadsData): Promise<void> {
    await writeJson(join(await this.#ownDir(folder, '.review'), 'threads.json'), data);
  }

  /** Comments on a deleted page stay in the file, out of sight, and come back if the page does. */
  async #visibleThreads(folder: string, version: VersionRef, known?: PageMeta[]): Promise<Thread[]> {
    const ids = known?.map((p) => p.id)
      ?? (version === 'draft' ? await this.#pageIds(folder) : (await this.#frozen(folder, version)).pages.map((p) => p.id));
    const { threads } = await this.#loadThreads(folder);
    return threads.filter((t) => t.version === version && ids.includes(t.pageId));
  }

  // ---- Events ----

  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #emit(...events: ServerEvent[]): void {
    for (const event of events) for (const listener of this.#listeners) listener(event);
  }

  /** Watches for changes made outside the app. `poll` is for Docker mounts, where file events are not reliable. */
  async watch(poll: boolean): Promise<void> {
    await this.#scan();
    const parts = (path: string) => relative(this.library, path).split(sep).filter(Boolean);
    const skip = (name: string) => name.startsWith('.') || name.endsWith('~') || name === 'node_modules';
    this.#watcher = watch(this.library, {
      ignored: (path) => parts(path).some(skip), ignoreInitial: true, followSymlinks: false, usePolling: poll, interval: 400, binaryInterval: 400,
    });
    this.#watcher.on('all', (_event, path) => {
      const [top, inner] = parts(path);
      if (top === undefined) return;
      // In a project folder, the project is one level down.
      const folder = inner !== undefined && this.#groups.some((g) => g.id === top) ? `${top}/${inner}` : top;
      clearTimeout(this.#timers.get(folder));
      this.#timers.set(folder, setTimeout(() => this.#outsideChange(folder), 50));
    });
    this.#watcher.on('error', (error) => console.error('Watching the library:', (error as Error).message));
    await new Promise<void>((ready) => this.#watcher!.once('ready', ready));
  }

  /** Sync wrote a file (hidden files such as comments are not watched): tell the windows. `rel` is a library path. */
  noticeChange(rel: string): void {
    const [top, inner] = rel.split('/');
    if (!top) return;
    const folder = inner !== undefined && this.#groups.some((g) => g.id === top) ? `${top}/${inner}` : top;
    clearTimeout(this.#timers.get(folder));
    this.#timers.set(folder, setTimeout(() => this.#outsideChange(folder), 50));
  }

  #outsideChange(folder: string): void {
    this.#timers.delete(folder);
    for (const [projectId, known] of this.#folders) if (known === folder) this.#emit({ type: 'project', projectId });
    this.#emit({ type: 'projects' });
  }

  async close(): Promise<void> {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#listeners.clear();
    await this.#watcher?.close();
  }
}

function findThread(data: ThreadsData, threadId: string): Thread {
  const thread = data.threads.find((t) => t.id === threadId);
  if (!thread) throw notFound('The comment');
  return thread;
}

function reply(thread: Thread, body: string, author: Author): void {
  const createdAt = new Date().toISOString();
  thread.replies.push({ id: newId('r'), author, body, createdAt });
  thread.updatedAt = createdAt;
  markFor(thread, author);
}

/** What Claude does is new to the person; what the person does shows they have looked. */
function markFor(thread: Thread, author: Author): void {
  if (author.kind === 'ai') thread.unread = true;
  else delete thread.unread;
}

const defined = (changes: PageChanges) => Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
const hash = (text: string) => createHash('sha256').update(text).digest('base64url').slice(0, 12);
const titleFrom = (id: string) => id.replace(/[-_]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase()) || id;

/** Changes whenever a file here is added, removed, replaced or edited. */
async function fingerprint(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true }).catch(orNull);
  if (!info) return '';
  if (!info.isDirectory()) return `${path}:${info.ino}:${info.size}:${info.mtimeNs};`;
  const names = (await readdir(path).catch(orNull) ?? []).filter((name) => !name.startsWith('.')).sort();
  return (await Promise.all(names.map((name) => fingerprint(join(path, name))))).join('');
}

/** Copies real files and folders only: no symlinks, no hidden files. */
async function copyPlain(from: string, to: string): Promise<void> {
  if (!(await lstat(from).catch(orNull))?.isDirectory()) return void await mkdir(to);
  await cp(from, to, {
    recursive: true,
    filter: async (path) => {
      const info = await lstat(path);
      return (path === from || !/[/\\]\./.test(path.slice(from.length))) && (info.isDirectory() || info.isFile());
    },
  });
}

/** A page that is a picture. `natural` is the size the file has, when it says. */
export interface ImagePage { file: string; width: number; natural: { width: number; height: number } | null }

/** A new picture page is as wide as the picture, within the widths a page may have. */
function frameWidth(natural: number): number {
  return Math.min(10_000, Math.max(240, Math.round(natural)));
}

async function readHead(path: string): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/**
 * The page shown for a picture: the picture as wide as the frame (never larger than it is), on a check pattern
 * where it is see-through, and a height of its own so the frame fits it.
 */
export function imagePageHtml({ file, width, natural }: ImagePage): string {
  const shown = natural ? Math.min(width, natural.width) : width;
  const height = natural ? Math.max(40, Math.round((natural.height * shown) / natural.width)) : 900;
  const name = file.replace(/[&<>"]/g, '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=${width}, height=${height}">
<title>${name}</title>
<style>
  html, body { margin: 0; height: ${height}px; overflow: hidden }
  body { display: flex; align-items: center; justify-content: center;
    background: repeating-conic-gradient(#e9e9ec 0% 25%, #ffffff 0% 50%) 0 0 / 16px 16px }
  img { display: block; width: ${shown}px; height: auto }
</style></head>
<body><img src="${encodeURIComponent(file)}" alt="${name}" data-file="${name}"></body></html>
`;
}
