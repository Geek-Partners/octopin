// Two copies of the library, kept the same in the background: the working copy on the person's computer and an
// always-on copy on a server (a second Octopin, on the home server). Either side may change; nothing is lost.
//
// The computer runs the client, which every few seconds compares three lists of files with their hashes:
// its own, the server's, and the base (both as they were after the last sync). A file changed on one side only
// is copied to the other. A file changed on both sides is merged when it is JSON (project.json, comments), by
// id, field by field; any other file keeps the computer's copy and the server's is saved aside.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import type { SyncStatus } from '../shared/types.ts';
import type { FileStore } from './file-store.ts';
import { sendJson } from './http.ts';
import { AppError, invalid, orNull, readJson, sameSecret, writeAtomic, writeJson } from './util.ts';

export type Manifest = Record<string, string>;

/** Settings in dataDir/sync.json. A client has `server` and `token`; a server has `serveToken`. */
export interface SyncSettings { server?: string; token?: string; serveToken?: string; /** What to call the server, e.g. "homeserver". */ name?: string }

export async function readSyncSettings(dataDir: string): Promise<SyncSettings> {
  return (await readJson(join(dataDir, 'sync.json')).catch(() => null) ?? {}) as SyncSettings;
}

// ---- Which files count ----

/** Hidden files are left out, except the .review folder that holds comments, versions and earlier copies. */
export function isSynced(path: string): boolean {
  const names = path.split('/');
  return names.every((name, i) => name !== '' && name !== '.' && name !== '..'
    && !(name.startsWith('.') && !(name === '.review' && i < names.length - 1))
    && !name.endsWith('~') && name !== 'node_modules');
}

/** The real path of a library file named by a relative path, or an error when the name is not allowed. */
function inside(library: string, path: string): string {
  if (!isSynced(path) || path.length > 1000) throw invalid('That file name cannot be synced.');
  return join(library, ...path.split('/'));
}

// ---- Hashes ----

interface Known { size: number; mtime: number; hash: string }

/** Lists every synced file with its hash. Hashes are kept while a file's size and time stay the same. */
export class Scanner {
  #known = new Map<string, Known>();

  constructor(readonly store: FileStore) {}

  get library(): string { return this.store.library; }

  async scan(): Promise<Manifest> {
    // The first time every file is read, which takes a while. Nobody has to wait for that.
    if (!this.#known.size) await this.#walk(true);
    return this.#walk(false);
  }

  /**
   * A project is listed while nobody writes in it, unless `freely`: a new page and its place in project.json are two
   * files, and the other side would give a page without a place one of its own.
   */
  async #walk(freely: boolean): Promise<Manifest> {
    const out: Manifest = {};
    const seen = new Set<string>();
    const walk = async (dir: string, prefix: string, freely: boolean): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(orNull) ?? [];
      for (const entry of entries) {
        const rel = prefix + entry.name;
        if (!isSynced(entry.isDirectory() ? `${rel}/x` : rel)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const isProject = !freely && prefix.split('/').length < 3 && await this.store.isProject(rel);
          if (isProject) await this.store.alone(`${rel}/pages/x`, () => walk(full, `${rel}/`, true));
          else await walk(full, `${rel}/`, freely);
        }
        else if (entry.isFile()) {
          const hash = await this.hash(rel, full);
          if (hash) { out[rel] = hash; seen.add(rel); }
        }
      }
    };
    await walk(this.library, '', freely);
    for (const path of this.#known.keys()) if (!seen.has(path)) this.#known.delete(path);
    return out;
  }

  /** The hash of one file now, or null when it is gone. */
  async hash(rel: string, full = join(this.library, ...rel.split('/'))): Promise<string | null> {
    const info = await lstat(full).catch(orNull);
    if (!info?.isFile()) return null;
    const known = this.#known.get(rel);
    if (known && known.size === info.size && known.mtime === info.mtimeMs) return known.hash;
    const hash = await hashFile(full).catch(orNull);
    if (hash) this.#known.set(rel, { size: info.size, mtime: info.mtimeMs, hash });
    return hash;
  }

