// The golden comparison: the Node core and the Rust core get the same requests on two copies of one library, and every
// answer, the events, and in the end every file on disk must be the same. Ids, times and ports are made equal first.
//
//   node scripts/compare-cores.mjs                              a small made-up library with hard cases
//   node scripts/compare-cores.mjs --library <folder>           a copy of this library; the folder itself is only read
//   options: --every <n> to read only every n-th page and file, --keep to keep the copies, --show <n> differences,
//   --work <folder> for the copies (default: the temporary folder), --shots <n> to compare n screenshots
//
// It needs both cores built: npm run build:ui, build:core and build:rust.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, lstatSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { makeHardLibrary, png } from './compare/hard-library.mjs';

const root = join(import.meta.dirname, '..');
const option = (name) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const programs = { node: [process.execPath, [join(root, 'dist/core/main.js')]], rust: [join(root, 'rust/target/release/octopin-core'), []] };
const TOKEN = (letter) => letter.repeat(43);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const work = realpathSync(mkdtempSync(join(option('work') ? resolve(option('work')) : tmpdir(), 'compare-cores-')));
const began = Date.now();
const cores = {};
const problems = [];
let compared = 0;

// ---- The two cores ----

function copyLibrary(from, to) {
  // Clones on macOS: no space and no time. The times of the files must stay, since ETags are made of them.
  if (process.platform === 'darwin') execFileSync('/bin/cp', ['-cRp', from, to]);
  else cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
}

async function start(name, library, data) {
  const [program, args] = programs[name];
  const child = spawn(program, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: data, TMPDIR: process.env.TMPDIR, OCTOPIN_LIBRARY: library, OCTOPIN_LIBRARY_LABEL: '~/Octopin', OCTOPIN_DATA: data,
      OCTOPIN_APP_PORT: String(await freePort()), OCTOPIN_PAGES_PORT: String(await freePort()),
      ...(process.env.OCTOPIN_CHROMIUM ? { OCTOPIN_CHROMIUM: process.env.OCTOPIN_CHROMIUM } : {}),
    },
  });
  const core = { name, child, library, data, names: new Map(), log: '' };
  child.stderr.setEncoding('utf8').on('data', (text) => { core.log += text; });
  core.ended = new Promise((done) => child.once('exit', done));
  core.app = await new Promise((ready, fail) => {
    void core.ended.then((code) => fail(new Error(`The ${name} core stopped with ${code}: ${core.log}`)));
    createInterface({ input: child.stdout }).on('line', (line) => { const url = /running at http:\/\/127\.0\.0\.1:(\d+)/.exec(line); if (url) ready(Number(url[1])); });
  });
  const config = await send(core, { path: '/api/config', headers: { cookie: `octopin_session=${TOKEN('s')}` } });
  core.pages = Number(/:(\d+)\/p{43}\//.exec(config.body)[1]);
  return core;
}

const freePort = async () => {
  const { createServer } = await import('node:net');
  return new Promise((done) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); }); });
};

async function stop(core) {
  core.child.kill('SIGTERM');
  const code = await Promise.race([core.ended, wait(10_000).then(() => { core.child.kill('SIGKILL'); return 'no end'; })]);
  if (code !== 0) problems.push({ what: `the ${core.name} core ended with ${code}` });
}

/** One request. `to` is "app" or "pages". */
function send(core, { to = 'app', method = 'GET', path, headers = {}, body }) {
  return new Promise((done) => {
    const port = core[to];
    const req = request({ host: '127.0.0.1', port, method, path: fill(core, path), headers: fill(core, headers), agent: false }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part)).on('error', () => done({ status: 'broken' })).on('end', () => {
        const bytes = Buffer.concat(parts);
        const text = /json|html|css|javascript|plain|svg/.test(res.headers['content-type'] ?? '') || path.endsWith('.json') || bytes.length < 2000;
        // The hash of a file with new ids in it is another one in each core, but it must be that of the file.
        const own = createHash('sha1').update(bytes).digest('hex');
        done({ status: res.statusCode, headers: res.rawHeaders.map((h) => (h === own ? '<the hash of the body>' : h)), body: text ? bytes.toString() : `${bytes.length} bytes ${createHash('sha1').update(bytes).digest('hex')}` });
      });
    });
    req.on('error', (error) => done({ status: 'no answer', body: error.code }));
    req.end(fill(core, body));
  });
}

/** Bytes over a plain connection, for requests that no HTTP library would send. */
function raw(core, to, text) {
  return new Promise((done) => {
    const socket = connect(core[to], '127.0.0.1');
    let answer = '';
    socket.setEncoding('latin1').on('data', (part) => { answer += part; }).on('error', () => {}).on('close', () => {
      const [head, ...rest] = answer.split('\r\n\r\n');
      const [status, ...headers] = head.split('\r\n');
      done({ status, headers: headers.flatMap((h) => { const at = h.indexOf(':'); return [h.slice(0, at), h.slice(at + 1).trim()]; }), body: rest.join('\r\n\r\n').replace(/^[0-9A-F]+\r$/gm, (size) => size.toLowerCase()) });
    });
    socket.setTimeout(3000, () => socket.destroy());
    socket.write(fill(core, text), 'latin1');
  });
}

// ---- Making two answers comparable ----

/** Puts the ports and ids of one core in the places of "{APP}", "{PAGES}" and "{p3}". */
function fill(core, value) {
  if (typeof value === 'string') {
    return value.replace(/\{(APP|PAGES|[ptru]\d+)\}/g, (all, name) => (name === 'APP' ? core.app : name === 'PAGES' ? core.pages : core.back?.get(name) ?? all));
  }
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, fill(core, v)]));
  return value;
}

/** New ids get numbers in the order they are first seen, which must be the same for both. */
function nameOf(core, kind, id) {
  core.back ??= new Map();
  const key = `${kind}${id}`;
  if (!core.names.has(key)) {
    const count = (core.counts ??= {})[kind] = (core.counts[kind] ?? 0) + 1;
    core.names.set(key, `${kind}${count}`);
    core.back.set(`${kind}${count}`, id);
  }
  return core.names.get(key);
}

const isNew = (ms) => ms >= began - 1000 && ms < began + 3600_000;

