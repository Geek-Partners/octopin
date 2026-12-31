import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { extname, join } from 'node:path';
import { bridgeScript } from './bridge.ts';
import { localServer, parseVersion, pathOf, sendFile } from './http.ts';
import { imagePageHtml } from './file-store.ts';
import type { Store } from './store.ts';
import { AppError, notFound, sameSecret } from './util.ts';

/** Next to main.js once built, in node_modules during development. */
const tailwindPath = [
  join(import.meta.dirname, 'tailwind.js'),
  join(import.meta.dirname, '../../node_modules/@tailwindcss/browser/dist/index.global.js'),
].find(existsSync);

const TAILWIND_SRC =
  /(<script\b[^>]*?\bsrc\s*=\s*["']?)(?:https?:)?\/\/cdn\.jsdelivr\.net\/npm\/@tailwindcss\/browser(?:@[\w.^~-]*)?(?:\/dist\/index\.global(?:\.min)?\.js)?(?=["'\s>])/gi;

/** Adds the bridge before everything else in the page and points Tailwind at the copy on this computer. */
export function prepareHtml(html: string, filesUrl: string): string {
  const doctype = /^﻿?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
  const rest = html.slice(doctype.length).replace(TAILWIND_SRC, `$1${filesUrl}tailwind.js`);
  return `${doctype}<script src="${filesUrl}bridge.js"></script>${rest}`;
}

/** 100vh in a linked stylesheet: the bridge sets --dr-vh on the canvas, and elsewhere it is plain 1vh. */
export const prepareCss = (css: string) =>
  css.replace(/(?<![\w.#])(\d*\.?\d+)([sld]?vh)\b/gi, (_all, n: string, unit: string) => `calc(${n} * var(--dr-vh, 1${unit}))`);

/**
 * The origin that pages live on, apart from the app. What a page contains is never trusted: every answer is
 * sandboxed, so a page has no access to the app's API even when it is opened in a tab of its own.
 */
export function createPagesServer(options: { store: Store; pageKey: string; tag: string }): Server {
  const { store, pageKey, tag } = options;
  const filesUrl = `/${pageKey}/_dr/`;

  return localServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
    res.setHeader('Referrer-Policy', 'no-referrer'); // The address holds the key.
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new AppError(405, 'method', 'Pages can only be read.');

    const [key = '', projectId = '', ...rest] = pathOf(req) ?? [];
    if (!sameSecret(key, pageKey)) throw notFound('The page');

    // A sandboxed page counts as a stranger, so fonts, module scripts and fetch() of its own files need this.
    const shareable = () => res.setHeader('Access-Control-Allow-Origin', '*');

    if (projectId === '_dr') {
      shareable();
      if (rest[0] === 'bridge.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        return void res.end(bridgeScript);
      }
      if (rest[0] === 'tailwind.js' && tailwindPath) return sendFile(req, res, tailwindPath);
      throw notFound('The file');
    }

    const version = parseVersion(rest[0]);
    // "?past=<id>" on a draft page is an earlier copy of it, at the same address so that its ../assets still work.
    const past = new URLSearchParams(req.url!.split('?')[1]).get('past');
    const path = version && (past === null
      ? await store.resolveFile(projectId, version, rest.slice(1))
      : version === 'draft' && rest[1] === 'pages' && rest.length === 3
        ? await store.resolvePast(projectId, rest[2]!.replace(/\.html$/, ''), past) : null);
    if (!path && past === null && version && rest[1] === 'pages' && rest.length === 3 && rest[2]!.endsWith('.html')) {
      // A page that is a picture is shown through a small page of its own.
      const picture = await store.imagePage(projectId, version, rest[2]!.slice(0, -5)).catch(() => null);
      if (picture) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return void res.end(prepareHtml(imagePageHtml(picture), filesUrl));
      }
    }
    if (!path) throw notFound('The page');
    if (rest[1] === 'assets') shareable();

    const type = extname(path).toLowerCase();
    if (type === '.html') return sendFile(req, res, path, { tag, text: (html) => prepareHtml(html, filesUrl) });
    if (type === '.css') return sendFile(req, res, path, { tag, text: prepareCss });
    return sendFile(req, res, path);
  });
}
