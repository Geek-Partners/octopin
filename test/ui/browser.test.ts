// Drives the real UI in a headless Chrome against the development fake. Skipped where Chrome is missing.
import { existsSync } from 'node:fs';
import { type Browser, chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Thread } from '../../src/shared/types.ts';
import { ago, claude, startDevServer } from '../../src/ui/dev/server.ts';

const chrome = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

describe.skipIf(!existsSync(chrome))('the UI in a browser', { timeout: 30_000 }, () => {
  let browser: Browser;
  let dev: Awaited<ReturnType<typeof startDevServer>>;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chrome, headless: true });
  }, 30_000);
  afterAll(() => browser?.close());

  beforeEach(async () => {
    dev = await startDevServer({ port: 0 });
    page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    page.setDefaultTimeout(5000);
    problems = [];
    page.on('pageerror', (error) => problems.push(error.message));
    await page.goto(`${dev.url}/#/p/sample`);
    await page.locator('iframe').nth(4).waitFor();
    // Most tests want the whole width for the canvas.
    await page.keyboard.press('Meta+\\');
    await expect.poll(async () => (await frameBox('Home')).height / (await frameBox('Home')).width).toBeGreaterThan(1);
    await rest();
  }, 30_000);
  afterEach(async () => {
    await page.close();
    await dev.close();
    expect(problems).toEqual([]);
  });

  const sample = () => dev.projects[0]!;
  const frameBox = async (title: string) => (await page.locator(`iframe[title="${title}"]`).first().boundingBox())!;
  const zoom = () =>
    page.evaluate(() => Number([...document.querySelectorAll<HTMLElement>('.viewport > div')].find((e) => e.style.getPropertyValue('--z'))!.style.getPropertyValue('--z')));
  /** Waits until the canvas stands still. */
  const rest = async () => {
    let before = '';
    await expect.poll(async () => {
      const now = JSON.stringify(await frameBox('Home'));
      const still = now === before;
      before = now;
      return still;
    }, { interval: 120 }).toBe(true);
  };
  const pins = () => page.locator('[data-pin]');
  /** The exact spot a pin points at. */
  const tip = async (name: string | RegExp) => {
    const box = (await page.getByRole('button', { name }).boundingBox())!;
    return { x: box.x, y: box.y + box.height };
  };
  /** Zooms with Cmd + and brings a point of the Home page (in page pixels) to the middle of the window. */
  const show = async (stops: number, x: number, y: number) => {
    for (let i = 0; i < stops; i++) await page.keyboard.press('Meta+=');
    await rest();
    const box = await frameBox('Home');
    const z = await zoom();
    await page.mouse.move(700, 450);
    await page.mouse.wheel(box.x + x * z - 700, box.y + y * z - 450);
    await rest();
    return z;
  };
  /** The middle of an element of the Home page, in page pixels. */
  const spotOf = (selector: string) =>
    page.frameLocator('iframe[title="Home"]').locator(selector).evaluate((e) => {
      const { x, y, width, height } = e.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
  const write = async (text: string) => {
    await page.getByRole('textbox').fill(text);
    await page.keyboard.press('Enter');
  };

  it('adds a comment with the button in the top bar', async () => {
    const button = page.getByRole('button', { name: 'Comment', exact: true });
    const before = sample().threads.length;
    await button.click();
    await page.getByText('Click where you want the comment').waitFor();
    const home = await frameBox('Home');
    await page.mouse.click(home.x + home.width / 2, home.y + home.height / 2);
    await write('From the button');
    await expect.poll(() => sample().threads.length).toBe(before + 1);
    expect(sample().threads.at(-1)).toMatchObject({ pageId: 'home', body: 'From the button' });
    await button.click();
    expect(await button.getAttribute('aria-pressed')).toBe('false');
  });

  it('lists the pages and frames on the left, and follows a comment to another page', async () => {
    const panel = page.getByRole('complementary', { name: 'Pages and frames' });
    const shown = () => page.locator('iframe').evaluateAll((all) => all.map((f) => (f as HTMLIFrameElement).title).sort());
    await page.goto(`${dev.url}/#/p/boards`);
    // Hidden: the pages are in a menu beside the name.
    await page.getByRole('button', { name: 'Page: Home flow' }).click();
    await page.getByRole('menuitemradio', { name: 'Shop and orders' }).click();
    await expect.poll(shown).toEqual(['Dashboard', 'Pricing', 'עמוד הבית']);

    await page.getByRole('button', { name: /^Show pages/ }).click();
    expect(await page.getByRole('button', { name: /^Page:/ }).count()).toBe(0);
    expect(await panel.getByRole('button', { name: /^Shop and orders/ }).getAttribute('aria-current')).toBe('page');
    await panel.getByRole('button', { name: /^Home flow/ }).click();
    await expect.poll(shown).toEqual(['Home', 'Home, mobile']);
    await panel.getByRole('button', { name: 'Home, mobile', exact: true }).click();
    await expect.poll(async () => (await frameBox('Home, mobile')).width).toBeCloseTo(390, 0);
    expect((await frameBox('Home, mobile')).y).toBeCloseTo(88 + 48, 0);
    await rest();
    const left = await frameBox('Home, mobile');

    // A page is found where it was left.
    await panel.getByRole('button', { name: /^Shop and orders/ }).click();
    await expect.poll(shown).toContain('Pricing');
    await panel.getByRole('button', { name: /^Home flow/ }).click();
    await expect.poll(async () => (await page.locator('iframe[title="Home, mobile"]').first().boundingBox())?.x).toBeCloseTo(left.x, 0);

    await panel.getByRole('button', { name: /^Shop and orders/ }).click();
    await page.getByRole('button', { name: /^Comments, 3 open/ }).click();
    await page.getByRole('button', { name: /The headline can be shorter/ }).click();
    await page.getByRole('dialog', { name: 'Comment 1' }).waitFor();
    await rest();
    // The pin is brought to the middle of what is left between the two panels.
    expect((await tip(/^Comment 1 /)).x).toBeCloseTo(240 + (1440 - 240 - 320) / 2, -1);

    await page.reload();
    expect(await panel.getByRole('button', { name: /^Home flow/ }).getAttribute('aria-current')).toBe('page');
    await page.getByRole('button', { name: /^Hide pages/ }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Page: Home flow' }).waitFor();
  });

  it('keeps a tab for every open project, with what was being written', async () => {
    const tabs = page.getByRole('navigation', { name: 'Open projects' });
    const tab = (name: string) => tabs.getByRole('button', { name, exact: true });
    const title = () => page.getByRole('heading', { level: 1 }).textContent();
    await page.mouse.move(500, 450);
    await page.mouse.wheel(90, 0);
    await rest();
    const left = await frameBox('Home');
    await page.keyboard.press('c');
    await page.mouse.click(left.x + 60, left.y + 90);
    await page.getByRole('textbox').pressSequentially('half a thought');

    await tabs.getByRole('button', { name: 'All projects' }).click();
    await page.getByRole('button', { name: /Orchard on boards/ }).click();
    await tab('Orchard on boards').waitFor();
    await tab('Orchard website').click();
    await expect.poll(title).toBe('Orchard website');
    await page.getByRole('button', { name: 'Comment not sent yet' }).click();
    expect(await page.getByRole('textbox').inputValue()).toBe('half a thought');
    expect((await frameBox('Home')).x).toBeCloseTo(left.x, 0);

    await page.reload();
    await page.getByRole('heading', { level: 1, name: 'Orchard website' }).waitFor();
    await page.keyboard.press('Control+Tab');
    await expect.poll(title).toBe('Orchard on boards');
    // Closing the open one goes to its neighbour, and closing the last one goes home.
    await tabs.getByRole('button', { name: 'Close Orchard on boards' }).click();
    await expect.poll(title).toBe('Orchard website');
    const closeFromMenu = () => page.evaluate(() => window.dispatchEvent(new Event('close-tab', { cancelable: true })));
    expect(await closeFromMenu()).toBe(false);
    await page.getByRole('button', { name: 'New project' }).waitFor();
    expect(await tabs.getByRole('button', { name: /^Close/ }).count()).toBe(0);
    // At home nothing takes it, so the app closes the window.
    expect(await closeFromMenu()).toBe(true);
  });

  it('shows every page at its full height when a project opens', async () => {
    expect(await page.locator('iframe').count()).toBe(5);
    for (const title of ['Home', 'Pricing', 'Dashboard', 'עמוד הבית', 'Home, mobile']) {
      const box = await frameBox(title);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(1440);
    }
  });

  it('makes room for the comments: every page stays in view until the person moves the canvas', async () => {
    await page.getByRole('button', { name: /^Comments, / }).click();
    for (const name of [/^Open \d/, /^Resolved \d/]) {
      const words = page.getByRole('button', { name });
      expect(await words.evaluate((e) => e.scrollHeight <= e.clientHeight)).toBe(true);
    }
    for (const iframe of await page.locator('iframe').all()) {
      await expect.poll(async () => { const box = (await iframe.boundingBox())!; return box.x + box.width; }).toBeLessThanOrEqual(1120);
    }
    await page.mouse.move(500, 450);
    await page.mouse.wheel(50, 0);
    await rest();
    const moved = await frameBox('Home');
    await page.getByRole('button', { name: 'Close comments' }).click();
    await rest();
    expect(await frameBox('Home')).toEqual(moved);
  });

  it('pans with the wheel and zooms around the cursor', async () => {
    const before = await frameBox('Pricing');
    await page.mouse.move(700, 450);
    await page.mouse.wheel(40, -25);
    await rest();
    const panned = await frameBox('Pricing');
    expect(panned.x - before.x).toBeCloseTo(-40, 0);
    expect(panned.y - before.y).toBeCloseTo(25, 0);
    expect(panned.width).toBeCloseTo(before.width, 3);

    const share = (box: typeof before) => ({ x: (700 - box.x) / box.width, y: (450 - box.y) / box.height });
    await page.keyboard.down('Control');
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -20);
    await page.keyboard.up('Control');
    await rest();
    const zoomed = await frameBox('Pricing');
    expect(zoomed.width / panned.width).toBeCloseTo(Math.exp(1.2), 1);
    expect(Math.abs(share(zoomed).x - share(panned).x) * zoomed.width).toBeLessThan(1);
    expect(Math.abs(share(zoomed).y - share(panned).y) * zoomed.height).toBeLessThan(1);

    await page.keyboard.press('Shift+Digit1');
    await rest();
    expect((await frameBox('Pricing')).width).toBeCloseTo(before.width, 0);
  });

  it('holds Space to drag the canvas', async () => {
    const before = await frameBox('Home');
    await page.keyboard.down('Space');
    await page.mouse.move(300, 400);
    await page.mouse.down();
    await page.mouse.move(360, 430, { steps: 3 });
    await page.mouse.up();
    await page.keyboard.up('Space');
    const after = await frameBox('Home');
    expect([after.x - before.x, after.y - before.y]).toEqual([60, 30]);
    expect(sample().pages[0]!.x).toBe(0);
  });

  it.each([
    ['50%', 2, 0.5],
    ['200%', 6, 2],
  ])('puts a pin exactly where it was dropped at %s', async (_name, stops, expected) => {
    // The "Order a box" button of the sample page, found in the page itself.
    const button = await spotOf('#order');
    expect(await show(stops, button.x, button.y)).toBe(expected);
    await page.keyboard.press('c');
    await page.mouse.click(700, 450);
    const spot = await tip('Comment not sent yet');
    expect(Math.abs(spot.x - 700)).toBeLessThan(0.6);
    expect(Math.abs(spot.y - 450)).toBeLessThan(0.6);
    await write('Say "Get a box" here');
    await expect.poll(() => sample().threads.length).toBe(5);

    const saved = sample().threads.at(-1)!;
    expect(saved).toMatchObject({ pageId: 'home', version: 'draft', target: { tag: 'button', text: 'Order a box', selector: '#order' } });
    // Still on the same spot of the page at any other zoom, and the same size on screen.
    for (const key of ['Meta+-', 'Meta+=', 'Meta+=', 'Shift+Digit1']) {
      await page.keyboard.press(key);
      await rest();
      const frame = await frameBox('Home');
      const now = await tip(/^Comment 5 /);
      expect(Math.abs(now.x - (frame.x + (saved.x / 100) * frame.width))).toBeLessThan(0.6);
      expect(Math.abs(now.y - (frame.y + (saved.y / 100) * frame.height))).toBeLessThan(0.6);
      expect((await page.getByRole('button', { name: /^Comment 5 / }).boundingBox())!.width).toBeCloseTo(28, 0);
    }
  });

  it('replies, resolves and reopens', async () => {
    await page.getByRole('button', { name: /^Comment 2 / }).click();
    await page.getByRole('textbox', { name: 'Reply' }).pressSequentially('one');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('two');
    await page.keyboard.press('Enter');
    await expect.poll(() => sample().threads[1]!.replies[0]?.body).toBe('one\ntwo');
    expect(await page.getByRole('textbox', { name: 'Reply' }).inputValue()).toBe('');

    await page.getByRole('button', { name: 'Resolve' }).click();
    await expect.poll(() => pins().count()).toBe(2);
    expect(sample().threads[1]!.status).toBe('resolved');

    await page.getByRole('button', { name: /^Comments, 2 open/ }).click();
    await page.getByRole('button', { name: /^Resolved/ }).click();
    await page.getByText('Make the middle plan').click();
    await rest();
    const spot = await tip(/^Comment 2 /);
    expect(Math.abs(spot.x - 1120 / 2)).toBeLessThan(2);
    await page.getByRole('button', { name: 'Reopen' }).click();
    await expect.poll(() => sample().threads[1]!.status).toBe('open');
  });

  it('keeps unsent text for its pin until Esc, and drops empty pins', async () => {
    await page.keyboard.press('c');
    await page.mouse.click(300, 600);
    await page.keyboard.type('half a thought');
    await page.mouse.click(500, 400);
    await expect.poll(() => pins().count()).toBe(5);
    await page.mouse.click(20, 120);
    await expect.poll(() => pins().count()).toBe(4);
    await page.getByRole('button', { name: 'Comment not sent yet' }).click();
    expect(await page.getByRole('textbox').inputValue()).toBe('half a thought');
    await page.keyboard.press('Escape');
    await expect.poll(() => pins().count()).toBe(3);
    expect(sample().threads).toHaveLength(4);
  });

  it('says so when a save fails and keeps the text', async () => {
    await page.route('**/api/projects/**', (route) => (route.request().method() === 'GET' ? route.continue() : route.abort()));
    await page.keyboard.press('c');
    await page.mouse.click(300, 600);
    await write('do not lose me');
    await page.getByText('Your comment was not saved').waitFor();
    await page.getByRole('button', { name: 'Comment not sent yet' }).click();
    expect(await page.getByRole('textbox').inputValue()).toBe('do not lose me');
    await page.unroute('**/api/projects/**');
    await page.keyboard.press('Enter');
    await expect.poll(() => sample().threads.at(-1)!.body).toBe('do not lose me');
    await expect.poll(() => pins().count()).toBe(4);
  });

  it('moves a page in the draft, and back when the save fails', async () => {
    const z = await zoom();
    const drag = async () => {
      const { x, y } = await frameBox('Pricing');
      await page.mouse.move(x + 60, y + 60);
      await page.mouse.down();
      await page.mouse.move(x + 90, y + 160, { steps: 4 });
      await page.mouse.up();
    };
    const before = await frameBox('Pricing');
    await drag();
    const after = await frameBox('Pricing');
    expect(after.x - before.x).toBeCloseTo(30, 0);
    expect(after.y - before.y).toBeCloseTo(100, 0);
    await expect.poll(() => sample().pages[1]!.y).toBe(Math.round(100 / z));

    await page.route('**/pages/*', (route) => route.abort());
    await drag();
    await page.getByText('The frame could not be moved').waitFor();
    expect((await frameBox('Pricing')).y).toBeCloseTo(after.y, 0);
  });

  it('publishes, and shows the version with fixed pages', async () => {
    await page.getByRole('button', { name: 'Publish' }).click();
    await page.keyboard.type('First round');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Open it' }).click();
    await page.getByRole('button', { name: /^Version: v1 · published/ }).waitFor();
    expect(sample().versions[0]).toMatchObject({ number: 1, label: 'First round' });
    expect(sample().threads.filter((t) => t.version === 'draft')).toHaveLength(3);
    await expect.poll(() => pins().count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Publish', exact: true }).count()).toBe(0);

    // Dragging a page of a published version moves the canvas, not the page.
    await rest();
    const gap = async () => (await frameBox('Pricing')).x - (await frameBox('Home')).x;
    const before = await gap();
    await page.mouse.move(300, 500);
    await page.mouse.down();
    await page.mouse.move(400, 500, { steps: 3 });
    await page.mouse.up();
    expect(await gap()).toBeCloseTo(before, 3);

    await page.keyboard.press('c');
    await page.mouse.click(400, 500);
    await write('On the version');
    await expect.poll(() => sample().threads.at(-1)!.version).toBe(1);

    await page.getByRole('button', { name: /^Version:/ }).click();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Version: Draft' }).waitFor();
    await expect.poll(() => pins().count()).toBe(3);
  });

  it('leaves the keys alone while typing', async () => {
    const mode = () => page.locator('.viewport').getAttribute('data-mode');
    await page.getByRole('button', { name: /^Comment 2 / }).click();
    const before = await frameBox('Home');
    await page.keyboard.type('vci v c i !');
    expect(await page.getByRole('textbox').inputValue()).toBe('vci v c i !');
    expect(await mode()).toBe('move');
    expect(await frameBox('Home')).toEqual(before);
    await page.keyboard.press('Escape');
    await page.keyboard.press('c');
    expect(await mode()).toBe('comment');
    await page.keyboard.press('Escape');
    expect(await mode()).toBe('move');

    await page.getByRole('button', { name: 'Publish' }).click();
    await page.keyboard.type('civic');
    await page.keyboard.press('Escape');
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await mode()).toBe('move');
  });

  it('lets a page be used in interact mode, with keys and zoom still working inside it', async () => {
    const order = page.frameLocator('iframe[title="Home"]').locator('#order');
    await page.mouse.dblclick(300, 500);
    await page.getByRole('button', { name: /^Using the frames/ }).waitFor();
    const { x, y } = await spotOf('#order');
    const box = await frameBox('Home');
    const before = await zoom();
    await page.mouse.click(box.x + x * before, box.y + y * before);
    await expect.poll(() => order.textContent()).toBe('Thank you');
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -20);
    await page.keyboard.up('Control');
    await expect.poll(zoom).toBeGreaterThan(before);
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('.viewport').getAttribute('data-mode')).toBe('move');
  });

  it('shows what Claude does, live', async () => {
    sample().threads[1]!.replies.push({ id: 'live', author: claude, body: 'Done, it is green now.', createdAt: new Date().toISOString() });
    await page.getByRole('button', { name: /^Comment 2 / }).click();
    dev.emit({ type: 'threads', projectId: 'sample' });
    await page.getByText('Done, it is green now.').waitFor({ timeout: 1000 });

    dev.writePage('sample', { id: 'thanks', name: 'Thanks' }, '<html><head></head><body style="height: 1500px; margin: 0">Thank you</body></html>');
    await page.locator('iframe[title="Thanks"]').waitFor({ timeout: 1000 });
    await expect.poll(async () => {
      const box = await frameBox('Thanks');
      return Math.round((box.height / box.width) * 1440);
    }).toBe(1500);

    dev.writePage('sample', { id: 'pricing' }, '<html><head></head><body style="height: 2000px; margin: 0">New prices</body></html>');
    await page.frameLocator('iframe[title="Pricing"]').first().getByText('New prices').waitFor();
    await expect.poll(() => page.locator('iframe[title="Pricing"]').count()).toBe(1);
  });

  it('marks what Claude did until it was looked at', async () => {
    const comments = page.getByRole('button', { name: /^Comments, / });
    const tabs = page.getByRole('navigation', { name: 'Open projects' });
    const [first, second] = sample().threads as [Thread, Thread];
    const now = new Date().toISOString();
    Object.assign(first, { unread: true, updatedAt: ago(1) });
    Object.assign(second, { unread: true, updatedAt: now, status: 'resolved', resolvedBy: claude });
    second.replies.push({ id: 'done', author: claude, body: 'Made it bigger.', createdAt: now });
    dev.emit({ type: 'threads', projectId: 'sample' });
    dev.emit({ type: 'projects' });

    // Also the closed one keeps its pin until it was seen, and the tab has a mark.
    await page.getByRole('button', { name: /^Comment 1 .*answered by Claude/ }).waitFor();
    await page.getByRole('button', { name: /^Comment 2 .*done by Claude/ }).waitFor();
    expect(await comments.getAttribute('aria-label')).toBe('Comments, 2 open, 2 new');
    await tabs.getByRole('img', { name: '2 new' }).waitFor();

    await page.getByRole('button', { name: /^Comment 2 / }).click();
    await page.getByText('Made it bigger.').waitFor();
    await expect.poll(() => sample().threads[1]!.unread).toBeUndefined();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => page.getByRole('button', { name: /^Comment 2 / }).count()).toBe(0);

    // The list starts with what is new. The one being read stays in it until the next one.
    await comments.click();
    const list = page.getByRole('complementary', { name: 'Comments' });
    expect(await list.getByRole('listitem').count()).toBe(1);
    await list.getByRole('button', { name: /The headline can be shorter/ }).click();
    await expect.poll(() => sample().threads[0]!.unread).toBeUndefined();
    expect(await list.getByRole('button', { name: 'New 0' }).getAttribute('aria-pressed')).toBe('true');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => list.getByRole('button', { name: /^Open/ }).getAttribute('aria-pressed')).toBe('true');
    await expect.poll(() => tabs.getByRole('img').count()).toBe(0);

    Object.assign(sample().threads[2]!, { unread: true });
    Object.assign(sample().threads[0]!, { unread: true });
    dev.emit({ type: 'threads', projectId: 'sample' });
    await list.getByRole('button', { name: 'Mark all as seen' }).click();
    await expect.poll(() => sample().threads.some((t) => t.unread)).toBe(false);
  });

  it('shows a frame before and after, from its comment and from the panel', async () => {
    const compare = page.getByRole('dialog', { name: 'Before and after' });
    const inside = (side: string) => compare.frameLocator(`iframe[title="Pricing, ${side}"]`);
    const doc = (text: string, height: number) => `<html><head></head><body style="margin: 0; height: ${height}px">${text}</body></html>`;
    dev.writePage('sample', { id: 'pricing' }, doc('First prices', 3000));
    await page.frameLocator('iframe[title="Pricing"]').first().getByText('First prices').waitFor();
    await page.keyboard.press('c');
    const box = await frameBox('Pricing');
    await expect.poll(async () => (await frameBox('Pricing')).height / box.width).toBeCloseTo(3000 / 1440, 1);
    await page.mouse.click(box.x + box.width / 2, box.y + (await frameBox('Pricing')).height * 0.8);
    await write('Lower, please');
    await expect.poll(() => sample().threads).toHaveLength(5);
    const thread = sample().threads.at(-1)!;

    // Not offered before Claude did something.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Comment 5 / }).click();
    expect(await page.getByRole('button', { name: 'Before and after', exact: true }).count()).toBe(0);
    dev.writePage('sample', { id: 'pricing' }, doc('Lower prices', 2400));
    thread.replies.push({ id: 'done', author: claude, body: 'Done.', createdAt: new Date().toISOString() });
    dev.emit({ type: 'threads', projectId: 'sample' });
    await page.getByRole('button', { name: 'Before and after', exact: true }).click();
    await inside('before').getByText('First prices').waitFor();
    await inside('now').getByText('Lower prices').waitFor();
    const sides = async () => Promise.all(['before', 'now'].map(async (side) => (await compare.locator(`iframe[title="Pricing, ${side}"]`).boundingBox())!));
    await expect.poll(async () => { const [a, b] = await sides(); return b!.x - a!.x - a!.width; }).toBeCloseTo(24, 0);
    // Scrolled to the place of the comment.
    await expect.poll(async () => (await sides())[0]!.y).toBeLessThan(0);

    await compare.getByRole('button', { name: 'Slider' }).click();
    await expect.poll(async () => { const [a, b] = await sides(); return a!.x - b!.x; }).toBe(0);
    await page.mouse.click(400, 500);
    expect(Number(await compare.getByRole('slider').getAttribute('aria-valuenow'))).toBeLessThan(30);
    await page.keyboard.press('Escape');
    await expect.poll(() => compare.count()).toBe(0);

    await page.getByRole('button', { name: /^Show pages/ }).click();
    const panel = page.getByRole('complementary', { name: 'Pages and frames' });
    await panel.getByRole('button', { name: 'Pricing' }).hover();
    await panel.getByRole('button', { name: 'Before and after: Pricing' }).click();
    await compare.getByRole('button', { name: /^Compare with/ }).click();
    expect(await compare.getByRole('menuitemradio').count()).toBeGreaterThan(1);
    await page.keyboard.press('Escape');
    expect(await compare.count()).toBe(1);
    await page.keyboard.press('Escape');

    await panel.getByRole('button', { name: 'Dashboard' }).hover();
    await panel.getByRole('button', { name: 'Before and after: Dashboard' }).click();
    await compare.getByText('This frame has not changed yet.').waitFor();
  });

  it('finds a frame or a comment in any project and goes there', async () => {
    const field = page.getByRole('combobox', { name: 'Search' });
    const options = page.getByRole('option');
    await page.keyboard.press('Meta+k');
    await options.first().waitFor();
    expect(await options.first().textContent()).toContain('Home');
    await page.keyboard.press('Meta+k');
    await expect.poll(() => field.count()).toBe(0);

    // A comment in another project, on a page of its own.
    await page.keyboard.press('Meta+k');
    await options.first().waitFor();
    await page.keyboard.type('middle plan orchard on boards');
    await expect.poll(() => options.count()).toBe(1);
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { level: 1, name: 'Orchard on boards' }).waitFor();
    await page.getByRole('dialog', { name: 'Comment 2' }).waitFor();
    expect(await page.locator('iframe[title="Pricing"]').count()).toBe(1);
    expect(await page.locator('iframe[title="Home"]').count()).toBe(0);

    // A frame on the other page of the same project, then one on the same page. Works while typing too.
    await page.keyboard.press('Meta+k');
    await options.first().waitFor();
    await page.keyboard.type('home, mobile');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await page.locator('iframe[title="Home, mobile"]').boundingBox())?.width).toBeCloseTo(390, 0);
    expect(await page.getByRole('dialog').count()).toBe(0);
    await page.getByRole('button', { name: /^Search/ }).click();
    await options.first().waitFor();
    await page.keyboard.type('home');
    expect(await options.first().textContent()).toContain('Orchard on boards');
    await options.filter({ hasText: /^Home.*Orchard on boards$/ }).filter({ hasNotText: 'mobile' }).first().click();
    await expect.poll(async () => (await frameBox('Home')).width).toBeGreaterThan(1200);
    expect((await frameBox('Home')).y).toBeCloseTo(88 + 48, 0);

    await page.keyboard.press('Meta+k');
    await page.keyboard.type('no such thing');
    await page.getByText('Nothing found.').waitFor();
  });

  it('makes a project and changes the name on comments', async () => {
    await page.getByRole('button', { name: 'All projects' }).click();
    await page.getByRole('button', { name: /Commenting as/ }).click();
    await page.getByRole('textbox').fill('Noa');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Commenting as Noa' }).waitFor();
    await page.getByRole('button', { name: 'New project' }).click();
    await page.keyboard.type('Autumn');
    await page.keyboard.press('Enter');
    await page.getByText('No frames yet.').waitFor();
    expect(await page.getByRole('heading', { level: 1 }).textContent()).toBe('Autumn');
    await page.getByRole('button', { name: 'Autumn', exact: true }).waitFor();
    expect(await page.getByRole('button', { name: 'Publish' }).isDisabled()).toBe(true);
  });
});