function plain(core, text) {
  return text
    .replaceAll(core.library, '<library>').replaceAll(core.data, '<data>')
    .replaceAll(`:${core.app}`, ':APP').replaceAll(`:${core.pages}`, ':PAGES')
    .replace(/\b([ptru])([0-9a-f]{12})\b/g, (all, kind) => (known.has(all) ? all : `{${nameOf(core, kind, all)}}`))
    .replace(/(\\?"rev\\?":\s*\\?")([\w-]{12})(\\?")/g, (_all, a, rev, b) => a + nameOf(core, 'rev', rev) + b)
    .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z/g, (date) => (isNew(Date.parse(date.replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.'))) ? '<now>' : date))
    .replace(/\b(\d{13})(-[\w-]{12})\b/g, (all, ms, hash) => (isNew(Number(ms)) ? `<now>${hash}` : all))
    .replace(/(logoRev\\?":\s*\\?")(\d{13})[\d.]*/g, (all, a, ms) => (isNew(Number(ms)) ? `${a}<now>` : all))
    .replace(/(\.json":")[0-9a-f]{40}"/g, '$1<hash>"')
    .replace(/"([0-9a-z]+)-([0-9a-z]{11,13})((?:-[\d.]+)?)"/g, (all, size, time, tag) => (isNew(parseInt(time, 36) / 1e6) ? `"${size}-<now>${tag}"` : all));
}

/** Ids that were in the library before: both cores must give exactly these. */
const known = new Set();

function describe(core, { status, headers = [], body = '' }) {
  const list = [];
  for (let i = 0; i < headers.length; i += 2) {
    const name = headers[i].toLowerCase();
    if (name === 'date') continue;
    list.push(`${name}: ${plain(core, headers[i + 1])}`);
  }
  return `${status}\n${list.sort().join('\n')}\n\n${plain(core, body)}`;
}

function difference(a, b) {
  const [x, y] = [a.split('\n'), b.split('\n')];
  const at = x.findIndex((line, i) => line !== y[i]);
  const line = at < 0 ? x.length : at;
  const cut = (lines) => {
    const [one, two] = [lines[line] ?? '(nothing)', (lines === x ? y : x)[line] ?? ''];
    let from = 0;
    while (from < one.length && one[from] === two[from]) from++;
    return one.slice(Math.max(0, from - 60), from + 140);
  };
  return { line: line + 1, node: cut(x), rust: cut(y) };
}

/** What may differ, and why. Each is checked: with these lines made equal, the rest must be the same. */
const expected = [
  ['The bundler numbers names that come twice, and the whole core has more names than the bridge alone.', /bridge\.js$/, (text) => text.replace(/\b([A-Za-z]+)\d\b/g, '$1').replace(/^content-length.*\n/m, '')],
  ['An answer to a client that speaks HTTP/1.0 says HTTP/1.0.', /^raw: HTTP\/1\.0/, (text) => text.replace(/^HTTP\/1\.[01]/, 'HTTP').replace(/^(date|transfer-encoding): .*\n/gm, '')],
  ['A request that is not HTTP gets the same status, with the usual headers.', /^raw: letters that are not encoded/, (text) => text.replace(/^(content-length|date): .*\n/gm, '')],
  ['The headers of an answer come in another order.', /^raw: kept alive/, (text) => text.split(/\r?\n/).filter((line) => !/^date:/i.test(line)).sort().join('\n')],
];
const kept = new Set();

function same(what, a, b) {
  compared++;
  if (a === b) return;
  const rule = expected.find(([, where, equal]) => where.test(what) && equal(a) === equal(b));
  if (rule) return void kept.add(`${what}: ${rule[0]}`);
  problems.push({ what, ...difference(a, b) });
}

/** Sends one request to both and compares. Gives back what the Node core answered. */
async function both(call, label) {
  const [a, b] = await Promise.all(['node', 'rust'].map((name) => (typeof call === 'function' ? call(cores[name]) : send(cores[name], call))));
  const what = label ?? `${call.method ?? 'GET'} ${call.path}${call.body ? ` ${String(call.body).slice(0, 160)}` : ''}`;
  same(what, describe(cores.node, a), describe(cores.rust, b));
  try { return JSON.parse(plain(cores.node, a.body)); } catch { return a.body; }
}

const session = { cookie: `octopin_session=${TOKEN('s')}` };
const writing = { ...session, origin: 'http://127.0.0.1:{APP}', 'content-type': 'application/json' };
const get = (path) => both({ path: `/api/${path}`, headers: session });
const write = (method, path, body) => both({ method, path: `/api/${path}`, headers: writing, body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body) });
const pagesAt = (path, more = {}) => both({ to: 'pages', path: `/${TOKEN('p')}/${path}`, ...more });
const mcpHeaders = { authorization: `Bearer ${TOKEN('m')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rpc = (body, headers = {}, more = {}) => both({ method: 'POST', path: '/mcp', headers: { ...mcpHeaders, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), ...more });
const tool = (name, args) => rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

// ---- What is asked ----

/** A list, or nothing when an error came instead. */
const list = (answer) => (Array.isArray(answer) ? answer : []);

/** Everything that can be read, for every project, page and file there is, or for every n-th page and file. */
async function readAll(every = 1) {
  let count = 0;
  await get('config');
  await get('sync');
  const groups = await get('groups');
  for (const g of groups) await get(`groups/${encodeURIComponent(g.id)}/logo`);
  const projects = await get('projects');
  await tool('list_projects', {});
  await tool('list_folders', {});
  for (const p of projects) {
    const project = await get(`projects/${p.id}`);
    await get(`projects/${p.id}/threads`);
    await tool('list_pages', { project: p.id });
    await tool('list_comments', { project: p.id, status: 'all' });
    await tool('list_pages', { project: p.name });
    for (const version of ['draft', ...list(project.versions).map((v) => v.number)]) {
      const { pages } = await get(`projects/${p.id}?version=${version}`);
      await get(`projects/${p.id}/threads?version=${version}`);
      for (const page of list(pages)) {
        if (count++ % every) continue;
        await pagesAt(`${p.id}/${version}/pages/${page.id}.html`);
        await tool('open_link', { link: `http://x/#/p/${p.id}${version === 'draft' ? '' : `/${version}`}?frame=${page.id}` });
        if (version !== 'draft') continue;
        await tool('read_page', { project: p.id, page: page.id });
        for (const past of list(await get(`projects/${p.id}/pages/${page.id}/past`))) {
          if (past.version === null && !past.id.includes('<now>')) await pagesAt(`${p.id}/draft/pages/${page.id}.html?past=${past.id}`);
        }
      }
    }
    for (const t of list(await get(`projects/${p.id}/threads`))) await tool('open_link', { link: `#/p/${p.id}?comment=${t.number}` });
    for (const board of list(project.boards)) await tool('open_link', { link: `#/p/${p.id}?board=${encodeURIComponent(board)}` });
    // Every file of the project, as the browser would ask for it.
    const folder = join(cores.node.library, p.folder);
    for (const part of ['pages', 'assets']) {
      for (const file of existsSync(join(folder, part)) ? readdirSync(join(folder, part), { recursive: true }) : []) {
        if (count++ % every) continue;
        await pagesAt(`${p.id}/draft/${part}/${String(file).split('/').map(encodeURIComponent).join('/')}`);
      }
    }
  }
  return projects;
}

