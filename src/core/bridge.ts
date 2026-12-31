import type { FromPage, PinTarget, ToPage } from '../shared/types.ts';

/**
 * Runs inside every page on the canvas, before the page's own code. It is sent to the browser as text
 * (see bridgeScript below), so it may not use anything from outside its own body.
 */
export function bridge(): void {
  if (window.parent === window) return; // Opened directly, or by the screenshot browser.

  /** The height the canvas measures pages at. Also what 100vh means here, however tall the frame is. */
  const VIEWPORT = 900;
  const VH = /(?<![\w.#])(\d*\.?\d+)(?:([sld]?vh)|(vmin|vmax))\b/gi;
  const send = (message: FromPage) => window.parent.postMessage(message, '*');
  const root = document.documentElement;

  // ---- 100vh stays 900px. Without this a full-screen section would fill the whole frame and push the rest out. ----

  const base = new CSSStyleSheet();
  base.replaceSync(`:root { --dr-vh: ${VIEWPORT / 100}px; scrollbar-width: none; }`);
  document.adoptedStyleSheets = [base];

  const freezeText = (css: string) => css.replace(VH, (_all, n: string, _vh, side?: string) => {
    const px = `${(Number(n) * VIEWPORT) / 100}px`;
    return side ? `${side.toLowerCase() === 'vmin' ? 'min' : 'max'}(${n}vw, ${px})` : px;
  });
  const freezeStyle = (style: CSSStyleDeclaration) => {
    const css = style.cssText;
    const frozen = freezeText(css);
    if (frozen !== css) style.cssText = frozen;
  };
  const freezeRules = (rules: CSSRuleList) => {
    for (const rule of rules) {
      const { style, cssRules } = rule as CSSStyleRule;
      if (style) freezeStyle(style);
      if (cssRules) freezeRules(cssRules);
    }
  };
  const freezeSheet = (sheet: CSSStyleSheet | null) => {
    try {
      if (sheet) freezeRules(sheet.cssRules);
    } catch { /* A linked stylesheet cannot be read from here. The pages server has already changed those in assets/. */ }
  };
  const freezeInline = (element: Element) => {
    if (/vh|vm/i.test(element.getAttribute('style') ?? '')) freezeStyle((element as HTMLElement).style);
  };

  new MutationObserver((mutations) => {
    for (const { type, target, addedNodes } of mutations) {
      if (type === 'attributes') freezeInline(target as Element);
      const owner = target instanceof Element ? target : target.parentElement;
      if (owner instanceof HTMLStyleElement) freezeSheet(owner.sheet);
      for (const node of addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const element of [node, ...node.querySelectorAll('style, [style]')]) {
          if (element instanceof HTMLStyleElement) freezeSheet(element.sheet);
          else freezeInline(element);
        }
      }
    }
    checkSoon();
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] });

  // ---- Size ----

  let viewport = 0; // The frame's height at the last check.
  let measured = 0; // The content's height at the last check.
  let reported = 0;

  /**
   * A page can say how tall it is, for a frame that is shorter than a screen, such as a button or a note:
   * <meta name="viewport" content="width=402, height=72">
   */
  function ownHeight(): number {
    const content = document.querySelector('meta[name="viewport" i]')?.getAttribute('content') ?? '';
    return Number(/(?:^|[\s,;])height\s*=\s*(\d+)/i.exec(content)?.[1] ?? 0);
  }

  function contentHeight(): number {
    if (root.scrollHeight > innerHeight) return root.scrollHeight;
    const body = document.body;
    const bottom = body.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(body).marginBottom) || 0) + scrollY;
    return Math.ceil(Math.max(VIEWPORT, bottom, root.getBoundingClientRect().height));
  }

  /**
   * Reports the size when the content changed, and never because the frame did: a page with "height: 100%"
   * grows with its frame, and answering that with a new size would go on forever.
   */
  function check(force = false): void {
    if (!document.body || innerWidth === 0) return;
    const height = contentHeight();
    const before = reported;
    const own = ownHeight();
    if (own) reported = own;
    else if (innerHeight === VIEWPORT || reported === 0) reported = height;
    else if (innerHeight === viewport) reported = Math.max(VIEWPORT, reported + height - measured);
    viewport = innerHeight;
    measured = height;
    if (force || reported !== before) send({ dr: 1, type: 'size', width: root.scrollWidth, height: reported });
  }

  // A timer, because browsers pause animation frames for frames that are off screen.
  let pending = 0;
  function checkSoon(): void {
    pending ||= window.setTimeout(() => { pending = 0; if (document.readyState !== 'loading') check(); }, 50);
  }

  addEventListener('DOMContentLoaded', () => {
    const sizes = new ResizeObserver(checkSoon);
    sizes.observe(root);
    sizes.observe(document.body);
    check();
  });
  addEventListener('load', () => {
    check(true);
    void document.fonts.ready.then(checkSoon);
  });
  document.addEventListener('load', checkSoon, true); // Each image that arrives.
  addEventListener('resize', () => check());

  // ---- What is under a pin ----

  /** Short and readable: from the nearest id, or from a tag there is only one of, such as main. */
  function selectorFor(element: Element): string {
    const isUnique = (selector: string) => document.querySelectorAll(selector).length === 1;
    const steps: string[] = [];
    for (let node: Element | null = element; node && node !== root; node = node.parentElement) {
      // Ids with long numbers are usually generated and change with the next build.
      if (/^[a-z][\w-]*$/i.test(node.id) && !/\d{3}/.test(node.id) && isUnique(`#${node.id}`)) {
        steps.unshift(`#${node.id}`);
        break;
      }
      const tag = CSS.escape(node.localName);
      const twins = [...(node.parentElement?.children ?? [])].filter((other) => other.localName === node!.localName);
      steps.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(node) + 1})` : tag);
      if (twins.length < 2 && isUnique(steps.join(' > '))) break;
    }
    return steps.join(' > ') || 'html';
  }

  function locate(xPct: number, yPct: number): PinTarget | null {
    const at = (percent: number, size: number) => Math.min(Math.max((percent / 100) * size, 0), size - 1);
    const hit = document.elementFromPoint(at(xPct, innerWidth), at(yPct, innerHeight));
    if (!hit) return null;
    const element = hit.closest('svg') ?? hit;
    const own = (name: string) => element.getAttribute(name) ?? '';
    const text = (element as HTMLElement).innerText || own('aria-label') || own('alt') || own('placeholder') || own('title');
    return { selector: selectorFor(element), tag: element.localName, text: text.replace(/\s+/g, ' ').trim().slice(0, 120) };
  }

  addEventListener('message', (event: MessageEvent<ToPage>) => {
    if (event.source !== window.parent || event.data?.dr !== 1) return;
    const message = event.data;
    if (message.type === 'measure') check(true);
    if (message.type === 'locate') {
      send({ dr: 1, type: 'located', requestId: message.requestId, target: locate(message.xPct, message.yPct) });
    }
  });

  // ---- Keys and gestures ----

  const isTyping = (target: EventTarget | null) =>
    target instanceof HTMLElement && (target.isContentEditable || /^(input|textarea|select)$/.test(target.localName));

  addEventListener('keydown', (event) => {
    const { key, shiftKey: shift } = event;
    const meta = event.metaKey || event.ctrlKey;
    // Space stays in the page: the canvas would learn that it went down but never that it came up.
    if (key === ' ' || /^(Shift|Control|Alt|Meta|Tab)$/.test(key) || event.altKey) return;
    if (key !== 'Escape' && (event.defaultPrevented || isTyping(event.target))) return;
    if (meta && /^[-+=_0k]$/i.test(key)) event.preventDefault(); // The canvas zooms and searches, not the browser.
    send({ dr: 1, type: 'key', key, shift, meta });
  });

  /** True when something in the page itself, such as a carousel, can still scroll this way. */
  function scrollsInside(target: EventTarget | null, dx: number, dy: number): boolean {
    const has = (overflow: string, delta: number, position: number, room: number) =>
      delta !== 0 && /auto|scroll/.test(overflow) && (delta > 0 ? Math.abs(position) < room - 1 : position > 0);
    for (let node = target as Element | null; node && node !== document.body && node !== root; node = node.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(node);
      if (has(overflowY, dy, node.scrollTop, node.scrollHeight - node.clientHeight)) return true;
      if (has(overflowX, dx, node.scrollLeft, node.scrollWidth - node.clientWidth)) return true;
    }
    return false;
  }

  addEventListener('wheel', (event) => {
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? VIEWPORT : 1;
    const [dx, dy] = [event.deltaX * unit, event.deltaY * unit];
    const zoom = event.ctrlKey || event.metaKey;
    if (!zoom && (event.defaultPrevented || scrollsInside(event.target, dx, dy))) return;
    event.preventDefault();
    const xPct = (event.clientX / innerWidth) * 100;
    const yPct = (event.clientY / innerHeight) * 100;
    send({ dr: 1, type: 'wheel', dx, dy, zoom, xPct, yPct });
  }, { passive: false });

  // A frame always shows its own page. Links and forms do not lead away from it; jumps inside the page still work.
  addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (link && !link.getAttribute('href')!.startsWith('#')) event.preventDefault();
  });
  addEventListener('submit', (event) => event.preventDefault());
}

/** The bridge as a script file. `__name` is a helper that some TypeScript runners add to functions. */
export const bridgeScript = `(() => { const __name = (f) => f; (${bridge})(); })();\n`;
