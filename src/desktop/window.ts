// Pure decisions about the window: its size, and where a click may lead.

import { APP_PORT, PAGES_PORT } from './container.ts';

export const DEFAULT_SIZE = { width: 1440, height: 900 };
export const MIN_SIZE = { width: 800, height: 560 };

/** The size saved last time, if the file holds one that makes sense. */
export function savedSize(json: string): { width: number; height: number } {
  try {
    const { width, height } = JSON.parse(json) as Record<string, unknown>;
    const fits = (n: unknown, min: number): n is number => typeof n === 'number' && n >= min && n <= 10_000;
    if (fits(width, MIN_SIZE.width) && fits(height, MIN_SIZE.height)) {
      return { width: Math.round(width), height: Math.round(height) };
    }
  } catch {
    // No file yet, or a damaged one.
  }
  return DEFAULT_SIZE;
}

const local = (port: number) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** The window itself may only show the app. */
export const isApp = (url: string) => local(APP_PORT).includes(originOf(url));

/** A frame inside it may only show the reviewed pages. */
export const isPage = (url: string) => url.startsWith('about:') || local(PAGES_PORT).includes(originOf(url));

/** Links that open in the person's own browser. */
export const isWeb = (url: string) => /^https?:\/\//i.test(url);