const odd = ['', ' ', 'שלום עולם', '😀👩‍👩‍👧', '"quotes" & <tags>', "it's", 'a\nb\tc', '\u0000', '\ud83d', '\u2028', 'é', 'e\u0301', 'constructor', '__proto__', '../..', '%2e%2e', 'x'.repeat(121), 'ש'.repeat(200)];

/** Requests that are wrong in one way or another. */
async function badRequests(id) {
  for (const path of ['', 'nope', 'projects/', 'projects/nope', 'projects/constructor', `projects/${id}/nope`, `projects/${id}/pages`, `projects/${id}/pages/nope/past`,
    `projects/${id}?version=0`, `projects/${id}?version=99`, `projects/${id}?version=1.5`, `projects/${id}?version=`, `projects/${id}?version=draft&version=1`,
    `projects/${id}?version=1234567890`, `projects/${id}?VERSION=x`, `projects/${id}/threads?version=99`, `projects/${id}?x?version=2`, 'groups/nope/logo', 'groups/..%2f/logo',
    'groups//logo', 'config/', 'events/x', 'me', '%', '%ff', '%e0%a4%a', 'a%2fb', `projects%2f${id}`, 'projects#x']) await get(path);
  for (const method of ['PUT', 'DELETE', 'OPTIONS', 'HEAD', 'POST', 'PATCH']) {
    for (const path of ['projects', `projects/${id}`, 'config', 'me', 'events', 'nope']) await write(method, path, method === 'POST' ? '{}' : undefined);
  }
  const bodies = ['', '{', 'null', '[]', '"x"', '1', '{"name":1}', '{"name":null}', '{}', '{"name":""}', '{"name":"  "}', '{"name":"x","extra":[1]}', '{"name":["x"]}', '\ufeff{"name":"x"}', '{"name":"a"} x', '{"name":"\\ud800"}'];
  for (const body of bodies) {
    for (const [method, path] of [['PATCH', `projects/${id}`], ['PATCH', 'me'], ['POST', 'projects/nope/move'], ['POST', `projects/${id}/threads`], ['PATCH', `projects/${id}/pages/nope`],
      ['POST', `projects/${id}/publish`], ['PATCH', `projects/${id}/threads/t1`], ['POST', `projects/${id}/threads/t1/replies`]]) await write(method, path, body);
  }
  for (const change of [{ x: 'a' }, { x: 1e7 }, { x: -1e7, y: 1e999 }, { width: 239 }, { width: 10_001 }, { width: 500.5 }, { width: 1e300 }, { width: -1 }, { board: 5 }, { board: 'b'.repeat(121) }, { name: 'n'.repeat(121), x: null }, { x: true, y: {}, width: [], name: 7, board: null }]) {
    await write('PATCH', `projects/${id}/pages/nope`, change);
  }
  const thread = { version: 'draft', pageId: 'nope', x: 1, y: 1, body: 'x', target: null };
  for (const change of [{ version: 'x' }, { version: 0 }, { version: -1 }, { version: 1.5 }, { version: null }, { version: undefined }, { x: 101 }, { x: -0.1, y: 200 }, { body: ' ' }, { body: 'b'.repeat(10_001) }, { target: undefined },
    { target: {} }, { target: { selector: 's'.repeat(2001), tag: 't'.repeat(101), text: 'x'.repeat(1001) } }, { target: [] }, { target: 'x' }, { pageId: 5 }, {}]) await write('POST', `projects/${id}/threads`, { ...thread, ...change });
  for (const change of [{ status: 'x' }, { status: 1 }, { unread: true }, { unread: null }, { body: '' }]) await write('PATCH', `projects/${id}/threads/t1`, change);
  for (const change of [{ carryOpen: 'x' }, { label: 5, carryOpen: true }, { label: 'l'.repeat(121), carryOpen: false }]) await write('POST', `projects/${id}/publish`, change);
  await write('POST', 'projects', { name: 'x'.repeat(1_100_000) });
  await write('POST', 'groups', `{"name":"${'x'.repeat(1_100_000)}`);

  const app = (path, headers = {}, method = 'GET', body) => both({ method, path, headers, body });
  for (const path of ['/', '/index.html', '//', '/index.htm', '/assets', '/assets/', '/assets/nope.js', '/%', '/..', '/../package.json', '/healthz', '/healthz/x', '/healthz?x', '/sync/manifest', '/api', '/mcp', '/mcp/x', '/MCP', '/?x=1', '/#x', '/index.html?x', '/.hidden', '/a//b']) {
    await app(path); await app(path, session, 'HEAD'); await app(path, {}, 'POST', '{}');
  }
  for (const file of readdirSync(join(root, 'dist/ui'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile())) {
    await app(join(file.parentPath, file.name).slice(join(root, 'dist/ui').length).split('/').map(encodeURIComponent).join('/'));
  }
  for (const headers of [{}, { cookie: 'octopin_session=x' }, { cookie: `a=b; octopin_session=${TOKEN('s')}` }, { cookie: `xoctopin_session=${TOKEN('s')}` }, { cookie: `octopin_session=${TOKEN('s')}x` }, { ...session, origin: 'null' }, { ...session, origin: 'http://localhost:{APP}' },
    { ...session, 'sec-fetch-site': 'cross-site' }, { ...session, 'sec-fetch-site': 'same-site' }, { ...session, 'sec-fetch-site': 'none' }, { ...session, origin: '' }, { ...session, host: 'evil:{APP}' }, { ...session, host: 'LOCALHOST:{APP}' }, { ...session, host: 'localhost' }]) {
    await app('/api/projects', headers); await app('/mcp', headers); await app('/', headers);
    await app('/api/projects', { ...headers, 'content-type': 'application/json' }, 'POST', '{}');
  }
  for (const type of ['application/json; charset=utf-8', 'APPLICATION/JSON', 'application/jsonx', 'application/json-x', 'text/json', ' application/json', 'application/json,x']) {
    await app('/api/projects', { ...writing, 'content-type': type }, 'POST', '{}');
    await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': type });
  }

  const key = TOKEN('p');
  for (const path of ['/', '/x', `/${key}`, `/${key}/`, `/${key}/_dr/bridge.js`, `/${key}/_dr/tailwind.js`, `/${key}/_dr/x`, `/${key}/_dr/`, `/${key}/nope/draft/pages/home.html`, `/${key}/${id}`, `/${key}/${id}/draft`, `/${key}/${id}/0/pages/home.html`,
    `/${key}/${id}/draft/pages/`, `/${key}/${id}/draft/pages/nope.html`, `/${key}/${id}/draft/project.json`, `/${key}/${id}/draft/pages/home.html?past=x`, `/${key}/${id}/draft/pages/home.html?past=1700000000000-aaaaaaaaaaaa`, `/${key}/${id}/1/pages/home.html?past=v1`, `/${key}/${id}/draft/assets/%`]) {
    for (const method of ['GET', 'HEAD', 'POST']) await both({ to: 'pages', path, method });
  }
  await both({ to: 'pages', path: `/${key}/_dr/bridge.js`, headers: { host: 'evil' } });

  // Requests that are not well made.
  const line = (first, ...more) => `${first}\r\nHost: 127.0.0.1:{APP}\r\nConnection: close\r\n${more.map((h) => `${h}\r\n`).join('')}\r\n`;
  for (const [label, text] of Object.entries({
    'no host': 'GET /healthz HTTP/1.1\r\nConnection: close\r\n\r\n',
    'HTTP/1.0 with a host': 'GET /healthz HTTP/1.0\r\nHost: 127.0.0.1:{APP}\r\n\r\n',
    'HTTP/1.0 without a host': 'GET /healthz HTTP/1.0\r\n\r\n',
    'two hosts': line('GET /healthz HTTP/1.1', 'Host: evil'),
    'a whole address': line('GET http://127.0.0.1:{APP}/healthz HTTP/1.1'),
    'letters that are not encoded': line('GET /api/\xd7\xa9 HTTP/1.1'),
    'two cookies': line('GET /api/projects HTTP/1.1', 'Cookie: a=b', `Cookie: octopin_session=${TOKEN('s')}`),
    'a cookie in small letters': line('GET /api/config HTTP/1.1', `cookie: octopin_session=${TOKEN('s')}`),
    'two origins': line('GET /api/projects HTTP/1.1', 'Origin: http://127.0.0.1:{APP}', 'Origin: http://evil', `Cookie: octopin_session=${TOKEN('s')}`),
    'a body in pieces': `${line('POST /api/projects HTTP/1.1', 'Transfer-Encoding: chunked', 'Content-Type: application/json', 'Origin: http://127.0.0.1:{APP}', `Cookie: octopin_session=${TOKEN('s')}`)}5\r\n{"nam\r\n6\r\ne":5}x\r\n0\r\n\r\n`,
    'kept alive': 'GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{APP}\r\n\r\nGET /nope HTTP/1.1\r\nHost: 127.0.0.1:{APP}\r\nConnection: close\r\n\r\n',
  })) await both((core) => raw(core, 'app', text), `raw: ${label}`);
}

/** What Claude's side can get wrong. */
async function badMcp(id) {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const hello = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };
  for (const message of [hello, ping, { ...ping, id: 'a' }, { ...ping, id: null }, { ...ping, id: 1.5 }, { ...ping, id: undefined }, { ...ping, extra: 1 }, { ...ping, params: {} }, { ...ping, params: { x: 1 } }, { ...ping, params: null }, { ...ping, params: [] },
    { ...ping, params: { _meta: { progressToken: 5 } } }, { ...ping, params: { _meta: { progressToken: {} } } }, { ...ping, params: { task: { ttl: 5 } } }, { ...ping, params: { task: 5 } }, { ...ping, method: 'nope' }, { ...ping, method: 'nope', params: { task: {} } }, { ...ping, method: 5 }, { ...ping, method: 'resources/list' },
    { ...ping, method: 'prompts/list' }, { ...ping, method: 'logging/setLevel', params: { level: 'info' } }, { ...ping, method: 'completion/complete' }, { ...ping, method: 'tools/list' }, { ...ping, method: 'tools/list', params: { cursor: 'x' } }, { ...ping, method: 'tools/list', params: { cursor: 5 } },
    { ...ping, method: 'tools/call' }, { ...ping, method: 'tools/call', params: {} }, { ...ping, method: 'tools/call', params: { name: 5 } }, { ...ping, method: 'tools/call', params: { name: 'nope' } }, { ...ping, method: 'tools/call', params: { name: 'constructor' } }, { ...ping, method: 'tools/call', params: { name: 'toString', arguments: {} } },
    { ...ping, method: 'tools/call', params: { name: 'list_projects', arguments: null } }, { ...ping, method: 'tools/call', params: { name: 'list_projects', arguments: [] } }, { ...ping, method: 'tools/call', params: { name: 'list_folders', arguments: { x: 1 } } }, { ...ping, method: 'tools/call', params: { name: 'list_folders', task: { ttl: 1 } } },
    { ...ping, method: 'tools/call', params: { name: 'list_folders', task: { ttl: 'x' } } }, { jsonrpc: '1.0', id: 1, method: 'ping' }, { id: 1, method: 'ping' }, {}, [], null, 5, 'x', [ping], [ping, { ...ping, id: 2 }], [ping, ping], [ping, {}], [hello, ping], Array.from({ length: 101 }, () => ping),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } }, { jsonrpc: '2.0', id: 1, error: { code: 1.5, message: 'x' } }, [{ jsonrpc: '2.0', method: 'notifications/initialized' }, ping]]) await rpc(message);
  for (const params of [{ protocolVersion: '1999-01-01' }, { protocolVersion: 5 }, { capabilities: null }, { capabilities: { roots: { listChanged: 'x' } } }, { capabilities: { roots: { listChanged: true }, sampling: {}, elicitation: {}, experimental: { a: {} }, tasks: { list: {} }, other: 5 } }, { clientInfo: { name: 'x' } },
    { clientInfo: { name: 'x', version: '1', title: 5, icons: [{ src: 'x', sizes: [1], theme: 'blue' }] } }, { clientInfo: undefined, protocolVersion: undefined, capabilities: undefined }]) await rpc({ ...hello, params: { ...hello.params, ...params } });
  for (const text of ['', '{', '{"jsonrpc":"2.0","id":1,"method":"ping"} x', '\ufeff{}']) await rpc(text);
  for (const headers of [{ accept: 'application/json' }, { accept: '*/*' }, { accept: 'text/event-stream' }, { accept: 'text/event-stream;q=1,application/json;q=0' }, { 'mcp-protocol-version': '2025-06-18' }, { 'mcp-protocol-version': 'x' }, { 'mcp-protocol-version': '' }, { 'mcp-session-id': 'x' }, { authorization: `bearer ${TOKEN('m')}` }, { authorization: TOKEN('m') }, { authorization: 'Bearer ' }, { authorization: `Bearer  ${TOKEN('m')}` }]) {
    await rpc(ping, headers); await rpc(hello, headers); await rpc([], headers);
  }
  for (const method of ['GET', 'DELETE', 'PUT', 'HEAD', 'OPTIONS']) await rpc(ping, {}, { method, body: method === 'PUT' ? JSON.stringify(ping) : undefined });

  const wrong = [undefined, null, 5, '', {}, [], true, 'nope', '  ', 'x'.repeat(2001)];
  const fields = {
    open_link: ['link'], create_project: ['name', 'folder'], create_folder: ['name'], move_project: ['project', 'folder'], list_pages: ['project'], read_page: ['project', 'page'],
    write_page: ['project', 'page', 'html', 'name', 'width', 'x', 'y', 'board'], write_file_page: ['project', 'page', 'type', 'base64', 'name', 'width', 'x', 'y', 'board'], move_page: ['project', 'page', 'x', 'y', 'width', 'name', 'board'],
    delete_page: ['project', 'page'], change_board: ['project', 'board', 'name', 'position'], delete_board: ['project', 'board'], screenshot_page: ['project', 'page', 'width', 'version'],
    list_comments: ['project', 'page', 'version', 'status'], reply_comment: ['project', 'comment', 'body'], resolve_comment: ['project', 'comment', 'body'],
  };
  const right = { project: id, page: 'nope', name: undefined, folder: undefined, link: `#/p/${id}`, comment: 99999, body: 'x', type: 'png', base64: 'AAAA', html: undefined, board: 'no such board' };
  for (const [name, keys] of Object.entries(fields)) {
    await tool(name, {});
    for (const key of keys) for (const value of wrong) {
      // What would make something new is left for the part that writes.
      if (name.startsWith('create') && key !== 'name' && typeof value !== 'number') continue;
      if (name.startsWith('create') && value === 'nope') continue;
      if (name === 'write_page' && key !== 'page' && value !== '' && typeof value === 'string') continue;
      await tool(name, { ...Object.fromEntries(keys.map((k) => [k, right[k]])), ...(name === 'write_page' ? { page: '../x', html: 'x' } : {}), ...(name === 'move_project' ? { project: 'nope' } : {}), [key]: value });
    }
  }
  for (const link of [`#/p/${id}/0`, `#/p/${id}/99`, `#/p/${id}/1/2`, `#/p/${id}/`, `#/p/${id}?frame=nope`, `#/p/${id}?comment=99`, `#/p/${id}?comment=%23x`, `#/p/${id}?board=nope`, '#/p/%E0%A4%A', '#/p/nope', `x#y#/p/${id}`, `#/p/${id} x`, `  http://a/#/p/${id}  `, `#/p/${id}?frame=&comment=&board=`]) {
    await tool('open_link', { link }); await tool('list_pages', { project: link }); await tool('read_page', { project: id, page: link });
  }
  for (const project of odd) await tool('list_pages', { project });
}

