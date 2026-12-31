(() => { const __name = (f) => f; (function bridge() {
  if (window.parent === window) return;
  const VIEWPORT = 900;
  const VH = /(?<![\w.#])(\d*\.?\d+)(?:([sld]?vh)|(vmin|vmax))\b/gi;
  const send = (message) => window.parent.postMessage(message, "*");
  const root = document.documentElement;
  const base = new CSSStyleSheet();
  base.replaceSync(`:root { --dr-vh: ${VIEWPORT / 100}px; scrollbar-width: none; }`);
  document.adoptedStyleSheets = [base];
  const freezeText = (css) => css.replace(VH, (_all, n, _vh, side) => {
    const px = `${Number(n) * VIEWPORT / 100}px`;
    return side ? `${side.toLowerCase() === "vmin" ? "min" : "max"}(${n}vw, ${px})` : px;
  });
  const freezeStyle = (style) => {
    const css = style.cssText;
    const frozen = freezeText(css);
    if (frozen !== css) style.cssText = frozen;
  };
  const freezeRules = (rules) => {
    for (const rule of rules) {
      const { style, cssRules } = rule;
      if (style) freezeStyle(style);
      if (cssRules) freezeRules(cssRules);
    }
  };
  const freezeSheet = (sheet) => {
    try {
      if (sheet) freezeRules(sheet.cssRules);
    } catch {
    }
  };
  const freezeInline = (element) => {
    if (/vh|vm/i.test(element.getAttribute("style") ?? "")) freezeStyle(element.style);
  };
  new MutationObserver((mutations) => {
    for (const { type, target, addedNodes } of mutations) {
      if (type === "attributes") freezeInline(target);
      const owner = target instanceof Element ? target : target.parentElement;
      if (owner instanceof HTMLStyleElement) freezeSheet(owner.sheet);
      for (const node2 of addedNodes) {
        if (!(node2 instanceof Element)) continue;
        for (const element of [node2, ...node2.querySelectorAll("style, [style]")]) {
          if (element instanceof HTMLStyleElement) freezeSheet(element.sheet);
          else freezeInline(element);
        }
      }
    }
    checkSoon();
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style"] });
  let viewport = 0;
  let measured = 0;
  let reported = 0;
  function ownHeight() {
    const content = document.querySelector('meta[name="viewport" i]')?.getAttribute("content") ?? "";
    return Number(/(?:^|[\s,;])height\s*=\s*(\d+)/i.exec(content)?.[1] ?? 0);
  }
  function contentHeight() {
    if (root.scrollHeight > innerHeight) return root.scrollHeight;
    const body2 = document.body;
    const bottom = body2.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(body2).marginBottom) || 0) + scrollY;
    return Math.ceil(Math.max(VIEWPORT, bottom, root.getBoundingClientRect().height));
  }
  function check2(force = false) {
    if (!document.body || innerWidth === 0) return;
    const height = contentHeight();
    const before = reported;
    const own2 = ownHeight();
    if (own2) reported = own2;
    else if (innerHeight === VIEWPORT || reported === 0) reported = height;
    else if (innerHeight === viewport) reported = Math.max(VIEWPORT, reported + height - measured);
    viewport = innerHeight;
    measured = height;
    if (force || reported !== before) send({ dr: 1, type: "size", width: root.scrollWidth, height: reported });
  }
  let pending = 0;
  function checkSoon() {
    pending ||= window.setTimeout(() => {
      pending = 0;
      if (document.readyState !== "loading") check2();
    }, 50);
  }
  addEventListener("DOMContentLoaded", () => {
    const sizes = new ResizeObserver(checkSoon);
    sizes.observe(root);
    sizes.observe(document.body);
    check2();
  });
  addEventListener("load", () => {
    check2(true);
    void document.fonts.ready.then(checkSoon);
  });
  document.addEventListener("load", checkSoon, true);
  addEventListener("resize", () => check2());
  function selectorFor(element) {
    const isUnique = (selector) => document.querySelectorAll(selector).length === 1;
    const steps = [];
    for (let node2 = element; node2 && node2 !== root; node2 = node2.parentElement) {
      if (/^[a-z][\w-]*$/i.test(node2.id) && !/\d{3}/.test(node2.id) && isUnique(`#${node2.id}`)) {
        steps.unshift(`#${node2.id}`);
        break;
      }
      const tag = CSS.escape(node2.localName);
      const twins = [...node2.parentElement?.children ?? []].filter((other) => other.localName === node2.localName);
      steps.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(node2) + 1})` : tag);
      if (twins.length < 2 && isUnique(steps.join(" > "))) break;
    }
    return steps.join(" > ") || "html";
  }
  function locate(xPct, yPct) {
    const at = (percent, size) => Math.min(Math.max(percent / 100 * size, 0), size - 1);
    const hit = document.elementFromPoint(at(xPct, innerWidth), at(yPct, innerHeight));
    if (!hit) return null;
    const element = hit.closest("svg") ?? hit;
    const own2 = (name2) => element.getAttribute(name2) ?? "";
    const text = element.innerText || own2("aria-label") || own2("alt") || own2("placeholder") || own2("title");
    return { selector: selectorFor(element), tag: element.localName, text: text.replace(/\s+/g, " ").trim().slice(0, 120) };
  }
  addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.dr !== 1) return;
    const message = event.data;
    if (message.type === "measure") check2(true);
    if (message.type === "locate") {
      send({ dr: 1, type: "located", requestId: message.requestId, target: locate(message.xPct, message.yPct) });
    }
  });
  const isTyping = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(input|textarea|select)$/.test(target.localName));
  addEventListener("keydown", (event) => {
    const { key, shiftKey: shift } = event;
    const meta3 = event.metaKey || event.ctrlKey;
    if (key === " " || /^(Shift|Control|Alt|Meta|Tab)$/.test(key) || event.altKey) return;
    if (key !== "Escape" && (event.defaultPrevented || isTyping(event.target))) return;
    if (meta3 && /^[-+=_0k]$/i.test(key)) event.preventDefault();
    send({ dr: 1, type: "key", key, shift, meta: meta3 });
  });
  function scrollsInside(target, dx, dy) {
    const has = (overflow, delta, position, room) => delta !== 0 && /auto|scroll/.test(overflow) && (delta > 0 ? Math.abs(position) < room - 1 : position > 0);
    for (let node2 = target; node2 && node2 !== document.body && node2 !== root; node2 = node2.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(node2);
      if (has(overflowY, dy, node2.scrollTop, node2.scrollHeight - node2.clientHeight)) return true;
      if (has(overflowX, dx, node2.scrollLeft, node2.scrollWidth - node2.clientWidth)) return true;
    }
    return false;
  }
  addEventListener("wheel", (event) => {
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? VIEWPORT : 1;
    const [dx, dy] = [event.deltaX * unit, event.deltaY * unit];
    const zoom = event.ctrlKey || event.metaKey;
    if (!zoom && (event.defaultPrevented || scrollsInside(event.target, dx, dy))) return;
    event.preventDefault();
    const xPct = event.clientX / innerWidth * 100;
    const yPct = event.clientY / innerHeight * 100;
    send({ dr: 1, type: "wheel", dx, dy, zoom, xPct, yPct });
  }, { passive: false });
  addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (link && !link.getAttribute("href").startsWith("#")) event.preventDefault();
  });
  addEventListener("submit", (event) => event.preventDefault());
})(); })();
