import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { z } from 'zod';
import type { ApiError, VersionRef } from '../shared/types.ts';
import { AppError, invalid } from './util.ts';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', pdf: 'application/pdf',
};
export const typeOf = (path: string) => TYPES[extname(path).slice(1).toLowerCase()] ?? 'application/octet-stream';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** More names this Octopin answers to, besides this computer's own: on a server, its names on the private network. */
export const extraHosts = (process.env.OCTOPIN_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

/**
 * A server that only answers to this computer's own names. Any other Host means a web page elsewhere has
 * pointed its own domain name at 127.0.0.1 to read what is here.
 */
export function localServer(handler: Handler): Server {
  return createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const run = async () => {
      const port = req.socket.localPort;
      if (![`127.0.0.1:${port}`, `localhost:${port}`, ...extraHosts.map((h) => `${h}:${port}`)].includes((req.headers.host ?? '').toLowerCase())) {
        throw new AppError(403, 'bad_host', 'Open Octopin at http://localhost or http://127.0.0.1.');
      }
      await handler(req, res);
    };
    run().catch((error) => sendError(res, error));
  });
}

export async function listen(server: Server, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return (server.address() as AddressInfo).port;
}

export async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

export function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': TYPES.json, 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) return void res.destroy();
  const known = error instanceof AppError ? error
    : error instanceof z.ZodError ? invalid(describe(error))
      : new AppError(500, 'internal', 'Something went wrong in Octopin. Its log has the details.');
  if (known.code === 'internal') console.error(error);
  sendJson(res, { error: { code: known.code, message: known.message } } satisfies ApiError, known.status);
}

function describe(error: z.ZodError): string {
  return error.issues.map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('; ');
}

export async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, 'too_large', `The request is larger than ${Math.round(limit / 1e6)} MB.`);
    chunks.push(chunk);
  }
  try {
    return size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('The request is not valid JSON.');
  }
}

/** The path as decoded names, or null when it is malformed. Node does not resolve ".." here, and neither do we. */
export function pathOf(req: IncomingMessage): string[] | null {
  try {
    return (req.url ?? '').split(/[?#]/)[0]!.split('/').slice(1).map(decodeURIComponent);
  } catch {
    return null;
  }
}

export function parseVersion(text: string | null | undefined): VersionRef | null {
  if (text === 'draft') return 'draft';
  return /^[1-9]\d{0,8}$/.test(text ?? '') ? Number(text) : null;
}

/** Sends a file, or 304 when the browser already has this exact one. `change` edits the text on its way out. */
export async function sendFile(
  req: IncomingMessage, res: ServerResponse, path: string, change?: { tag: string; text: (content: string) => string },
): Promise<void> {
  const info = await stat(path, { bigint: true });
  const etag = `"${info.size.toString(36)}-${info.mtimeNs.toString(36)}${change ? `-${change.tag}` : ''}"`;
  if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('Content-Type', typeOf(path));
  if (req.headers['if-none-match'] === etag) return void res.writeHead(304).end();
  if (change) {
    const body = Buffer.from(change.text(await readFile(path, 'utf8')));
    res.setHeader('Content-Length', body.length);
    return void res.end(req.method === 'HEAD' ? undefined : body);
  }
  res.setHeader('Content-Length', Number(info.size));
  if (req.method === 'HEAD') return void res.end();
  createReadStream(path).on('error', () => res.destroy()).pipe(res);
}
