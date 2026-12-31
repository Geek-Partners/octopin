// Writes what the Rust core takes from the TypeScript one, so that each has one source: the script that runs inside the
// pages (src/core/bridge.ts), and what MCP answers to `initialize` and `tools/list` (src/core/mcp.ts). Also the table of
// letters and digits that the names of new folders are made with, as this Node knows them.
//   node scripts/gen-rust.mjs           writes rust/gen
//   node scripts/gen-rust.mjs --check   only says whether rust/gen is current
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const entry = `
  import { bridgeScript } from './src/core/bridge.ts';
  import { createMcpServer } from './src/core/mcp.ts';
  import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
  export async function read() {
    const server = createMcpServer({ version: '0', libraryLabel: '', store: {}, pageUrl: () => '' });
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    const answers = new Map();
    mine.onmessage = (message) => answers.get(message.id)?.(message.result);
    await Promise.all([mine.start(), server.connect(theirs)]);
    const ask = (id, method, params) => new Promise((done) => {
      answers.set(id, done);
      void mine.send({ jsonrpc: '2.0', id, method, params });
    });
    const { instructions } = await ask(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'gen', version: '1' } });
    const { tools } = await ask(2, 'tools/list', {});
    await server.close();
    return { bridge: bridgeScript, instructions, tools };
  }`;

/** The same settings as build-core.mjs, since the bridge is the text of a function as the bundler wrote it. */
async function fromCore() {
  const { outputFiles } = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: 'js' },
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false, external: ['playwright-core'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/x.js');" },
  });
  const { read } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  return read();
}

function letters() {
  const test = /[\p{L}\p{N}]/u;
  const ranges = [];
  let start = -1;
  for (let c = 0; c <= 0x110000; c++) {
    const is = c <= 0x10ffff && test.test(String.fromCodePoint(c));
    if (is && start < 0) start = c;
    if (!is && start >= 0) { ranges.push([start, c - 1]); start = -1; }
  }
  const lines = [];
  for (let i = 0; i < ranges.length; i += 6) lines.push(`    ${ranges.slice(i, i + 6).map(([a, b]) => `(0x${a.toString(16)}, 0x${b.toString(16)}),`).join(' ')}`);
  return `// Written by scripts/gen-rust.mjs. Every character of the classes L (letter) and N (number), Unicode ${process.versions.unicode}.\n`
    + `#[rustfmt::skip]\npub const LETTERS: &[(u32, u32)] = &[\n${lines.join('\n')}\n];\n`;
}

const { bridge, instructions, tools } = await fromCore();
const files = {
  'bridge.js': bridge,
  'mcp.json': `${JSON.stringify({ instructions, tools }, null, 1)}\n`,
  'letters.rs': letters(),
};
await mkdir('rust/gen', { recursive: true });
const stale = [];
for (const [name, text] of Object.entries(files)) {
  if (await readFile(`rust/gen/${name}`, 'utf8').catch(() => '') === text) continue;
  stale.push(name);
  if (!process.argv.includes('--check')) await writeFile(`rust/gen/${name}`, text);
}
if (process.argv.includes('--check') && stale.length) {
  console.error(`rust/gen is not current (${stale.join(', ')}). Run: node scripts/gen-rust.mjs`);
  process.exitCode = 1;
} else console.log(stale.length ? `Wrote ${stale.join(', ')}.` : 'rust/gen is current.');
