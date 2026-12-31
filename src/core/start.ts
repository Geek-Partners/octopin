import { cp, mkdir, readdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import type { Screenshotter } from '../shared/types.ts';
import { createAppServer } from './app-server.ts';
import { Config } from './config.ts';
import { FileStore } from './file-store.ts';
import { closeServer, listen } from './http.ts';
import { createPagesServer } from './pages-server.ts';
import { readSyncSettings, Scanner, startSnapshots, SyncClient } from './sync.ts';

export interface CoreOptions {
  libraryPath: string;
  /** The library's path as the person knows it, which in a container is not libraryPath. */
  libraryLabel: string;
  dataDir: string;
  uiDir: string;
  bind: string;
  appPort: number;
  pagesPort: number;
  screenshotter?: Screenshotter;
  /** Copied into the library on the very first start, if the library is empty. */
  sampleDir?: string;
  /** Look for outside changes on a timer instead of waiting for file events. */
  poll?: boolean;
  /** On a server: where the daily snapshots of the library go. */
  snapshotsDir?: string;
  /** Where people open this Octopin, for Claude's links to a frame, when it is not http://127.0.0.1:<appPort>. */
  linkBase?: string;
}

/**
 * The address in Claude's links: this computer's own Octopin. With a copy on a home server there is a second link to it,
 * which opens on any device on the Tailscale network.
 */
export function linkBases(appPort: number, server?: string, name?: string, linkBase?: string): { main: string; server?: string } {
  const here = `http://127.0.0.1:${appPort}`;
  if (linkBase) return { main: linkBase.replace(/\/+$/, '') };
  if (!server) return { main: here };
  const url = new URL(server);
  if (name && /^[a-z0-9-]+$/i.test(name)) url.hostname = name;
  return { main: here, server: url.origin };
}

export interface Core { appUrl: string; mcpUrl: string; close(): Promise<void> }

export async function startCore(options: CoreOptions): Promise<Core> {
  const { libraryPath, libraryLabel, sampleDir } = options;
  await mkdir(libraryPath, { recursive: true });
  const config = await Config.open(options.dataDir);
  if (!config.settings.started) {
    const isEmpty = (await readdir(libraryPath)).every((name) => name.startsWith('.'));
    if (isEmpty && sampleDir) {
      await cp(sampleDir, join(libraryPath, 'demo-project'), { recursive: true })
        .catch((error) => console.error('The sample project was not copied:', error.message));
    }
    await config.save({ started: true });
  }

  const store = new FileStore(libraryPath);
  await store.watch(options.poll ?? false);

  const { version } = pkg;
  const { pageKey } = config.settings;
  const servers: Server[] = [];
  const sync = await readSyncSettings(options.dataDir);
  const client = sync.server && sync.token
    ? new SyncClient(store, options.dataDir, { server: sync.server, token: sync.token, name: sync.name }) : null;
  const stopSnapshots = sync.serveToken && options.snapshotsDir ? startSnapshots(libraryPath, options.snapshotsDir) : null;
  const close = async () => {
    client?.stop();
    stopSnapshots?.();
    await Promise.all(servers.map(closeServer));
    await store.close();
  };
  try {
    const pages = createPagesServer({ store, pageKey, tag: version });
    servers.push(pages);
    const pagesPort = await listen(pages, options.pagesPort, options.bind);

    const app = createAppServer({
      store, config, uiDir: options.uiDir, libraryLabel, pagesPort, version,
      syncStatus: client ? () => client.status : undefined,
      syncServe: sync.serveToken ? { scanner: new Scanner(store), token: sync.serveToken } : undefined,
      mcp: {
        store, version, libraryLabel, screenshotter: options.screenshotter,
        links: linkBases(options.appPort, sync.server, sync.name, options.linkBase),
        pageUrl: (projectId, at, pageId) => `http://127.0.0.1:${pagesPort}/${pageKey}/${projectId}/${at}/pages/${pageId}.html`,
      },
    });
    servers.push(app);
    const appUrl = `http://127.0.0.1:${await listen(app, options.appPort, options.bind)}`;
    client?.start();
    return { appUrl, mcpUrl: `${appUrl}/mcp`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
