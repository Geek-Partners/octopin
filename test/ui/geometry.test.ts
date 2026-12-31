import { describe, expect, it } from 'vitest';
import {
  bounds, canvasToPin, centerOn, fitView, frameAt, gridStep, MAX_ZOOM, MIN_ZOOM, mixViews, panBy, pinToCanvas, placeCard, showTop,
  toCanvas, toScreen, wheelFactor, zoomAt, zoomStop,
} from '../../src/ui/geometry.ts';

const viewport = { width: 1440, height: 852 };
const near = (a: { x: number; y: number }, b: { x: number; y: number }) => {
  expect(a.x).toBeCloseTo(b.x, 6);
  expect(a.y).toBeCloseTo(b.y, 6);
};

describe('pan and zoom', () => {
  it('converts between screen and canvas both ways', () => {
    const view = { x: -310, y: 42, zoom: 0.37 };
    near(toCanvas(view, toScreen(view, { x: 1234, y: 567 })), { x: 1234, y: 567 });
  });

  it('keeps the point under the cursor fixed while zooming, also at the limits', () => {
    const cursor = { x: 900, y: 300 };
    let view = { x: 20, y: -70, zoom: 0.5 };
    const under = toCanvas(view, cursor);
    for (const factor of [1.3, 2, 0.1, 100, 0.00001]) {
      view = zoomAt(view, cursor, view.zoom * factor);
      near(toCanvas(view, cursor), under);
      expect(view.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
      expect(view.zoom).toBeLessThanOrEqual(MAX_ZOOM);
    }
  });

  it('pans by screen pixels at any zoom', () => {
    near(toScreen(panBy({ x: 0, y: 0, zoom: 3 }, 10, -5), { x: 1, y: 1 }), { x: 13, y: -2 });
  });

  it('zooms in on negative deltas and tames a mouse wheel notch', () => {
    expect(wheelFactor(-4)).toBeGreaterThan(1);
    expect(wheelFactor(4)).toBeLessThan(1);
    expect(wheelFactor(-120)).toBeLessThan(1.3);
    expect(wheelFactor(5) * wheelFactor(-5)).toBeCloseTo(1, 10);
  });

  it('steps through round zoom levels and stops at the ends', () => {
    expect(zoomStop(0.6, 1)).toBe(0.75);
    expect(zoomStop(0.6, -1)).toBe(0.5);
    expect(zoomStop(1, 1)).toBe(1.5);
    expect(zoomStop(4, 1)).toBe(4);
    expect(zoomStop(0.05, -1)).toBe(0.02);
  });

  it('interpolates between views and lands exactly', () => {
    const from = { x: 5, y: 6, zoom: 0.2 };
    const to = { x: -500, y: 80, zoom: 1.5 };
    near(mixViews(from, to, 0, viewport), from);
    near(mixViews(from, to, 1, viewport), to);
    expect(mixViews(from, to, 1, viewport).zoom).toBeCloseTo(1.5, 10);
  });
});

describe('fit', () => {
  const frames = [
    { x: 0, y: 0, width: 1440, height: 3000 },
    { x: 1560, y: -200, width: 390, height: 900 },
  ];

  it('shows every frame inside the viewport, centred', () => {
    const view = fitView(frames, viewport);
    const box = bounds(frames)!;
    const a = toScreen(view, box);
    const b = toScreen(view, { x: box.x + box.width, y: box.y + box.height });
    expect(a.y).toBeCloseTo(64, 6);
    expect(b.y).toBeCloseTo(viewport.height - 64, 6);
    expect(a.x).toBeCloseTo(viewport.width - b.x, 6);
  });

  it('shows one frame from its top, as wide as fits', () => {
    const wide = { x: 5000, y: 300, width: 2880, height: 9000 };
    const view = showTop(wide, viewport);
    near(toScreen(view, wide), { x: 48, y: 48 });
    expect(view.zoom).toBeCloseTo((1440 - 96) / 2880, 6);
    const phone = { x: -200, y: 40, width: 390, height: 800 };
    expect(showTop(phone, viewport).zoom).toBe(1);
    near(toScreen(showTop(phone, viewport), phone), { x: (1440 - 390) / 2, y: 48 });
  });

  it('never enlarges, and copes with no frames', () => {
    expect(fitView([{ x: 10, y: 10, width: 100, height: 100 }], viewport).zoom).toBe(1);
    expect(fitView([], viewport).zoom).toBe(1);
  });

  it('centres a point', () => {
    near(toScreen(centerOn({ x: 700, y: 90 }, viewport, 2), { x: 700, y: 90 }), { x: 720, y: 426 });
  });
});

describe('pins', () => {
  const frame = { x: 1560, y: 100, width: 768, height: 2345 };

  it('stay on the exact spot at every zoom level', () => {
    for (const zoom of [0.05, 0.5, 1, 2, 4]) {
      const view = { x: -123, y: 45, zoom };
      const click = toScreen(view, { x: 1800, y: 1111 });
      const pin = canvasToPin(frame, toCanvas(view, click));
      const later = { x: 777, y: -9, zoom: 1.7 };
      near(toCanvas(later, toScreen(later, pinToCanvas(frame, pin))), { x: 1800, y: 1111 });
      near(toScreen(view, pinToCanvas(frame, pin)), click);
    }
  });

  it('move with their frame', () => {
    const pin = { x: 25, y: 50 };
    const before = pinToCanvas(frame, pin);
    const after = pinToCanvas({ ...frame, x: frame.x + 30, y: frame.y - 8 }, pin);
    near(after, { x: before.x + 30, y: before.y - 8 });
  });

  it('hit the frame on top', () => {
    const under = { x: 0, y: 0, width: 100, height: 100 };
    const over = { x: 50, y: 50, width: 100, height: 100 };
    expect(frameAt([under, over], { x: 75, y: 75 })).toBe(over);
    expect(frameAt([under, over], { x: 10, y: 10 })).toBe(under);
    expect(frameAt([under, over], { x: 300, y: 10 })).toBeUndefined();
  });
});

describe('card and grid', () => {
  const card = { width: 320, height: 240 };

  it('sits right of the pin, left when there is no room', () => {
    expect(placeCard({ x: 400, y: 300 }, card, viewport)).toEqual({ x: 440, y: 272 });
    expect(placeCard({ x: 1300, y: 300 }, card, viewport)).toEqual({ x: 968, y: 272 });
  });

  it('stays inside while the pin is inside and leaves with it', () => {
    expect(placeCard({ x: 400, y: 850 }, card, viewport).y).toBe(600);
    expect(placeCard({ x: 400, y: 1152 }, card, viewport).y).toBe(900);
    expect(placeCard({ x: 400, y: -400 }, card, viewport).y).toBe(-388);
    expect(placeCard({ x: -500, y: 300 }, card, viewport).x).toBeLessThan(-card.width);
  });

  it('keeps grid dots 16 to 32 px apart', () => {
    for (const zoom of [0.05, 0.3, 1, 2.2, 4]) {
      expect(gridStep(zoom)).toBeGreaterThanOrEqual(16);
      expect(gridStep(zoom)).toBeLessThan(32);
    }
  });
});
