import { expect, test } from 'vitest';
import { findBinary } from '../../src/desktop/host.ts';
import { actionOf, renderStatus, viewOf, type Status } from '../../src/desktop/status.ts';
import { DEFAULT_SIZE, isApp, isPage, isWeb, savedSize } from '../../src/desktop/window.ts';

const all: Status[] = [
  { kind: 'checking' }, { kind: 'starting' }, { kind: 'not-installed' }, { kind: 'docker-missing' },
  { kind: 'docker-not-running' }, { kind: 'docker-denied' }, { kind: 'image-missing' },
  { kind: 'port-taken', port: 4861 }, { kind: 'start-failed', log: 'boom' }, { kind: 'lost' }, { kind: 'stopped' },
];

test('every state says what is going on and either works or offers a button', () => {
  for (const status of all) {
    const view = viewOf(status);
    expect(view.title).not.toBe('');
    expect(Boolean(view.busy) !== Boolean(view.button)).toBe(true);
    const links = [...renderStatus(status).matchAll(/href="([^"]+)"/g)].map((m) => actionOf(m[1]!));
    expect(links).toEqual([view.button, view.second].filter(Boolean).map((b) => b!.action));
  }
});

test('log text cannot become HTML', () => {
  const html = renderStatus({ kind: 'start-failed', log: '<img src=x onerror=alert(1)>' });
  expect(html).toContain('&lt;img src=x');
  expect(html).not.toContain('<img');
});

test('a core that does not start comes with the way back to the older one', () => {
  const html = renderStatus({ kind: 'start-failed', log: 'boom', wayBack: 'run this' });
  expect(html).toContain('older core');
  expect(html).toContain('<code>run this</code>');
  expect(renderStatus({ kind: 'start-failed', log: 'boom' })).not.toContain('older core');
});

test('only our own action links count', () => {
  expect(actionOf('https://octopin.invalid/retry')).toBe('retry');
  expect(actionOf('https://octopin.invalid/format-disk')).toBeNull();
  expect(actionOf('https://example.com/retry')).toBeNull();
});

test('finds docker in the first folder that has it', () => {
  const has = (path: string) => path === '/usr/local/bin/docker';
  expect(findBinary('docker', ['/opt/homebrew/bin', '/usr/local/bin'], has as never)).toBe('/usr/local/bin/docker');
  expect(findBinary('docker', ['/opt/homebrew/bin'], has as never)).toBeNull();
});

test('a damaged or tiny saved size falls back to the usual one', () => {
  expect(savedSize('{"width":1200,"height":800.4}')).toEqual({ width: 1200, height: 800 });
  for (const bad of ['', 'null', '{"width":10,"height":10}', '{"width":"1200","height":800}']) {
    expect(savedSize(bad)).toEqual(DEFAULT_SIZE);
  }
});

test('the window shows the app, its frames show pages, the rest is neither', () => {
  expect(isApp('http://127.0.0.1:4860/p/1')).toBe(true);
  expect(isApp('http://127.0.0.1:4861/')).toBe(false);
  expect(isApp('http://127.0.0.1:4860.example.com/')).toBe(false);
  expect(isApp('https://example.com')).toBe(false);
  expect(isPage('http://127.0.0.1:4861/key/p/draft/pages/home.html')).toBe(true);
  expect(isPage('http://127.0.0.1:4860/')).toBe(false);
  expect(isWeb('https://example.com')).toBe(true);
  expect(isWeb('file:///etc/passwd')).toBe(false);
});