  /**
   * Puts this file in its place, or removes it, when it still has the hash it is thought to have (null for no file);
   * false when it has not. Nobody else writes in its project in between.
   */
  async change(rel: string, was: string | null, bytes: Uint8Array | null): Promise<boolean> {
    const path = inside(this.library, rel);
    const done = await this.store.alone(rel, async () => {
      if (await this.hash(rel, path) !== was) return false;
      await (bytes ? writeFileIn(this.library, rel, bytes) : removeFile(this.library, rel));
      return true;
    });
    if (done) this.store.noticeChange(rel);
    return done;
  }
}

const hashOf = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest('hex');

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
    createReadStream(path).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

async function removeFile(library: string, rel: string): Promise<void> {
  await rm(inside(library, rel), { force: true });
  // Folders left empty go too, up to the library itself.
  let dir = dirname(inside(library, rel));
  while (dir.length > library.length && dir.startsWith(library + sep)) {
    if (await rmdir(dir).then(() => false, () => true)) break;
    dir = dirname(dir);
  }
}

async function writeFileIn(library: string, rel: string, bytes: Uint8Array): Promise<void> {
  const path = inside(library, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, bytes);
}

// ---- Merging JSON ----

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasIds = (v: unknown): v is { id: string }[] => Array.isArray(v) && v.every((x) => isObject(x) && typeof x.id === 'string');

/**
 * A three-way merge of two changed copies of the same JSON. What one side changed is kept; where both changed the
 * same value differently, the computer's (`mine`) wins. Lists of things with ids are merged item by item.
 */
export function merge3(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (same(mine, theirs)) return mine;
  if (same(mine, base)) return theirs;
  if (same(theirs, base)) return mine;
  if (isObject(mine) && isObject(theirs)) {
    const b = isObject(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const value = merge3(b[key], mine[key], theirs[key]);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (hasIds(mine) && hasIds(theirs)) {
    const b = new Map((hasIds(base) ? base : []).map((x) => [x.id, x] as const));
    const t = new Map(theirs.map((x) => [x.id, x] as const));
    const m = new Set(mine.map((x) => x.id));
    const out: unknown[] = [];
    for (const item of mine) {
      if (t.has(item.id)) out.push(merge3(b.get(item.id), item, t.get(item.id)));
      else if (!b.has(item.id) || !same(item, b.get(item.id))) out.push(item); // new here, or changed here after a delete there
    }
    for (const item of theirs) {
      if (!m.has(item.id) && (!b.has(item.id) || !same(item, b.get(item.id)))) out.push(item);
    }
    return out;
  }
  if (Array.isArray(mine) && Array.isArray(theirs) && [...mine, ...theirs].every((x) => typeof x !== 'object')) {
    const b = Array.isArray(base) ? base : [];
    const keep = mine.filter((x) => theirs.includes(x) || !b.includes(x));
    return [...keep, ...theirs.filter((x) => !mine.includes(x) && !b.includes(x))];
  }
  return mine;
}

/** After a merge two new comments can share a number: the later one gets a new one. */
function fixThreadNumbers(data: unknown): unknown {
  if (!isObject(data) || !Array.isArray(data.threads)) return data;
  const threads = [...data.threads as { number: number; createdAt: string }[]];
  const used = new Set<number>();
  let next = Math.max(1, ...threads.map((t) => t.number + 1));
  for (const thread of [...threads].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (used.has(thread.number)) thread.number = next++;
    used.add(thread.number);
  }
  return { ...data, threads, next: Math.max(next, Number(data.next) || 1) };
}

function mergeJson(path: string, base: Uint8Array | null, mine: Uint8Array, theirs: Uint8Array): Uint8Array | null {
  try {
    const parse = (bytes: Uint8Array | null) => (bytes ? JSON.parse(Buffer.from(bytes).toString('utf8')) : undefined);
    let merged = merge3(parse(base), parse(mine), parse(theirs));
    if (path.endsWith('.review/threads.json')) merged = fixThreadNumbers(merged);
    return Buffer.from(`${JSON.stringify(merged, null, 2)}\n`);
  } catch {
    return null;
  }
}

// ---- The server's side ----

/** /sync/... on the app port, for the client on the computer. Only when dataDir/sync.json has a serveToken. */
export async function handleSync(
  req: IncomingMessage, res: ServerResponse, path: string[],
  { scanner, token }: { scanner: Scanner; token: string },
): Promise<void> {
  const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
  if (!sameSecret(given, token)) throw new AppError(401, 'bad_token', 'Wrong or missing sync token.');
  const query = new URLSearchParams(req.url!.split('?')[1]);
  const rel = query.get('path') ?? '';
  const expect = query.get('expect') ?? '';
  const { library } = scanner;

  if (req.method === 'GET' && path[0] === 'manifest') return sendJson(res, { files: await scanner.scan() });
  if (req.method === 'GET' && path[0] === 'file') {
    const bytes = await readFile(inside(library, rel)).catch(orNull);
    if (!bytes) throw new AppError(404, 'not_found', 'That file is not here.');
    return void res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Hash': hashOf(bytes) }).end(bytes);
  }
  if ((req.method === 'PUT' || req.method === 'DELETE') && path[0] === 'file') {
    // The client says what it thinks is here now ("none" for nothing); when that is wrong, it looks again later.
    const changed = () => new AppError(409, 'changed', 'The file changed here in the meantime.');
    if ((await scanner.hash(rel, inside(library, rel)) ?? 'none') !== expect) throw changed();
    let bytes: Buffer | null = null;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > 500e6) throw new AppError(413, 'too_large', 'The file is larger than 500 MB.');
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks);
    }
    // And again, because a large file takes a while to arrive.
    if (!await scanner.change(rel, expect === 'none' ? null : expect, bytes)) throw changed();
    return sendJson(res, { ok: true });
  }
  throw new AppError(404, 'not_found', 'The address was not found.');
}

