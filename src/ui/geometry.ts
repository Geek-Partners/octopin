// Pure geometry for the canvas: pan, zoom, pins and the floating card.
// Canvas pixels are where frames live; screen pixels are measured from the viewport's top-left corner.

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}

/** A canvas point c is drawn on screen at c * zoom + (x, y). */
export interface View extends Point { zoom: number }

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 4;

/** Pages are measured in a viewport this tall, so 100vh means a normal screen and not the whole page. */
export const MEASURE_HEIGHT = 900;
export const MIN_HEIGHT = 40;
export const MAX_HEIGHT = 20_000;

const ZOOM_STOPS = [0.02, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export const clampZoom = (zoom: number) => clamp(zoom, MIN_ZOOM, MAX_ZOOM);

export const toScreen = (view: View, p: Point): Point => ({
  x: p.x * view.zoom + view.x,
  y: p.y * view.zoom + view.y,
});

export const toCanvas = (view: View, p: Point): Point => ({
  x: (p.x - view.x) / view.zoom,
  y: (p.y - view.y) / view.zoom,
});

export const panBy = (view: View, dx: number, dy: number): View => ({ ...view, x: view.x + dx, y: view.y + dy });

/** Changes the zoom while the canvas point under `anchor` (screen) stays where it is. */
export function zoomAt(view: View, anchor: Point, zoom: number): View {
  const next = clampZoom(zoom);
  const ratio = next / view.zoom;
  return { x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio, zoom: next };
}

/** Zoom factor for one wheel event. A pinch sends many small deltas, a mouse wheel few large ones. */
export const wheelFactor = (deltaY: number) => Math.exp(-clamp(deltaY, -25, 25) * 0.01);

/** The next round zoom level above or below the current one, for Cmd + and Cmd -. */
export function zoomStop(zoom: number, direction: 1 | -1): number {
  const next =
    direction > 0
      ? ZOOM_STOPS.find((stop) => stop > zoom * 1.001)
      : ZOOM_STOPS.findLast((stop) => stop < zoom * 0.999);
  return next ?? clampZoom(zoom);
}

export function bounds(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

/** Shows all rects, centred, never larger than 100%. */
export function fitView(rects: Rect[], viewport: Size, padding = 64): View {
  const box = bounds(rects);
  if (!box) return { x: padding, y: padding, zoom: 1 };
  const zoom = clamp(
    Math.min((viewport.width - padding * 2) / box.width, (viewport.height - padding * 2) / box.height),
    MIN_ZOOM,
    1,
  );
  return {
    x: (viewport.width - box.width * zoom) / 2 - box.x * zoom,
    y: (viewport.height - box.height * zoom) / 2 - box.y * zoom,
    zoom,
  };
}

/** Shows one frame from its top, as wide as fits and never larger than 100%. */
export function showTop(frame: Rect, viewport: Size, padding = 48): View {
  const zoom = clamp((viewport.width - padding * 2) / frame.width, MIN_ZOOM, 1);
  return { x: (viewport.width - frame.width * zoom) / 2 - frame.x * zoom, y: padding - frame.y * zoom, zoom };
}

/** Puts a canvas point in the middle of the viewport. */
export const centerOn = (p: Point, viewport: Size, zoom: number): View => ({
  x: viewport.width / 2 - p.x * zoom,
  y: viewport.height / 2 - p.y * zoom,
  zoom,
});

/** Frames are drawn in order, so the last one that contains the point is the one on top. */
export const frameAt = <T extends Rect>(frames: T[], p: Point): T | undefined =>
  frames.findLast((f) => p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height);

export const pinToCanvas = (frame: Rect, pin: Point): Point => ({
  x: frame.x + (pin.x / 100) * frame.width,
  y: frame.y + (pin.y / 100) * frame.height,
});

export const canvasToPin = (frame: Rect, p: Point): Point => ({
  x: clamp(((p.x - frame.x) / frame.width) * 100, 0, 100),
  y: clamp(((p.y - frame.y) / frame.height) * 100, 0, 100),
});

/** Dot grid: spacing on screen stays between 16 and 32 px at every zoom level. */
export function gridStep(zoom: number): number {
  let step = 24 * zoom;
  while (step < 16) step *= 2;
  while (step >= 32) step /= 2;
  return step;
}

/**
 * Where the floating card goes for a pin: right of it, else left, and inside the viewport
 * as long as the pin is. When the pin leaves the viewport the card leaves with it.
 */
export function placeCard(pin: Point, card: Size, viewport: Size): Point {
  const gap = 40;
  const margin = 12;
  const right = pin.x + gap;
  const left = pin.x - 12 - card.width;
  const fitsRight = right + card.width + margin <= viewport.width;
  const x = fitsRight || left < margin ? right : left;
  const maxX = Math.max(margin, viewport.width - card.width - margin);
  const maxY = Math.max(margin, viewport.height - card.height - margin);
  const outside = (value: number, size: number) => Math.min(0, value) + Math.max(0, value - size);
  return {
    x: Math.round(clamp(x, margin, maxX) + outside(pin.x, viewport.width)),
    y: Math.round(clamp(pin.y - 28, margin, maxY) + outside(pin.y, viewport.height)),
  };
}

/** A point between two views; zoom moves evenly to the eye, so it is interpolated as a ratio. */
export function mixViews(from: View, to: View, t: number, viewport: Size): View {
  const zoom = from.zoom * (to.zoom / from.zoom) ** t;
  const middle = { x: viewport.width / 2, y: viewport.height / 2 };
  const a = toCanvas(from, middle);
  const b = toCanvas(to, middle);
  return centerOn({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, viewport, zoom);
}
