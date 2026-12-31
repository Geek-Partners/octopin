// Keyboard commands of the canvas, shared by our own window and by pages that forward their keys.

export type Command = 'move' | 'comment' | 'interact' | 'escape' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'fit' | 'panel' | 'search';

interface KeyPress {
  key: string;
  /** Physical key. Missing for keys forwarded by a page. */
  code?: string;
  shift: boolean;
  /** Cmd on macOS, Ctrl elsewhere. */
  meta: boolean;
}

const MODES = { v: 'move', c: 'comment', i: 'interact' } as const;
/** The same physical keys on a Hebrew layout. */
const HEBREW: Record<string, keyof typeof MODES> = { 'ה': 'v', 'ב': 'c', 'ן': 'i' };

export function commandFor({ key, code, shift, meta }: KeyPress): Command | null {
  if (key === 'Escape') return 'escape';
  if (meta) {
    if (key === '+' || key === '=') return 'zoom-in';
    if (key === '-' || key === '_') return 'zoom-out';
    if (key === '0') return 'zoom-reset';
    if (key === '\\' || code === 'Backslash') return 'panel';
    if (!shift && (/^k$/i.test(key) || code === 'KeyK' || key === 'ל')) return 'search';
    return null;
  }
  if (shift && (code === 'Digit1' || key === '!' || key === '1')) return 'fit';
  if (shift) return null;
  const latin = /^[a-z]$/i.test(key) ? key.toLowerCase() : (HEBREW[key] ?? code?.match(/^Key([A-Z])$/)?.[1]?.toLowerCase());
  return latin && latin in MODES ? MODES[latin as keyof typeof MODES] : null;
}

export function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable]') !== null;
}
