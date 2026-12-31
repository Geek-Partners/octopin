// Runs the tests against a core that is a program of its own, such as the Rust one:
//   OCTOPIN_CORE_BIN=rust/target/release/octopin-core npx vitest run --root . test/core
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Core, CoreOptions } from '../../src/core/start.ts';
import type { SyncStatus } from '../../src/shared/types.ts';

/** The program to test, or undefined to test the Node core inside the test itself. */
export const coreProgram = process.env.OCTOPIN_CORE_BIN && resolve(process.env.OCTOPIN_CORE_BIN);

/** Settings for a core of our own, and nothing of what the person who runs the tests has set. */
export function coreEnv(options: Partial<CoreOptions>): NodeJS.ProcessEnv {
  const settings = {
    OCTOPIN_LIBRARY: options.libraryPath, OCTOPIN_LIBRARY_LABEL: options.libraryLabel, OCTOPIN_DATA: options.dataDir, OCTOPIN_BIND: options.bind,
    OCTOPIN_APP_PORT: options.appPort, OCTOPIN_PAGES_PORT: options.pagesPort, OCTOPIN_POLL: options.poll ? '1' : undefined,
    OCTOPIN_SNAPSHOTS: options.snapshotsDir, OCTOPIN_LINK_BASE: options.linkBase, OCTOPIN_UI: options.uiDir, OCTOPIN_SAMPLES: options.sampleDir ?? '',
    // A core inside the test gets a fake screenshotter or none; a program is told to act like one.
    OCTOPIN_TEST_SCREENSHOTS: options.screenshotter ? 'echo' : 'off',
  };
  const given = Object.entries(settings).filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)]);
  return { PATH: process.env.PATH, HOME: options.dataDir, TMPDIR: process.env.TMPDIR, ...Object.fromEntries(given) };
}

/** The same as startCore, in a process of its own. */
export async function startOutside(program: string, options: CoreOptions): Promise<Core> {
  const child = spawn(program, { env: coreEnv(options), stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise<number | null>((done) => child.once('exit', done));
  let said = '';
  child.stderr.setEncoding('utf8').on('data', (text) => { said += text; });
  const appUrl = await new Promise<string>((ready, fail) => {
    child.once('error', fail);
    void ended.then((code) => fail(new Error(`The core stopped with ${code}: ${said}`)));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const url = /Octopin is running at (\S+)/.exec(line)?.[1];
      if (url) ready(url);
    });
  });
  const close = async () => {
    child.kill('SIGTERM');
    const code = await ended;
    if (code !== 0) throw new Error(`The core ended with ${code}: ${said}`);
  };
  return { appUrl, mcpUrl: `${appUrl}/mcp`, close };
}

/** Takes pictures with such a program, the same way as BrowserScreenshotter does. */
export class OutsideShots {
  /** Whether the program has a browser open now. */
  running = false;
  #child: ChildProcess;
  #ended: Promise<unknown>;
  #waiting = new Map<number, (said: { picture?: string; error?: string }) => void>();
  #next = 1;

  constructor(program: string, timeLimit = 15_000, idleLimit = 5 * 60_000, tempDir = tmpdir()) {
    this.#child = spawn(program, ['screenshots', String(timeLimit), String(idleLimit)], {
      stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tempDir, OCTOPIN_CHROMIUM: process.env.OCTOPIN_CHROMIUM ?? '' },
    });
    this.#ended = new Promise((done) => this.#child.once('exit', done));
    createInterface({ input: this.#child.stdout! }).on('line', (line) => {
      const said = JSON.parse(line) as { running?: boolean; number?: number; picture?: string; error?: string };
      if (said.running !== undefined) this.running = said.running;
      else this.#waiting.get(said.number!)?.(said);
    });
  }

  async capture(url: string, width: number): Promise<Buffer> {
    const number = this.#next++;
    const said = new Promise<{ picture?: string; error?: string }>((done) => this.#waiting.set(number, done));
    this.#child.stdin!.write(`${number} ${width} ${url}\n`);
    const { picture, error } = await said;
    if (picture === undefined) throw new Error(error);
    return Buffer.from(picture, 'base64');
  }

  async close(): Promise<void> {
    this.#child.stdin!.end();
    await this.#ended;
  }

  /** As in a crash: nothing in the program gets to clean up. */
  async crash(): Promise<void> {
    this.#child.kill('SIGKILL');
    await this.#ended;
  }
}

/** The program that syncs in the tests: that of the core, or the other one, to test two different cores with each other. */
export const syncProgram = process.env.OCTOPIN_SYNC_BIN === 'node' ? undefined
  : process.env.OCTOPIN_SYNC_BIN ? resolve(process.env.OCTOPIN_SYNC_BIN) : coreProgram;

/** One round of sync after another, each in a program of its own. */
export class OutsideSync {
  status: Partial<SyncStatus> = {};

  constructor(readonly program: string, readonly library: string, readonly dataDir: string, readonly settings: { server: string; token: string; name?: string }) {}

  async cycle(): Promise<void> {
    await writeFile(join(this.dataDir, 'sync.json'), JSON.stringify(this.settings));
    const env = { PATH: process.env.PATH, HOME: this.dataDir, OCTOPIN_LIBRARY: this.library, OCTOPIN_DATA: this.dataDir };
    const { stdout } = await promisify(execFile)(this.program, ['sync-once'], { env });
    this.status = JSON.parse(stdout) as SyncStatus;
  }
}
