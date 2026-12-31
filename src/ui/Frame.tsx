// One page on the canvas: a sandboxed iframe as tall as its content.
import { useEffect, useRef, useState } from 'react';
import type { FromPage, PageMeta, PinTarget, ToPage } from '../shared/types.ts';
import { clamp, MAX_HEIGHT, MEASURE_HEIGHT, MIN_HEIGHT } from './geometry.ts';

/** Messages the canvas handles itself: keys and gestures made inside a page. */
export type PageInput = Extract<FromPage, { type: 'key' | 'wheel' }>;

const send = (win: Window | null | undefined, message: ToPage) => win?.postMessage(message, '*');

/** Pages are untrusted: only messages of our own shape from the given window count. */
function onMessage(win: () => Window | null | undefined, handle: (message: FromPage) => void) {
  const listener = (event: MessageEvent) => {
    if (event.source && event.source === win() && event.data?.dr === 1) handle(event.data as FromPage);
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}

/** Asks a page which element is under a pin. Gives up quietly, a comment works without it. */
export function locate(win: Window | undefined, x: number, y: number): Promise<PinTarget | null> {
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const finish = (target: PinTarget | null) => {
      stop();
      clearTimeout(timer);
      resolve(target);
    };
    const stop = onMessage(() => win, (message) => {
      if (message.type === 'located' && message.requestId === requestId) finish(message.target);
    });
    const timer = setTimeout(() => finish(null), 800);
    send(win, { dr: 1, type: 'locate', requestId, xPct: x, yPct: y });
  });
}

interface FrameProps {
  page: PageMeta;
  src: string;
  interactive: boolean;
  onReady: (height: number, win: Window) => void;
  onInput: (input: PageInput) => void;
}

/**
 * A changed page loads behind the one on screen and takes its place once measured,
 * so an edit by Claude swaps in without a flash.
 */
export function Frame({ page, src, interactive, onReady, onInput }: FrameProps) {
  const wanted = { src, width: page.width };
  const [shown, setShown] = useState<(typeof wanted & { height: number }) | null>(null);
  const upToDate = shown?.src === src && shown.width === page.width;
  const docs = [...(shown ? [shown] : []), ...(upToDate ? [] : [{ ...wanted, height: MEASURE_HEIGHT }])];

  return (
    <div
      className="absolute overflow-hidden bg-white shadow-frame"
      style={{ left: page.x, top: page.y, width: page.width, height: shown?.height ?? MEASURE_HEIGHT }}
    >
      {docs.map((doc) => (
        <Doc
          key={`${doc.width} ${doc.src}`}
          {...doc}
          title={page.name}
          front={doc === shown}
          interactive={interactive}
          onInput={onInput}
          onMeasured={(height, win) => {
            setShown({ src: doc.src, width: doc.width, height });
            onReady(height, win);
          }}
        />
      ))}
    </div>
  );
}

interface DocProps {
  src: string;
  width: number;
  height: number;
  title: string;
  front: boolean;
  interactive: boolean;
  onInput: (input: PageInput) => void;
  onMeasured: (height: number, win: Window) => void;
}

export function Doc({ src, width, height, title, front, interactive, onInput, onMeasured }: DocProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const loaded = useRef(false);
  const latest = useRef({ onInput, onMeasured });
  latest.current = { onInput, onMeasured };

  useEffect(() => {
    const win = () => ref.current?.contentWindow;
    const started = performance.now();
    let last = 0;
    let same = 0;
    let settled = false;

    // Measured in a 900 px tall viewport, until the height has come to rest. Later sizes are taken
    // as they come: the bridge only sends those when the content changed, never because we resized.
    const settle = (size: number) => {
      settled = true;
      clearInterval(poll);
      latest.current.onMeasured(clamp(Math.ceil(size), MIN_HEIGHT, MAX_HEIGHT), win()!);
    };
    const poll = setInterval(() => {
      const waited = performance.now() - started;
      const silent = loaded.current && !last;
      if (waited > (silent ? 3000 : 8000)) settle(last || MEASURE_HEIGHT);
      else send(win(), { dr: 1, type: 'measure' });
    }, 80);

    const stopListening = onMessage(win, (message) => {
      if (message.type === 'key' || message.type === 'wheel') latest.current.onInput(message);
      if (message.type !== 'size' || !Number.isFinite(message.height)) return;
      same = message.height === last ? same + 1 : 0;
      last = message.height;
      if (settled ? same === 0 : loaded.current && same >= 2) settle(last);
    });
    return () => {
      clearInterval(poll);
      stopListening();
    };
  }, []);

  return (
    <iframe
      ref={ref}
      src={src}
      title={title}
      sandbox="allow-scripts allow-forms"
      tabIndex={interactive ? 0 : -1}
      onLoad={() => { loaded.current = true; }}
      className={`absolute top-0 left-0 border-0 ${front ? 'z-10' : ''}`}
      style={{ width, height }}
    />
  );
}