/** One of every change, on a project of its own, with hard names and values. */
async function changes() {
  const project = await write('POST', 'projects', { name: 'Golden "דף" 😀' });
  const id = project.id;
  for (const name of odd) { await write('POST', 'projects', { name }); await write('POST', 'groups', { name }); await tool('create_folder', { name }); }
  await write('PATCH', 'me', { name: '  דנה "R" 😀 ' });
  await tool('create_project', { name: 'In a folder', folder: 'שלום עולם' });
  await tool('create_project', { name: 'In a folder', folder: 'nope' });
  await write('POST', `projects/${id}/move`, { group: 'שלום-עולם' });
  await write('POST', `projects/${id}/move`, { group: 'שלום-עולם' });
  await write('POST', `projects/${id}/move`, { group: 'nope' });
  await tool('move_project', { project: id, folder: '' });
  await write('PATCH', `projects/${id}`, { name: 'Golden 2' });

  const html = (text) => `<!doctype html><html dir="rtl"><head><script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script></head><body>${text}</body></html>`;
  for (const [page, more] of [['home', {}], ['Home', { name: 'Again' }], ['about.html', { board: 'Web', x: 10.5, y: -0.4 }], ['phone', { width: 390, board: ' Web ' }], ['cart', { board: 'חנות' }], ['z_1', { board: '' }], ['a b', {}], ['דף', {}], ['x'.repeat(65), {}], ['-a', {}]]) {
    await tool('write_page', { project: id, page, html: html(page), ...more });
  }
  await tool('write_page', { project: id, page: 'long', html: html('ארוך 😀 '.repeat(60_000)) });
  await tool('write_page', { project: id, page: 'half', html: html('\ud83d and \u0000 and \u2028') });
  const pictures = {
    png: png(64, 32).toString('base64'), svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"/>').toString('base64'), gif: Buffer.from('GIF89a\x20\x01\x40\x00\x00\x00\x00', 'latin1').toString('base64'),
    jpg: Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0001108012c019003012200021101031101', 'hex').toString('base64'), webp: Buffer.from(`RIFF\x00\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x10\x00\x00\x00\x8f\x01\x00\x2b\x01\x00`, 'latin1').toString('base64'),
  };
  for (const [type, base64] of Object.entries(pictures)) {
    await tool('write_file_page', { project: id, page: `pic-${type}`, type, base64 });
    await tool('write_file_page', { project: id, page: `Pic-${type}`, type, base64: base64.replace(/=+$/, ''), width: 480, name: type });
    await tool('read_page', { project: id, page: `pic-${type}` });
    await pagesAt(`${id}/draft/pages/pic-${type}.html`);
    await pagesAt(`${id}/draft/pages/pic-${type}.${type}`);
  }
  await tool('write_file_page', { project: id, page: 'pic-png', type: 'svg', base64: pictures.svg });
  await tool('write_file_page', { project: id, page: 'home', type: 'svg', base64: pictures.svg });
  await tool('write_file_page', { project: id, page: 'bad', type: 'png', base64: 'AAAA' });
  await tool('write_page', { project: id, page: 'pic-svg', html: html('now HTML') });
  await write('PATCH', `projects/${id}/pages/home`, { x: 3000.5, y: -1.5, width: 768, name: 'בית', board: 'Web' });
  await write('PATCH', `projects/${id}/pages/home`, { board: '' });
  await write('PATCH', `projects/${id}/pages/HOME`, { x: 1 });
  await tool('move_page', { project: id, page: 'בית', x: 5, board: 'חנות' });
  await tool('change_board', { project: id, board: 'web', name: 'Site' });
  await tool('change_board', { project: id, board: '', name: 'Main' });
  await tool('change_board', { project: id, board: 'Main', name: '' });
  await tool('change_board', { project: id, board: 'Site', name: 'חנות' });
  await tool('change_board', { project: id, board: 'חנות', position: 1 });
  await tool('change_board', { project: id, board: '', position: 1 });
  await tool('change_board', { project: id, board: 'Site', position: 1000, name: ' Site 2 ' });
  await get(`projects/${id}`);

  const target = { selector: '#a > b', tag: 'b', text: 'שלום 😀' };
  for (const [i, body] of ['First', ' trimmed ', 'ב'.repeat(10_000), '😀'.repeat(10_000), '\u{10FFFF}'.repeat(10_000), 'half \ud83d', 'last \u{10F800} \u{10FFFF} \udbfe'].entries()) {
    await write('POST', `projects/${id}/threads`, { version: 'draft', pageId: 'home', x: i + 0.123456789, y: 99.99999999999999, body, target: i ? target : null });
  }
  await write('POST', `projects/${id}/threads`, { version: 'draft', pageId: 'pic-png', x: 1, y: 1e-7, body: 'On a picture', target: null });
  const threads = await get(`projects/${id}/threads`);
  await write('POST', `projects/${id}/threads/${threads[0].id}/replies`, { body: 'תשובה' });
  await tool('reply_comment', { project: id, comment: 1, body: ' A question? ' });
  await tool('reply_comment', { project: id, comment: '#2', body: 'x' });
  await tool('resolve_comment', { project: id, comment: threads[2].id, body: 'Done' });
  await write('PATCH', `projects/${id}/threads/${threads[1].id}`, { unread: false });
  await write('PATCH', `projects/${id}/threads/${threads[1].id}`, {});
  await write('PATCH', `projects/${id}/threads/${threads[0].id}`, { status: 'resolved', body: 'New text' });
  await write('PATCH', `projects/${id}/threads/${threads[0].id}`, { status: 'open' });
  await write('DELETE', `projects/${id}/threads/${threads[3].id}`);
  await write('DELETE', `projects/${id}/threads/${threads[3].id}`);
  for (const [page, status] of [['home', 'all'], ['HOME.html', 'open'], [undefined, 'resolved'], [`#/p/${id}?frame=home`, 'all']]) await tool('list_comments', { project: id, page, status });

  await tool('write_page', { project: id, page: 'home', html: html('changed after a comment') });
  await tool('write_page', { project: id, page: 'home', html: html('and again') });
  await get(`projects/${id}/pages/home/past`);
  await write('POST', `projects/${id}/publish`, { label: ' גרסה 1 ', carryOpen: true });
  await write('POST', `projects/${id}/threads`, { version: 1, pageId: 'home', x: 1, y: 2, body: 'On the published one', target });
  await tool('write_page', { project: id, page: 'home', html: html('after the first version') });
  await tool('delete_page', { project: id, page: 'cart' });
  await write('DELETE', `projects/${id}/pages/about`);
  await write('DELETE', `projects/${id}/pages/about`);
  await write('POST', `projects/${id}/publish`, { carryOpen: false });
  await get(`projects/${id}/pages/home/past`);
  await get(`projects/${id}?version=1`);
  await tool('list_comments', { project: id });
  await tool('list_comments', { project: id, version: 1, status: 'all' });
  await tool('open_link', { link: `#/p/${id}/1?comment=7` });
  await tool('delete_board', { project: id, board: 'חנות' });
  await tool('delete_board', { project: id, board: 'nope' });
  await write('POST', `projects/{none}/publish`, { carryOpen: true });
  const empty = await write('POST', 'projects', { name: 'Empty' });
  await write('POST', `projects/${empty.id}/publish`, { carryOpen: true });
  await get('projects');
  return id;
}

