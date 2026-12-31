import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** An error whose message is meant for the person or the AI that made the request. */
export class AppError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, 'not_found', `${what} was not found.`);
export const invalid = (message: string) => new AppError(400, 'invalid', message);

/** A short random id that starts with a letter, so it is never mistaken for a number. */
export const newId = (prefix: string) => prefix + randomBytes(6).toString('hex');
export const newToken = () => randomBytes(32).toString('base64url');

/** Compares two secrets without telling, through timing, how much of them matched. */
export function sameSecret(given: string, expected: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** Passes a "file does not exist" failure on as null; every other failure is thrown. */
export function orNull(error: unknown): null {
  if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return null;
  throw error;
}

/** Readers see the old file or the new one, never half of one. Temp names start with a dot, which the watcher ignores. */
export async function writeAtomic(path: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const file = await open(temp, 'wx', mode);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export const writeJson = (path: string, value: unknown, mode?: number) =>
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);

/** Null when the file does not exist. Does not follow a symlink, and throws when the JSON is damaged. */
export async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }).catch(orNull);
  return text === null ? null : JSON.parse(text);
}

/**
 * The real path of `segments` below `root`, or null when it does not exist or the way there is not plain:
 * "..", hidden names, separators inside a name and symlinks are all refused.
 */
export async function resolveInside(root: string, segments: string[]): Promise<string | null> {
  const plain = segments.every((name) => name !== '' && !name.startsWith('.') && !/[/\\\0]/.test(name));
  if (!plain) return null;
  const realRoot = await realpath(root).catch(orNull);
  if (realRoot === null) return null;
  const wanted = join(realRoot, ...segments);
  const real = await realpath(wanted).catch(orNull);
  return real?.normalize('NFC') === wanted.normalize('NFC') ? real : null;
}

/** Runs work one at a time per key, in the order it was asked for. Not re-entrant. */
export class Locks {
  #tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.#tails.get(key) ?? Promise.resolve()).then(work);
    const tail = result.catch(() => {}).then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    this.#tails.set(key, tail);
    return result;
  }
}

/** File types a page can be instead of HTML: a picture, shown as it is. */
export const IMAGE_TYPES = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'] as const;

/** Width and height a picture says it has, read from its first bytes; null when it does not say. */
export function imageSize(bytes: Buffer, type: string): { width: number; height: number } | null {
  const t = type.toLowerCase();
  if (t === 'png' && bytes.length >= 24 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (t === 'gif' && bytes.length >= 10) return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (t === 'webp' && bytes.length >= 30 && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = bytes.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (t === 'jpg' || t === 'jpeg') {
    let at = 2;
    while (at + 9 < bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  if (t === 'svg') {
    const head = bytes.toString('utf8', 0, Math.min(bytes.length, 4096));
    const tag = /<svg\b[^>]*>/i.exec(head)?.[0] ?? '';
    const attr = (name: string) => Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, 'i').exec(tag)?.[1] ?? 0);
    const box = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
    const width = attr('width') || Number(box?.[1] ?? 0);
    const height = attr('height') || Number(box?.[2] ?? 0);
    if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
  }
  return null;
}