// ---- The computer's side ----

const EVERY = 4000;

/** The project.json of a project, not that of one of its versions. */
const isProjectFile = (rel: string) => /^([^/]+\/){1,2}project\.json$/.test(rel) && !rel.includes('/.review/');

export class SyncClient {
  status: SyncStatus;
  #scanner: Scanner;
  #dir: string;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(readonly store: FileStore, dataDir: string, readonly settings: Required<Pick<SyncSettings, 'server' | 'token'>> & { name?: string }) {
    this.#scanner = new Scanner(store);
    this.#dir = join(dataDir, 'sync');
    this.status = { state: 'working', server: settings.name || new URL(settings.server).hostname, lastOk: null, pending: 0, message: null, conflicts: 0 };
  }

  start(): void {
    const loop = async () => {
      if (this.#stopped) return;
      await this.cycle().catch((error) => this.#fail('error', error));
      if (!this.#stopped) this.#timer = setTimeout(loop, EVERY);
    };
    void loop();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
  }

  #fail(state: SyncStatus['state'], error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.status.state !== state || this.status.message !== message) console.error(`Sync ${state}: ${message}`);
    this.status = { ...this.status, state, message };
  }

  async #call(method: string, path: string, query: Record<string, string> = {}, body?: Uint8Array): Promise<Response> {
    const url = new URL(`/sync/${path}?${new URLSearchParams(query)}`, this.settings.server);
    let res: Response;
    try {
      res = await fetch(url, {
        method, body: body as BodyInit | undefined, headers: { Authorization: `Bearer ${this.settings.token}` }, signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw Object.assign(new Error(`The server cannot be reached (${(error as Error).cause ? ((error as Error).cause as Error).message : (error as Error).message}).`), { offline: true });
    }
    if (!res.ok && res.status !== 409) {
      const text = await res.text().catch(() => '');
      throw new Error(`The server answered ${res.status}: ${text.slice(0, 200)}`);
    }
    return res;
  }

  async #base(): Promise<Manifest> {
    return (await readJson(join(this.#dir, 'base.json')).catch(() => null) ?? {}) as Manifest;
  }

  #baseCopy(rel: string): Promise<Uint8Array | null> {
    return readFile(join(this.#dir, 'base', ...rel.split('/'))).catch(orNull);
  }

  async #keepBase(base: Manifest, rel: string, hash: string | null, bytes?: Uint8Array): Promise<void> {
    const copy = join(this.#dir, 'base', ...rel.split('/'));
    if (hash === null) {
      delete base[rel];
      if (rel.endsWith('.json')) await rm(copy, { force: true });
      return;
    }
    if (rel.endsWith('.json')) {
      const content = bytes ?? await readFile(inside(this.store.library, rel)).catch(orNull);
      if (!content || hashOf(content) !== hash) return; // It changed since this round looked: the next one sees it.
      await mkdir(dirname(copy), { recursive: true });
      await writeAtomic(copy, content);
    }
    base[rel] = hash;
  }

  async cycle(): Promise<void> {
    let remote: Manifest;
    try {
      remote = (await (await this.#call('GET', 'manifest')).json() as { files: Manifest }).files;
    } catch (error) {
      return this.#fail((error as { offline?: boolean }).offline ? 'offline' : 'error', error);
    }
    const local = await this.#scanner.scan();
    const base = await this.#base();

    type Op = { rel: string; l?: string; r?: string; b?: string };
    const ops: Op[] = [];
    for (const rel of new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)])) {
      const [l, r, b] = [local[rel], remote[rel], base[rel]];
      if (l === r && l === b) continue;
      ops.push({ rel, l, r, b });
    }

    // A safety stop: a folder that went missing must not empty the other side.
    const isDelete = ({ l, r, b }: Op) => b !== undefined && ((l === undefined && r === b) || (r === undefined && l === b));
    const deletes = ops.filter(isDelete).length;
    const known = Object.keys(base).length;
    if ((Object.keys(local).length === 0 && known > 0) || (Object.keys(remote).length === 0 && known > 0)
      || deletes > Math.max(200, known * 0.25)) {
      this.status = { ...this.status, pending: ops.length };
      return this.#fail('paused', new Error(`Sync is paused: it would delete ${deletes} files. Nothing was changed.`));
    }

    this.status = { ...this.status, state: ops.length ? 'working' : this.status.state, pending: ops.length };
    // Deletes come first, so that a project that moved is not in two places. Then what a project is, before its pages:
    // pages in a folder without project.json get a new one, with another id, other names and other places.
    const rank = (op: Op) => (isDelete(op) ? 0 : isProjectFile(op.rel) ? 1 : 2);
    ops.sort((a, b) => rank(a) - rank(b));
    let left = ops.length;
    let offline: unknown = null;
    // Pages whose project.json did not come through this time wait for it, for the same reason.
    const held: string[] = [];
    for (const op of ops) {
      if (!held.some((pages) => op.rel.startsWith(pages))) {
        try {
          await this.#apply(op, base);
        } catch (error) {
          if ((error as { offline?: boolean }).offline) { offline = error; break; }
          console.error(`Sync could not handle ${op.rel}:`, (error as Error).message);
        }
        if (isProjectFile(op.rel) && base[op.rel] === op.b) held.push(`${dirname(op.rel)}/pages/`);
      }
      this.status.pending = --left;
    }
    await mkdir(this.#dir, { recursive: true });
    await writeJson(join(this.#dir, 'base.json'), base);
    if (offline) return this.#fail('offline', offline);
    this.status = { ...this.status, state: 'ok', message: null, lastOk: new Date().toISOString(), pending: left };
  }

  async #apply({ rel, l, r, b }: { rel: string; l?: string; r?: string; b?: string }, base: Manifest): Promise<void> {
    const push = async (bytes: Uint8Array | null) => {
      const res = bytes
        ? await this.#call('PUT', 'file', { path: rel, expect: r ?? 'none' }, bytes)
        : await this.#call('DELETE', 'file', { path: rel, expect: r ?? 'none' });
      if (res.status === 409) return; // It changed there: the next round sees it.
      // What was sent, also when it is newer than what this round saw.
      await this.#keepBase(base, rel, bytes && hashOf(bytes), bytes ?? undefined);
    };
    const pull = async () => {
      const bytes = r === undefined ? null : new Uint8Array(await (await this.#call('GET', 'file', { path: rel })).arrayBuffer());
      if (bytes && hashOf(bytes) !== r) return; // It changed again while it came over.
      // Only if the file here is still what this round saw, so a change made a moment ago is not overwritten.
      if (await this.#scanner.change(rel, l ?? null, bytes)) await this.#keepBase(base, rel, r ?? null, bytes ?? undefined);
    };

    if (l === r) return this.#keepBase(base, rel, l ?? null); // Both sides already agree.
    const path = inside(this.store.library, rel);
    if (l === b) return pull(); // Changed on the server only.
    if (r === b) {
      const bytes = l === undefined ? null : await readFile(path).catch(orNull);
      if (l !== undefined && !bytes) return;
      return push(bytes); // Changed here only.
    }

    // Changed on both sides.
    if (l === undefined) return pull(); // Deleted here, changed there: the change stays.
    if (r === undefined) return push(await readFile(path)); // Changed here, deleted there.
    const theirs = new Uint8Array(await (await this.#call('GET', 'file', { path: rel })).arrayBuffer());
    if (hashOf(theirs) !== r) return;
    const old = await this.#baseCopy(rel);
    // What is here now, also when that is newer than what this round saw. Nobody else writes in the project in between.
    const { mine, merged } = await this.store.alone(rel, async () => {
      const mine = await readFile(path);
      const merged = rel.endsWith('.json') ? mergeJson(rel, old, mine, theirs) : null;
      if (merged) await writeAtomic(path, merged);
      return { mine, merged };
    });
    if (merged) {
      this.store.noticeChange(rel);
      const res = await this.#call('PUT', 'file', { path: rel, expect: r }, merged);
      if (res.status !== 409) await this.#keepBase(base, rel, hashOf(merged), merged);
      return;
    }
    // Not mergeable: this computer's copy wins, and the server's is kept aside.
    const aside = join(this.#dir, 'conflicts', new Date().toISOString().replaceAll(':', '-'), ...rel.split('/'));
    await mkdir(dirname(aside), { recursive: true });
    await writeAtomic(aside, theirs);
    this.status.conflicts++;
    console.error(`Sync: ${rel} changed on both sides. This computer's copy was kept; the server's is in ${aside}.`);
    await push(mine);
  }
}

// ---- Daily snapshots, on the server ----

const exec = promisify(execFile);

/** Once a day, a copy of the library made of hard links (files are only ever replaced whole, never edited in place). */
export function startSnapshots(library: string, folder: string, keep = 14): () => void {
  const run = async () => {
    try {
      await mkdir(folder, { recursive: true });
      const today = new Date().toISOString().slice(0, 10);
      const names = (await readdir(folder)).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort();
      if (!names.includes(today)) {
        await rm(join(folder, `.${today}.part`), { recursive: true, force: true });
        await exec('cp', ['-al', library, join(folder, `.${today}.part`)]);
        await exec('mv', [join(folder, `.${today}.part`), join(folder, today)]);
        names.push(today);
        console.log(`Snapshot ${today} made.`);
      }
      for (const old of names.slice(0, Math.max(0, names.length - keep))) await rm(join(folder, old), { recursive: true, force: true });
    } catch (error) {
      console.error('The daily snapshot failed:', (error as Error).message);
    }
  };
  void run();
  const timer = setInterval(run, 3600_000);
  return () => clearInterval(timer);
}