/** The server's side of the sync, as the computer's side asks it, and as it would not. */
async function syncServer(id) {
  const sync = (path, { method = 'GET', token = TOKEN('y'), body, headers = {} } = {}) => both({ method, path: `/sync/${path}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body });
  const folder = (await get(`projects/${id}`)).folder;
  const at = (rel) => encodeURIComponent(rel);
  const hash = (text) => createHash('sha1').update(text).digest('hex');
  for (const token of [undefined, '', 'x', TOKEN('m'), `${TOKEN('y')}y`]) await sync('manifest', { token });
  for (const path of ['manifest', 'manifest?x=1', '', 'nope', 'file', 'file?path=', 'file?path=nope.html', `file?path=${at(`${folder}/pages/home.html`)}`, `file?path=${at(`${folder}/.review/threads.json`)}`, `file?path=${at(folder)}`,
    `file?path=${at('../x')}`, 'file?path=/etc/passwd', `file?path=${at(`${folder}/pages/../project.json`)}`, `file?path=${at(`${folder}/.review/trash/x`)}`, 'file?path=.x', 'file?path=a%00b', 'file?path=%ff', 'file?path=a&path=b', `file?path=${at(`${folder}//project.json`)}`]) {
    await sync(path);
    await sync(path, { method: 'DELETE' });
    await sync(path, { method: 'POST', body: 'x' });
  }
  const put = (rel, body, expect) => sync(`file?path=${at(rel)}&expect=${expect}`, { method: 'PUT', body, headers: { 'content-type': 'application/octet-stream' } });
  const file = `${folder}/assets/new folder/שלום 😀.txt`;
  await put(file, 'one', 'nope');
  await put(file, 'one', 'none');
  await put(file, 'two', 'none');
  await put(file, 'two', hash('one'));
  await put(`${folder}/assets/empty.txt`, '', 'none');
  await put(`${folder}/.x`, 'x', 'none');
  await put('../x', 'x', 'none');
  await put(`${folder}/assets/large.bin`, 'x'.repeat(3_000_000), 'none');
  await sync(`file?path=${at(file)}`);
  await sync('manifest');
  await sync(`file?path=${at(file)}&expect=${hash('one')}`, { method: 'DELETE' });
  await sync(`file?path=${at(file)}&expect=${hash('two')}`, { method: 'DELETE' });
  await sync(`file?path=${at(file)}&expect=none`, { method: 'DELETE' });
  await sync(`file?path=${at(`${folder}/assets/large.bin`)}&expect=${hash('x'.repeat(3_000_000))}`, { method: 'DELETE' });
}

/** What the windows are told, for changes in the app and outside it. */
async function events(id) {
  const listen = (core) => new Promise((ready) => {
    core.events = '';
    core.stream = request({ host: '127.0.0.1', port: core.app, path: '/api/events', headers: session, agent: false }, (res) => {
      core.eventsHead = describe(core, { status: res.statusCode, headers: res.rawHeaders });
      res.setEncoding('utf8').on('data', (text) => { core.events += text; }).on('error', () => {});
      ready();
    });
    core.stream.on('error', () => {}).end();
  });
  await wait(1000);
  await Promise.all([listen(cores.node), listen(cores.rust)]);
  await wait(300);
  same('events: the answer', cores.node.eventsHead, cores.rust.eventsHead);
  const step = async (what, act) => {
    await act();
    await wait(700);
    same(`events: ${what}`, plain(cores.node, cores.node.events), plain(cores.rust, cores.rust.events));
    for (const core of Object.values(cores)) core.events = '';
  };
  const folder = (await get(`projects/${id}`)).folder;
  const inBoth = (act) => () => { for (const core of Object.values(cores)) act(join(core.library, folder)); };
  await step('nothing', async () => {});
  await step('a new name', () => write('PATCH', `projects/${id}`, { name: 'Told' }));
  await step('a comment', () => write('POST', `projects/${id}/threads`, { version: 'draft', pageId: 'home', x: 1, y: 1, body: 'x', target: null }));
  await step('publish', () => write('POST', `projects/${id}/publish`, { carryOpen: true }));
  await step('a file dropped in', inBoth((dir) => writeFileSync(join(dir, 'pages/dropped.html'), '<p>x')));
  await step('a hidden file', inBoth((dir) => writeFileSync(join(dir, 'pages/.x.tmp'), 'x')));
  await step('a file in assets', inBoth((dir) => writeFileSync(join(dir, 'assets/שלום.txt'), 'x')));
  await step('files gone', inBoth((dir) => { rmSync(join(dir, 'assets/שלום.txt')); rmSync(join(dir, 'pages/dropped.html')); rmSync(join(dir, 'pages/.x.tmp')); }));
  for (const core of Object.values(cores)) core.stream.destroy();
}

async function screenshots(count) {
  const { default: sharp } = await import('sharp');
  const all = [];
  for (const p of await get('projects')) for (const page of (await get(`projects/${p.id}`)).pages) all.push([p.id, page]);
  const chosen = all.filter((_, i) => Math.floor((i * count) / all.length) !== Math.floor(((i - 1) * count) / all.length) || i === 0).slice(0, count);
  const shoot = async (core, id, page) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot_page', arguments: fill(core, { project: id, page: page.id }) } });
    const { content, isError } = JSON.parse((await send(core, { method: 'POST', path: '/mcp', headers: mcpHeaders, body })).body).result;
    return isError ? { error: content[0].text } : { bytes: Buffer.from(content[0].data, 'base64'), about: content[1].text };
  };
  const pixels = async (a, b) => {
    const [x, y] = await Promise.all([a, b].map((s) => sharp(s.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
    if (x.info.width !== y.info.width || x.info.height !== y.info.height) return `${x.info.width}x${x.info.height} and ${y.info.width}x${y.info.height}`;
    let [other, clearly] = [0, 0];
    for (let i = 0; i < x.data.length; i += 4) {
      if (x.data.readUInt32LE(i) === y.data.readUInt32LE(i)) continue;
      other++;
      if ([0, 1, 2, 3].some((k) => Math.abs(x.data[i + k] - y.data[i + k]) > 2)) clearly++;
    }
    // Chrome scales a large photo a little differently from time to time: a step of 1 in 255, which no one can see.
    return other > 0 && clearly < x.data.length / 4 / 1000 ? 'rounding' : other;
  };
  const result = { pages: chosen.length, sameBytes: 0, samePixels: 0, sameAfterMore: 0, onlyRounding: [], neverTheSame: [] };
  for (const [id, page] of chosen) {
    const [a, b] = [await shoot(cores.node, id, page), await shoot(cores.rust, id, page)];
    compared++;
    const what = `screenshot of ${id}/${page.id}`;
    if (a.error || b.error) { if (a.error !== b.error) problems.push({ what, node: a.error, rust: b.error }); else result.sameBytes++; continue; }
    if (a.bytes.equals(b.bytes)) { result.sameBytes++; continue; }
    // Some pages are not the same twice, not even with one core: a moving part, or a colour that is one step off. Then
    // the two cores must have at least one picture in common.
    const [ofNode, ofRust] = [[a], [b]];
    const common = async () => {
      for (const x of ofNode) for (const y of ofRust) if ((await pixels(x, y)) === 0) return true;
      return false;
    };
    let same = await common();
    if (same) { result.samePixels++; continue; }
    for (let i = 0; i < 6 && !same; i++) {
      ofNode.push(await shoot(cores.node, id, page));
      ofRust.push(await shoot(cores.rust, id, page));
      same = await common();
    }
    if (same) { result.sameAfterMore++; continue; }
    const [twoOfNode, both] = [await pixels(ofNode[0], ofNode[1]), await pixels(a, b)];
    if (both === 'rounding') result.onlyRounding.push(`${id}/${page.id}`);
    else if (twoOfNode !== 0) result.neverTheSame.push(`${id}/${page.id}: ${twoOfNode} pixels between two of Node, ${both} between the cores`);
    else problems.push({ what, node: 'the picture', rust: `${both} pixels are not the same` });
  }
  console.log('Screenshots:', JSON.stringify(result));
}

// ---- What is on disk ----

function disk(core, folder) {
  const out = new Map();
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const [path, inner] = [join(dir, name), rel ? `${rel}/${name}` : name];
      const info = lstatSync(path);
      const mode = (info.mode & 0o7777).toString(8);
      if (info.isDirectory()) { out.set(plain(core, `${inner}/`), mode); walk(path, inner); }
      else if (info.isSymbolicLink()) out.set(plain(core, inner), 'link');
      else {
        const bytes = readFileSync(path);
        const isText = bytes.length < 5e6 && /\.(json|html|css|svg|txt|tmp)$/i.test(name);
        out.set(plain(core, inner), `${mode} ${isText ? plain(core, bytes.toString()) : createHash('sha1').update(bytes).digest('hex')}`);
      }
    }
  };
  walk(folder, '');
  return out;
}

function compareDisks() {
  for (const part of ['library', 'data']) {
    const [a, b] = ['node', 'rust'].map((name) => disk(cores[name], cores[name][part]));
    for (const path of new Set([...a.keys(), ...b.keys()])) same(`on disk: ${part}/${path}`, a.get(path) ?? '(is not there)', b.get(path) ?? '(is not there)');
  }
}

// ---- The comparison ----

/**
 * Projects are listed by the time of their files, and both cores just wrote some of these within the same moment. This
 * gives every new file a time by its name, the same in both copies, and numbers the new projects by their folders.
 */
async function settle() {
  for (const core of Object.values(cores)) {
    const projects = JSON.parse((await send(core, { path: '/api/projects', headers: session })).body);
    for (const { id } of projects.sort((a, b) => (a.folder < b.folder ? -1 : 1))) plain(core, id);
    let time = 1_760_000_000;
    const files = readdirSync(core.library, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    for (const file of files.sort((a, b) => (plain(core, a) < plain(core, b) ? -1 : 1))) {
      if (isNew(statSync(file).mtimeMs)) { time += 60.123; utimesSync(file, time, time); }
    }
  }
  await wait(1000);
}

function collectIds(folder) {
  for (const file of readdirSync(folder, { recursive: true })) {
    if (!/(project|threads)\.json$/.test(String(file))) continue;
    try { for (const [id] of readFileSync(join(folder, String(file)), 'utf8').matchAll(/\b[ptru][0-9a-f]{12}\b/g)) known.add(id); } catch { /* a link that leads nowhere */ }
  }
}

try {
  // A real library takes minutes to read in full: the second and third time every tenth page and file is enough.
  const again = Number(option('every') ?? (option('library') ? 10 : 1));
  let source = option('library') && resolve(option('library'));
  if (!source) {
    source = join(work, 'original');
    makeHardLibrary(source);
  }
  collectIds(source);
  const settings = JSON.stringify({ sessionToken: TOKEN('s'), mcpToken: TOKEN('m'), pageKey: TOKEN('p'), me: { id: 'u000000000000', name: 'Reviewer', kind: 'person' }, started: true });
  known.add('u000000000000');
  for (const name of ['node', 'rust']) {
    mkdirSync(join(work, name));
    copyLibrary(source, join(work, name, 'library'));
    mkdirSync(join(work, name, 'data'));
    writeFileSync(join(work, name, 'data/config.json'), settings);
    writeFileSync(join(work, name, 'data/sync.json'), JSON.stringify({ serveToken: TOKEN('y') }));
  }
  for (const name of ['node', 'rust']) cores[name] = await start(name, join(work, name, 'library'), join(work, name, 'data'));

  const phase = async (name, run) => {
    const [before, from] = [compared, Date.now()];
    const result = await run();
    console.log(`${name}: ${compared - before} compared, ${((Date.now() - from) / 1000).toFixed(1)} s`);
    return result;
  };
  await settle();
  const projects = await phase('Reading everything', () => readAll(Number(option('every') ?? 1)));
  if (option('shots')) await phase('Screenshots', () => screenshots(Number(option('shots'))));
  const id = projects.find((p) => p.pageCount > 0)?.id;
  await phase('Bad requests', () => badRequests(id));
  await phase('Bad MCP requests', () => badMcp(id));
  const changed = await phase('Changes', changes);
  await phase('Sync, the server', () => syncServer(changed));
  await phase('Events', () => events(changed));
  await settle();
  await phase('Reading again', () => readAll(again));
  await phase('Files on disk', async () => compareDisks());
  await Promise.all(Object.values(cores).map(stop));

  // Each core goes on where the other one stopped: the files are the same to both.
  const [a, b] = [cores.node, cores.rust];
  const go = async (name, from) => Object.assign(await start(name, from.library, from.data), { names: from.names, back: from.back, counts: from.counts });
  cores.node = await go('node', b);
  cores.rust = await go('rust', a);
  await phase('Each on the files of the other', () => readAll(again));
  await phase('Files on disk after that', async () => compareDisks());
  await Promise.all(Object.values(cores).map(stop));
} finally {
  for (const core of Object.values(cores)) core.child.kill('SIGKILL');
  if (!process.argv.includes('--keep')) rmSync(work, { recursive: true, force: true });
}

console.log(`\n${compared} answers and files compared, ${problems.length} differ, ${kept.size} differ as expected.`);
for (const line of kept) console.log(`Kept as it is: ${line}`);
for (const { what, line, node, rust } of problems.slice(0, Number(option('show') ?? 40))) {
  console.log(`\n${what}${line ? ` (line ${line})` : ''}\n  node: ${JSON.stringify(node)}\n  rust: ${JSON.stringify(rust)}`);
}
process.exitCode = problems.length ? 1 : 0;
