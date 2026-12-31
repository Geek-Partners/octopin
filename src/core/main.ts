// The core's entry point, in the container and in the Mac app. Settings come from the environment; see the brief for the list.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BrowserScreenshotter, findBrowser } from './screenshot.ts';
import { startCore } from './start.ts';
import { errorCode } from './util.ts';

const { env } = process;
// Neither launchd nor a container writes the time beside a line.
for (const name of ['log', 'error'] as const) {
  const write = console[name];
  console[name] = (...parts: unknown[]) => write(new Date().toISOString(), ...parts);
}

// Two folders up from here, both in src/core and in dist/core.
const root = join(import.meta.dirname, '../..');
const libraryPath = env.OCTOPIN_LIBRARY || join(homedir(), 'Octopin');
const appPort = Number(env.OCTOPIN_APP_PORT || 4860);
const pagesPort = Number(env.OCTOPIN_PAGES_PORT || 4861);

const browser = findBrowser();
const screenshotter = browser ? new BrowserScreenshotter(browser) : undefined;

try {
  const core = await startCore({
    libraryPath,
    libraryLabel: env.OCTOPIN_LIBRARY_LABEL || libraryPath,
    dataDir: env.OCTOPIN_DATA || join(homedir(), '.octopin'),
    uiDir: join(root, 'dist/ui'),
    sampleDir: join(root, 'samples/demo-project'),
    bind: env.OCTOPIN_BIND || '127.0.0.1',
    appPort, pagesPort, screenshotter,
    poll: env.OCTOPIN_POLL === '1',
    snapshotsDir: env.OCTOPIN_SNAPSHOTS || undefined,
    linkBase: env.OCTOPIN_LINK_BASE || undefined,
  });
  console.log(`Octopin is running at ${core.appUrl}`);
  if (!screenshotter) console.log('No Chrome or Chromium was found, so Claude cannot take screenshots. OCTOPIN_CHROMIUM can point to one.');

  const stop = async () => {
    await core.close();
    await screenshotter?.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  console.error(errorCode(error) === 'EADDRINUSE'
    ? `Port ${(error as NodeJS.ErrnoException & { port: number }).port} is already in use by another program.`
    : error);
  process.exit(1);
}
