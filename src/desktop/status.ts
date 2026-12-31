// The page the window shows while Octopin is not running: one plain sentence, what to do, one button.
// It holds no script. Its buttons are links that the main process catches (see ACTION_BASE).

import type { UpResult } from './container.ts';
import type { NativeResult } from './native.ts';

export type Status =
  | Exclude<UpResult | NativeResult, { kind: 'ready' }>
  | { kind: 'checking' }
  | { kind: 'starting' }
  | { kind: 'docker-missing' }
  | { kind: 'lost' }
  | { kind: 'stopped' };

export type Action = 'retry' | 'get-docker';

/** `.invalid` is reserved and never resolves, so a click can only ever reach the main process. */
const ACTION_BASE = 'https://octopin.invalid/';

export function actionOf(url: string): Action | null {
  const name = url.startsWith(ACTION_BASE) ? url.slice(ACTION_BASE.length) : '';
  return name === 'retry' || name === 'get-docker' ? name : null;
}

interface View {
  title: string;
  /** Plain text, one paragraph each. */
  text: string[];
  code?: string;
  log?: string;
  button?: { label: string; action: Action };
  second?: { label: string; action: Action };
  busy?: boolean;
}

const tryAgain = { label: 'Try again', action: 'retry' } as const;

export function viewOf(status: Status): View {
  switch (status.kind) {
    case 'checking':
      return { title: 'Opening Octopin', text: [], busy: true };
    case 'starting':
      return { title: 'Starting Octopin', text: ['This usually takes a few seconds.'], busy: true };
    case 'not-installed':
      return {
        title: 'Move Octopin to Applications',
        text: ['Octopin starts by itself when you log in, so it needs a fixed place. Drag it to the Applications folder and open it from there.'],
        button: tryAgain,
      };
    case 'docker-missing':
      return {
        title: 'Docker is not installed',
        text: ['Octopin runs inside Docker, a free program that keeps it separate from the rest of your computer.'],
        button: { label: 'How to get Docker', action: 'get-docker' },
        second: tryAgain,
      };
    case 'docker-not-running':
      return {
        title: 'Docker is not running',
        text: ['Start it by running this in a terminal, then try again.'],
        code: 'sudo systemctl start docker',
        button: tryAgain,
      };
    case 'docker-denied':
      return {
        title: 'Docker does not let your user in',
        text: ['Run this in a terminal, log out of your computer and back in, then open Octopin again.'],
        code: 'sudo usermod -aG docker $USER',
        button: tryAgain,
      };
    case 'image-missing':
      return {
        title: 'Octopin is not built yet',
        text: ['Run this once in a terminal, inside the octopin folder. It takes a few minutes.'],
        code: 'npm run docker:build',
        button: tryAgain,
      };
    case 'port-taken':
      return {
        title: `Another program is using port ${status.port}`,
        text: [`Octopin needs ports 4860 and 4861. Close the program that uses ${status.port}, then try again.`],
        button: tryAgain,
      };
    case 'start-failed': {
      const wayBack = 'wayBack' in status ? status.wayBack : undefined;
      const older = 'If it does not start the next time either, run this line in a terminal. It goes back to the older core, with the same projects.';
      return {
        title: 'Octopin did not start',
        text: ['Your projects are safe. Below are the last lines it wrote.', ...(wayBack ? [older] : [])],
        code: wayBack,
        log: status.log,
        button: tryAgain,
      };
    }
    case 'lost':
      return {
        title: 'Octopin stopped answering',
        text: ['Your projects are safe. Try again to start it.'],
        button: tryAgain,
      };
    case 'stopped':
      return {
        title: 'Octopin is stopped',
        text: ['Claude cannot read or write pages until it runs again.'],
        button: { label: 'Start', action: 'retry' },
      };
  }
}

const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function renderStatus(status: Status): string {
  const view = viewOf(status);
  const link = (b: { label: string; action: Action } | undefined, css: string) =>
    b ? `<a class="${css}" href="${ACTION_BASE}${b.action}">${escape(b.label)}</a>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Octopin</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  * { box-sizing: border-box; margin: 0 }
  body { height: 100vh; display: grid; place-items: center; background: #0c0c0d; color: #f3f3f4;
    font: 14px/1.55 Inter, system-ui, sans-serif; -webkit-app-region: drag; user-select: none; cursor: default }
  main { width: min(520px, 100vw - 48px); display: grid; gap: 14px; justify-items: start }
  h1 { font-size: 20px; line-height: 1.3; font-weight: 600; letter-spacing: -0.01em }
  p { color: #a3a3ab; text-wrap: pretty }
  code, pre { font: 12.5px/1.6 ui-monospace, "SF Mono", Menlo, monospace; background: #1f1f22; border: 1px solid #303035;
    border-radius: 8px; padding: 10px 12px; width: 100%; user-select: text; cursor: text; -webkit-app-region: no-drag }
  pre { max-height: 40vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere }
  nav { display: flex; gap: 8px; margin-top: 6px }
  a { -webkit-app-region: no-drag; text-decoration: none; font-weight: 500; padding: 8px 14px; border-radius: 8px;
    border: 1px solid #303035; background: #1f1f22; color: #f3f3f4; -webkit-user-drag: none }
  a:hover { border-color: #a3a3ab }
  a.main { background: #2563eb; border-color: #2563eb; color: #fff }
  a.main:hover { background: #1d4ed8 }
  a:focus-visible { outline: 2px solid #7aa7ff; outline-offset: 2px }
  .spin { width: 18px; height: 18px; border: 2px solid #303035; border-top-color: #7aa7ff; border-radius: 50%;
    animation: spin 0.8s linear infinite }
  @keyframes spin { to { transform: rotate(1turn) } }
  @media (prefers-reduced-motion: reduce) { .spin { animation-duration: 4s } }
</style></head>
<body><main>
${view.busy ? '<div class="spin"></div>' : ''}
<h1 role="status">${escape(view.title)}</h1>
${view.text.map((t) => `<p>${escape(t)}</p>`).join('\n')}
${view.code ? `<code>${escape(view.code)}</code>` : ''}
${view.log ? `<pre tabindex="0">${escape(view.log)}</pre>` : ''}
${view.button ? `<nav>${link(view.button, 'main')}${link(view.second, '')}</nav>` : ''}
</main></body></html>`;
}
