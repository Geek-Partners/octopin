// Needs a real browser: Google Chrome where it usually is, or the one OCTOPIN_CHROMIUM points to. Always headless.
import { chromium, type Browser, type Page } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { BrowserScreenshotter, findBrowser } from '../../src/core/screenshot.ts';
import type { FromPage, ToPage } from '../../src/shared/types.ts';
import { makeProject, page, startTestCore, tempDir } from './harness.ts';
import { coreProgram, OutsideShots } from './outside.ts';

const executablePath = findBrowser();
/** The screenshotter of the core we test. */
const screenshotter = (...limits: number[]) =>
  (coreProgram ? new OutsideShots(coreProgram, ...limits) : new BrowserScreenshotter(executablePath!, ...limits));
const TAILWIND = '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>';
const sizeOf = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];

describe.skipIf(!executablePath)('in a real browser', { timeout: 30_000 }, () => {
  let browser: Browser;
  let shots: ReturnType<typeof screenshotter>;
  beforeAll(async () => { shots = screenshotter(); browser = await chromium.launch({ executablePath, headless: true }); }, 30_000);
  afterAll(async () => { await browser?.close(); await shots.close(); });

  /** Shows a page the way the canvas does: in a sandboxed frame, 900 px tall at first, then as tall as it says. */
  async function frame(url: string, resize = true): Promise<{ host: Page; messages: () => Promise<FromPage[]>; post: (m: ToPage) => Promise<void> }> {
    const host = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await host.setContent('<body style="margin:0"></body>');
    await host.evaluate(([src, grow]) => {
      const iframe = document.createElement('iframe');
      iframe.sandbox.add('allow-scripts', 'allow-forms');
      iframe.style.cssText = 'width:1440px;height:900px;border:0;display:block';
      const log: unknown[] = ((window as unknown as { log: unknown[] }).log = []);
      addEventListener('message', (event) => {
        log.push(event.data);
        if (grow && event.data.type === 'size') iframe.style.height = `${event.data.height}px`;
      });
      iframe.src = src as string;
      document.body.append(iframe);
    }, [url, resize] as const);
    return {
      host,
      messages: () => host.evaluate(() => (window as unknown as { log: FromPage[] }).log),
      post: (m) => host.evaluate((message) => document.querySelector('iframe')!.contentWindow!.postMessage(message, '*'), m),
    };
  }
  const heights = (messages: FromPage[]) => messages.flatMap((m) => (m.type === 'size' ? [m.height] : []));
  const settle = () => new Promise((done) => setTimeout(done, 700));

  async function open(html: string, css?: string) {
    const t = await startTestCore();
    const project = await makeProject(t, { home: html });
    if (css) await writeFile(join(t.library, project.folder, 'assets/site.css'), css);
    return { t, project, url: `${t.config.pagesBaseUrl}${project.id}/draft/pages/home.html` };
  }

  test('bridge: full-screen sections keep their size when the frame grows', async () => {
    const { url } = await open(page(
      `<section class="min-h-screen bg-blue-100" id="hero">Hero</section><section class="a"></section>
       <section style="height:50vh"></section><section class="h-[300px]"></section>`,
      `${TAILWIND}<link rel="stylesheet" href="../assets/site.css"><style>body{margin:0}</style>`,
    ), '.a { height: 100vh }');
    const f = await frame(url);
    await expect.poll(async () => heights(await f.messages()).at(-1), { timeout: 5000 }).toBe(900 + 900 + 450 + 300);
    await settle();
    expect(heights(await f.messages()).at(-1)).toBe(2550);
    const hero = await f.host.frames()[1]!.evaluate(() => document.querySelector('#hero')!.getBoundingClientRect().height);
    expect(hero).toBe(900);
    await f.host.close();
  });

  test('bridge: a page that grows with its frame is not answered forever, but late content is', async () => {
    const { url } = await open(page('<div style="height:100%">Full</div><footer style="height:400px"></footer>', '<style>html,body{height:100%;margin:0}</style>'));
    const f = await frame(url);
    await settle();
    expect(heights(await f.messages()).at(-1)).toBe(1300);
    await f.host.frames()[1]!.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="height:250px"></div>'));
    await settle();
    expect(heights(await f.messages()).at(-1)).toBe(1550);
    await settle();
    expect(heights(await f.messages()).at(-1)).toBe(1550);
    await f.host.close();
  });

  test('a page that says how tall it is gets that height, on the canvas and in a screenshot', async () => {
    const note = (height: number) => `<!doctype html><html><head><meta name="viewport" content="width=402, height=${height}">
      <style>body{margin:0}</style></head><body><div style="height:100px">Note</div></body></html>`;
    const { t, project, url } = await open(note(137));
    const f = await frame(url);
    await settle();
    expect(heights(await f.messages()).at(-1)).toBe(137);
    expect(await f.host.evaluate(() => document.querySelector('iframe')!.offsetHeight)).toBe(137);
    await f.host.close();
    expect(sizeOf(await shots.capture(url, 402))).toEqual([402, 137]);
    await writeFile(join(t.library, project.folder, 'pages/home.html'), note(1600));
    expect(sizeOf(await shots.capture(url, 402))).toEqual([402, 1600]);
  });

  test('bridge: finds the element under a pin, and forwards keys and gestures', async () => {
    const { url } = await open(page(
      `<header style="height:100px"></header>
       <main id="plans"><section style="height:200px"><h2 style="margin:0">First</h2></section>
       <section style="height:200px"><button style="width:100%;height:100px"><b>Buy   now</b></button><input style="width:100%;height:80px"></section></main>
       <div id="list" style="height:100px;overflow:auto"><div style="height:500px">scrolls</div></div>`, '<style>body{margin:0}</style>'));
    const f = await frame(url, false);
    await expect.poll(async () => heights(await f.messages()).length, { timeout: 5000 }).toBeGreaterThan(0);

    const locate = async (xPct: number, y: number) => {
      const requestId = `${xPct}-${y}`;
      await f.post({ dr: 1, type: 'locate', requestId, xPct, yPct: (y / 900) * 100 });
      await expect.poll(async () => (await f.messages()).some((m) => m.type === 'located' && m.requestId === requestId)).toBe(true);
      return (await f.messages()).flatMap((m) => (m.type === 'located' && m.requestId === requestId ? [m.target] : []))[0];
    };
    expect(await locate(0.1, 5)).toEqual({ selector: 'header', tag: 'header', text: '' });
    expect(await locate(1, 105)).toEqual({ selector: 'h2', tag: 'h2', text: 'First' });
    expect(await locate(50, 350)).toMatchObject({ selector: 'b', text: 'Buy now' });
    expect(await locate(50, 290)).toMatchObject({ selector: '#plans > section:nth-of-type(1)', tag: 'section' });

    await f.host.mouse.click(700, 50);
    await f.host.keyboard.press('v');
    await f.host.keyboard.press('Meta+=');
    await f.host.keyboard.press('Space');
    await f.host.mouse.click(700, 450); // Into the input: typing stays in the page, Escape does not.
    await f.host.keyboard.type('secret');
    await f.host.keyboard.press('Escape');
    const keys = async () => (await f.messages()).flatMap((m) => (m.type === 'key' ? [[m.key, m.meta]] : []));
    await expect.poll(keys).toEqual([['v', false], ['=', true], ['Escape', false]]);

    await f.host.mouse.move(720, 450);
    await f.host.mouse.wheel(10, 30);
    const wheels = async () => (await f.messages()).filter((m) => m.type === 'wheel');
    await expect.poll(wheels).toEqual([{ dr: 1, type: 'wheel', dx: 10, dy: 30, zoom: false, xPct: 50, yPct: 50 }]);
    await f.host.mouse.move(720, 550);
    await f.host.mouse.wheel(0, 50);
    await expect.poll(() => f.host.frames()[1]!.evaluate(() => document.querySelector('#list')!.scrollTop)).toBe(50);
    expect(await wheels()).toHaveLength(1);
    await f.host.close();
  });

  test('a page cannot reach the API, framed or opened directly', async () => {
    const t = await startTestCore();
    const { id } = await makeProject(t, {
      home: page(`<script>
        const tries = ['projects', 'config'].map((p) => fetch('${t.core.appUrl}/api/' + p, { credentials: 'include' }).then((r) => r.text(), () => 'blocked'));
        let storage = 'blocked'; try { storage = document.cookie || 'read'; } catch {}
        Promise.all([...tries, storage]).then((r) => { window.result = r; });
      </script>`),
    });
    const tab = await browser.newPage();
    await tab.goto(t.core.appUrl); // The browser now holds the session cookie.
    const result = () => tab.waitForFunction(() => (window as unknown as { result?: string[] }).result).then((h) => h.jsonValue());
    await tab.goto(`${t.config.pagesBaseUrl}${id}/draft/pages/home.html`);
    expect(await result()).toEqual(['blocked', 'blocked', 'blocked']);
    await tab.close();
  });

  test('screenshots: full height, Tailwind applied, tall pages scaled, hanging pages stopped', async () => {
    const { t, project, url } = await open(page('<div class="h-[1500px] bg-red-500"></div>', TAILWIND));
    const write = (html: string) => writeFile(join(t.library, project.folder, 'pages/home.html'), html);
    expect(sizeOf(await shots.capture(url, 390))).toEqual([390, 1500]);

    const [a, b] = await Promise.all([shots.capture(url, 768), shots.capture(url, 1440)]);
    expect([sizeOf(a!)[0], sizeOf(b!)[0]]).toEqual([768, 1440]);

    await write(page('<div style="height:16000px"></div>', '<style>body{margin:0}</style>'));
    expect(sizeOf(await shots.capture(url, 1440))).toEqual([720, 8000]);

    await write(page('<script>for (;;) {}</script>'));
    const hurried = screenshotter(2_000);
    await expect(hurried.capture(url, 390)).rejects.toThrow('2 seconds');
    await write(page('fine again'));
    expect(sizeOf(await hurried.capture(url, 390))).toEqual([390, 900]);
    await hurried.close();
  });

  test('an idle browser is closed, and the next picture starts a new one', async () => {
    const { url } = await open(page('hello'));
    const thrifty = screenshotter(15_000, 300);
    for (let i = 0; i < 2; i++) {
      expect(sizeOf(await thrifty.capture(url, 390))).toEqual([390, 900]);
      expect(thrifty.running).toBe(true);
      await expect.poll(() => thrifty.running, { timeout: 5_000 }).toBe(false);
    }
    await thrifty.close();
  });

  test('a page that goes elsewhere is an error, whether at once or while its picture is taken', async () => {
    const go = (when: string) => page(`<div style="height:4000px">x</div><script>${when}</script>`);
    const { url } = await open(go("location.href = 'about:blank#x'; history.pushState(0, '', '/other')"));
    await expect(shots.capture(url, 390)).rejects.toThrow('The page moved itself to another address');
    const late = await open(go("setTimeout(() => { location.href = location.href.replace('home', 'nope') }, 80)"));
    await expect(shots.capture(late.url, 390)).rejects.toThrow('The browser could not draw the page');
  });

  test.skipIf(!coreProgram)('the browser and its profile are gone after a normal end, and an idle browser also after a crash', async () => {
    const { url } = await open(page('hello'));
    const using = (dir: string) => execFileSync('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).includes(dir);
    for (const end of ['close', 'crash'] as const) {
      const dir = await tempDir();
      const mine = new OutsideShots(coreProgram!, 15_000, 60_000, dir);
      expect(sizeOf(await mine.capture(url, 390))).toEqual([390, 900]);
      expect(await readdir(dir)).toHaveLength(1);
      expect(using(dir)).toBe(true);
      await mine[end]();
      await expect.poll(() => using(dir), { timeout: 5_000 }).toBe(false);
      if (end === 'close') expect(await readdir(dir)).toEqual([]);
    }
  });

  test.skipIf(!coreProgram)('a browser that was busy when its core was killed is ended by the next core, and no other is', async () => {
    const { url } = await open(page('<script>setTimeout(() => { for (;;) {} }, 50)</script>'));
    const fine = await open(page('hello'));
    const dir = await tempDir();
    const running = () => execFileSync('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 1 << 26 })
      .split('\n').filter((line) => line.includes(` --user-data-dir=${dir}/`) && line.includes(' --remote-debugging-pipe'));
    const other = new OutsideShots(coreProgram!, 15_000, 60_000, dir);
    await other.capture(fine.url, 390);
    const [kept] = await readdir(dir);

    const killed = new OutsideShots(coreProgram!, 60_000, 60_000, dir);
    void killed.capture(url, 390);
    await expect.poll(() => running().length, { timeout: 10_000 }).toBe(2);
    await new Promise((done) => setTimeout(done, 1_000)); // Now the page hangs.
    await killed.crash();
    await new Promise((done) => setTimeout(done, 1_000));
    expect(running()).toHaveLength(2);
    expect(await readdir(dir)).toHaveLength(2);

    const next = new OutsideShots(coreProgram!, 15_000, 60_000, dir);
    await expect.poll(() => running().length, { timeout: 5_000 }).toBe(1);
    await expect.poll(() => readdir(dir)).toEqual([kept]);
    expect(sizeOf(await other.capture(fine.url, 390))).toEqual([390, 900]);
    await next.close();
    await other.close();
    expect(await readdir(dir)).toEqual([]);
  });
});
