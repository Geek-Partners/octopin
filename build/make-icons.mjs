// Draws icon.svg into the formats electron-builder needs. Run after changing the SVG, on a Mac: node build/make-icons.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const here = import.meta.dirname;
const svg = readFileSync(join(here, 'icon.svg'), 'utf8');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage();

async function draw(size, path) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0}svg{display:block;width:100vw;height:100vh}</style>${svg}`);
  await page.screenshot({ path, omitBackground: true });
}

const iconset = join(mkdtempSync(join(tmpdir(), 'icons-')), 'icon.iconset');
mkdirSync(iconset);
for (const size of [16, 32, 128, 256, 512]) {
  await draw(size, join(iconset, `icon_${size}x${size}.png`));
  await draw(size * 2, join(iconset, `icon_${size}x${size}@2x.png`));
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(here, 'icon.icns')]);

// Linux takes a folder of sizes.
mkdirSync(join(here, 'icons'), { recursive: true });
for (const size of [32, 64, 128, 256, 512]) await draw(size, join(here, 'icons', `${size}x${size}.png`));

await browser.close();
rmSync(join(iconset, '..'), { recursive: true });
