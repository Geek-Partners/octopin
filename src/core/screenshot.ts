import { existsSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import type { Screenshotter } from '../shared/types.ts';
import { AppError } from './util.ts';

/** The same viewport height as on the canvas, so 100vh looks the same in both. */
const VIEWPORT_HEIGHT = 900;
const MAX_HEIGHT = 20_000;
/** Claude cannot read a picture with a side over 8000 px, so a taller page is scaled down to it. */
const MAX_IMAGE_SIDE = 8_000;

const PLACES = ['/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
export const findBrowser = (): string | undefined => process.env.OCTOPIN_CHROMIUM || PLACES.find(existsSync);

/** One browser, started at the first screenshot and kept until none is asked for in a while; one picture at a time. */
export class BrowserScreenshotter implements Screenshotter {
  #browser: Promise<Browser> | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  #idle: NodeJS.Timeout | undefined;

  /** An idle browser holds some 400 MB, so it is closed after `idleLimit`. The next picture starts a new one. */
  constructor(readonly executablePath: string, readonly timeLimit = 15_000, readonly idleLimit = 5 * 60_000) {}

  capture(url: string, width: number): Promise<Buffer> {
    const picture = this.#queue.then(() => {
      clearTimeout(this.#idle);
      return this.#capture(url, width);
    });
    this.#queue = picture.catch(() => {}).then(() => {
      clearTimeout(this.#idle);
      this.#idle = setTimeout(() => void this.close().catch(() => {}), this.idleLimit).unref();
    });
    return picture;
  }

  async #capture(url: string, width: number): Promise<Buffer> {
    const browser = await this.#start();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AppError(504, 'timeout', `The page took more than ${this.timeLimit / 1000} seconds to draw. A script in it may never finish.`)), this.timeLimit);
    });
    try {
      const context = await browser.newContext({ viewport: { width, height: VIEWPORT_HEIGHT }, serviceWorkers: 'block', acceptDownloads: false });
      const drawing = context.newPage().then((page) => draw(page, url, width));
      drawing.catch(() => {}); // When the time is up first, what happens to it afterwards does not matter.
      const picture = await Promise.race([drawing, late]);
      await context.close();
      return picture;
    } catch (error) {
      // A page that hangs takes its browser with it; the next picture gets a fresh one.
      this.#browser = null;
      void browser.close().catch(() => {});
      if (error instanceof AppError) throw error;
      console.error('Screenshot:', (error as Error).message.replaceAll(url, 'the page'));
      throw new AppError(502, 'screenshot_failed', 'The browser could not draw the page. Try again.');
    } finally {
      clearTimeout(timer);
    }
  }

  async #start(): Promise<Browser> {
    this.#browser ??= this.#launch();
    try {
      return await this.#browser;
    } catch (error) {
      this.#browser = null;
      console.error('The screenshot browser did not start:', (error as Error).message);
      throw new AppError(502, 'screenshot_failed', 'The browser for screenshots did not start. Octopin\'s log has the details.');
    }
  }

  async #launch(): Promise<Browser> {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      executablePath: this.executablePath, headless: true, timeout: 30_000,
      // In the container Chromium's own sandbox cannot start: it needs rights the container gives up on purpose.
      chromiumSandbox: process.platform === 'darwin',
    });
    const started = this.#browser;
    browser.on('disconnected', () => { if (this.#browser === started) this.#browser = null; });
    return browser;
  }

  /** Whether a browser is open now. */
  get running(): boolean {
    return this.#browser !== null;
  }

  async close(): Promise<void> {
    clearTimeout(this.#idle);
    const browser = this.#browser;
    this.#browser = null;
    await (await browser?.catch(() => null))?.close();
  }
}

async function draw(page: Page, url: string, width: number): Promise<Buffer> {
  const answer = await page.goto(url, { waitUntil: 'commit' });
  if (!answer?.ok()) throw new AppError(404, 'not_found', 'The page was not found.');
  // Offline, or with a slow image: a picture without it is worth more than no picture.
  await page.waitForLoadState('load', { timeout: 6_000 }).catch(() => {});

  // Tailwind writes its CSS a moment after the page has loaded.
  await page.waitForFunction(() => !document.querySelector('script[src$="/_dr/tailwind.js"]')
    || [...document.querySelectorAll('style:not([type])')].some((style) => style.textContent?.includes('tailwindcss v')), null, { timeout: 4_000 })
    .catch(() => {});

  // Scroll through once, so that images and effects that wait to be seen are there.
  await page.evaluate(async (max) => {
    const { scrollingElement } = document;
    for (let y = 0; scrollingElement && y < Math.min(scrollingElement.scrollHeight, max); y += innerHeight) {
      scrollTo({ top: y, behavior: 'instant' });
      await new Promise((done) => setTimeout(done, 40));
    }
    scrollTo({ top: 0, behavior: 'instant' });
    const images = [...document.images].filter((image) => !image.complete).map((image) => new Promise((done) => {
      image.addEventListener('load', done);
      image.addEventListener('error', done);
    }));
    await Promise.race([Promise.all([document.fonts.ready, ...images]), new Promise((done) => setTimeout(done, 2_000))]);
  }, MAX_HEIGHT);

  // A page can send the browser elsewhere; a picture of that is not a picture of the page.
  if (page.url() !== url) throw new AppError(422, 'left_page', 'The page moved itself to another address, so there is nothing to show.');

  // A page that says how tall it is (see ownHeight in bridge.ts) is drawn at that height, as on the canvas.
  const own = await page.evaluate(() => Number(/(?:^|[\s,;])height\s*=\s*(\d+)/i
    .exec(document.querySelector('meta[name="viewport" i]')?.getAttribute('content') ?? '')?.[1] ?? 0));
  if (own && own < VIEWPORT_HEIGHT) {
    return page.screenshot({ clip: { x: 0, y: 0, width, height: own }, animations: 'disabled' });
  }
  const height = Math.min(own || await page.evaluate(() => document.documentElement.scrollHeight), MAX_HEIGHT);
  if (height <= MAX_IMAGE_SIDE && width <= MAX_IMAGE_SIDE && !own) {
    return page.screenshot({ fullPage: true, animations: 'disabled' });
  }
  const devtools = await page.context().newCDPSession(page);
  const { data } = await devtools.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height)) },
  });
  return Buffer.from(data, 'base64');
}
