// The canvas: pages on one layer that is moved and scaled with a CSS transform. Labels and pins are
// on a second layer that only moves, so they keep their size. Pan and zoom never go through React.
import {
  type CSSProperties, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef,
  useState,
} from 'react';
import type { PageMeta, Thread } from '../shared/types.ts';
import { Frame, locate, type PageInput } from './Frame.tsx';
import {
  canvasToPin, centerOn, fitView, frameAt, gridStep, MEASURE_HEIGHT, mixViews, panBy, pinToCanvas, placeCard, type Point,
  type Rect, showTop, type Size, toCanvas, toScreen, type View, wheelFactor, zoomAt, zoomStop,
} from './geometry.ts';
import type { Command } from './keys.ts';
import { isTyping } from './keys.ts';
import { FileTag, type Mark, PinShape } from './kit.tsx';

export type Mode = 'move' | 'comment' | 'interact';

/** A pin on the canvas: a saved comment, or one that is still being written. */
export interface Pin { key: string; pageId: string; x: number; y: number; author: Thread['author']; label: string; mark?: Mark }

export interface CanvasHandle {
  command: (command: Command) => void;
  showFrame: (pageId: string) => void;
  showPin: (pin: { pageId: string; x: number; y: number }) => void;
  locate: (pageId: string, at: Point) => ReturnType<typeof locate>;
}

interface CanvasProps {
  ref: Ref<CanvasHandle>;
  /** What is on this canvas. Coming back to it finds it where it was left. */
  id: string;
  pages: PageMeta[];
  srcOf: (page: PageMeta) => string;
  canMove: boolean;
  mode: Mode;
  pins: Pin[];
  openPin: string | null;
  card: ReactNode;
  /** Start at this frame, or at a pin on it, instead of showing every page. Another one later is gone to. */
  startAt?: { pageId?: string; pin?: Point } | null;
  onMode: (mode: Mode) => void;
  onKey: (press: Extract<PageInput, { type: 'key' }>) => void;
  onOpenPin: (key: string | null) => void;
  onDropPin: (pageId: string, at: Point) => void;
  onMovePage: (pageId: string, to: Point) => void;
  /** A right click on a frame's name copies a link to it. */
  onCopyLink?: (pageId: string) => void;
}

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

/** The current view, outside React: every change goes straight to the elements that listen. */
class ViewStore {
  /** Whole pixels, so text on the canvas stays sharp and what is hit is what is drawn. */
  view: View = { x: 0, y: 0, zoom: 1 };
  size: Size = { width: 0, height: 0 };
  /** Where an animation is going, so pressing Cmd + twice quickly goes two steps. */
  target: View = this.view;
  private exact: View = this.view;
  private listeners = new Set<() => void>();
  private animation = 0;

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    listener();
    return () => void this.listeners.delete(listener);
  }

  set(change: (view: View) => View) {
    cancelAnimationFrame(this.animation);
    this.target = change(this.exact);
    this.apply(this.target);
  }

  resize(size: Size) {
    this.size = size;
    this.notify();
  }

  animateTo(target: View, duration = 260) {
    cancelAnimationFrame(this.animation);
    this.target = target;
    if (reducedMotion.matches || duration === 0) return this.apply(target);
    const from = this.exact;
    const started = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - started) / duration);
      this.apply(t === 1 ? target : mixViews(from, target, 1 - (1 - t) ** 3, this.size));
      if (t < 1) this.animation = requestAnimationFrame(step);
    };
    step();
  }

  private apply(view: View) {
    this.exact = view;
    this.view = { x: Math.round(view.x), y: Math.round(view.y), zoom: view.zoom };
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}

type Gesture =
  | { type: 'pan'; last: Point }
  /** Pressed, not yet moved: a click, or the start of a drag. */
  | { type: 'press'; start: Point; frame?: Rect & PageMeta }
  | { type: 'frame'; start: Point; frame: Rect & PageMeta };

const DRAG_THRESHOLD = 4;

/** Where each canvas was left, for as long as the window is open. */
const leftAt = new Map<string, View>();

