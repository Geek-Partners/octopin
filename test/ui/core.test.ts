// The built UI in a headless Chrome on a real core, instead of the development fake: what they say to each other.
// Skipped where Chrome or dist/ui is missing (npm run build:ui).
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import type { Project, ProjectSummary, Thread } from '../../src/shared/types.ts';
import { startTestCore, page as html } from '../core/harness.ts';

const chrome = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const uiDir = resolve('dist/ui');

it.skipIf(!existsSync(chrome) || !existsSync(uiDir))('comments, live changes and publishing, from the window to the files', { timeout: 60_000 }, async () => {
  const t = await startTestCore({ uiDir, sampleDir: resolve('samples/demo-project') });
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });

  const [demo] = await t.api<ProjectSummary[]>('GET', 'projects');
  const project = await t.api<Project>('GET', `projects/${demo!.id}`);
  await page.goto(`${t.core.appUrl}/#/p/${project.id}`);
  await expect.poll(() => page.locator('iframe').count()).toBe(project.pages.length);
  // The bridge in each page tells its height, so no frame keeps the shape it starts with.
  const home = page.frameLocator('iframe[title="Home"]');
  await home.locator('h1').first().waitFor({ state: 'attached' });
  await expect.poll(async () => { const box = (await page.locator('iframe[title="Home"]').boundingBox())!; return box.height / box.width; }).toBeGreaterThan(1);

  // A comment, from the click to the file.
  await page.keyboard.press('c');
  const box = (await page.locator('iframe[title="Home"]').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height, 700) / 4);
  await page.getByRole('textbox').fill('שלום from the window 😀');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await t.api<Thread[]>('GET', `projects/${project.id}/threads`)).map((thread) => thread.body)).toEqual(['שלום from the window 😀']);
  const [thread] = await t.api<Thread[]>('GET', `projects/${project.id}/threads`);
  expect(thread!.target?.selector).toBeTruthy();
  expect(await readFile(join(t.library, project.folder, '.review/threads.json'), 'utf8')).toContain('from the window');

  // What Claude does shows up by itself, and so does a file that changed on disk.
  const { mcpToken } = JSON.parse(await readFile(join(t.root, 'data/config.json'), 'utf8')) as { mcpToken: string };
  const headers = { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const call = (name: string, args: object) => fetch(t.core.mcpUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  await call('reply_comment', { project: project.id, comment: 1, body: 'An answer from Claude' });
  await page.getByRole('button', { name: /^Comment 1 .*answered by Claude/ }).click();
  await page.getByText('An answer from Claude').first().waitFor();
  await page.keyboard.press('Escape');
  await writeFile(join(t.library, project.folder, 'pages/home.html'), html('<h1>Changed on disk</h1>'));
  // The old frame stays until the new one is ready.
  await page.frameLocator('iframe[title="Home"]').last().getByText('Changed on disk').waitFor({ state: 'attached' });
  await expect.poll(() => page.locator('iframe[title="Home"]').count()).toBe(1);

  await page.getByRole('button', { name: 'Publish' }).click();
  await page.keyboard.type('First round');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Open it' }).click();
  await page.getByRole('button', { name: /^Version: v1 · published/ }).waitFor();
  await expect.poll(async () => (await t.api<Project>('GET', `projects/${project.id}`)).versions.length).toBe(1);
  await page.locator('iframe[title="Home"][src*="/1/pages/"]').contentFrame().getByText('Changed on disk').waitFor({ state: 'attached' });
  expect(existsSync(join(t.library, project.folder, '.review/versions/1/pages/home.html'))).toBe(true);
  expect(problems).toEqual([]);
});
