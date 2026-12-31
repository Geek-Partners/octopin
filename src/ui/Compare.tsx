// Before and after: an earlier state of a frame and the frame as it is now, beside each other or under a slider.
import { X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppConfig, PastPage, Project, Thread } from '../shared/types.ts';
import { api, pageUrl } from './api.ts';
import { Doc } from './Frame.tsx';
import { clamp, MEASURE_HEIGHT } from './geometry.ts';
import { formatWhen, IconButton, Menu, Modal, PinShape, Segmented } from './kit.tsx';
import { useLive } from './live.ts';

const GAP = 24;
type Look = 'beside' | 'slider';

const nameOf = (past: PastPage) => (past.version ? `v${past.version}` : `Before ${formatWhen(past.at)}`);

interface CompareProps {
  config: AppConfig;
  projectId: string;
  pageId: string;
  /** Start from the state this comment was about. */
  thread?: Thread;
  onClose: () => void;
}

export function Compare({ config, projectId, pageId, thread, onClose }: CompareProps) {
  const changed = (event: { type: string; projectId?: string }) => event.type === 'project' && event.projectId === projectId;
  const project = useLive<Project>(projectId, () => api.project(projectId, 'draft'), changed);
  const list = useLive<PastPage[]>(`${projectId}/${pageId}`, () => api.past(projectId, pageId), changed);
  const [picked, setPicked] = useState<string | null>(thread?.before ?? null);
  const [look, setLook] = useState<Look>('beside');

  const page = project.data?.pages.find((p) => p.id === pageId);
  const past = list.data?.find((p) => p.id === picked) ?? (picked ? undefined : list.data?.[0]);
  const problem = project.data && !page
    ? 'This frame is no longer in the draft.'
    : (list.error ?? project.error)?.message
      ?? (list.data && !past && (thread ? 'This frame has not changed since the comment.' : 'This frame has not changed yet.'));

  return (
    <Modal label="Before and after" onClose={onClose} className="h-[calc(100vh-48px)] max-h-none w-[calc(100vw-48px)] max-w-none overflow-hidden">
      <div data-first tabIndex={-1} className="flex h-full flex-col outline-none">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-4">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h2 dir="auto" className="max-w-[50%] shrink-0 truncate font-semibold">{page?.name}</h2>
            {thread && <span className="truncate text-muted"><span>#{thread.number}</span> <bdi>{thread.body}</bdi></span>}
          </div>
          {list.data && list.data.length > 0 && (
            <Menu
              label="Compare with"
              button={past ? nameOf(past) : 'Choose an earlier state'}
              items={list.data.map((p) => ({
                key: p.id, label: nameOf(p), detail: p.version ? `published ${formatWhen(p.at)}` : undefined,
                selected: p === past, onSelect: () => setPicked(p.id),
              }))}
            />
          )}
          <div className="flex flex-1 items-center justify-end gap-2">
            <Segmented
              label="View"
              value={look}
              options={[{ value: 'beside', label: 'Side by side' }, { value: 'slider', label: 'Slider' }]}
              onChange={setLook}
            />
            <IconButton label="Close" onClick={onClose}><X size={17} /></IconButton>
          </div>
        </header>
        {problem && <p role="status" className="m-auto p-8 text-center text-muted">{problem}</p>}
        {!problem && page && past && (
          <Stage
            look={look}
            title={page.name}
            before={{ src: pageUrl(config, projectId, 'draft', page, past), width: past.width, name: nameOf(past) }}
            after={{ src: pageUrl(config, projectId, 'draft', page), width: page.width, name: 'Now' }}
            pin={thread && past.id === thread.before ? thread : undefined}
          />
        )}
      </div>
    </Modal>
  );
}

interface Side { src: string; width: number; name: string }

/** Both states in one box that scrolls, so they always show the same height of the page. */
function Stage({ look, title, before, after, pin }: { look: Look; title: string; before: Side; after: Side; pin?: Thread }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [split, setSplit] = useState(50);
  const beside = look === 'beside';

  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => setRoom(scroller.current!.clientWidth));
    observer.observe(scroller.current!);
    setRoom(scroller.current!.clientWidth);
    scroller.current!.focus(); // So the keys that scroll work at once.
    return () => observer.disconnect();
  }, []);

  const widest = Math.max(before.width, after.width);
  const scale = Math.min(1, Math.max(0, room - GAP * (beside ? 3 : 2)) / (widest * (beside ? 2 : 1)));
  const heightOf = (side: Side) => heights[side.src] ?? MEASURE_HEIGHT;
  const column = widest * scale;
  const ready = heights[before.src] !== undefined && heights[after.src] !== undefined;

  // The comment's place, once, as soon as both are measured.
  const shown = useRef(false);
  useEffect(() => {
    if (!ready || !pin || shown.current) return;
    shown.current = true;
    scroller.current!.scrollTop = (pin.y / 100) * heightOf(before) * scale - scroller.current!.clientHeight / 3;
  }, [ready]);

  const slideTo = (event: React.PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setSplit(clamp(((event.clientX - box.left) / box.width) * 100, 0, 100));
  };

  const side = (which: Side, key: string) => {
    const first = key === 'before';
    return (
      <div
        key={key}
        className="absolute top-0 overflow-hidden bg-white shadow-frame"
        style={{
          left: beside && !first ? column + GAP : 0,
          width: which.width * scale,
          height: heightOf(which) * scale,
          zIndex: first ? 1 : 0,
          clipPath: !beside && first ? `inset(0 ${100 - (split * column) / (which.width * scale || 1)}% 0 0)` : undefined,
        }}
      >
        <div className="pointer-events-none absolute top-0 left-0 origin-top-left" style={{ transform: `scale(${scale})` }}>
          <Doc
            key={which.src}
            src={which.src}
            width={which.width}
            height={heightOf(which)}
            title={`${title}, ${first ? 'before' : 'now'}`}
            front
            interactive={false}
            onInput={() => {}}
            onMeasured={(height) => setHeights((all) => ({ ...all, [which.src]: height }))}
          />
        </div>
        {first && pin && ready && (
          <span
            aria-hidden
            className="absolute z-20 -mt-7"
            style={{ left: `${pin.x}%`, top: `${pin.y}%` }}
          >
            <PinShape author={pin.author} active={false} />
          </span>
        )}
      </div>
    );
  };

  return (
    <div ref={scroller} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-canvas outline-none">
      <div className="relative mx-auto" style={{ width: beside ? column * 2 + GAP : column }}>
        <div className="sticky top-0 z-20 flex h-10 items-center bg-canvas font-medium" style={{ gap: GAP }}>
          <span className="min-w-0 flex-1 truncate">{before.name}</span>
          <span className={beside ? 'min-w-0 flex-1 truncate' : 'shrink-0'}>{after.name}</span>
        </div>
        <div
          className={`relative mb-6 ${ready ? '' : 'opacity-0'} ${beside ? '' : 'cursor-ew-resize touch-none'}`}
          style={{ height: Math.max(heightOf(before), heightOf(after)) * scale }}
          onPointerDown={beside ? undefined : (event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            slideTo(event);
          }}
          onPointerMove={beside ? undefined : (event) => event.buttons === 1 && slideTo(event)}
        >
          {side(after, 'after')}
          {side(before, 'before')}
          {!beside && (
            <div className="pointer-events-none absolute inset-y-0 z-10 w-0.5 -translate-x-px bg-accent" style={{ left: `${split}%` }}>
              <div
                role="slider"
                tabIndex={0}
                aria-label="How much of the earlier state to show"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(split)}
                onKeyDown={(event) => {
                  const step = { ArrowLeft: -5, ArrowRight: 5 }[event.key];
                  if (!step) return;
                  event.preventDefault();
                  setSplit((at) => clamp(at + step, 0, 100));
                }}
                className="sticky top-1/2 -ml-[15px] flex size-8 items-center justify-center gap-[3px] rounded-full bg-accent shadow-float before:h-3 before:w-0.5 before:rounded before:bg-white after:h-3 after:w-0.5 after:rounded after:bg-white"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