export function Canvas(props: CanvasProps) {
  const { pages, srcOf, canMove, mode, pins, openPin } = props;
  const store = useMemo(() => new ViewStore(), []);
  const viewport = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const windows = useRef(new Map<string, Window>());
  const touched = useRef(false);
  useLayoutEffect(() => {
    const left = leftAt.get(props.id);
    if (left && !props.startAt) {
      touched.current = true;
      store.set(() => left);
    }
    return () => void (touched.current && leftAt.set(props.id, store.target));
  }, [store]);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const [visible, setVisible] = useState(false);
  const [space, setSpace] = useState(false);
  const [panning, setPanning] = useState(false);
  const gesture = useRef<Gesture | null>(null);

  // Always in the same order: moving an iframe in the DOM would reload it.
  const frames = useMemo(
    () =>
      pages
        .map((page) => ({ ...page, ...(drag?.id === page.id ? { x: drag.x, y: drag.y } : {}), height: heights[page.id] ?? MEASURE_HEIGHT }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    [pages, heights, drag],
  );
  const now = useRef({ ...props, frames, space });
  now.current = { ...props, frames, space };

  /** Where the canvas stands until the person moves it. */
  const start = (): View => {
    const { startAt, frames: all } = now.current;
    const frame = all.find((f) => f.id === startAt?.pageId);
    if (!frame) return fitView(all, store.size);
    if (!startAt!.pin) return showTop(frame, store.size);
    return centerOn(pinToCanvas(frame, startAt!.pin), store.size, Math.max(touched.current ? store.target.zoom : 0, 0.5));
  };

  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      store.resize({ width: viewport.current!.clientWidth, height: viewport.current!.clientHeight });
      if (!touched.current) store.animateTo(start(), 0);
    });
    observer.observe(viewport.current!);
    store.size = { width: viewport.current!.clientWidth, height: viewport.current!.clientHeight };
    const stop = store.subscribe(() => {
      const { x, y, zoom } = store.view;
      layer.current!.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
      overlay.current!.style.transform = `translate(${x}px, ${y}px)`;
      overlay.current!.style.setProperty('--z', String(zoom));
      const step = gridStep(zoom);
      const offset = (value: number) => (((value % step) + step) % step) - step;
      grid.current!.style.transform = `translate(${offset(x)}px, ${offset(y)}px)`;
      grid.current!.style.backgroundSize = `${step}px ${step}px`;
    });
    return () => {
      stop();
      observer.disconnect();
    };
  }, [store]);

  // ---- Show everything until the person moves the canvas ----

  const measured = pages.length > 0 && pages.every((page) => heights[page.id] !== undefined);
  const layout = frames.map((f) => `${f.id} ${f.width} ${f.height}`).join();
  useLayoutEffect(() => {
    if (!touched.current) store.animateTo(start(), visible ? undefined : 0);
  }, [layout, store]);
  useEffect(() => {
    if (measured) return setVisible(true);
    const timer = setTimeout(() => setVisible(true), 700);
    return () => clearTimeout(timer);
  }, [measured]);

  const change = useCallback(
    (update: (view: View) => View) => {
      touched.current = true;
      store.set(update);
    },
    [store],
  );
  const glide = (target: View) => {
    touched.current = true;
    store.animateTo(target);
  };

  const firstStart = useRef(props.startAt);
  useEffect(() => {
    if (!props.startAt || props.startAt === firstStart.current) return;
    firstStart.current = null;
    // A frame that is not here yet is gone to when it comes, as at the start.
    if (frames.some((f) => f.id === props.startAt!.pageId)) glide(start());
    else if (props.startAt.pageId) touched.current = false;
  }, [props.startAt]);

  useImperativeHandle(props.ref, () => {
    const zoomTo = (zoom: number) =>
      glide(zoomAt(store.target, { x: store.size.width / 2, y: store.size.height / 2 }, zoom));
    return {
      command(command) {
        if (command === 'zoom-in') zoomTo(zoomStop(store.target.zoom, 1));
        if (command === 'zoom-out') zoomTo(zoomStop(store.target.zoom, -1));
        if (command === 'zoom-reset') zoomTo(1);
        if (command === 'fit') glide(fitView(now.current.frames, store.size));
      },
      showFrame(pageId) {
        const frame = now.current.frames.find((f) => f.id === pageId);
        if (frame) glide(showTop(frame, store.size));
      },
      showPin(pin) {
        const frame = now.current.frames.find((f) => f.id === pin.pageId);
        if (frame) glide(centerOn(pinToCanvas(frame, pin), store.size, Math.max(store.target.zoom, 0.5)));
      },
      locate: (pageId, at) => locate(windows.current.get(pageId), at.x, at.y),
    };
  }, [store]);

  // ---- Wheel: two fingers pan, pinch or Cmd/Ctrl zooms around the cursor ----

  const toLocal = (event: { clientX: number; clientY: number }): Point => {
    const box = viewport.current!.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  useEffect(() => {
    const element = viewport.current!;
    const onWheel = (event: WheelEvent) => {
      const zooming = event.ctrlKey || event.metaKey;
      if (!zooming && (event.target as Element).closest('[data-card]')) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const point = toLocal(event);
      if (zooming) change((view) => zoomAt(view, point, view.zoom * wheelFactor(event.deltaY * unit)));
      else change((view) => panBy(view, -event.deltaX * unit, -event.deltaY * unit));
    };
    // Outside the canvas a pinch would zoom the whole interface.
    const onWindowWheel = (event: WheelEvent) => event.ctrlKey && event.preventDefault();
    element.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('wheel', onWindowWheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', onWheel);
      window.removeEventListener('wheel', onWindowWheel);
    };
  }, [change]);

  const onPageInput = (frame: Rect, input: PageInput) => {
    if (input.type === 'key') return props.onKey(input);
    const numbers = [input.dx, input.dy, input.xPct, input.yPct];
    if (!numbers.every(Number.isFinite)) return;
    if (!input.zoom) return change((view) => panBy(view, -input.dx, -input.dy));
    const point = toScreen(store.view, pinToCanvas(frame, { x: input.xPct, y: input.yPct }));
    change((view) => zoomAt(view, point, view.zoom * wheelFactor(input.dy)));
  };

  // ---- Space: hold to pan ----

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || isTyping(event.target)) return;
      if (event.type === 'keyup') return setSpace(false);
      if (event.target instanceof HTMLButtonElement || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      setSpace(true);
    };
    const release = () => setSpace(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', release);
    };
  }, []);

  // ---- Pointer ----

  const frameUnder = (event: React.MouseEvent) => {
    const label = (event.target as Element).closest<HTMLElement>('[data-page]');
    return label ? frames.find((f) => f.id === label.dataset.page) : frameAt(frames, toCanvas(store.view, toLocal(event)));
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if ((event.target as Element).closest('[data-card], [data-pin]') || event.button > 1) return;
    // Keeps the middle button from starting the browser's own scrolling, and focus in place.
    event.preventDefault();
    if (isTyping(document.activeElement)) (document.activeElement as HTMLElement).blur();
    viewport.current!.setPointerCapture(event.pointerId);
    const start = toLocal(event);
    if (event.button === 1 || space) {
      gesture.current = { type: 'pan', last: start };
      setPanning(true);
    } else {
      gesture.current = { type: 'press', start, frame: frameUnder(event) };
    }
  };

  const onPointerMove = (event: React.PointerEvent) => {
    let current = gesture.current;
    if (!current) return;
    const point = toLocal(event);
    if (current.type === 'press') {
      if (Math.hypot(point.x - current.start.x, point.y - current.start.y) < DRAG_THRESHOLD) return;
      const movesFrame = mode === 'move' && canMove && current.frame;
      current = movesFrame
        ? { type: 'frame', start: current.start, frame: movesFrame }
        : { type: 'pan', last: current.start };
      gesture.current = current;
      if (current.type === 'pan') setPanning(true);
    }
    if (current.type === 'pan') {
      const { last } = current;
      current.last = point;
      change((view) => panBy(view, point.x - last.x, point.y - last.y));
    } else if (current.type === 'frame') {
      touched.current = true;
      setDrag({ id: current.frame.id, ...draggedTo(current, point, store.view.zoom) });
    }
  };

  const onPointerUp = (event: React.PointerEvent) => {
    const current = gesture.current;
    gesture.current = null;
    setPanning(false);
    if (current?.type === 'frame') {
      if (event.type === 'pointerup') props.onMovePage(current.frame.id, draggedTo(current, toLocal(event), store.view.zoom));
      setDrag(null);
    }
    if (current?.type !== 'press' || event.type !== 'pointerup') return;
    if (mode === 'comment' && current.frame && heights[current.frame.id] !== undefined) {
      props.onDropPin(current.frame.id, canvasToPin(current.frame, toCanvas(store.view, current.start)));
    } else {
      props.onOpenPin(null);
      if (mode === 'interact') props.onMode('move');
    }
  };

  const open = pins.find((pin) => pin.key === openPin);
  const openFrame = open && frames.find((f) => f.id === open.pageId);

  return (
    <div
      ref={viewport}
      data-mode={mode}
      data-hand={panning ? 'closed' : space ? 'open' : undefined}
      className="viewport relative min-w-0 flex-1 overflow-clip bg-canvas"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={(event) => mode === 'move' && !(event.target as Element).closest('[data-card], [data-pin]') && frameUnder(event) && props.onMode('interact')}
    >
      <div
        ref={grid}
        className="pointer-events-none absolute top-0 left-0 h-[calc(100%+64px)] w-[calc(100%+64px)] bg-[radial-gradient(circle_at_1px_1px,var(--color-dot)_1px,transparent_1.2px)]"
      />
      <div ref={layer} className={`absolute top-0 left-0 size-0 origin-top-left transition-opacity duration-100 ${visible ? '' : 'opacity-0'}`}>
        {frames.map((frame) => (
          <Frame
            key={frame.id}
            page={frame}
            src={srcOf(frame)}
            interactive={mode === 'interact'}
            onInput={(input) => onPageInput(frame, input)}
            onReady={(height, win) => {
              windows.current.set(frame.id, win);
              setHeights((all) => ({ ...all, [frame.id]: height }));
            }}
          />
        ))}
      </div>
      <div ref={overlay} className={`pointer-events-none absolute top-0 left-0 size-0 ${visible ? '' : 'opacity-0'}`}>
        {frames.map((frame) => (
          <div key={frame.id} className="at" style={at(frame.x, frame.y)}>
            <div
              data-page={frame.id}
              title="Right-click to copy a link"
              onContextMenu={props.onCopyLink && ((event) => { event.preventDefault(); props.onCopyLink!(frame.id); })}
              className="pointer-events-auto absolute bottom-0 left-0 flex gap-2 pb-1.5 text-xs whitespace-nowrap text-muted"
              style={{ width: `calc(var(--z) * ${frame.width}px)` }}
            >
              <span dir="auto" className={`truncate font-medium ${drag?.id === frame.id ? 'text-accent-text' : 'text-ink/85'}`}>{frame.name}</span>
              {frame.file && <FileTag file={frame.file} />}
              <span className="min-w-0 shrink-[100] overflow-hidden">{frame.width}</span>
            </div>
            {drag?.id === frame.id && (
              <div
                className="absolute outline-[1.5px] outline-accent"
                style={{ width: `calc(var(--z) * ${frame.width}px)`, height: `calc(var(--z) * ${frame.height}px)` }}
              />
            )}
            {heights[frame.id] !== undefined &&
              pins
                .filter((pin) => pin.pageId === frame.id)
                .map((pin) => (
                  <button
                    key={pin.key}
                    type="button"
                    data-pin
                    aria-label={pin.label}
                    onClick={() => props.onOpenPin(pin.key === openPin ? null : pin.key)}
                    className={`at pointer-events-auto -mt-7 rounded-full rounded-bl-none ${pin.key === openPin ? 'z-10' : 'hover:z-10'}`}
                    style={at((pin.x / 100) * frame.width, (pin.y / 100) * frame.height)}
                  >
                    <PinShape author={pin.author} active={pin.key === openPin} mark={pin.mark} />
                  </button>
                ))}
          </div>
        ))}
      </div>
      {open && openFrame && visible && (
        <Anchored key={open.key} store={store} point={pinToCanvas(openFrame, open)}>{props.card}</Anchored>
      )}
    </div>
  );
}

const at = (x: number, y: number) => ({ '--x': x, '--y': y }) as CSSProperties;

const draggedTo = ({ start, frame }: { start: Point; frame: Point }, point: Point, zoom: number): Point => ({
  x: Math.round(frame.x + (point.x - start.x) / zoom),
  y: Math.round(frame.y + (point.y - start.y) / zoom),
});

/** Keeps the floating card next to its pin while the canvas moves. */
function Anchored({ store, point, children }: { store: ViewStore; point: Point; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    const place = () => {
      const card = { width: element.offsetWidth, height: element.offsetHeight };
      const { x, y } = placeCard(toScreen(store.view, point), card, store.size);
      element.style.transform = `translate(${x}px, ${y}px)`;
    };
    const observer = new ResizeObserver(place);
    observer.observe(element);
    const stop = store.subscribe(place);
    return () => {
      stop();
      observer.disconnect();
    };
  }, [store, point.x, point.y]);
  return (
    <div ref={ref} data-card className="absolute top-0 left-0 z-20 w-80 cursor-default">
      {children}
    </div>
  );
}

